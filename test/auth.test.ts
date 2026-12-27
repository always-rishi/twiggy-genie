import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

process.env.NODE_ENV = "test";
delete process.env.DATABASE_URL;
process.env.FIXED_NOW = "2026-12-25T13:00:00+05:30";
process.env.LOGIN_RATE_LIMIT = "2";
process.env.LOGIN_WINDOW_MS = "60000";
process.env.SIGNUP_RATE_LIMIT = "10";
process.env.SIGNUP_WINDOW_MS = "60000";
process.env.TRUST_PROXY = "2";

const { app } = await import("../src/server.js");
const { q, migrate, init } = await import("../src/db.js");
const s = await import("../src/service.js");

const sha = (v: string) => createHash("sha256").update(v).digest("hex");

function startServer() {
  const http = app.listen(0);
  const base = `http://localhost:${(http.address() as any).port}`;
  return { base, close: () => http.close() };
}
const cookiePair = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0];
const json = (body: object, extra: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...extra },
  body: JSON.stringify(body),
});

test("migration is repeatable and upgrades a legacy token_hash user", async () => {
  const legacyToken = randomBytes(32).toString("hex");
  const legacyId = randomUUID();
  const [c] = await q("select avg(lat) lat, avg(lng) lng from restaurants where city='Bengaluru'");
  // Simulate a Phase 1 user row that only exists with users.token_hash and no mcp_tokens entry
  await q("insert into users(id,token_hash,diet,allergens,city,budget,lat,lng) values($1,$2,'veg',$3,'Bengaluru',500,$4,$5)",
    [legacyId, sha(legacyToken), ["peanut"], c.lat, c.lng]);
  await q("delete from schema_migrations where version=1");
  await migrate();
  await init(); // idempotent re-run
  const authed = await s.authenticate(legacyToken);
  assert.equal(authed.id, legacyId);
  const [tok] = await q("select token_hash from mcp_tokens where user_id=$1", [legacyId]);
  assert.equal(tok.token_hash, sha(legacyToken));
});

test("signup, login, logout, password hashing, cookie flags, session expiry, and CSRF", async () => {
  const { base, close } = startServer();
  const t0 = Date.parse("2026-12-25T13:00:00+05:30");
  process.env.FIXED_NOW = new Date(t0).toISOString();
  try {
    // Non-JSON rejected with 415
    const nonJson = await fetch(`${base}/api/auth/signup`, { method: "POST", headers: { "content-type": "text/plain" }, body: "hi" });
    assert.equal(nonJson.status, 415);
    const nonJsonLogin = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "text/plain" }, body: "hi" });
    assert.equal(nonJsonLogin.status, 415);

    // Password > 72 bytes (multi-byte UTF-8: 37 * 2 bytes = 74 bytes, though length is 37)
    const longPw = await fetch(`${base}/api/auth/signup`, json({ email: "long@example.com", password: "é".repeat(37), diet: "veg", city: "Bengaluru" }));
    assert.equal(longPw.status, 400);
    const longLogin = await fetch(`${base}/api/auth/login`, json({ email: "long@example.com", password: "a".repeat(73) }));
    assert.equal(longLogin.status, 400);

    // Unknown city and bad coordinates rejected by zod / service
    assert.equal((await fetch(`${base}/api/auth/signup`, json({ email: "badcity@example.com", password: "password123", diet: "veg", city: "Atlantis" }))).status, 400);
    assert.equal((await fetch(`${base}/api/auth/signup`, json({ email: "badlat@example.com", password: "password123", diet: "veg", city: "Bengaluru", lat: 91, lng: 77 }))).status, 400);
    assert.equal((await fetch(`${base}/api/auth/signup`, json({ email: "halflat@example.com", password: "password123", diet: "veg", city: "Bengaluru", lat: 12.9 }))).status, 400);

    // Unknown allergen rejected on signup
    assert.equal((await fetch(`${base}/api/auth/signup`, json({ email: "badall@example.com", password: "password123", diet: "veg", allergens: ["mango"], city: "Bengaluru" }))).status, 400);

    // Valid signup with default Secure cookie ON
    delete process.env.COOKIE_SECURE;
    const su = await fetch(`${base}/api/auth/signup`, json({
      email: "Alice@Example.com", password: "password123", diet: "veg", allergens: ["Peanuts", "Tree Nuts"], city: "Bengaluru",
    }, { "x-forwarded-for": "198.51.100.1, 10.0.0.1" }));
    assert.equal(su.status, 201);
    const setCookie = su.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    assert.match(setCookie, /Secure/i);
    const suBody = (await su.json()) as any;
    assert.deepEqual(suBody.user.allergens.sort(), ["peanut", "tree_nut"]);
    assert.equal(suBody.user.email, "alice@example.com");
    assert.equal("password_hash" in suBody.user, false);
    assert.equal("token_hash" in suBody.user, false);
    const [dbUser] = await q("select password_hash from users where id=$1", [suBody.user.id]);
    assert.match(dbUser.password_hash, /^\$2[aby]\$/);
    assert.notEqual(dbUser.password_hash, "password123");

    // Local dev COOKIE_SECURE=false turns off Secure
    process.env.COOKIE_SECURE = "false";
    const dup = await fetch(`${base}/api/auth/signup`, json({ email: "alice@example.com", password: "password123", diet: "veg", city: "Bengaluru" }));
    assert.equal(dup.status, 409);

    const cookie = `twiggy_session=${setCookie.split(";")[0].split("=")[1]}`;
    const me = await fetch(`${base}/api/auth/me`, { headers: { cookie } });
    assert.equal(me.status, 200);
    const csrf = ((await me.json()) as any).csrf_token;

    // CSRF rejected without or with wrong token
    assert.equal((await fetch(`${base}/api/profile`, { method: "PATCH", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ address: "MG Road" }) })).status, 403);
    assert.equal((await fetch(`${base}/api/tokens`, { method: "POST", headers: { "content-type": "application/json", cookie, "x-csrf-token": "wrong" }, body: JSON.stringify({ label: "x" }) })).status, 403);
    assert.equal((await fetch(`${base}/api/auth/logout`, { method: "POST", headers: { cookie } })).status, 403);

    // Logout clears session
    const lo = await fetch(`${base}/api/auth/logout`, { method: "POST", headers: { cookie, "x-csrf-token": csrf } });
    assert.equal(lo.status, 200);
    assert.doesNotMatch(lo.headers.get("set-cookie") ?? "", /; Secure/i);
    assert.equal((await fetch(`${base}/api/auth/me`, { headers: { cookie } })).status, 401);

    // Login rate-limited by email + IP (limit=2)
    const loginAttempt = (email: string, pw: string, xff: string) =>
      fetch(`${base}/api/auth/login`, json({ email, password: pw }, { "x-forwarded-for": xff }));
    assert.equal((await loginAttempt("alice@example.com", "wrongpass", "198.51.100.2, 10.0.0.1")).status, 401);
    assert.equal((await loginAttempt("noone@example.com", "wrongpass", "198.51.100.2, 10.0.0.1")).status, 401);
    assert.equal((await loginAttempt("alice@example.com", "wrongpass", "198.51.100.2, 10.0.0.1")).status, 401);
    const blocked = await loginAttempt("alice@example.com", "wrongpass", "198.51.100.2, 10.0.0.1");
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) >= 1);

    // Different email from the same IP is NOT blocked
    const okLogin = await loginAttempt("bob-check@example.com", "wrongpass", "198.51.100.2, 10.0.0.1");
    assert.equal(okLogin.status, 401);

    // Expired session returns 401
    const good = await loginAttempt("alice@example.com", "password123", "198.51.100.3, 10.0.0.1");
    assert.equal(good.status, 200);
    const goodCookie = cookiePair(good);
    assert.equal((await fetch(`${base}/api/auth/me`, { headers: { cookie: goodCookie } })).status, 200);
    process.env.FIXED_NOW = new Date(t0 + s.SESSION_TTL_MS + 1000).toISOString();
    assert.equal((await fetch(`${base}/api/auth/me`, { headers: { cookie: goodCookie } })).status, 401);
  } finally {
    process.env.FIXED_NOW = new Date(t0).toISOString();
    close();
  }
});

test("allergen normalization works on /api/eval/token and blocks peanut dishes", async () => {
  const { base, close } = startServer();
  try {
    const res = await fetch(`${base}/api/eval/token`, json({ diet: "veg", allergens: ["Peanuts", "Tree Nuts", "  EGGS  "], city: "Bengaluru" }));
    assert.equal(res.status, 200);
    const { token } = (await res.json()) as any;
    const u = await s.authenticate(token);
    assert.deepEqual(u.allergens.sort(), ["egg", "peanut", "tree_nut"]);
    const [peanutDish] = await q("select d.* from dishes d join restaurants r on r.id=d.restaurant_id where r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00' and d.veg_type='veg' and 'peanut'=any(d.allergens) limit 1");
    await assert.rejects(() => s.addToCart(u, peanutDish.id, 1, "add"), /peanut/i);
  } finally {
    close();
  }
});

test("profile edits invalidate previews, flag cart_issues without deleting, and fresh lock prevents stale profile", async () => {
  const { base, close } = startServer();
  try {
    const su = await fetch(`${base}/api/auth/signup`, json({ email: "prof@example.com", password: "password123", diet: "nonveg", city: "Bengaluru", budget: 1000 }));
    const cookie = cookiePair(su);
    const { csrf_token: csrf, user } = (await su.json()) as any;
    const u = await q("select * from users where id=$1", [user.id]).then((r) => r[0]);

    const [peanutDish] = await q("select d.* from dishes d join restaurants r on r.id=d.restaurant_id where r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00' and 'peanut'=any(d.allergens) and d.price<=500 limit 1");
    await s.addToCart(u, peanutDish.id, 1, "set");
    const prev = await s.preview(u);

    // Budget-only change invalidates pending preview
    const bPatch = await fetch(`${base}/api/profile`, {
      method: "PATCH", headers: { "content-type": "application/json", cookie, "x-csrf-token": csrf },
      body: JSON.stringify({ budget: 800 }),
    });
    assert.equal(bPatch.status, 200);
    assert.equal(((await bPatch.json()) as any).previews_invalidated, 1);
    await assert.rejects(() => s.place(u, prev.confirmation_id), /Invalid, expired/i);
    const prevAfterBudget = await s.preview(u);

    // Adding peanut allergen invalidates preview & flags cart item without deleting it
    const aPatch = await fetch(`${base}/api/profile`, {
      method: "PATCH", headers: { "content-type": "application/json", cookie, "x-csrf-token": csrf },
      body: JSON.stringify({ allergens: ["Peanuts"] }),
    });
    assert.equal(aPatch.status, 200);
    const aBody = (await aPatch.json()) as any;
    assert.equal(aBody.previews_invalidated, 1);
    assert.equal(aBody.cart_issues.length, 1);
    assert.equal(aBody.cart_issues[0].dish_id, peanutDish.id);
    assert.equal((await s.cart(u)).items.length, 1); // not deleted!

    // Passing stale user object (old allergens: []) still gets blocked by locked fresh DB row
    await assert.rejects(() => s.addToCart(u, peanutDish.id, 1, "add"), /peanut/i);
    await assert.rejects(() => s.preview(u), /peanut/i);
    await assert.rejects(() => s.place(u, prevAfterBudget.confirmation_id), /peanut/i);

    // Address change invalidates pending preview
    const [safeDish] = await q("select d.* from dishes d join restaurants r on r.id=d.restaurant_id where r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00' and not ('peanut'=any(d.allergens)) and d.price<=500 limit 1");
    await s.addToCart(u, peanutDish.id, 0, "set");
    await s.addToCart(u, safeDish.id, 1, "set");
    const p2 = await s.preview(u);
    const addrPatch = await fetch(`${base}/api/profile`, {
      method: "PATCH", headers: { "content-type": "application/json", cookie, "x-csrf-token": csrf },
      body: JSON.stringify({ address: "Indiranagar 100ft Rd", lat: 12.9716, lng: 77.6412 }),
    });
    assert.equal(addrPatch.status, 200);
    assert.equal(((await addrPatch.json()) as any).previews_invalidated, 1);
    await assert.rejects(() => s.place(u, p2.confirmation_id), /Invalid, expired/i);

    // City change resets coords to new city center when lat/lng omitted
    const cityPatch = await fetch(`${base}/api/profile`, {
      method: "PATCH", headers: { "content-type": "application/json", cookie, "x-csrf-token": csrf },
      body: JSON.stringify({ city: "Mumbai" }),
    });
    assert.equal(cityPatch.status, 200);
    const cityBody = (await cityPatch.json()) as any;
    const [mCenter] = await q("select avg(lat) lat, avg(lng) lng from restaurants where city='Mumbai'");
    assert.ok(Math.abs(cityBody.profile.lat - mCenter.lat) < 1e-6);
    assert.ok(Math.abs(cityBody.profile.lng - mCenter.lng) < 1e-6);
    assert.equal(cityBody.cart_issues.length, 1);
  } finally {
    close();
  }
});

test("MCP tokens lifecycle and cross-user isolation for profile, tokens, cart, and orders", async () => {
  const { base, close } = startServer();
  try {
    const mk = async (email: string) => {
      const r = await fetch(`${base}/api/auth/signup`, json({ email, password: "password123", diet: "veg", city: "Bengaluru" }));
      const body = (await r.json()) as any;
      return { cookie: cookiePair(r), csrf: body.csrf_token, user: body.user };
    };
    const A = await mk("iso-a@example.com");
    const B = await mk("iso-b@example.com");

    // Create MCP token for A and B
    const tokARes = await fetch(`${base}/api/tokens`, { method: "POST", headers: { "content-type": "application/json", cookie: A.cookie, "x-csrf-token": A.csrf }, body: JSON.stringify({ label: "desktop" }) });
    assert.equal(tokARes.status, 201);
    const tokA = (await tokARes.json()) as any;
    const tokB = (await (await fetch(`${base}/api/tokens`, { method: "POST", headers: { "content-type": "application/json", cookie: B.cookie, "x-csrf-token": B.csrf }, body: JSON.stringify({ label: "b-tok" }) })).json()) as any;

    // DB stores only hash
    const [rowA] = await q("select token_hash from mcp_tokens where id=$1", [tokA.id]);
    assert.equal(rowA.token_hash, sha(tokA.token));
    assert.notEqual(rowA.token_hash, tokA.token);

    // Token listing never leaks hash or plaintext and only shows own tokens
    const listA = (await (await fetch(`${base}/api/tokens`, { headers: { cookie: A.cookie } })).json()) as any;
    assert.equal(listA.tokens.length, 1);
    assert.equal(listA.tokens[0].id, tokA.id);
    assert.equal("token_hash" in listA.tokens[0], false);
    assert.equal("token" in listA.tokens[0], false);

    // A cannot revoke B's token
    assert.equal((await fetch(`${base}/api/tokens/${tokB.id}`, { method: "DELETE", headers: { cookie: A.cookie, "x-csrf-token": A.csrf } })).status, 404);

    // Profile isolation
    const profA = (await (await fetch(`${base}/api/profile`, { headers: { cookie: A.cookie } })).json()) as any;
    assert.equal(profA.id, A.user.id);
    await fetch(`${base}/api/profile`, { method: "PATCH", headers: { "content-type": "application/json", cookie: A.cookie, "x-csrf-token": A.csrf }, body: JSON.stringify({ address: "A only" }) });
    const profB = (await (await fetch(`${base}/api/profile`, { headers: { cookie: B.cookie } })).json()) as any;
    assert.equal(profB.address, "");

    // Use real MCP with A's and B's tokens for cart & order isolation
    const clientA = new Client({ name: "a", version: "1" });
    await clientA.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tokA.token}` } } }));
    const clientB = new Client({ name: "b", version: "1" });
    await clientB.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tokB.token}` } } }));
    const [dish] = await q("select d.id from dishes d join restaurants r on r.id=d.restaurant_id where r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00' and d.veg_type='veg' and d.price<=500 limit 1");
    await clientA.callTool({ name: "add_to_cart", arguments: { dish_id: dish.id } });
    assert.equal(((await clientB.callTool({ name: "view_cart", arguments: {} })) as any).structuredContent.items.length, 0);
    const pA = ((await clientA.callTool({ name: "preview_order", arguments: {} })) as any).structuredContent;
    const oA = ((await clientA.callTool({ name: "place_order", arguments: { confirmation_id: pA.confirmation_id } })) as any).structuredContent;
    assert.equal(((await clientB.callTool({ name: "track_order", arguments: { order_id: oA.order_id } })) as any).isError, true);
    assert.equal(((await clientB.callTool({ name: "cancel_order", arguments: { order_id: oA.order_id } })) as any).isError, true);
    await clientA.close();
    await clientB.close();

    // Revoking A's token immediately blocks /mcp with 401
    assert.equal((await fetch(`${base}/api/tokens/${tokA.id}`, { method: "DELETE", headers: { cookie: A.cookie, "x-csrf-token": A.csrf } })).status, 200);
    const denied = await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${tokA.token}`, "content-type": "application/json" }, body: "{}" });
    assert.equal(denied.status, 401);
  } finally {
    close();
  }
});

test("signup route is rate limited", async () => {
  const { base, close } = startServer();
  try {
    const ip = "198.51.100.99, 10.0.0.1";
    let last = 0;
    for (let i = 0; i < 11; i++) {
      const r = await fetch(`${base}/api/auth/signup`, json({ email: `rl-${i}@example.com`, password: "password123", diet: "veg", city: "Bengaluru" }, { "x-forwarded-for": ip }));
      last = r.status;
    }
    assert.equal(last, 429);
  } finally {
    close();
  }
});

test("city matching is case-insensitive and stores dataset spelling", async () => {
  const { base, close } = startServer();
  try {
    const evRes = await fetch(`${base}/api/eval/token`, json({ diet: "veg", allergens: [], city: "  bengaluru  " }));
    assert.equal(evRes.status, 200);
    const { token } = (await evRes.json()) as any;
    const evUser = await s.authenticate(token);
    assert.equal(evUser.city, "Bengaluru");

    const su = await fetch(`${base}/api/auth/signup`, json({ email: "city-case@example.com", password: "password123", diet: "veg", city: "MUMBAI" }));
    assert.equal(su.status, 201);
    const suBody = (await su.json()) as any;
    assert.equal(suBody.user.city, "Mumbai");

    const patch = await fetch(`${base}/api/profile`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: cookiePair(su), "x-csrf-token": suBody.csrf_token },
      body: JSON.stringify({ city: "pUnE" }),
    });
    assert.equal(patch.status, 200);
    assert.equal(((await patch.json()) as any).profile.city, "Pune");

    const bad = await fetch(`${base}/api/eval/token`, json({ diet: "veg", allergens: [], city: "atlantis" }));
    assert.equal(bad.status, 400);
  } finally {
    close();
  }
});
