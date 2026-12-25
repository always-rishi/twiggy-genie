import { test } from "node:test";
import assert from "node:assert/strict";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";

process.env.NODE_ENV = "test";
delete process.env.DATABASE_URL;
delete process.env.GEMINI_MODEL;
process.env.FIXED_NOW = "2026-12-25T13:00:00+05:30";
process.env.COOKIE_SECURE = "false";
process.env.CHAT_RATE_LIMIT = "2";
process.env.CHAT_WINDOW_MS = "60000";

const { app } = await import("../src/server.js");
const { q } = await import("../src/db.js");
const s = await import("../src/service.js");
const agent = await import("../src/agent.js");

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};
const toolStep = (id: string, name: string, args: object) => ({
  stream: simulateReadableStream({
    chunks: [
      { type: "tool-call" as const, toolCallId: id, toolName: name, input: JSON.stringify(args) },
      { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: undefined }, usage },
    ],
  }),
});
const textStep = (...deltas: string[]) => ({
  stream: simulateReadableStream({
    chunks: [
      { type: "text-start" as const, id: "t1" },
      ...deltas.map((delta) => ({ type: "text-delta" as const, id: "t1", delta })),
      { type: "text-end" as const, id: "t1" },
      { type: "finish" as const, finishReason: { unified: "stop" as const, raw: undefined }, usage },
    ],
  }),
});

function start() {
  const http = app.listen(0);
  return { base: `http://localhost:${(http.address() as any).port}`, close: () => http.close() };
}
const cookiePair = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0];

test("GEMINI_MODEL is required when no mock model is passed", async () => {
  const tok = await s.createUser({ diet: "veg", allergens: [], city: "Bengaluru" });
  const u = await s.authenticate(tok);
  delete process.env.GEMINI_MODEL;
  await assert.rejects(() => agent.runGenieTurn({ user: u, message: "hi" }), /GEMINI_MODEL/);
});

test("deterministic constraint extraction handles caps, allergies, synonyms, and ignores minutes/non-allergens", () => {
  assert.deepEqual(
    agent.extractConstraints("something spicy under ₹300 that arrives in 30 minutes, no peanuts"),
    { max_total: 300, exclude_allergens: ["peanut"] }
  );
  assert.deepEqual(
    agent.extractConstraints("under 30 minutes, no spicy, no onions"),
    {}
  );
  const c = agent.extractConstraints("peanut-free, avoiding prawns and tree nuts, budget Rs. 450");
  assert.equal(c.max_total, 450);
  assert.deepEqual(c.exclude_allergens?.sort(), ["peanut", "shellfish", "tree_nut"]);

  const acc = agent.extractConstraints("also no soy", c);
  assert.equal(acc.max_total, 450);
  assert.deepEqual(acc.exclude_allergens?.sort(), ["peanut", "shellfish", "soy", "tree_nut"]);

  assert.deepEqual(agent.extractConstraints("no nuts").exclude_allergens?.sort(), ["peanut", "tree_nut"]);
});

test("place_order is withheld, constraints are injected, follow-up context includes cart & tool results, and events stream in order", async () => {
  const tok = await s.createUser({ diet: "nonveg", allergens: [], city: "Bengaluru" });
  const u = await s.authenticate(tok);

  const open = "r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00'";
  const [safeDish] = await q(`select d.id, d.name, d.price from dishes d join restaurants r on r.id=d.restaurant_id where ${open} and d.veg_type='veg' and array_length(d.allergens, 1) is null and d.price<=300 limit 1`);
  const [peanutDish] = await q(`select d.id from dishes d join restaurants r on r.id=d.restaurant_id where ${open} and 'peanut'=any(d.allergens) limit 1`);
  assert.ok(safeDish && peanutDish);

  // Turn 1: user says "under ₹300, no peanuts"; mock model deliberately omits both in tool calls
  let callIdx = 0;
  const seenToolNames: string[][] = [];
  const turn1Model = new MockLanguageModelV4({
    doStream: async (opts: any) => {
      seenToolNames.push((opts.tools ?? []).map((t: any) => t.name));
      callIdx++;
      if (callIdx === 1) return toolStep("c1", "search_restaurants", { veg_only: true });
      if (callIdx === 2) return toolStep("c2", "add_to_cart", { dish_id: peanutDish.id, quantity: 1 });
      if (callIdx === 3) return toolStep("c3", "add_to_cart", { dish_id: safeDish.id, quantity: 1 });
      return textStep("Added ", safeDish.name, ".");
    },
  });

  const events: agent.AgentEvent[] = [];
  const r1 = await agent.runGenieTurn({
    user: u,
    message: "find veg food under ₹300, no peanuts",
    model: turn1Model,
    onEvent: (e) => events.push(e),
  });

  // place_order MUST never be exposed to the model
  for (const list of seenToolNames) assert.ok(!list.includes("place_order"), "place_order leaked to model");

  // Constraints were injected even though model omitted them
  assert.equal(r1.toolCalls[0].args.max_price, 300);
  assert.deepEqual(r1.toolCalls[0].args.exclude_allergens, ["peanut"]);
  for (const rest of r1.toolCalls[0].result.restaurants) {
    for (const d of rest.dishes) {
      assert.ok(d.price <= 300);
      assert.ok(!d.allergens.includes("peanut"));
    }
  }
  // Peanut dish was blocked by injected exclude_allergens
  assert.equal(r1.toolCalls[1].isError, true);
  assert.match(String(r1.toolCalls[1].result), /peanut/i);
  // Safe dish succeeded
  assert.equal(r1.toolCalls[2].isError, false);
  assert.equal(r1.cart.items[0].dish_id, safeDish.id);

  // Ordered SSE events
  const types = events.map((e) => e.type);
  assert.equal(types[0], "conversation");
  assert.equal(types[types.length - 1], "done");
  assert.ok(types.indexOf("tool_call") < types.indexOf("tool_result"));
  assert.ok(types.indexOf("tool_result") < types.indexOf("text"));
  assert.equal(r1.text, `Added ${safeDish.name}.`);

  // Turn 2: model receives current cart WITH dish_id + recent tool results + persisted constraints
  let seenSystem = "";
  let t2Idx = 0;
  const turn2Model = new MockLanguageModelV4({
    doStream: async (opts: any) => {
      const sys = opts.prompt.find((m: any) => m.role === "system");
      seenSystem = typeof sys?.content === "string" ? sys.content : JSON.stringify(sys?.content ?? "");
      t2Idx++;
      if (t2Idx === 1) return toolStep("c4", "preview_order", {});
      return textStep("Ready to confirm.");
    },
  });
  const r2 = await agent.runGenieTurn({
    user: u,
    conversationId: r1.conversationId,
    message: "preview my order please",
    model: turn2Model,
  });
  assert.ok(seenSystem.includes(safeDish.id), "cart dish_id missing from follow-up context");
  assert.ok(seenSystem.includes("search_restaurants"), "recent tool results missing from follow-up context");
  assert.ok(seenSystem.includes('"max_total":300'), "max_total missing from follow-up context");
  assert.equal(r2.toolCalls[0].args.max_total, 300);
  assert.deepEqual(r2.toolCalls[0].args.exclude_allergens, ["peanut"]);
  assert.ok(r2.preview?.confirmation_id);
});

test("maxSteps caps runaway tool loops", async () => {
  const tok = await s.createUser({ diet: "veg", allergens: [], city: "Bengaluru" });
  const u = await s.authenticate(tok);
  let i = 0;
  const loopy = new MockLanguageModelV4({
    doStream: async () => toolStep(`loop-${++i}`, "view_cart", {}),
  });
  const res = await agent.runGenieTurn({ user: u, message: "loop", model: loopy, maxSteps: 2 });
  assert.equal(res.toolCalls.length, 2);
});

test("conversation/chat routes enforce auth, CSRF, cross-user isolation, and rate limit", async () => {
  const { base, close } = start();
  try {
    assert.equal((await fetch(`${base}/api/conversations`)).status, 401);
    assert.equal((await fetch(`${base}/api/chat`, { method: "POST" })).status, 401);

    const signup = async (email: string) => {
      const r = await fetch(`${base}/api/auth/signup`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password: "password123", diet: "veg", city: "Bengaluru" }),
      });
      const b = (await r.json()) as any;
      return { cookie: cookiePair(r), csrf: b.csrf_token as string };
    };
    const A = await signup("chat-a@example.com");
    const B = await signup("chat-b@example.com");

    // CSRF required
    assert.equal((await fetch(`${base}/api/conversations`, { method: "POST", headers: { cookie: A.cookie } })).status, 403);
    assert.equal((await fetch(`${base}/api/chat`, { method: "POST", headers: { "content-type": "application/json", cookie: A.cookie }, body: JSON.stringify({ message: "hi" }) })).status, 403);

    const convRes = await fetch(`${base}/api/conversations`, {
      method: "POST", headers: { "content-type": "application/json", cookie: A.cookie, "x-csrf-token": A.csrf }, body: "{}",
    });
    assert.equal(convRes.status, 201);
    const convId = ((await convRes.json()) as any).conversation.id;

    // Cross-user isolation
    assert.equal((await fetch(`${base}/api/conversations/${convId}`, { headers: { cookie: B.cookie } })).status, 404);
    assert.equal(((await (await fetch(`${base}/api/conversations`, { headers: { cookie: B.cookie } })).json()) as any).conversations.length, 0);

    // Rate limit (CHAT_RATE_LIMIT=2) + SSE error event when GEMINI_MODEL unset
    delete process.env.GEMINI_MODEL;
    const chat = () => fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: A.cookie, "x-csrf-token": A.csrf },
      body: JSON.stringify({ conversation_id: convId, message: "hello" }),
    });
    const r1 = await chat();
    assert.equal(r1.status, 200);
    assert.match(r1.headers.get("content-type") ?? "", /text\/event-stream/);
    assert.match(await r1.text(), /GEMINI_MODEL/);
    assert.equal((await chat()).status, 200);
    assert.equal((await chat()).status, 429);
  } finally {
    close();
  }
});
