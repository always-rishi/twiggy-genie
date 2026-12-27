import "./env.js";
import { timingSafeEqual } from "node:crypto";
import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { init, q } from "./db.js";
import { createMcpServer } from "./mcp.js";
import { clearPendingPreview, confirmPreview, createConversation, getConversation, listConversations, previewForConversation, runGenieTurn } from "./agent.js";
import * as s from "./service.js";

const n = z.number(), str = z.string();

export const app = express();
const parseTrustProxy = (v?: string) =>
  v === undefined || v === "" ? 1 : v === "true" ? true : v === "false" ? false : /^\d+$/.test(v) ? Number(v) : v;
app.set("trust proxy", parseTrustProxy(process.env.TRUST_PROXY));
app.use(express.json());

function makeRateLimiter(limit: number, windowMs: number, message: string, keyFn: (req: express.Request) => string = (req) => req.ip ?? "unknown"): express.RequestHandler {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req, res, next) => {
    const nowMs = Date.now();
    if (hits.size > 1000) {
      for (const [k, v] of hits) if (v.resetAt <= nowMs) hits.delete(k);
    }
    const key = keyFn(req);
    let bucket = hits.get(key);
    if (!bucket || bucket.resetAt <= nowMs) {
      bucket = { count: 0, resetAt: nowMs + windowMs };
      hits.set(key, bucket);
    }
    if (bucket.count >= limit) {
      res.set("Retry-After", String(Math.max(1, Math.ceil((bucket.resetAt - nowMs) / 1000))));
      return void res.status(429).json({ error: message });
    }
    bucket.count++;
    next();
  };
}
const rateLimitToken = makeRateLimiter(Number(process.env.EVAL_TOKEN_RATE_LIMIT ?? 60), Number(process.env.EVAL_TOKEN_WINDOW_MS ?? 60_000), "Too many token requests. Try again later.");
const rateLimitLogin = makeRateLimiter(
  Number(process.env.LOGIN_RATE_LIMIT ?? 10),
  Number(process.env.LOGIN_WINDOW_MS ?? 60_000),
  "Too many login attempts. Try again later.",
  (req) => `${typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : ""}|${req.ip ?? "unknown"}`
);
const rateLimitSignup = makeRateLimiter(Number(process.env.SIGNUP_RATE_LIMIT ?? 20), Number(process.env.SIGNUP_WINDOW_MS ?? 60_000), "Too many signup attempts. Try again later.");
const rateLimitChat = makeRateLimiter(
  Number(process.env.CHAT_RATE_LIMIT ?? 20),
  Number(process.env.CHAT_WINDOW_MS ?? 60_000),
  "Too many chat requests. Try again later.",
  (req) => `${(req as any).sessionUser?.id ?? ""}|${req.ip ?? "unknown"}`
);

const COOKIE_NAME = "twiggy_session";
const cookieSecure = () => process.env.COOKIE_SECURE !== "false";
const parseCookie = (header: string | undefined, name: string) => {
  if (!header) return "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0 && part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return "";
};
const setSessionCookie = (res: express.Response, token: string) => {
  const attrs = [`${COOKIE_NAME}=${encodeURIComponent(token)}`, "HttpOnly", "SameSite=Lax", "Path=/", `Max-Age=${Math.floor(s.SESSION_TTL_MS / 1000)}`];
  if (cookieSecure()) attrs.push("Secure");
  res.setHeader("Set-Cookie", attrs.join("; "));
};
const clearSessionCookie = (res: express.Response) => {
  const attrs = [`${COOKIE_NAME}=`, "HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=0"];
  if (cookieSecure()) attrs.push("Secure");
  res.setHeader("Set-Cookie", attrs.join("; "));
};
const requireJson: express.RequestHandler = (req, res, next) =>
  req.is("application/json") ? next() : void res.status(415).json({ error: "Content-Type must be application/json" });
const requireSession: express.RequestHandler = async (req, res, next) => {
  const u = await s.authenticateSession(parseCookie(req.headers.cookie, COOKIE_NAME));
  if (!u) return void res.status(401).json({ error: "Authentication required" });
  (req as any).sessionUser = u;
  next();
};
const requireCsrf: express.RequestHandler = (req, res, next) => {
  const expected = String((req as any).sessionUser?.csrf_token ?? "");
  const got = String(req.headers["x-csrf-token"] ?? "");
  const a = Buffer.from(expected), b = Buffer.from(got);
  if (!expected || a.length !== b.length || !timingSafeEqual(a, b))
    return void res.status(403).json({ error: "Invalid CSRF token" });
  next();
};
const sendErr = (res: express.Response, e: unknown) => {
  if (e instanceof s.RuleError) return void res.status(e.status).json({ error: e.message });
  console.error(e);
  res.status(500).json({ error: "Internal error" });
};

const dietSchema = z.enum(["veg", "jain", "eggetarian", "nonveg"]);
const passwordSchema = str.min(8).refine((p) => Buffer.byteLength(p, "utf8") <= 72, "Password must be at most 72 bytes");
const latSchema = n.finite().min(-90).max(90), lngSchema = n.finite().min(-180).max(180);

app.get("/health", (_req, res) => { res.json({ ok: true }); });
const profile = z.object({ diet: dietSchema, allergens: z.array(str).default([]), city: str, budget: n.int().positive().optional() });
const signupSchema = z.object({
  email: str.email().max(254), password: passwordSchema, diet: dietSchema,
  allergens: z.array(str).default([]), city: str.min(1), budget: n.int().positive().optional(),
  address: str.max(300).optional(), lat: latSchema.optional(), lng: lngSchema.optional(),
}).refine((v) => (v.lat === undefined) === (v.lng === undefined), "Provide both lat and lng together");
const loginSchema = z.object({
  email: str.email().max(254),
  password: str.min(1).refine((p) => Buffer.byteLength(p, "utf8") <= 72, "Password must be at most 72 bytes"),
});
const profilePatchSchema = z.object({
  diet: dietSchema.optional(), allergens: z.array(str).optional(), city: str.min(1).optional(),
  budget: n.int().positive().nullable().optional(), address: str.max(300).optional(),
  lat: latSchema.optional(), lng: lngSchema.optional(),
}).refine((v) => (v.lat === undefined) === (v.lng === undefined), "Provide both lat and lng together");
const tokenCreateSchema = z.object({ label: str.trim().min(1).max(60).default("default") });

app.post("/api/eval/token", rateLimitToken, async (req, res) => {
  const p = profile.safeParse(req.body);
  if (!p.success) return void res.status(400).json({ error: p.error.issues });
  try { res.json({ token: await s.createUser(p.data as any) }); }
  catch (e) { sendErr(res, e); }
});
app.post("/api/auth/signup", requireJson, rateLimitSignup, async (req, res) => {
  const p = signupSchema.safeParse(req.body);
  if (!p.success) return void res.status(400).json({ error: p.error.issues });
  try {
    const out = await s.signup(p.data as any);
    setSessionCookie(res, out.sessionToken);
    res.status(201).json({ user: out.user, csrf_token: out.csrfToken });
  } catch (e) { sendErr(res, e); }
});
app.post("/api/auth/login", requireJson, rateLimitLogin, async (req, res) => {
  const p = loginSchema.safeParse(req.body);
  if (!p.success) return void res.status(400).json({ error: p.error.issues });
  try {
    const out = await s.login(p.data.email, p.data.password);
    setSessionCookie(res, out.sessionToken);
    res.json({ user: out.user, csrf_token: out.csrfToken });
  } catch (e) { sendErr(res, e); }
});
app.post("/api/auth/logout", requireSession, requireCsrf, async (req, res) => {
  const u = (req as any).sessionUser;
  await s.logout(u.session_id, u.id);
  clearSessionCookie(res);
  res.json({ ok: true });
});
app.get("/api/auth/me", requireSession, (req, res) => {
  const u = (req as any).sessionUser;
  res.json({ user: s.publicUser(u), csrf_token: u.csrf_token });
});
app.get("/api/profile", requireSession, (req, res) => {
  res.json(s.publicUser((req as any).sessionUser));
});
app.patch("/api/profile", requireSession, requireCsrf, async (req, res) => {
  const p = profilePatchSchema.safeParse(req.body);
  if (!p.success) return void res.status(400).json({ error: p.error.issues });
  try { res.json(await s.updateProfile((req as any).sessionUser, p.data)); }
  catch (e) { sendErr(res, e); }
});
app.get("/api/tokens", requireSession, async (req, res) => {
  res.json({ tokens: await s.listTokens((req as any).sessionUser.id) });
});
app.post("/api/tokens", requireSession, requireCsrf, async (req, res) => {
  const p = tokenCreateSchema.safeParse(req.body ?? {});
  if (!p.success) return void res.status(400).json({ error: p.error.issues });
  res.status(201).json(await s.createToken((req as any).sessionUser.id, p.data.label));
});
app.delete("/api/tokens/:id", requireSession, requireCsrf, async (req, res) => {
  try { res.json(await s.revokeToken((req as any).sessionUser.id, req.params.id)); }
  catch (e) { sendErr(res, e); }
});

const excludeAllergensQuery = z.preprocess((v) => {
  if (v === undefined || v === "") return undefined;
  const arr = Array.isArray(v) ? v : [v];
  return arr.flatMap((x) => typeof x === "string" ? x.split(",").map((p) => p.trim()).filter(Boolean) : [x]);
}, z.array(str).optional());
const boolQuery = z.enum(["true", "false"]).transform((v) => v === "true").optional();
const searchQuerySchema = z.object({
  query: str.optional(),
  cuisine: str.optional(),
  veg_only: boolQuery,
  max_price: z.coerce.number().finite().nonnegative().optional(),
  min_rating: z.coerce.number().finite().min(0).max(5).optional(),
  max_eta_minutes: z.coerce.number().finite().nonnegative().optional(),
  min_spice: z.coerce.number().finite().min(0).max(5).optional(),
  max_spice: z.coerce.number().finite().min(0).max(5).optional(),
  exclude_allergens: excludeAllergensQuery,
});
const menuQuerySchema = z.object({ exclude_allergens: excludeAllergensQuery });
const cartItemSchema = z.object({
  dish_id: str.min(1),
  quantity: n.int().min(0).max(50).default(1),
  mode: z.enum(["add", "set"]).default("add"),
  exclude_allergens: z.array(str).optional(),
});
const previewSchema = z.object({ max_total: n.finite().positive().optional(), exclude_allergens: z.array(str).optional() });
const placeSchema = z.object({ confirmation_id: str.min(1), acknowledged_total: n.finite().optional() });

app.get("/api/restaurants", requireSession, async (req, res) => {
  const p = searchQuerySchema.safeParse(req.query);
  if (!p.success) return void res.status(400).json({ error: p.error.issues });
  try { res.json({ restaurants: await s.search((req as any).sessionUser, p.data) }); }
  catch (e) { sendErr(res, e); }
});
app.get("/api/restaurants/:id/menu", requireSession, async (req, res) => {
  const p = menuQuerySchema.safeParse(req.query);
  if (!p.success) return void res.status(400).json({ error: p.error.issues });
  try { res.json(await s.menu((req as any).sessionUser, req.params.id, p.data.exclude_allergens)); }
  catch (e) { sendErr(res, e); }
});
async function attachCartStore(userId: string, cart: any) {
  if (!cart?.items?.length) return { ...cart, restaurant_id: null, restaurant_name: null };
  const [r] = await q<{ id: string; name: string }>(
    `select r.id, r.name
     from cart_items c
     join dishes d on d.id = c.dish_id
     join restaurants r on r.id = d.restaurant_id
     where c.user_id = $1
     limit 1`,
    [userId]
  );
  return { ...cart, restaurant_id: r?.id ?? null, restaurant_name: r?.name ?? null };
}
app.get("/api/cart", requireSession, async (req, res) => {
  try {
    const u = (req as any).sessionUser;
    res.json(await attachCartStore(u.id, await s.cart(u)));
  } catch (e) { sendErr(res, e); }
});
app.post("/api/cart/items", requireSession, requireCsrf, async (req, res) => {
  const p = cartItemSchema.safeParse(req.body);
  if (!p.success) return void res.status(400).json({ error: p.error.issues });
  try {
    const u = (req as any).sessionUser;
    const out = await s.addToCart(u, p.data.dish_id, p.data.quantity, p.data.mode, p.data.exclude_allergens);
    await clearPendingPreview(u.id);
    res.json(await attachCartStore(u.id, out));
  } catch (e) { sendErr(res, e); }
});
app.get("/api/orders", requireSession, async (req, res) => {
  try {
    const u = (req as any).sessionUser;
    const rows = await q<{
      id: string;
      restaurant_id: string;
      restaurant_name: string;
      total: number;
      created_at: number;
      items: Array<{ dish_id: string; name: string; qty: number }>;
    }>(
      `select o.id, o.restaurant_id, r.name as restaurant_name, o.total, o.created_at,
              coalesce(
                (select jsonb_agg(jsonb_build_object(
                   'dish_id', item->>'dish_id',
                   'name', coalesce(d.name, item->>'dish_id'),
                   'qty', (item->>'qty')::int
                 ) order by ord)
                 from jsonb_array_elements(o.items) with ordinality as t(item, ord)
                 left join dishes d on d.id = item->>'dish_id'),
                '[]'::jsonb
              ) as items
       from orders o
       join restaurants r on r.id = o.restaurant_id
       where o.user_id = $1
       order by o.created_at desc, o.id desc
       limit 50`,
      [u.id]
    );
    const orders = await Promise.all(
      rows.map(async (row) => {
        const tracked = await s.track(u, row.id);
        return {
          order_id: row.id,
          restaurant_id: row.restaurant_id,
          restaurant_name: row.restaurant_name,
          status: tracked.status,
          total: row.total,
          created_at: Number(row.created_at),
          items: row.items,
        };
      })
    );
    res.json({ orders });
  } catch (e) { sendErr(res, e); }
});
app.post("/api/orders/preview", requireSession, requireCsrf, async (req, res) => {
  const p = previewSchema.safeParse(req.body ?? {});
  if (!p.success) return void res.status(400).json({ error: p.error.issues });
  try { res.json(await s.preview((req as any).sessionUser, p.data.max_total, p.data.exclude_allergens)); }
  catch (e) { sendErr(res, e); }
});
app.post("/api/orders", requireSession, requireCsrf, async (req, res) => {
  const p = placeSchema.safeParse(req.body);
  if (!p.success) return void res.status(400).json({ error: p.error.issues });
  try { res.status(201).json(await s.place((req as any).sessionUser, p.data.confirmation_id, p.data.acknowledged_total)); }
  catch (e) { sendErr(res, e); }
});
app.get("/api/orders/usual", requireSession, async (req, res) => {
  try {
    const [row] = await q<{
      dish_id: string;
      dish_name: string;
      restaurant_id: string;
      restaurant_name: string;
      order_count: number;
    }>(
      `select d.id as dish_id, d.name as dish_name, r.id as restaurant_id, r.name as restaurant_name,
              count(distinct o.id)::int as order_count
       from orders o
       cross join lateral jsonb_array_elements(o.items) as item
       join dishes d on d.id = item->>'dish_id'
       join restaurants r on r.id = o.restaurant_id
       where o.user_id = $1 and not o.cancelled
       group by d.id, d.name, r.id, r.name
       order by order_count desc, max(o.created_at) desc, d.id asc
       limit 1`,
      [(req as any).sessionUser.id]
    );
    res.json({ usual: row ?? null });
  } catch (e) { sendErr(res, e); }
});
app.get("/api/orders/latest", requireSession, async (req, res) => {
  try {
    const u = (req as any).sessionUser;
    const [row] = await q<{ id: string }>(
      "select id from orders where user_id=$1 order by created_at desc, id desc limit 1",
      [u.id]
    );
    res.json({ order: row ? await s.track(u, row.id) : null });
  } catch (e) { sendErr(res, e); }
});
app.get("/api/orders/:id", requireSession, async (req, res) => {
  try { res.json(await s.track((req as any).sessionUser, req.params.id)); }
  catch (e) { sendErr(res, e); }
});
const TERMINAL_ORDER_STATUSES = new Set(["DELIVERED", "CANCELLED"]);
const MAX_ORDER_STREAMS_PER_USER = 3;
const openOrderStreams = new Map<string, number>();
app.get("/api/orders/:id/events", requireSession, async (req, res) => {
  const u = (req as any).sessionUser;
  let current: { order_id: string; status: string; total: number };
  try {
    current = await s.track(u, req.params.id);
  } catch (e) {
    if (e instanceof s.RuleError && /no such order/i.test(e.message)) {
      return void res.status(404).json({ error: "Order not found" });
    }
    console.error(e);
    return void res.status(500).json({ error: "Internal error" });
  }
  const active = openOrderStreams.get(u.id) ?? 0;
  if (!TERMINAL_ORDER_STATUSES.has(current.status) && active >= MAX_ORDER_STREAMS_PER_USER) {
    return void res.status(429).json({ error: "Too many open order streams" });
  }

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
  res.write("retry: 3000\n\n");
  res.write(`data: ${JSON.stringify(current)}\n\n`);
  if (TERMINAL_ORDER_STATUSES.has(current.status)) {
    return void res.end();
  }

  openOrderStreams.set(u.id, active + 1);
  let closed = false;
  let polling = false;
  let lastStatus = current.status;
  const pollMs = Math.max(20, Number(process.env.ORDER_EVENTS_POLL_MS ?? 2000));
  const heartbeatMs = Math.max(100, Number(process.env.ORDER_EVENTS_HEARTBEAT_MS ?? 15000));
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(pollTimer);
    clearInterval(heartbeatTimer);
    const left = (openOrderStreams.get(u.id) ?? 1) - 1;
    if (left <= 0) openOrderStreams.delete(u.id);
    else openOrderStreams.set(u.id, left);
  };
  const pollTimer = setInterval(async () => {
    if (closed || polling) return;
    if (res.writableEnded || res.destroyed) return cleanup();
    polling = true;
    try {
      const next = await s.track(u, current.order_id);
      if (closed || res.writableEnded || res.destroyed) return cleanup();
      if (next.status !== lastStatus) {
        lastStatus = next.status;
        res.write(`data: ${JSON.stringify(next)}\n\n`);
        if (TERMINAL_ORDER_STATUSES.has(next.status)) {
          cleanup();
          res.end();
        }
      }
    } catch (e) {
      if (!(e instanceof s.RuleError)) console.error(e);
      if (!closed) {
        cleanup();
        res.end();
      }
    } finally {
      polling = false;
    }
  }, pollMs);
  const heartbeatTimer = setInterval(() => {
    if (closed || res.writableEnded || res.destroyed) return cleanup();
    res.write(": ping\n\n");
  }, heartbeatMs);
  req.on("close", cleanup);
  res.on("close", cleanup);
});
app.post("/api/orders/:id/cancel", requireSession, requireCsrf, async (req, res) => {
  try { res.json(await s.cancel((req as any).sessionUser, req.params.id)); }
  catch (e) { sendErr(res, e); }
});
app.post("/api/orders/:id/reorder", requireSession, requireCsrf, async (req, res) => {
  try {
    const u = (req as any).sessionUser;
    const out = await s.reorder(u, req.params.id);
    await clearPendingPreview(u.id);
    res.json(await attachCartStore(u.id, out));
  } catch (e) { sendErr(res, e); }
});

const chatSchema = z.object({ conversation_id: str.min(1).optional(), message: str.trim().min(1).max(2000) });
const chatPreviewSchema = z.object({ conversation_id: str.min(1) });
const chatConfirmSchema = z.object({
  conversation_id: str.min(1),
  confirmation_id: str.min(1),
  acknowledged_total: n.finite().optional(),
});
app.get("/api/conversations", requireSession, async (req, res) => {
  res.json({ conversations: await listConversations((req as any).sessionUser.id) });
});
app.post("/api/conversations", requireSession, requireCsrf, async (req, res) => {
  res.status(201).json({ conversation: await createConversation((req as any).sessionUser.id) });
});
app.get("/api/conversations/:id", requireSession, async (req, res) => {
  try { res.json(await getConversation((req as any).sessionUser.id, req.params.id)); }
  catch (e) { sendErr(res, e); }
});
app.post("/api/chat/preview", requireSession, requireCsrf, async (req, res) => {
  const p = chatPreviewSchema.safeParse(req.body);
  if (!p.success) return void res.status(400).json({ error: p.error.issues });
  try { res.json({ pending_preview: await previewForConversation((req as any).sessionUser, p.data.conversation_id) }); }
  catch (e) { sendErr(res, e); }
});
app.post("/api/chat/confirm", requireSession, requireCsrf, async (req, res) => {
  const p = chatConfirmSchema.safeParse(req.body);
  if (!p.success) return void res.status(400).json({ error: p.error.issues });
  try {
    const out = await confirmPreview({
      user: (req as any).sessionUser,
      conversationId: p.data.conversation_id,
      confirmationId: p.data.confirmation_id,
      acknowledgedTotal: p.data.acknowledged_total,
    });
    res.json(out);
  } catch (e) { sendErr(res, e); }
});
app.post("/api/chat", requireSession, requireCsrf, rateLimitChat, async (req, res) => {
  const p = chatSchema.safeParse(req.body);
  if (!p.success) return void res.status(400).json({ error: p.error.issues });
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
  const send = (ev: unknown) => { res.write(`data: ${JSON.stringify(ev)}\n\n`); };
  try {
    await runGenieTurn({
      user: (req as any).sessionUser,
      conversationId: p.data.conversation_id,
      message: p.data.message,
      onEvent: send,
    });
  } catch (e) {
    if (!(e instanceof s.RuleError)) console.error(e);
    send({ type: "error", message: e instanceof s.RuleError ? e.message : "Internal error" });
    send({ type: "done" });
  } finally {
    res.end();
  }
});

app.all("/mcp", async (req, res) => {
  const u = await s.authenticate(req.headers.authorization?.replace(/^Bearer /i, "") ?? "");
  if (!u) return void res.status(401).set("WWW-Authenticate", "Bearer").json({ error: "Invalid token" });
  if (req.method !== "POST") return void res.status(405).end();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  const server = createMcpServer(u);
  res.on("close", () => void server.close());
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

await init();
if (process.env.NODE_ENV !== "test") app.listen(Number(process.env.PORT ?? 3000), () => console.log("Twiggy on /mcp"));
