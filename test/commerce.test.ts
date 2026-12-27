import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

process.env.NODE_ENV = "test";
delete process.env.DATABASE_URL;
process.env.FIXED_NOW = "2026-12-25T13:00:00+05:30";
process.env.SIM_STEP_SEC = "60";
process.env.COOKIE_SECURE = "false";

const { app } = await import("../src/server.js");
const { q, init } = await import("../src/db.js");
const s = await import("../src/service.js");

function start() {
  const http = app.listen(0);
  return { base: `http://localhost:${(http.address() as any).port}`, close: () => http.close() };
}
const cookiePair = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0];
async function signupUser(base: string, email: string, diet = "nonveg", allergens: string[] = [], city = "Bengaluru") {
  const r = await fetch(`${base}/api/auth/signup`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "password123", diet, allergens, city }),
  });
  assert.equal(r.status, 201);
  const body = (await r.json()) as any;
  return { cookie: cookiePair(r), csrf: body.csrf_token as string, user: body.user };
}

test("allergen synonyms, broad nut/nuts mapping, and strict rejection everywhere (including /api/eval/token)", async () => {
  assert.deepEqual(s.normalizeAllergens(["groundnut", "milk", "wheat", "cashew", "prawn"]).sort(), ["dairy", "gluten", "peanut", "shellfish", "tree_nut"]);
  assert.deepEqual(s.normalizeAllergens(["nut"]).sort(), ["peanut", "tree_nut"]);
  assert.deepEqual(s.normalizeAllergens(["NUTS"]).sort(), ["peanut", "tree_nut"]);
  assert.throws(() => s.normalizeAllergens(["mango"]), /Unknown allergen/i);

  const { base, close } = start();
  try {
    // /api/eval/token rejects unknown allergen and normalizes synonyms
    const badEval = await fetch(`${base}/api/eval/token`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ diet: "veg", allergens: ["mango"], city: "Bengaluru" }),
    });
    assert.equal(badEval.status, 400);

    const nutEval = await fetch(`${base}/api/eval/token`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ diet: "nonveg", allergens: ["nuts"], city: "Bengaluru" }),
    });
    assert.equal(nutEval.status, 200);
    const nutUser = await s.authenticate(((await nutEval.json()) as any).token);
    assert.deepEqual(nutUser.allergens.sort(), ["peanut", "tree_nut"]);

    const open = "r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00'";
    const [peanutOnly] = await q(`select d.id from dishes d join restaurants r on r.id=d.restaurant_id where ${open} and 'peanut'=any(d.allergens) and not ('tree_nut'=any(d.allergens)) limit 1`);
    const [treeNutOnly] = await q(`select d.id from dishes d join restaurants r on r.id=d.restaurant_id where ${open} and 'tree_nut'=any(d.allergens) and not ('peanut'=any(d.allergens)) limit 1`);
    assert.ok(peanutOnly && treeNutOnly);
    await assert.rejects(() => s.addToCart(nutUser, peanutOnly.id, 1, "add"), /peanut/i);
    await assert.rejects(() => s.addToCart(nutUser, treeNutOnly.id, 1, "add"), /tree_nut/i);

    // Unknown allergen rejected on REST search, menu, add_to_cart, preview
    const A = await signupUser(base, "strict-all@example.com");
    const hdr = { "content-type": "application/json", cookie: A.cookie, "x-csrf-token": A.csrf };
    assert.equal((await fetch(`${base}/api/restaurants?exclude_allergens=mango`, { headers: { cookie: A.cookie } })).status, 400);
    const [rest] = await q(`select id from restaurants r where ${open} limit 1`);
    assert.equal((await fetch(`${base}/api/restaurants/${rest.id}/menu?exclude_allergens=mango`, { headers: { cookie: A.cookie } })).status, 400);
    assert.equal((await fetch(`${base}/api/cart/items`, { method: "POST", headers: hdr, body: JSON.stringify({ dish_id: peanutOnly.id, exclude_allergens: ["mango"] }) })).status, 400);
    assert.equal((await fetch(`${base}/api/orders/preview`, { method: "POST", headers: hdr, body: JSON.stringify({ exclude_allergens: ["mango"] }) })).status, 400);

    // Migration 2 is idempotent and created cart_exclusions + previews.exclude_allergens
    await init();
    const cols = await q("select column_name from information_schema.columns where table_name='previews' and column_name='exclude_allergens'");
    assert.equal(cols.length, 1);
  } finally {
    close();
  }
});

test("cart remembers and accumulates exclude_allergens across calls, re-checks at place, and clears when emptied", async () => {
  const { base, close } = start();
  try {
    const open = "r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00'";
    // Find a single open restaurant with a clean dish (no peanut/gluten/tree_nut), a peanut dish, and a no-peanut gluten dish
    const [rest] = await q(`
      select r.id from restaurants r
      where ${open}
        and exists (select 1 from dishes d where d.restaurant_id=r.id and array_length(d.allergens, 1) is null and d.price<=500)
        and exists (select 1 from dishes d where d.restaurant_id=r.id and 'peanut'=any(d.allergens))
        and exists (select 1 from dishes d where d.restaurant_id=r.id and not ('peanut'=any(d.allergens)) and 'gluten'=any(d.allergens) and d.price<=500)
      limit 1`);
    assert.ok(rest);
    const [clean] = await q("select id from dishes where restaurant_id=$1 and array_length(allergens, 1) is null and price<=500 limit 1", [rest.id]);
    const [peanutDish] = await q("select id from dishes where restaurant_id=$1 and 'peanut'=any(allergens) limit 1", [rest.id]);
    const [glutenDish] = await q("select id from dishes where restaurant_id=$1 and not ('peanut'=any(allergens)) and 'gluten'=any(allergens) and price<=500 limit 1", [rest.id]);

    const { token } = (await (await fetch(`${base}/api/eval/token`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ diet: "nonveg", allergens: [], city: "Bengaluru" }),
    })).json()) as any;
    const u = await s.authenticate(token);

    // 1. Add clean dish with groundnut (=peanut) exclusion
    await s.addToCart(u, clean.id, 1, "add", ["groundnut"]);
    // 2. Later add WITHOUT repeating exclude_allergens still blocks peanut dish!
    await assert.rejects(() => s.addToCart(u, peanutDish.id, 1, "add"), /peanut/i);
    // 3. Adding gluten dish WITHOUT wheat exclusion succeeds, then adding clean dish with exclude_allergens=["wheat"]
    //    rejects because existing cart item has gluten.
    await s.addToCart(u, glutenDish.id, 1, "add");
    await assert.rejects(() => s.addToCart(u, clean.id, 1, "add", ["wheat"]), /gluten/i);
    await assert.rejects(() => s.preview(u, undefined, ["wheat"]), /gluten/i);
    // Remove gluten dish, add cashew (=tree_nut) exclusion on clean dish -> accumulates peanut + tree_nut
    await s.addToCart(u, glutenDish.id, 0, "set");
    await s.addToCart(u, clean.id, 1, "set", ["cashew"]);

    // 4. preview_order WITHOUT repeating exclusions inherits peanut + tree_nut and stores them on preview
    const p = await s.preview(u);
    assert.deepEqual(p.exclude_allergens.sort(), ["peanut", "tree_nut"]);
    const [pvRow] = await q("select exclude_allergens from previews where id=$1", [p.confirmation_id]);
    assert.deepEqual(pvRow.exclude_allergens.sort(), ["peanut", "tree_nut"]);

    // 5. Simulate dish gaining excluded allergen between preview and place -> place MUST reject!
    const [orig] = await q("select allergens from dishes where id=$1", [clean.id]);
    await q("update dishes set allergens=array_append(allergens, 'peanut') where id=$1", [clean.id]);
    try {
      await assert.rejects(() => s.place(u, p.confirmation_id), /peanut/i);
    } finally {
      await q("update dishes set allergens=$1 where id=$2", [orig.allergens, clean.id]);
    }

    // 6. Place succeeds once dish is clean, and clears cart_exclusions
    assert.equal((await s.place(u, p.confirmation_id)).status, "PLACED");
    assert.equal((await q("select * from cart_exclusions where user_id=$1", [u.id])).length, 0);
    // New order can now add peanut dish without restriction
    await s.addToCart(u, peanutDish.id, 1, "set");
    await s.addToCart(u, peanutDish.id, 0, "set");

    // 7. Emptying cart via mode='set', qty=0 clears cart_exclusions
    await s.addToCart(u, clean.id, 1, "set", ["peanut"]);
    assert.equal((await q("select * from cart_exclusions where user_id=$1", [u.id])).length, 1);
    await s.addToCart(u, clean.id, 0, "set");
    assert.equal((await q("select * from cart_exclusions where user_id=$1", [u.id])).length, 0);
  } finally {
    close();
  }
});

test("REST commerce routes, auth/CSRF, validation, high-value ack, lifecycle, and cross-user isolation", async () => {
  const { base, close } = start();
  const t0 = Date.parse("2026-12-25T13:00:00+05:30");
  process.env.FIXED_NOW = new Date(t0).toISOString();
  try {
    // Unauthenticated returns 401 on all commerce routes
    assert.equal((await fetch(`${base}/api/restaurants`)).status, 401);
    assert.equal((await fetch(`${base}/api/restaurants/R001/menu`)).status, 401);
    assert.equal((await fetch(`${base}/api/cart`)).status, 401);
    assert.equal((await fetch(`${base}/api/cart/items`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${base}/api/orders/preview`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${base}/api/orders`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${base}/api/orders/fake`)).status, 401);
    assert.equal((await fetch(`${base}/api/orders/fake/cancel`, { method: "POST" })).status, 401);

    const A = await signupUser(base, "comm-a@example.com", "veg");
    const B = await signupUser(base, "comm-b@example.com", "nonveg");
    const hdrA = { "content-type": "application/json", cookie: A.cookie, "x-csrf-token": A.csrf };
    const hdrB = { "content-type": "application/json", cookie: B.cookie, "x-csrf-token": B.csrf };

    // CSRF required on state changes
    assert.equal((await fetch(`${base}/api/cart/items`, { method: "POST", headers: { "content-type": "application/json", cookie: A.cookie }, body: JSON.stringify({ dish_id: "D0001" }) })).status, 403);
    assert.equal((await fetch(`${base}/api/orders/preview`, { method: "POST", headers: { cookie: A.cookie } })).status, 403);
    assert.equal((await fetch(`${base}/api/orders`, { method: "POST", headers: { "content-type": "application/json", cookie: A.cookie }, body: JSON.stringify({ confirmation_id: "x" }) })).status, 403);
    assert.equal((await fetch(`${base}/api/orders/fake/cancel`, { method: "POST", headers: { cookie: A.cookie } })).status, 403);

    // Search filters + comma-separated & repeated exclude_allergens
    const sRes = await fetch(`${base}/api/restaurants?veg_only=true&max_price=400&min_rating=3&max_eta_minutes=60&exclude_allergens=groundnut,milk&exclude_allergens=wheat`, { headers: { cookie: A.cookie } });
    assert.equal(sRes.status, 200);
    const sBody = (await sRes.json()) as any;
    assert.ok(sBody.restaurants.length > 0);
    for (const r of sBody.restaurants) {
      for (const d of r.dishes) {
        assert.equal(d.veg_type, "veg");
        assert.ok(d.price <= 400);
        assert.ok(!d.allergens.some((a: string) => ["peanut", "dairy", "gluten"].includes(a)));
      }
    }
    // Zod validation errors
    assert.equal((await fetch(`${base}/api/restaurants?veg_only=maybe`, { headers: { cookie: A.cookie } })).status, 400);
    assert.equal((await fetch(`${base}/api/cart/items`, { method: "POST", headers: hdrA, body: JSON.stringify({ dish_id: "D0001", quantity: 99 }) })).status, 400);

    // get_menu with exclude_allergens hides extra dishes
    const open = "r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00'";
    const [rest] = await q(`select r.id from restaurants r where ${open} and exists (select 1 from dishes d where d.restaurant_id=r.id and d.veg_type='veg' and 'dairy'=any(d.allergens)) limit 1`);
    const mBase = (await (await fetch(`${base}/api/restaurants/${rest.id}/menu`, { headers: { cookie: A.cookie } })).json()) as any;
    const mMilk = (await (await fetch(`${base}/api/restaurants/${rest.id}/menu?exclude_allergens=milk`, { headers: { cookie: A.cookie } })).json()) as any;
    assert.ok(mMilk.hidden_for_safety > mBase.hidden_for_safety);
    assert.ok(!mMilk.dishes.some((d: any) => d.allergens.includes("dairy")));

    // Closed restaurant rejected
    const [closedDish] = await q("select d.id from dishes d join restaurants r on r.id=d.restaurant_id where r.city='Bengaluru' and not r.is_open and d.veg_type='veg' limit 1");
    assert.equal((await fetch(`${base}/api/cart/items`, { method: "POST", headers: hdrA, body: JSON.stringify({ dish_id: closedDish.id }) })).status, 400);

    // High-value order flow (> ₹2000 requires acknowledged_total)
    const [expDish] = await q(`select d.id, d.price from dishes d join restaurants r on r.id=d.restaurant_id where ${open} and d.veg_type='veg' order by d.price desc limit 1`);
    assert.equal((await fetch(`${base}/api/cart/items`, { method: "POST", headers: hdrA, body: JSON.stringify({ dish_id: expDish.id, quantity: 9, mode: "set" }) })).status, 200);
    const prevRes = await fetch(`${base}/api/orders/preview`, { method: "POST", headers: hdrA, body: JSON.stringify({}) });
    assert.equal(prevRes.status, 200);
    const prev = (await prevRes.json()) as any;
    assert.equal(prev.needs_high_value_ack, true);

    // Wrong confirmation_id fails; missing acknowledged_total fails; valid succeeds
    assert.equal((await fetch(`${base}/api/orders`, { method: "POST", headers: hdrA, body: JSON.stringify({ confirmation_id: "fake" }) })).status, 400);
    assert.equal((await fetch(`${base}/api/orders`, { method: "POST", headers: hdrA, body: JSON.stringify({ confirmation_id: prev.confirmation_id }) })).status, 400);

    // Isolation: B cannot view A's cart or consume A's confirmation_id
    const cartB = (await (await fetch(`${base}/api/cart`, { headers: { cookie: B.cookie } })).json()) as any;
    assert.equal(cartB.items.length, 0);
    assert.equal((await fetch(`${base}/api/orders`, { method: "POST", headers: hdrB, body: JSON.stringify({ confirmation_id: prev.confirmation_id, acknowledged_total: prev.total }) })).status, 400);

    const placeRes = await fetch(`${base}/api/orders`, { method: "POST", headers: hdrA, body: JSON.stringify({ confirmation_id: prev.confirmation_id, acknowledged_total: prev.total }) });
    assert.equal(placeRes.status, 201);
    const order = (await placeRes.json()) as any;
    assert.equal(order.status, "PLACED");
    // Single-use replay fails
    assert.equal((await fetch(`${base}/api/orders`, { method: "POST", headers: hdrA, body: JSON.stringify({ confirmation_id: prev.confirmation_id, acknowledged_total: prev.total }) })).status, 400);

    // Isolation: B cannot track or cancel A's order
    assert.equal((await fetch(`${base}/api/orders/${order.order_id}`, { headers: { cookie: B.cookie } })).status, 400);
    assert.equal((await fetch(`${base}/api/orders/${order.order_id}/cancel`, { method: "POST", headers: hdrB })).status, 400);

    // Track & cancel in PLACED
    assert.equal(((await (await fetch(`${base}/api/orders/${order.order_id}`, { headers: { cookie: A.cookie } })).json()) as any).status, "PLACED");
    const cRes = await fetch(`${base}/api/orders/${order.order_id}/cancel`, { method: "POST", headers: hdrA });
    assert.equal(cRes.status, 200);
    assert.equal(((await cRes.json()) as any).status, "CANCELLED");
  } finally {
    process.env.FIXED_NOW = new Date(t0).toISOString();
    close();
  }
});

test("MCP exposes exclude_allergens with guidance on search, get_menu, add_to_cart, and preview_order", async () => {
  const { base, close } = start();
  const { token } = (await (await fetch(`${base}/api/eval/token`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ diet: "nonveg", allergens: [], city: "Bengaluru" }),
  })).json()) as any;
  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  try {
    const tools = (await client.listTools()).tools;
    for (const name of ["search_restaurants", "get_menu", "add_to_cart", "preview_order"]) {
      const tool = tools.find((t) => t.name === name)!;
      assert.ok(tool, name);
      const prop = (tool.inputSchema as any).properties?.exclude_allergens;
      assert.ok(prop, `${name}.exclude_allergens missing`);
      assert.match(prop.description ?? "", /user mentions in this request/i);
    }

    const open = "r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00'";
    const [rest] = await q(`select r.id from restaurants r where ${open} and exists (select 1 from dishes d where d.restaurant_id=r.id and 'peanut'=any(d.allergens)) limit 1`);
    const m = ((await client.callTool({ name: "get_menu", arguments: { restaurant_id: rest.id, exclude_allergens: ["groundnut"] } })) as any).structuredContent;
    assert.ok(!m.dishes.some((d: any) => d.allergens.includes("peanut")));
    assert.ok(m.hidden_for_safety > 0);
    assert.equal(((await client.callTool({ name: "get_menu", arguments: { restaurant_id: rest.id, exclude_allergens: ["mango"] } })) as any).isError, true);
  } finally {
    await client.close();
    close();
  }
});

test("GET /api/orders/:id/events enforces auth, 404 scoping, stream cap (3/user), status updates, terminal close, and disconnect cleanup", async () => {
  const prevPoll = process.env.ORDER_EVENTS_POLL_MS;
  const prevHb = process.env.ORDER_EVENTS_HEARTBEAT_MS;
  const prevNow = process.env.FIXED_NOW;
  const t0 = Date.parse("2026-12-25T13:00:00+05:30");
  process.env.FIXED_NOW = new Date(t0).toISOString();
  process.env.ORDER_EVENTS_POLL_MS = "30";
  process.env.ORDER_EVENTS_HEARTBEAT_MS = "100";

  const { base, close } = start();
  const readSseEvents = async (res: Response, stopWhen?: (ev: any) => boolean) => {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const events: any[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const parts = buf.split("\n\n");
      buf = parts.pop() ?? "";
      for (const chunk of parts) {
        const line = chunk.split("\n").find((l) => l.startsWith("data: "));
        if (!line) continue;
        const ev = JSON.parse(line.slice(6));
        events.push(ev);
        if (stopWhen?.(ev)) return events;
      }
    }
    return events;
  };
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const placeOrder = async (hdr: Record<string, string>, dishId: string) => {
    assert.equal((await fetch(`${base}/api/cart/items`, { method: "POST", headers: hdr, body: JSON.stringify({ dish_id: dishId, quantity: 1, mode: "set" }) })).status, 200);
    const pv = (await (await fetch(`${base}/api/orders/preview`, { method: "POST", headers: hdr, body: "{}" })).json()) as any;
    const pr = await fetch(`${base}/api/orders`, { method: "POST", headers: hdr, body: JSON.stringify({ confirmation_id: pv.confirmation_id }) });
    assert.equal(pr.status, 201);
    return (await pr.json()) as any;
  };

  try {
    const A = await signupUser(base, "sse-a@example.com");
    const B = await signupUser(base, "sse-b@example.com");
    const hdrA = { "content-type": "application/json", cookie: A.cookie, "x-csrf-token": A.csrf };
    const open = "r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00'";
    const [dish] = await q(`select d.id from dishes d join restaurants r on r.id=d.restaurant_id where ${open} and d.veg_type='veg' and d.price<=300 limit 1`);
    assert.ok(dish);
    const order = await placeOrder(hdrA, dish.id);

    // 401 unauthenticated, 404 for another user and unknown order
    assert.equal((await fetch(`${base}/api/orders/${order.order_id}/events`)).status, 401);
    assert.equal((await fetch(`${base}/api/orders/${order.order_id}/events`, { headers: { cookie: B.cookie } })).status, 404);
    assert.equal((await fetch(`${base}/api/orders/does-not-exist/events`, { headers: { cookie: A.cookie } })).status, 404);

    // Stream cap: 3 open streams per user allowed, 4th returns 429; aborting frees slot
    const ctrls = [new AbortController(), new AbortController(), new AbortController()];
    const opened = await Promise.all(ctrls.map((c) => fetch(`${base}/api/orders/${order.order_id}/events`, { headers: { cookie: A.cookie }, signal: c.signal })));
    for (const r of opened) {
      assert.equal(r.status, 200);
      assert.match(r.headers.get("content-type") ?? "", /text\/event-stream/);
    }
    assert.equal((await fetch(`${base}/api/orders/${order.order_id}/events`, { headers: { cookie: A.cookie } })).status, 429);
    ctrls[0].abort();
    await wait(60);
    const replacement = new AbortController();
    const r4 = await fetch(`${base}/api/orders/${order.order_id}/events`, { headers: { cookie: A.cookie }, signal: replacement.signal });
    assert.equal(r4.status, 200);
    ctrls[1].abort();
    ctrls[2].abort();
    replacement.abort();
    await wait(60);

    // Progression: PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED and closes
    const progRes = await fetch(`${base}/api/orders/${order.order_id}/events`, { headers: { cookie: A.cookie } });
    assert.equal(progRes.status, 200);
    const progPromise = readSseEvents(progRes);
    for (const step of [1, 2, 3, 4]) {
      await wait(60);
      process.env.FIXED_NOW = new Date(t0 + step * 60_000).toISOString();
    }
    const progEvents = await progPromise;
    assert.deepEqual(progEvents.map((e) => e.status), ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);

    // Terminal DELIVERED order sends single DELIVERED event and closes immediately (does not consume a stream slot)
    const doneRes = await fetch(`${base}/api/orders/${order.order_id}/events`, { headers: { cookie: A.cookie } });
    assert.equal(doneRes.status, 200);
    const doneEvents = await readSseEvents(doneRes);
    assert.deepEqual(doneEvents.map((e) => e.status), ["DELIVERED"]);

    // Mid-stream CANCELLED: emits PLACED then CANCELLED and closes
    process.env.FIXED_NOW = new Date(t0).toISOString();
    const order2 = await placeOrder(hdrA, dish.id);
    const cancelStream = await fetch(`${base}/api/orders/${order2.order_id}/events`, { headers: { cookie: A.cookie } });
    assert.equal(cancelStream.status, 200);
    const cancelPromise = readSseEvents(cancelStream);
    await wait(60);
    assert.equal((await fetch(`${base}/api/orders/${order2.order_id}/cancel`, { method: "POST", headers: hdrA })).status, 200);
    const cancelEvents = await cancelPromise;
    assert.deepEqual(cancelEvents.map((e) => e.status), ["PLACED", "CANCELLED"]);
  } finally {
    if (prevPoll === undefined) delete process.env.ORDER_EVENTS_POLL_MS;
    else process.env.ORDER_EVENTS_POLL_MS = prevPoll;
    if (prevHb === undefined) delete process.env.ORDER_EVENTS_HEARTBEAT_MS;
    else process.env.ORDER_EVENTS_HEARTBEAT_MS = prevHb;
    if (prevNow === undefined) delete process.env.FIXED_NOW;
    else process.env.FIXED_NOW = prevNow;
    close();
  }
});

test("GET /api/orders/usual returns each user's most frequently ordered non-cancelled dish and is scoped by user", async () => {
  const { base, close } = start();
  const placeDish = async (hdr: Record<string, string>, dishId: string, qty = 1) => {
    assert.equal((await fetch(`${base}/api/cart/items`, { method: "POST", headers: hdr, body: JSON.stringify({ dish_id: dishId, quantity: qty, mode: "set" }) })).status, 200);
    const pv = (await (await fetch(`${base}/api/orders/preview`, { method: "POST", headers: hdr, body: "{}" })).json()) as any;
    const pr = await fetch(`${base}/api/orders`, { method: "POST", headers: hdr, body: JSON.stringify({ confirmation_id: pv.confirmation_id }) });
    assert.equal(pr.status, 201);
    return (await pr.json()) as any;
  };
  try {
    // Unauthenticated rejected
    assert.equal((await fetch(`${base}/api/orders/usual`)).status, 401);

    const A = await signupUser(base, "usual-a@example.com");
    const B = await signupUser(base, "usual-b@example.com");
    const hdrA = { "content-type": "application/json", cookie: A.cookie, "x-csrf-token": A.csrf };
    const hdrB = { "content-type": "application/json", cookie: B.cookie, "x-csrf-token": B.csrf };

    // No orders yet -> null
    assert.deepEqual(await (await fetch(`${base}/api/orders/usual`, { headers: { cookie: A.cookie } })).json(), { usual: null });

    const [rest] = await q(
      "select r.id, r.name from restaurants r where r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00' and (select count(*) from dishes d where d.restaurant_id=r.id and d.veg_type='veg' and d.price<=300) >= 2 limit 1"
    );
    assert.ok(rest);
    const dishes = await q<{ id: string; name: string }>(
      "select id, name from dishes where restaurant_id=$1 and veg_type='veg' and price<=300 order by id limit 2",
      [rest.id]
    );
    assert.equal(dishes.length, 2);
    const [d1, d2] = dishes;

    // User A: 1 order of d1 (qty 5), 2 separate orders of d2 (qty 1 each), 1 cancelled order of d1
    await placeDish(hdrA, d1.id, 5);
    const cancelled = await placeDish(hdrA, d1.id, 1);
    assert.equal((await fetch(`${base}/api/orders/${cancelled.order_id}/cancel`, { method: "POST", headers: hdrA })).status, 200);
    await placeDish(hdrA, d2.id, 1);
    await placeDish(hdrA, d2.id, 1);

    const usualA = (await (await fetch(`${base}/api/orders/usual`, { headers: { cookie: A.cookie } })).json()) as any;
    assert.deepEqual(usualA.usual, {
      dish_id: d2.id,
      dish_name: d2.name,
      restaurant_id: rest.id,
      restaurant_name: rest.name,
      order_count: 2,
    });

    // Cross-user isolation: B sees null first, then only B's own order
    assert.deepEqual(await (await fetch(`${base}/api/orders/usual`, { headers: { cookie: B.cookie } })).json(), { usual: null });
    await placeDish(hdrB, d1.id, 1);
    const usualB = (await (await fetch(`${base}/api/orders/usual`, { headers: { cookie: B.cookie } })).json()) as any;
    assert.deepEqual(usualB.usual, {
      dish_id: d1.id,
      dish_name: d1.name,
      restaurant_id: rest.id,
      restaurant_name: rest.name,
      order_count: 1,
    });
    const usualA2 = (await (await fetch(`${base}/api/orders/usual`, { headers: { cookie: A.cookie } })).json()) as any;
    assert.equal(usualA2.usual.dish_id, d2.id);
  } finally {
    close();
  }
});

test("GET /api/orders/latest returns the current user's most recent order with status from track(), or null", async () => {
  const prevNow = process.env.FIXED_NOW;
  const t0 = Date.parse("2026-12-25T13:00:00+05:30");
  process.env.FIXED_NOW = new Date(t0).toISOString();
  const { base, close } = start();
  const placeDish = async (hdr: Record<string, string>, dishId: string) => {
    assert.equal((await fetch(`${base}/api/cart/items`, { method: "POST", headers: hdr, body: JSON.stringify({ dish_id: dishId, quantity: 1, mode: "set" }) })).status, 200);
    const pv = (await (await fetch(`${base}/api/orders/preview`, { method: "POST", headers: hdr, body: "{}" })).json()) as any;
    const pr = await fetch(`${base}/api/orders`, { method: "POST", headers: hdr, body: JSON.stringify({ confirmation_id: pv.confirmation_id }) });
    assert.equal(pr.status, 201);
    return (await pr.json()) as any;
  };
  try {
    assert.equal((await fetch(`${base}/api/orders/latest`)).status, 401);

    const A = await signupUser(base, "latest-a@example.com");
    const B = await signupUser(base, "latest-b@example.com");
    const hdrA = { "content-type": "application/json", cookie: A.cookie, "x-csrf-token": A.csrf };
    const hdrB = { "content-type": "application/json", cookie: B.cookie, "x-csrf-token": B.csrf };

    assert.deepEqual(await (await fetch(`${base}/api/orders/latest`, { headers: { cookie: A.cookie } })).json(), { order: null });

    const [dish] = await q(
      "select d.id from dishes d join restaurants r on r.id=d.restaurant_id where r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00' and d.veg_type='veg' and d.price<=300 limit 1"
    );
    assert.ok(dish);

    await placeDish(hdrA, dish.id);
    process.env.FIXED_NOW = new Date(t0 + 10_000).toISOString();
    const ord2 = await placeDish(hdrA, dish.id);

    // Returns most recent order with current status from track()
    const l1 = (await (await fetch(`${base}/api/orders/latest`, { headers: { cookie: A.cookie } })).json()) as any;
    assert.deepEqual(l1.order, { order_id: ord2.order_id, status: "PLACED", total: ord2.total });

    // Status advances dynamically via track()
    process.env.FIXED_NOW = new Date(t0 + 10_000 + 2 * 60_000).toISOString();
    const l2 = (await (await fetch(`${base}/api/orders/latest`, { headers: { cookie: A.cookie } })).json()) as any;
    assert.equal(l2.order.status, "PREPARING");

    process.env.FIXED_NOW = new Date(t0 + 10_000 + 4 * 60_000).toISOString();
    const l3 = (await (await fetch(`${base}/api/orders/latest`, { headers: { cookie: A.cookie } })).json()) as any;
    assert.equal(l3.order.status, "DELIVERED");

    // Cross-user isolation: B sees null, then only B's own order; A still sees ord2
    assert.deepEqual(await (await fetch(`${base}/api/orders/latest`, { headers: { cookie: B.cookie } })).json(), { order: null });
    process.env.FIXED_NOW = new Date(t0 + 10_000 + 5 * 60_000).toISOString();
    const ordB = await placeDish(hdrB, dish.id);
    const lB = (await (await fetch(`${base}/api/orders/latest`, { headers: { cookie: B.cookie } })).json()) as any;
    assert.equal(lB.order.order_id, ordB.order_id);
    assert.equal(lB.order.status, "PLACED");
    const lA = (await (await fetch(`${base}/api/orders/latest`, { headers: { cookie: A.cookie } })).json()) as any;
    assert.equal(lA.order.order_id, ord2.order_id);
    assert.equal(lA.order.status, "DELIVERED");

    // Cancelled latest order reports CANCELLED
    assert.equal((await fetch(`${base}/api/orders/${ordB.order_id}/cancel`, { method: "POST", headers: hdrB })).status, 200);
    const lBc = (await (await fetch(`${base}/api/orders/latest`, { headers: { cookie: B.cookie } })).json()) as any;
    assert.equal(lBc.order.status, "CANCELLED");
  } finally {
    if (prevNow === undefined) delete process.env.FIXED_NOW;
    else process.env.FIXED_NOW = prevNow;
    close();
  }
});

test("GET /api/orders returns user order history with item names, and POST /api/orders/:id/reorder enforces safety rules atomically", async () => {
  const prevNow = process.env.FIXED_NOW;
  const t0 = Date.parse("2026-12-25T13:00:00+05:30");
  process.env.FIXED_NOW = new Date(t0).toISOString();
  const { base, close } = start();
  try {
    assert.equal((await fetch(`${base}/api/orders`)).status, 401);
    assert.equal((await fetch(`${base}/api/orders/fake/reorder`, { method: "POST" })).status, 401);

    const A = await signupUser(base, "hist-a@example.com", "nonveg");
    const B = await signupUser(base, "hist-b@example.com", "nonveg");
    const hdrA = { "content-type": "application/json", cookie: A.cookie, "x-csrf-token": A.csrf };
    const hdrB = { "content-type": "application/json", cookie: B.cookie, "x-csrf-token": B.csrf };

    assert.deepEqual(await (await fetch(`${base}/api/orders`, { headers: { cookie: A.cookie } })).json(), { orders: [] });

    // Pick one open restaurant with a safe dish and a peanut dish
    const open = "r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00'";
    const [rest] = await q(`
      select r.id, r.name from restaurants r
      where ${open}
        and exists (select 1 from dishes d where d.restaurant_id=r.id and array_length(d.allergens, 1) is null and d.price<=350)
        and exists (select 1 from dishes d where d.restaurant_id=r.id and 'peanut'=any(d.allergens) and d.price<=350)
      limit 1`);
    assert.ok(rest);
    const [safeDish] = await q("select id, name from dishes where restaurant_id=$1 and array_length(allergens, 1) is null and price<=350 limit 1", [rest.id]);
    const [peanutDish] = await q("select id, name from dishes where restaurant_id=$1 and 'peanut'=any(allergens) and price<=350 limit 1", [rest.id]);
    const [otherRestDish] = await q(`select d.id from dishes d join restaurants r on r.id=d.restaurant_id where ${open} and r.id<>$1 and d.price<=350 limit 1`, [rest.id]);
    assert.ok(safeDish && peanutDish && otherRestDish);

    // Order 1: 2-item order (safeDish x2 + peanutDish x1)
    assert.equal((await fetch(`${base}/api/cart/items`, { method: "POST", headers: hdrA, body: JSON.stringify({ dish_id: safeDish.id, quantity: 2, mode: "set" }) })).status, 200);
    assert.equal((await fetch(`${base}/api/cart/items`, { method: "POST", headers: hdrA, body: JSON.stringify({ dish_id: peanutDish.id, quantity: 1, mode: "set" }) })).status, 200);
    const pv1 = (await (await fetch(`${base}/api/orders/preview`, { method: "POST", headers: hdrA, body: "{}" })).json()) as any;
    const o1 = (await (await fetch(`${base}/api/orders`, { method: "POST", headers: hdrA, body: JSON.stringify({ confirmation_id: pv1.confirmation_id }) })).json()) as any;

    // Order 2: single safe dish later
    process.env.FIXED_NOW = new Date(t0 + 60_000).toISOString();
    assert.equal((await fetch(`${base}/api/cart/items`, { method: "POST", headers: hdrA, body: JSON.stringify({ dish_id: safeDish.id, quantity: 1, mode: "set" }) })).status, 200);
    const pv2 = (await (await fetch(`${base}/api/orders/preview`, { method: "POST", headers: hdrA, body: "{}" })).json()) as any;
    const o2 = (await (await fetch(`${base}/api/orders`, { method: "POST", headers: hdrA, body: JSON.stringify({ confirmation_id: pv2.confirmation_id }) })).json()) as any;

    // History returns newest first with restaurant name, item names, quantities, and live statuses from track()
    const listA = (await (await fetch(`${base}/api/orders`, { headers: { cookie: A.cookie } })).json()) as any;
    assert.equal(listA.orders.length, 2);
    assert.equal(listA.orders[0].order_id, o2.order_id);
    assert.equal(listA.orders[0].status, "PLACED");
    assert.equal(listA.orders[0].restaurant_name, rest.name);
    assert.deepEqual(listA.orders[0].items, [{ dish_id: safeDish.id, name: safeDish.name, qty: 1 }]);
    assert.equal(listA.orders[1].order_id, o1.order_id);
    assert.equal(listA.orders[1].status, "ACCEPTED");
    assert.equal(listA.orders[1].items.length, 2);
    assert.ok(listA.orders[1].items.some((i: any) => i.name === safeDish.name && i.qty === 2));
    assert.ok(listA.orders[1].items.some((i: any) => i.name === peanutDish.name && i.qty === 1));

    // CSRF required and cross-user isolation on reorder
    assert.equal((await fetch(`${base}/api/orders/${o1.order_id}/reorder`, { method: "POST", headers: { cookie: A.cookie } })).status, 403);
    assert.deepEqual(await (await fetch(`${base}/api/orders`, { headers: { cookie: B.cookie } })).json(), { orders: [] });
    assert.equal((await fetch(`${base}/api/orders/${o1.order_id}/reorder`, { method: "POST", headers: hdrB })).status, 404);

    // Reorder adds all items into cart and returns store info for "Add more from <store>"
    const reOk = await fetch(`${base}/api/orders/${o1.order_id}/reorder`, { method: "POST", headers: hdrA });
    assert.equal(reOk.status, 200);
    const reCart = (await reOk.json()) as any;
    assert.equal(reCart.restaurant_id, rest.id);
    assert.equal(reCart.restaurant_name, rest.name);
    assert.equal(reCart.items.length, 2);
    assert.equal(reCart.items.find((i: any) => i.dish_id === safeDish.id).qty, 2);
    assert.equal(reCart.items.find((i: any) => i.dish_id === peanutDish.id).qty, 1);

    const getCart = (await (await fetch(`${base}/api/cart`, { headers: { cookie: A.cookie } })).json()) as any;
    assert.equal(getCart.restaurant_id, rest.id);
    assert.equal(getCart.restaurant_name, rest.name);

    // Clear cart, then verify empty cart has null store info and reorder rejects when restaurant is closed
    await fetch(`${base}/api/cart/items`, { method: "POST", headers: hdrA, body: JSON.stringify({ dish_id: safeDish.id, quantity: 0, mode: "set" }) });
    const clearedCart = (await (await fetch(`${base}/api/cart/items`, { method: "POST", headers: hdrA, body: JSON.stringify({ dish_id: peanutDish.id, quantity: 0, mode: "set" }) })).json()) as any;
    assert.equal(clearedCart.restaurant_id, null);
    assert.equal(clearedCart.restaurant_name, null);
    process.env.FIXED_NOW = "2026-12-25T05:00:00+05:30";
    assert.equal((await fetch(`${base}/api/orders/${o1.order_id}/reorder`, { method: "POST", headers: hdrA })).status, 400);
    assert.equal(((await (await fetch(`${base}/api/cart`, { headers: { cookie: A.cookie } })).json()) as any).items.length, 0);

    // Re-open, add item from another restaurant -> reorder rejects without modifying cart
    process.env.FIXED_NOW = new Date(t0 + 60_000).toISOString();
    await fetch(`${base}/api/cart/items`, { method: "POST", headers: hdrA, body: JSON.stringify({ dish_id: otherRestDish.id, quantity: 1, mode: "set" }) });
    assert.equal((await fetch(`${base}/api/orders/${o1.order_id}/reorder`, { method: "POST", headers: hdrA })).status, 400);
    const kept = (await (await fetch(`${base}/api/cart`, { headers: { cookie: A.cookie } })).json()) as any;
    assert.deepEqual(kept.items.map((i: any) => i.dish_id), [otherRestDish.id]);

    // Clear cart, add peanut allergen to profile -> reorder of 2-item order fails atomically (no partial cart)
    await fetch(`${base}/api/cart/items`, { method: "POST", headers: hdrA, body: JSON.stringify({ dish_id: otherRestDish.id, quantity: 0, mode: "set" }) });
    assert.equal((await fetch(`${base}/api/profile`, { method: "PATCH", headers: hdrA, body: JSON.stringify({ allergens: ["peanut"] }) })).status, 200);
    const reBad = await fetch(`${base}/api/orders/${o1.order_id}/reorder`, { method: "POST", headers: hdrA });
    assert.equal(reBad.status, 400);
    assert.match(((await reBad.json()) as any).error, /peanut/i);
    assert.equal(((await (await fetch(`${base}/api/cart`, { headers: { cookie: A.cookie } })).json()) as any).items.length, 0);
  } finally {
    if (prevNow === undefined) delete process.env.FIXED_NOW;
    else process.env.FIXED_NOW = prevNow;
    close();
  }
});
