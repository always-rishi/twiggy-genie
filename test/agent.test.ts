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

test("LLM_PROVIDER selects groq/gemini and validates required env vars", async () => {
  const tok = await s.createUser({ diet: "veg", allergens: [], city: "Bengaluru" });
  const u = await s.authenticate(tok);
  const orig = {
    LLM_PROVIDER: process.env.LLM_PROVIDER,
    GEMINI_MODEL: process.env.GEMINI_MODEL,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GROQ_MODEL: process.env.GROQ_MODEL,
    GROQ_API_KEY: process.env.GROQ_API_KEY,
  };
  try {
    process.env.LLM_PROVIDER = "gemini";
    delete process.env.GEMINI_MODEL;
    await assert.rejects(() => agent.runGenieTurn({ user: u, message: "hi" }), /GEMINI_MODEL/);

    process.env.LLM_PROVIDER = "groq";
    delete process.env.GROQ_MODEL;
    delete process.env.GROQ_API_KEY;
    await assert.rejects(() => agent.runGenieTurn({ user: u, message: "hi" }), /GROQ_MODEL/);

    process.env.GROQ_MODEL = "llama-3.3-70b-versatile";
    await assert.rejects(() => agent.runGenieTurn({ user: u, message: "hi" }), /GROQ_API_KEY/);

    process.env.GROQ_API_KEY = "gsk-test-fake";
    assert.ok(agent.getDefaultModel());

    process.env.LLM_PROVIDER = "unknown";
    assert.throws(() => agent.getDefaultModel(), /Unsupported LLM_PROVIDER/);
  } finally {
    for (const [k, v] of Object.entries(orig)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("model errors (403, 429) return clean messages without leaking secrets and leave no empty assistant bubble", async () => {
  const origKey = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = "gsk-super-secret-value";
  try {
    const f403 = agent.formatModelError({ statusCode: 403, message: "free tier not available gsk-super-secret-value" });
    assert.equal(f403.status, 502);
    assert.match(f403.message, /rejected the request/i);
    assert.ok(!f403.message.includes("gsk-super-secret-value"));

    const f429 = agent.formatModelError({ statusCode: 429, message: "rate limit exceeded gsk-super-secret-value" });
    assert.equal(f429.status, 429);
    assert.match(f429.message, /rate limit/i);
    assert.ok(!f429.message.includes("gsk-super-secret-value"));

    const { base, close } = start();
    try {
      const tok = await s.createUser({ diet: "veg", allergens: [], city: "Bengaluru" });
      const u = await s.authenticate(tok);
      const errModel = new MockLanguageModelV4({
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [{ type: "error" as const, error: Object.assign(new Error("free tier not available"), { statusCode: 403 }) }],
          }),
        }),
      });
      const conv = await agent.createConversation(u.id);
      await assert.rejects(
        () => agent.runGenieTurn({ user: u, conversationId: conv.id, message: "hi", model: errModel }),
        /rejected the request/i
      );
      const loaded = await agent.getConversation(u.id, conv.id);
      // Only the user message is saved; no empty assistant bubble!
      assert.equal(loaded.messages.length, 1);
      assert.equal(loaded.messages[0].role, "user");

      const rateModel = new MockLanguageModelV4({
        doStream: async () => { throw Object.assign(new Error("Too many requests"), { statusCode: 429 }); },
      });
      await assert.rejects(
        () => agent.runGenieTurn({ user: u, conversationId: conv.id, message: "again", model: rateModel }),
        /rate limit/i
      );
    } finally {
      close();
    }
  } finally {
    if (origKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = origKey;
  }
});

test("compactToolResult trims search and menu results for low-TPM providers", () => {
  const bigSearch = {
    restaurants: Array.from({ length: 10 }, (_, i) => ({
      restaurant_id: `R${i}`, name: `Rest ${i}`, cuisine: "South Indian", rating: 4.5,
      dishes: Array.from({ length: 4 }, (_, j) => ({
        dish_id: `D${i}_${j}`, name: `Dish ${j}`, price: 150, spice_level: 2, veg_type: "veg", allergens: [], rating: 4.2, eta_minutes: 25,
      })),
    })),
  };
  const cSearch = agent.compactToolResult("search_restaurants", bigSearch);
  assert.equal(cSearch.restaurants.length, 5);
  assert.equal(cSearch.truncated, true);
  assert.equal(cSearch.restaurants[0].dishes.length, 3);
  assert.equal("rating" in cSearch.restaurants[0].dishes[0], false);

  const bigMenu = {
    restaurant_id: "R001", name: "Test", open: true, hidden_for_safety: 2,
    dishes: Array.from({ length: 25 }, (_, i) => ({ dish_id: `D${i}`, name: `D${i}`, price: 100, spice_level: 1, veg_type: "veg", allergens: [], rating: 4 })),
  };
  const cMenu = agent.compactToolResult("get_menu", bigMenu);
  assert.equal(cMenu.dishes.length, 15);
  assert.equal(cMenu.truncated_from, 25);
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

test("isClearYes accepts standalone affirmatives and rejects qualified or negative replies", () => {
  for (const ok of ["yes", "Yes!", "yep", "yeah", "confirm", "go ahead", "place it", "place the order", "yes please", "ok confirm"]) {
    assert.equal(agent.isClearYes(ok), true, ok);
  }
  for (const no of ["yes but change it", "yes, add garlic bread", "yes?", "maybe yes", "no", "wait", "actually under 300"]) {
    assert.equal(agent.isClearYes(no), false, no);
  }
});

test("newer spending limit replaces old cap and 'I am allergic to X' is detected", () => {
  const c1 = agent.extractConstraints("I am allergic to peanuts, under ₹500");
  assert.equal(c1.max_total, 500);
  assert.deepEqual(c1.exclude_allergens, ["peanut"]);

  const c2 = agent.extractConstraints("actually under ₹300, I'm allergic to milk and cashews", c1);
  assert.equal(c2.max_total, 300);
  assert.deepEqual(c2.exclude_allergens?.sort(), ["dairy", "peanut", "tree_nut"]);

  const c3 = agent.extractConstraints("okay budget ₹600", c2);
  assert.equal(c3.max_total, 600);
  assert.deepEqual(c3.exclude_allergens?.sort(), ["dairy", "peanut", "tree_nut"]);

  const c4 = agent.extractConstraints("I have a shellfish allergy");
  assert.deepEqual(c4.exclude_allergens, ["shellfish"]);
});

test("underspecified requests withhold search tools so model asks one clarifying question", async () => {
  assert.equal(agent.isUnderspecifiedRequest("something nice", {}, { items: [] }, false), true);
  assert.equal(agent.isUnderspecifiedRequest("I'm hungry, suggest something good", {}, { items: [] }, false), true);
  assert.equal(agent.isUnderspecifiedRequest("something spicy", {}, { items: [] }, false), false);
  assert.equal(agent.isUnderspecifiedRequest("biryani", {}, { items: [] }, false), false);
  assert.equal(agent.isUnderspecifiedRequest("something under ₹300", { max_total: 300 }, { items: [] }, false), false);
  assert.equal(agent.isUnderspecifiedRequest("dinner", {}, { items: [] }, false), false);
  assert.equal(agent.isUnderspecifiedRequest("no peanuts", { exclude_allergens: ["peanut"] }, { items: [] }, false), false);
  assert.equal(agent.isUnderspecifiedRequest("something nice", {}, { items: [] }, true), false);

  const tok = await s.createUser({ diet: "veg", allergens: [], city: "Bengaluru" });
  const u = await s.authenticate(tok);
  let seenTools: number = -1;
  let seenSystem = "";
  const askModel = new MockLanguageModelV4({
    doStream: async (opts: any) => {
      seenTools = (opts.tools ?? []).length;
      const sys = opts.prompt.find((m: any) => m.role === "system");
      seenSystem = typeof sys?.content === "string" ? sys.content : JSON.stringify(sys?.content ?? "");
      return textStep("What cuisine, taste, or budget would you like?");
    },
  });
  const res = await agent.runGenieTurn({ user: u, message: "something nice", model: askModel });
  assert.equal(seenTools, 0, "search tools must be withheld for vague request");
  assert.equal(res.toolCalls.length, 0);
  assert.match(seenSystem, /ONLY facts found in tool results/i);
  assert.match(seenSystem, /Do NOT use markdown tables/i);
  assert.match(res.text, /\?/);
});

test("clear yes places order, 'yes but change it' and stale yes do not, and >2000 requires double ack", async () => {
  const open = "r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00'";
  const [dish] = await q(`select d.id, d.price from dishes d join restaurants r on r.id=d.restaurant_id where ${open} and d.veg_type='veg' and d.price<=400 limit 1`);
  const [expDish] = await q(`select d.id, d.price from dishes d join restaurants r on r.id=d.restaurant_id where ${open} and d.veg_type='veg' order by d.price desc limit 1`);

  const tok = await s.createUser({ diet: "veg", allergens: [], city: "Bengaluru" });
  const u = await s.authenticate(tok);

  // 1. Preview <= 2000, then "yes but change it" clears pending_preview and routes to model (no order placed!)
  await s.addToCart(u, dish.id, 1, "set");
  const conv = await agent.createConversation(u.id);
  await agent.previewForConversation(u, conv.id);
  const notYesModel = new MockLanguageModelV4({ doStream: async () => textStep("Sure, what would you like to change?") });
  const rQualified = await agent.runGenieTurn({ user: u, conversationId: conv.id, message: "yes but change it", model: notYesModel });
  assert.equal(rQualified.order, null);
  assert.equal((await agent.getConversation(u.id, conv.id)).conversation.pending_preview, null);

  // 2. Stale "yes": preview, then unrelated turn clears pending_preview, then "yes" does NOT place order
  await agent.previewForConversation(u, conv.id);
  const chatModel = new MockLanguageModelV4({ doStream: async () => textStep("It is spicy level 2.") });
  await agent.runGenieTurn({ user: u, conversationId: conv.id, message: "how spicy is it?", model: chatModel });
  assert.equal((await agent.getConversation(u.id, conv.id)).conversation.pending_preview, null);
  const staleYesModel = new MockLanguageModelV4({ doStream: async () => textStep("Please preview first.") });
  const rStale = await agent.runGenieTurn({ user: u, conversationId: conv.id, message: "yes", model: staleYesModel });
  assert.equal(rStale.order, null);

  // 3. Fresh preview + clear "yes" places order via server-side place_order
  await agent.previewForConversation(u, conv.id);
  const rPlaced = await agent.runGenieTurn({ user: u, conversationId: conv.id, message: "yes!", model: staleYesModel });
  assert.equal(rPlaced.order?.status, "PLACED");
  assert.equal(rPlaced.toolCalls[0].name, "place_order");

  // 4. High-value (> ₹2,000) requires TWO explicit confirmations via typed "yes"
  await s.addToCart(u, expDish.id, 9, "set");
  const hvPrev = await agent.previewForConversation(u, conv.id);
  assert.equal(hvPrev.needs_high_value_ack, true);
  const ack1 = await agent.runGenieTurn({ user: u, conversationId: conv.id, message: "yes" });
  assert.equal(ack1.order, null);
  assert.equal(ack1.needsSecondAck, true);
  const ack2 = await agent.runGenieTurn({ user: u, conversationId: conv.id, message: "confirm" });
  assert.equal(ack2.order?.status, "PLACED");
  assert.equal(ack2.toolCalls[0].args.acknowledged_total, hvPrev.total);
});

test("REST /api/chat/preview and /api/chat/confirm enforce CSRF, cart-edit invalidation, double-ack, and isolation", async () => {
  const { base, close } = start();
  try {
    const signup = async (email: string) => {
      const r = await fetch(`${base}/api/auth/signup`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password: "password123", diet: "veg", city: "Bengaluru" }),
      });
      const b = (await r.json()) as any;
      return { cookie: cookiePair(r), csrf: b.csrf_token as string };
    };
    const A = await signup("conf-a@example.com");
    const B = await signup("conf-b@example.com");
    const hdrA = { "content-type": "application/json", cookie: A.cookie, "x-csrf-token": A.csrf };
    const hdrB = { "content-type": "application/json", cookie: B.cookie, "x-csrf-token": B.csrf };

    const open = "r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00'";
    const [expDish] = await q(`select d.id from dishes d join restaurants r on r.id=d.restaurant_id where ${open} and d.veg_type='veg' order by d.price desc limit 1`);
    const convId = ((await (await fetch(`${base}/api/conversations`, { method: "POST", headers: hdrA, body: "{}" })).json()) as any).conversation.id;

    // Add > ₹2,000 item and preview
    await fetch(`${base}/api/cart/items`, { method: "POST", headers: hdrA, body: JSON.stringify({ dish_id: expDish.id, quantity: 9, mode: "set" }) });
    const pRes = await fetch(`${base}/api/chat/preview`, { method: "POST", headers: hdrA, body: JSON.stringify({ conversation_id: convId }) });
    assert.equal(pRes.status, 200);
    const pv = ((await pRes.json()) as any).pending_preview;

    // Isolation: B cannot preview or confirm A's conversation
    assert.equal((await fetch(`${base}/api/chat/preview`, { method: "POST", headers: hdrB, body: JSON.stringify({ conversation_id: convId }) })).status, 404);
    assert.equal((await fetch(`${base}/api/chat/confirm`, { method: "POST", headers: hdrB, body: JSON.stringify({ conversation_id: convId, confirmation_id: pv.confirmation_id }) })).status, 404);

    // Cart edit invalidates pending_preview
    await fetch(`${base}/api/cart/items`, { method: "POST", headers: hdrA, body: JSON.stringify({ dish_id: expDish.id, quantity: 8, mode: "set" }) });
    assert.equal((await fetch(`${base}/api/chat/confirm`, { method: "POST", headers: hdrA, body: JSON.stringify({ conversation_id: convId, confirmation_id: pv.confirmation_id }) })).status, 400);

    // Fresh preview -> confirm 1 (needs 2nd ack) -> wrong ack rejected -> confirm 2 places order
    const pv2 = ((await (await fetch(`${base}/api/chat/preview`, { method: "POST", headers: hdrA, body: JSON.stringify({ conversation_id: convId }) })).json()) as any).pending_preview;
    const c1 = (await (await fetch(`${base}/api/chat/confirm`, { method: "POST", headers: hdrA, body: JSON.stringify({ conversation_id: convId, confirmation_id: pv2.confirmation_id }) })).json()) as any;
    assert.equal(c1.needsSecondAck, true);
    assert.equal(c1.order, null);
    assert.equal((await fetch(`${base}/api/chat/confirm`, { method: "POST", headers: hdrA, body: JSON.stringify({ conversation_id: convId, confirmation_id: pv2.confirmation_id, acknowledged_total: 1 }) })).status, 400);
    const c2 = (await (await fetch(`${base}/api/chat/confirm`, { method: "POST", headers: hdrA, body: JSON.stringify({ conversation_id: convId, confirmation_id: pv2.confirmation_id, acknowledged_total: pv2.total }) })).json()) as any;
    assert.equal(c2.order?.status, "PLACED");
  } finally {
    close();
  }
});

test("null optional tool arguments are accepted by schema and stripped before MCP call", async () => {
  const tok = await s.createUser({ diet: "veg", allergens: [], city: "Bengaluru" });
  const u = await s.authenticate(tok);
  const schema = agent.allowNullsInSchema({
    type: "object",
    properties: { query: { type: "string" }, veg_only: { type: "boolean" }, req: { type: "string" } },
    required: ["req"],
  });
  assert.deepEqual(schema.properties.query.type, ["string", "null"]);
  assert.deepEqual(schema.properties.veg_only.type, ["boolean", "null"]);
  assert.equal(schema.properties.req.type, "string");
  assert.deepEqual(agent.stripNulls({ query: null, veg_only: true, max_price: null, nested: { a: null, b: 1 } }), { veg_only: true, nested: { b: 1 } });

  let step = 0;
  const nullArgsModel = new MockLanguageModelV4({
    doStream: async () => {
      step++;
      if (step === 1) return toolStep("n1", "search_restaurants", { query: null, cuisine: null, max_price: null, veg_only: true });
      return textStep("Found veg options.");
    },
  });
  const res = await agent.runGenieTurn({ user: u, message: "veg food please", model: nullArgsModel });
  assert.equal(res.toolCalls[0].isError, false);
  assert.equal("query" in res.toolCalls[0].args, false);
  assert.equal("cuisine" in res.toolCalls[0].args, false);
  assert.equal("max_price" in res.toolCalls[0].args, false);
  assert.equal(res.toolCalls[0].args.veg_only, true);
});

test("agent recovers once from invalid tool call and fails cleanly (status 400) if repeated", async () => {
  const tok = await s.createUser({ diet: "veg", allergens: [], city: "Bengaluru" });
  const u = await s.authenticate(tok);

  let attempt = 0;
  const recoverModel = new MockLanguageModelV4({
    doStream: async () => {
      attempt++;
      if (attempt === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [{ type: "error" as const, error: Object.assign(new Error("No such tool: bad_tool"), { name: "AI_NoSuchToolError" }) }],
          }),
        };
      }
      return textStep("Recovered safely.");
    },
  });
  const ok = await agent.runGenieTurn({ user: u, message: "veg lunch", model: recoverModel });
  assert.equal(attempt, 2);
  assert.equal(ok.text, "Recovered safely.");

  const alwaysBad = new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [{ type: "error" as const, error: Object.assign(new Error("Type validation failed: bad input"), { name: "AI_InvalidToolInputError" }) }],
      }),
    }),
  });
  await assert.rejects(
    () => agent.runGenieTurn({ user: u, message: "veg lunch", model: alwaysBad }),
    (e: any) => e.status === 400 && /Invalid tool call/i.test(e.message)
  );
});

test("empty search with query or cuisine retries once without them while keeping constraints", async () => {
  const tok = await s.createUser({ diet: "jain", allergens: ["gluten"], city: "Bengaluru" });
  const u = await s.authenticate(tok);
  let step = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      step++;
      if (step === 1) return toolStep("s1", "search_restaurants", { query: "Jain", cuisine: "Indian", veg_only: true });
      return textStep("Found safe options.");
    },
  });
  const res = await agent.runGenieTurn({ user: u, message: "jain food under ₹400, gluten free", model });
  assert.equal(res.toolCalls.length, 2);
  assert.equal(res.toolCalls[0].args.query, "Jain");
  assert.equal(res.toolCalls[0].result.restaurants.length, 0);
  // Second call dropped query and cuisine, but KEPT exclude_allergens and max_price!
  assert.equal("query" in res.toolCalls[1].args, false);
  assert.equal("cuisine" in res.toolCalls[1].args, false);
  assert.deepEqual(res.toolCalls[1].args.exclude_allergens, ["gluten"]);
  assert.equal(res.toolCalls[1].args.max_price, 400);
  assert.ok(res.toolCalls[1].result.restaurants.length > 0);
});

test("tool descriptions tell models that profile diet and allergies apply automatically", async () => {
  const { createMcpServer } = await import("../src/mcp.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const u = await s.authenticate(await s.createUser({ diet: "veg", allergens: [], city: "Bengaluru" }));
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(u);
  const client = new Client({ name: "desc-check", version: "1" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const tools = (await client.listTools()).tools;
    for (const name of ["search_restaurants", "get_menu"]) {
      const desc = tools.find((t) => t.name === name)?.description ?? "";
      assert.match(desc, /profile apply automatically/i, name);
      assert.match(desc, /do NOT put.*query or cuisine/i, name);
    }
    const previewDesc = tools.find((t) => t.name === "preview_order")?.description ?? "";
    assert.match(previewDesc, /default budget/i);
    assert.match(previewDesc, /explicitly agrees/i);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

test("Genie hits default budget guard on preview_order and only overrides after user agrees", async () => {
  const tok = await s.createUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
  const u = await s.authenticate(tok);
  const open = "r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00'";
  const [dish] = await q(`select d.id, d.price from dishes d join restaurants r on r.id=d.restaurant_id where ${open} and d.veg_type='veg' order by d.price desc limit 1`);
  const qty = Math.ceil(600 / dish.price);
  const total = dish.price * qty;
  assert.ok(total > 500);
  await s.addToCart(u, dish.id, qty, "set");

  // Turn 1: model calls preview_order without max_total -> rejected, no pending preview, no order
  let seenSystem = "";
  let step = 0;
  const askModel = new MockLanguageModelV4({
    doStream: async (opts: any) => {
      const sys = opts.prompt.find((m: any) => m.role === "system");
      seenSystem = typeof sys?.content === "string" ? sys.content : JSON.stringify(sys?.content ?? "");
      step++;
      if (step === 1) return toolStep("b1", "preview_order", {});
      return textStep(`The total is ₹${total}, above your ₹500 default budget. Would you like to proceed?`);
    },
  });
  const t1 = await agent.runGenieTurn({ user: u, message: "preview my order", model: askModel });
  assert.match(seenSystem, /default budget.*do NOT pass a higher max_total/i);
  assert.equal(t1.toolCalls[0].isError, true);
  assert.match(String(t1.toolCalls[0].result), /default budget of ₹500/i);
  assert.equal(t1.preview, null);
  assert.equal((await agent.getConversation(u.id, t1.conversationId)).conversation.pending_preview, null);

  // Turn 2: user explicitly agrees to spend up to total -> max_total injected and preview succeeds
  let t2Step = 0;
  const okModel = new MockLanguageModelV4({
    doStream: async () => {
      t2Step++;
      if (t2Step === 1) return toolStep("b2", "preview_order", {});
      return textStep("Preview ready. Reply yes to confirm.");
    },
  });
  const t2 = await agent.runGenieTurn({ user: u, conversationId: t1.conversationId, message: `yes, up to ₹${total} is fine`, model: okModel });
  assert.equal(t2.toolCalls[0].isError, false);
  assert.equal(t2.toolCalls[0].args.max_total, total);
  assert.equal(t2.preview?.total, total);
  assert.equal(t2.order, null);
});

test("add_to_cart blocks only unstated numbers from mentioned restaurant names and keeps other quantities", async () => {
  const names = (await q<{ name: string }>("select name from restaurants")).map((r) => r.name);
  assert.deepEqual([...agent.blockedNameQuantities(["add kadai paneer from Dosa co 25"], ["add kadai paneer from Dosa co 25"], names)], [25]);
  assert.deepEqual([...agent.blockedNameQuantities(["25 samosas from Dosa Co 25"], ["25 samosas from Dosa Co 25"], names)], []);
  assert.deepEqual([...agent.blockedNameQuantities(["add kadai paneer from Dosa co 25 under ₹25 in 25 mins"], ["add kadai paneer from Dosa co 25 under ₹25 in 25 mins"], names)], [25]);
  assert.deepEqual([...agent.blockedNameQuantities(["for two from Dosa Express 2"], ["for two from Dosa Express 2"], names)], []);

  const [dish] = await q(
    "select d.id from dishes d join restaurants r on r.id=d.restaurant_id where r.name='Dosa Co 25' and d.name='Kadai Paneer' limit 1"
  );
  assert.ok(dish);
  const tok = await s.createUser({ diet: "veg", allergens: [], city: "Bengaluru" });
  const u = await s.authenticate(tok);

  const runWithQty = (conversationId: string, message: string, modelQty: number, mode: "add" | "set" = "add") => {
    let step = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        step++;
        if (step === 1) return toolStep(`q-${step}`, "add_to_cart", { dish_id: dish.id, quantity: modelQty, mode });
        return textStep("Updated cart.");
      },
    });
    return agent.runGenieTurn({ user: u, conversationId, message, model });
  };

  // Dosa Co 25 cases (same conversation: later turn remembers name from history)
  const conv1 = await agent.createConversation(u.id);
  const r1 = await runWithQty(conv1.id, "add kadai paneer from Dosa co 25", 25, "add");
  assert.equal(r1.toolCalls[0].args.quantity, 1);
  assert.equal(r1.cart.items[0].qty, 1);

  // Later turn without repeating restaurant name, model still sends 25 -> forced to 1
  const r1Later = await runWithQty(conv1.id, "add kadai paneer again", 25, "set");
  assert.equal(r1Later.toolCalls[0].args.quantity, 1);
  assert.equal(r1Later.cart.items[0].qty, 1);

  // Explicit digit quantity alongside Dosa Co 25 -> keeps 2; wrong 25 -> forced to 1
  const r2 = await runWithQty(conv1.id, "2 kadai paneer from Dosa Co 25", 2, "set");
  assert.equal(r2.toolCalls[0].args.quantity, 2);
  const r2Bad = await runWithQty(conv1.id, "2 kadai paneer from Dosa Co 25", 25, "set");
  assert.equal(r2Bad.toolCalls[0].args.quantity, 1);

  // Standalone real quantity 25 -> stays 25 even after Dosa Co 25 was in history
  const r3 = await runWithQty(conv1.id, "25 samosas", 25, "set");
  assert.equal(r3.toolCalls[0].args.quantity, 25);
  assert.equal(r3.cart.items[0].qty, 25);

  // Removal (quantity 0) is preserved
  const r4 = await runWithQty(conv1.id, "remove kadai paneer from Dosa Co 25", 0, "set");
  assert.equal(r4.toolCalls[0].args.quantity, 0);
  assert.equal(r4.cart.items.length, 0);

  // Case 1: "for two" then "the first one" keeps 2
  const conv2 = await agent.createConversation(u.id);
  const sayOnly = (conversationId: string, message: string) =>
    agent.runGenieTurn({ user: u, conversationId, message, model: new MockLanguageModelV4({ doStream: async () => textStep("Sure.") }) });
  await sayOnly(conv2.id, "something veg for two");
  const cTwo = await runWithQty(conv2.id, "the first one", 2, "set");
  assert.equal(cTwo.toolCalls[0].args.quantity, 2);
  assert.equal(cTwo.cart.items[0].qty, 2);

  // Case 2: quantity given in an earlier turn keeps 3
  const conv3 = await agent.createConversation(u.id);
  await sayOnly(conv3.id, "I want 3 plates of dinner");
  const cPrev = await runWithQty(conv3.id, "add kadai paneer from Dosa Co 25", 3, "set");
  assert.equal(cPrev.toolCalls[0].args.quantity, 3);
  assert.equal(cPrev.cart.items[0].qty, 3);

  // Case 3: "double it" keeps 2
  const cDouble = await runWithQty(conv3.id, "double it", 2, "set");
  assert.equal(cDouble.toolCalls[0].args.quantity, 2);
  assert.equal(cDouble.cart.items[0].qty, 2);
});

test("turn tells model matched restaurant name is not a quantity, blocks repeated add_to_cart for same dish, and allows removal and other dishes", async () => {
  const [dish1] = await q(
    "select d.id from dishes d join restaurants r on r.id=d.restaurant_id where r.name='Dosa Co 25' and d.name='Kadai Paneer' limit 1"
  );
  const [dish2] = await q(
    "select d.id from dishes d join restaurants r on r.id=d.restaurant_id where r.name='Dosa Co 25' and d.name='Jeera Rice' limit 1"
  );
  assert.ok(dish1 && dish2);
  const tok = await s.createUser({ diet: "veg", allergens: [], city: "Bengaluru" });
  const u = await s.authenticate(tok);
  const conv = await agent.createConversation(u.id);

  // Exact live trace replay: add 1, then set 1, then add 24 -> ends at quantity 1
  let seenSystem = "";
  let step = 0;
  const replayModel = new MockLanguageModelV4({
    doStream: async (opts: any) => {
      const sys = opts.prompt.find((m: any) => m.role === "system");
      seenSystem = typeof sys?.content === "string" ? sys.content : JSON.stringify(sys?.content ?? "");
      step++;
      if (step === 1) return toolStep("r1", "add_to_cart", { dish_id: dish1.id, quantity: 1, mode: "add" });
      if (step === 2) return toolStep("r2", "add_to_cart", { dish_id: dish1.id, quantity: 1, mode: "set" });
      if (step === 3) return toolStep("r3", "add_to_cart", { dish_id: dish1.id, quantity: 24, mode: "add" });
      return textStep("Added 1 Kadai Paneer.");
    },
  });
  const msg = "add kadai paneer from Dosa co 25";
  const r = await agent.runGenieTurn({ user: u, conversationId: conv.id, message: msg, model: replayModel });

  // System prompt identifies restaurant name; stored user message is untouched
  assert.match(seenSystem, /'Dosa Co 25' is a restaurant name; its number is not a quantity\./);
  const loaded = await agent.getConversation(u.id, conv.id);
  assert.equal(loaded.messages[0].content, msg);

  // First add succeeds; second (set 1) and third (add 24) return duplicate error; cart ends at 1
  assert.equal(r.toolCalls.length, 3);
  assert.equal(r.toolCalls[0].isError, false);
  assert.equal(r.toolCalls[1].isError, true);
  assert.match(String(r.toolCalls[1].result), /already in the cart/i);
  assert.equal(r.toolCalls[2].isError, true);
  assert.match(String(r.toolCalls[2].result), /already in the cart/i);
  assert.equal(r.cart.items.length, 1);
  assert.equal(r.cart.items[0].qty, 1);

  // Same turn: another dish and removal (quantity 0) still work after adding dish1
  let s2 = 0;
  const multiModel = new MockLanguageModelV4({
    doStream: async () => {
      s2++;
      if (s2 === 1) return toolStep("m1", "add_to_cart", { dish_id: dish1.id, quantity: 1, mode: "set" });
      if (s2 === 2) return toolStep("m2", "add_to_cart", { dish_id: dish2.id, quantity: 1, mode: "add" });
      if (s2 === 3) return toolStep("m3", "add_to_cart", { dish_id: dish1.id, quantity: 0, mode: "set" });
      return textStep("Updated.");
    },
  });
  const r2 = await agent.runGenieTurn({ user: u, conversationId: conv.id, message: "swap for jeera rice", model: multiModel });
  assert.equal(r2.toolCalls[0].isError, false);
  assert.equal(r2.toolCalls[1].isError, false);
  assert.equal(r2.toolCalls[2].isError, false);
  assert.deepEqual(r2.cart.items.map((i: any) => ({ dish_id: i.dish_id, qty: i.qty })), [{ dish_id: dish2.id, qty: 1 }]);
});

test("messages preserve insertion order across multiple turns under a fixed clock", async () => {
  const { migrate } = await import("../src/db.js");
  await migrate(); // idempotent re-run of migration 4

  const tok = await s.createUser({ diet: "veg", allergens: [], city: "Bengaluru" });
  const u = await s.authenticate(tok);
  const conv = await agent.createConversation(u.id);

  const turns = [
    ["first user", "first reply"],
    ["second user", "second reply"],
    ["third user", "third reply"],
    ["fourth user", "fourth reply"],
  ];
  for (const [userMsg, replyMsg] of turns) {
    const model = new MockLanguageModelV4({ doStream: async () => textStep(replyMsg) });
    await agent.runGenieTurn({ user: u, conversationId: conv.id, message: userMsg, model });
  }

  const loaded = await agent.getConversation(u.id, conv.id);
  const expected = turns.flatMap(([userMsg, replyMsg]) => [
    { role: "user", content: userMsg },
    { role: "assistant", content: replyMsg },
  ]);
  assert.deepEqual(
    loaded.messages.map((m: any) => ({ role: m.role, content: m.content })),
    expected
  );
  // Confirm all messages really had identical created_at under FIXED_NOW
  assert.equal(new Set(loaded.messages.map((m: any) => m.created_at)).size, 1);
});

test("server auto-previews when model asks to confirm with a non-empty cart, handles rejections, and bypasses model for 'preview it'/'show preview'", async () => {
  const open = "r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00'";
  const [dish] = await q(`select d.id, d.price from dishes d join restaurants r on r.id=d.restaurant_id where ${open} and d.veg_type='veg' and d.price<=350 limit 1`);
  assert.ok(dish);

  // Unit checks for helpers
  assert.equal(agent.isPreviewRequest("preview it"), true);
  assert.equal(agent.isPreviewRequest("Show preview!"), true);
  assert.equal(agent.isPreviewRequest("preview my order"), false);
  assert.equal(agent.asksToConfirmOrder("Your cart now contains 1 x Idli Sambar (Regular) – ₹272. Would you like to confirm the order?"), true);
  assert.equal(agent.asksToConfirmOrder("Would you like to add anything else or confirm the order?"), true);
  assert.equal(agent.asksToConfirmOrder("Shall I place the order?"), true);
  assert.equal(agent.asksToConfirmOrder("Reply yes to confirm."), true);
  assert.equal(agent.asksToConfirmOrder("Reply “yes” to confirm the order."), true);
  assert.equal(agent.asksToConfirmOrder("Reply **yes** to confirm."), true);
  assert.equal(agent.asksToConfirmOrder("Please confirm if you’d like to place this order. (Reply “yes” to confirm.)"), true);
  assert.equal(agent.asksToConfirmOrder("I can't confirm the order because it is closed."), false);
  assert.equal(agent.asksToConfirmOrder("Order placed (#abc12345)."), false);
  assert.equal(agent.asksToConfirmOrder("The total is ₹600, above your ₹500 default budget. Would you like to proceed?"), false);
  assert.equal(agent.asksToConfirmOrder("Added Kadai Paneer. Would you like to proceed to preview the order?"), false);

  // 1. Model adds dish and asks to confirm WITHOUT calling preview_order -> server previews via MCP, never places
  const tok = await s.createUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
  const u = await s.authenticate(tok);
  let step = 0;
  const skipPreviewModel = new MockLanguageModelV4({
    doStream: async () => {
      step++;
      if (step === 1) return toolStep("ap1", "add_to_cart", { dish_id: dish.id, quantity: 1, mode: "set" });
      return textStep("Added to cart. Would you like to confirm the order?");
    },
  });
  const ev1: agent.AgentEvent[] = [];
  const r1 = await agent.runGenieTurn({ user: u, message: "add one dish", model: skipPreviewModel, onEvent: (e) => ev1.push(e) });
  assert.equal(r1.order, null);
  assert.ok(r1.preview?.confirmation_id);
  assert.ok(r1.toolCalls.some((c) => c.name === "preview_order" && !c.isError));
  assert.ok(!r1.toolCalls.some((c) => c.name === "place_order"));
  assert.ok(ev1.some((e) => e.type === "preview" && e.preview?.confirmation_id === r1.preview.confirmation_id));
  const conv1 = (await agent.getConversation(u.id, r1.conversationId)).conversation;
  assert.equal(conv1.pending_preview?.confirmation_id, r1.preview.confirmation_id);

  // Later "yes" places the order
  const rYes = await agent.runGenieTurn({ user: u, conversationId: r1.conversationId, message: "yes" });
  assert.equal(rYes.order?.status, "PLACED");

  // 2. Direct "preview it" and "show preview" with non-empty cart do NOT call the model at all
  await s.addToCart(u, dish.id, 1, "set");
  const throwingModel = new MockLanguageModelV4({
    doStream: async () => { throw new Error("model should not be called"); },
  });
  for (const phrase of ["preview it", "show preview"]) {
    const rp = await agent.runGenieTurn({ user: u, conversationId: r1.conversationId, message: phrase, model: throwingModel });
    assert.equal(rp.order, null);
    assert.ok(rp.preview?.confirmation_id, phrase);
    assert.equal(rp.toolCalls.length, 1);
    assert.equal(rp.toolCalls[0].name, "preview_order");
    assert.deepEqual(rp.usage, { inputTokens: 0, outputTokens: 0 });
  }

  // 3. Auto-preview rejection (budget) shows rejection reason instead of asking to confirm
  const bTok = await s.createUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: dish.price - 1 });
  const bu = await s.authenticate(bTok);
  await s.addToCart(bu, dish.id, 1, "set");
  const askConfirmBudget = new MockLanguageModelV4({
    doStream: async () => textStep("Would you like to confirm the order?"),
  });
  const evB: agent.AgentEvent[] = [];
  const rb = await agent.runGenieTurn({ user: bu, message: "let's order it", model: askConfirmBudget, onEvent: (e) => evB.push(e) });
  assert.equal(rb.order, null);
  assert.equal(rb.preview, null);
  assert.match(rb.text, /Cannot confirm order:.*default budget/i);
  assert.doesNotMatch(rb.text, /would you like to confirm/i);
  assert.ok(evB.some((e) => e.type === "error" && /default budget/i.test(e.message)));
  assert.equal((await agent.getConversation(bu.id, rb.conversationId)).conversation.pending_preview, null);

  // Direct "preview it" when rejected by budget also returns the rejection reason without calling the model
  const rbDirect = await agent.runGenieTurn({ user: bu, conversationId: rb.conversationId, message: "preview it", model: throwingModel });
  assert.equal(rbDirect.preview, null);
  assert.match(rbDirect.text, /Cannot confirm order:.*default budget/i);

  // 4. Auto-preview rejection when restaurant closes shows closed reason instead of asking to confirm
  const cTok = await s.createUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
  const cu = await s.authenticate(cTok);
  await s.addToCart(cu, dish.id, 1, "set");
  process.env.FIXED_NOW = "2026-12-25T05:00:00+05:30"; // 05:00 IST — 10:00-23:00 restaurants closed
  try {
    const rc = await agent.runGenieTurn({ user: cu, message: "ready", model: askConfirmBudget });
    assert.equal(rc.order, null);
    assert.equal(rc.preview, null);
    assert.match(rc.text, /Cannot confirm order:.*closed/i);
    assert.doesNotMatch(rc.text, /would you like to confirm/i);
  } finally {
    process.env.FIXED_NOW = "2026-12-25T13:00:00+05:30";
  }

  // 5. Auto-preview rejection when allergen blocks cart item shows allergen reason
  const [peanutDish] = await q(`select d.id from dishes d join restaurants r on r.id=d.restaurant_id where ${open} and d.veg_type='veg' and 'peanut'=any(d.allergens) and d.price<=500 limit 1`);
  assert.ok(peanutDish);
  const aTok = await s.createUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
  const au = await s.authenticate(aTok);
  await s.addToCart(au, peanutDish.id, 1, "set");
  await s.updateProfile(au, { allergens: ["peanut"] });
  const ra = await agent.runGenieTurn({ user: au, message: "done", model: askConfirmBudget });
  assert.equal(ra.order, null);
  assert.equal(ra.preview, null);
  assert.match(ra.text, /Cannot confirm order:.*peanut/i);
  assert.doesNotMatch(ra.text, /would you like to confirm/i);

  // 6. Model called preview_order, then modified cart, then asked to confirm -> auto-preview runs again for new cart
  let s6 = 0;
  const modAfterPrevModel = new MockLanguageModelV4({
    doStream: async () => {
      s6++;
      if (s6 === 1) return toolStep("m1", "preview_order", {});
      if (s6 === 2) return toolStep("m2", "add_to_cart", { dish_id: dish.id, quantity: 2, mode: "set" });
      return textStep("Updated to 2. Would you like to confirm the order?");
    },
  });
  await s.addToCart(u, dish.id, 1, "set");
  const r6 = await agent.runGenieTurn({ user: u, message: "make it two", model: modAfterPrevModel });
  assert.equal(r6.toolCalls.filter((c) => c.name === "preview_order").length, 2);
  assert.equal(r6.preview?.total, dish.price * 2);
  assert.equal(r6.order, null);

  // 7. "preview it" with an empty cart still falls through to the model
  const emptyTok = await s.createUser({ diet: "veg", allergens: [], city: "Bengaluru" });
  const eu = await s.authenticate(emptyTok);
  let called = false;
  const emptyModel = new MockLanguageModelV4({
    doStream: async () => { called = true; return textStep("Your cart is empty."); },
  });
  const rEmpty = await agent.runGenieTurn({ user: eu, message: "preview it", model: emptyModel });
  assert.equal(called, true);
  assert.equal(rEmpty.preview, null);
});
