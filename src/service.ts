// All safety rules live here, so every client (MCP, Genie) gets the same ones.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { q, tx, type QueryFn } from "./db.js";

export const HIGH_VALUE = 2000, TTL_MS = 5 * 60_000;
export const SESSION_TTL_MS = Number(process.env.SESSION_TTL_HOURS ?? 168) * 3600_000;
export const CANONICAL_ALLERGENS = ["peanut", "tree_nut", "dairy", "gluten", "soy", "egg", "shellfish"] as const;
export const ALLERGEN_ALIASES: Record<string, string | string[]> = {
  peanut: "peanut", peanuts: "peanut", groundnut: "peanut", groundnuts: "peanut",
  tree_nut: "tree_nut", tree_nuts: "tree_nut", treenut: "tree_nut", treenuts: "tree_nut",
  cashew: "tree_nut", cashews: "tree_nut", almond: "tree_nut", almonds: "tree_nut",
  walnut: "tree_nut", walnuts: "tree_nut", pistachio: "tree_nut", pistachios: "tree_nut",
  hazelnut: "tree_nut", hazelnuts: "tree_nut",
  nut: ["peanut", "tree_nut"], nuts: ["peanut", "tree_nut"],
  dairy: "dairy", milk: "dairy", lactose: "dairy", cheese: "dairy", butter: "dairy",
  ghee: "dairy", cream: "dairy", curd: "dairy", yogurt: "dairy", yoghurt: "dairy",
  gluten: "gluten", wheat: "gluten", maida: "gluten", barley: "gluten", rye: "gluten",
  soy: "soy", soya: "soy", soybean: "soy", soybeans: "soy", tofu: "soy",
  egg: "egg", eggs: "egg",
  shellfish: "shellfish", shellfishes: "shellfish", prawn: "shellfish", prawns: "shellfish",
  shrimp: "shellfish", shrimps: "shellfish", crab: "shellfish", crabs: "shellfish",
  lobster: "shellfish", lobsters: "shellfish", mussel: "shellfish", mussels: "shellfish",
  clam: "shellfish", clams: "shellfish", oyster: "shellfish", oysters: "shellfish",
};
const SPEED_KMPH = 20, STEP_MS = Number(process.env.SIM_STEP_SEC ?? 60) * 1000;
const STATUSES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
const DUMMY_HASH = bcrypt.hashSync("twiggy-dummy-password-not-real", 10);
const now = () => (process.env.FIXED_NOW ? Date.parse(process.env.FIXED_NOW) : Date.now());
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
export class RuleError extends Error {
  status: number;
  constructor(m: string, status = 400) { super(m); this.status = status; }
}
const fail = (m: string, status = 400): never => { throw new RuleError(m, status); };

export function normalizeAllergens(list: string[]): string[] {
  const out = new Set<string>();
  for (const raw of list) {
    const key = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
    const mapped = ALLERGEN_ALIASES[key];
    if (!mapped) fail(`Unknown allergen: ${raw}`);
    for (const a of Array.isArray(mapped) ? mapped : [mapped]) out.add(a);
  }
  return [...out];
}
const withExclusions = (u: any, extra?: string[]) =>
  extra?.length ? { ...u, allergens: [...new Set([...u.allergens, ...extra])] } : u;
export const publicUser = (u: any) => ({
  id: u.id as string,
  email: (u.email ?? null) as string | null,
  diet: u.diet as string,
  allergens: u.allergens as string[],
  city: u.city as string,
  budget: (u.budget ?? null) as number | null,
  address: (u.address ?? "") as string,
  lat: Number(u.lat),
  lng: Number(u.lng),
});
async function cityCenter(city: string, run: QueryFn = q) {
  const [c] = await run("select city, avg(lat) lat, avg(lng) lng from restaurants where lower(city)=lower($1) group by city", [city.trim()]);
  if (!c || c.lat == null) fail("Unknown city");
  return { city: c.city as string, lat: Number(c.lat), lng: Number(c.lng) };
}
async function createSession(userId: string, run: QueryFn = q) {
  const sessionToken = randomBytes(32).toString("hex");
  const csrfToken = randomBytes(32).toString("hex");
  const t = now();
  await run("insert into sessions(id,user_id,token_hash,csrf_token,expires_at,created_at) values($1,$2,$3,$4,$5,$6)",
    [randomUUID(), userId, sha(sessionToken), csrfToken, t + SESSION_TTL_MS, t]);
  return { sessionToken, csrfToken };
}

export async function createUser(p: { diet: string; allergens: string[]; city: string; budget?: number }) {
  const allergens = normalizeAllergens(p.allergens);
  const c = await cityCenter(p.city);
  const token = randomBytes(32).toString("hex");
  const userId = randomUUID();
  await tx(async (run) => {
    await run("insert into users(id,token_hash,diet,allergens,city,budget,lat,lng,address) values($1,null,$2,$3,$4,$5,$6,$7,'')",
      [userId, p.diet, allergens, c.city, p.budget ?? null, c.lat, c.lng]);
    await run("insert into mcp_tokens(id,user_id,token_hash,label,created_at) values($1,$2,$3,'eval',$4)",
      [randomUUID(), userId, sha(token), now()]);
  });
  return token;
}
export const authenticate = async (token: string) =>
  token ? (await q("select u.* from mcp_tokens t join users u on u.id=t.user_id where t.token_hash=$1 and t.revoked_at is null", [sha(token)]))[0] : undefined;

export async function signup(p: { email: string; password: string; diet: string; allergens: string[]; city: string; budget?: number; address?: string; lat?: number; lng?: number }) {
  if (Buffer.byteLength(p.password, "utf8") > 72) fail("Password must be at most 72 bytes");
  const email = p.email.trim().toLowerCase();
  const allergens = normalizeAllergens(p.allergens);
  const center = await cityCenter(p.city);
  const lat = p.lat ?? center.lat, lng = p.lng ?? center.lng;
  const hash = await bcrypt.hash(p.password, 10);
  try {
    return await tx(async (run) => {
      const [exists] = await run("select id from users where lower(email)=$1", [email]);
      if (exists) fail("Email already registered", 409);
      const id = randomUUID();
      const [u] = await run(
        "insert into users(id,token_hash,email,password_hash,diet,allergens,city,budget,address,lat,lng) values($1,null,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *",
        [id, email, hash, p.diet, allergens, center.city, p.budget ?? null, p.address ?? "", lat, lng]
      );
      const { sessionToken, csrfToken } = await createSession(id, run);
      return { user: publicUser(u), sessionToken, csrfToken };
    });
  } catch (e: any) {
    if (e?.code === "23505") fail("Email already registered", 409);
    throw e;
  }
}
export async function login(emailRaw: string, password: string) {
  if (Buffer.byteLength(password, "utf8") > 72) fail("Invalid email or password", 401);
  const email = emailRaw.trim().toLowerCase();
  const [u] = await q("select * from users where lower(email)=$1", [email]);
  const ok = await bcrypt.compare(password, u?.password_hash ?? DUMMY_HASH);
  if (!u?.password_hash || !ok) fail("Invalid email or password", 401);
  const { sessionToken, csrfToken } = await createSession(u.id);
  return { user: publicUser(u), sessionToken, csrfToken };
}
export const authenticateSession = async (sessionToken: string) =>
  sessionToken ? (await q("select u.*, s.id as session_id, s.csrf_token from sessions s join users u on u.id=s.user_id where s.token_hash=$1 and s.expires_at>$2", [sha(sessionToken), now()]))[0] : undefined;
export const logout = async (sessionId: string, userId: string) => {
  await q("delete from sessions where id=$1 and user_id=$2", [sessionId, userId]);
};

export async function listTokens(userId: string) {
  return q("select id, label, created_at, revoked_at from mcp_tokens where user_id=$1 order by created_at desc", [userId]);
}
export async function createToken(userId: string, label: string) {
  const token = randomBytes(32).toString("hex");
  const id = randomUUID();
  const createdAt = now();
  await q("insert into mcp_tokens(id,user_id,token_hash,label,created_at) values($1,$2,$3,$4,$5)", [id, userId, sha(token), label, createdAt]);
  return { id, label, created_at: createdAt, token };
}
export async function revokeToken(userId: string, tokenId: string) {
  const [row] = await q(
    "update mcp_tokens set revoked_at=$1 where id::text=$2 and user_id=$3 and revoked_at is null returning id, label, created_at, revoked_at",
    [now(), tokenId, userId]
  );
  if (!row) fail("No such active token", 404);
  return row;
}

export async function updateProfile(
  u: any,
  patch: { diet?: string; allergens?: string[]; city?: string; budget?: number | null; address?: string; lat?: number; lng?: number }
) {
  const nextAllergensNorm = patch.allergens !== undefined ? normalizeAllergens(patch.allergens) : undefined;
  return tx(async (run) => {
    const cur = await lockUser(u, run);
    const nextDiet = patch.diet ?? cur.diet;
    const nextAllergens = nextAllergensNorm ?? cur.allergens;
    let nextCity = cur.city;
    const nextBudget = patch.budget === undefined ? cur.budget : patch.budget;
    const nextAddress = patch.address ?? cur.address ?? "";
    let nextLat = cur.lat, nextLng = cur.lng;
    if (patch.city !== undefined) {
      const center = await cityCenter(patch.city, run);
      nextCity = center.city;
      if (nextCity !== cur.city && patch.lat === undefined) { nextLat = center.lat; nextLng = center.lng; }
    }
    if (patch.lat !== undefined && patch.lng !== undefined) { nextLat = patch.lat; nextLng = patch.lng; }

    const [fresh] = await run(
      "update users set diet=$1, allergens=$2, city=$3, budget=$4, address=$5, lat=$6, lng=$7 where id=$8 returning *",
      [nextDiet, nextAllergens, nextCity, nextBudget, nextAddress, nextLat, nextLng, cur.id]
    );
    const sameAllergens = JSON.stringify([...nextAllergens].sort()) === JSON.stringify([...cur.allergens].sort());
    const safetyChanged = nextDiet !== cur.diet || !sameAllergens || nextCity !== cur.city || nextAddress !== (cur.address ?? "") || nextBudget !== cur.budget;
    if (!safetyChanged) return { profile: publicUser(fresh), previews_invalidated: 0, cart_issues: [] as Array<{ dish_id: string; name: string; reason: string }> };

    const inv = await run("update previews set used=true where user_id=$1 and not used returning id", [fresh.id]);
    const items = await run(
      "select d.*, r.city as restaurant_city from cart_items c join dishes d on d.id=c.dish_id join restaurants r on r.id=d.restaurant_id where c.user_id=$1 order by d.id",
      [fresh.id]
    );
    const cart_issues: Array<{ dish_id: string; name: string; reason: string }> = [];
    for (const d of items) {
      const bad = violation(d, fresh);
      if (bad) cart_issues.push({ dish_id: d.id, name: d.name, reason: bad });
      else if (d.restaurant_city !== fresh.city) cart_issues.push({ dish_id: d.id, name: d.name, reason: "restaurant does not deliver to your city" });
    }
    return { profile: publicUser(fresh), previews_invalidated: inv.length, cart_issues };
  });
}

export function violation(d: any, u: any): string | null {
  const hit = d.allergens.filter((a: string) => u.allergens.includes(a));
  if (hit.length) return `contains your allergen: ${hit.join(", ")}`;
  const ok = u.diet === "nonveg" || (u.diet === "veg" && d.veg_type === "veg") ||
    (u.diet === "eggetarian" && d.veg_type !== "nonveg") || (u.diet === "jain" && d.veg_type === "veg" && d.jain_friendly);
  return ok ? null : `is not allowed for a ${u.diet} diet`;
}
export function isOpen(r: any) {
  const ist = new Date(now() + 330 * 60_000);
  const t = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const [a, b] = r.open_hours.split("-").map((x: string) => Number(x.slice(0, 2)) * 60 + Number(x.slice(3)));
  return r.is_open && (a < b ? t >= a && t < b : t >= a || t < b);
}
export function eta(r: any, u: any, prep: number) {
  const rad = Math.PI / 180;
  const h = Math.sin(((r.lat - u.lat) * rad) / 2) ** 2 + Math.cos(u.lat * rad) * Math.cos(r.lat * rad) * Math.sin(((r.lng - u.lng) * rad) / 2) ** 2;
  return Math.ceil(prep + (12742 * Math.asin(Math.sqrt(h)) / SPEED_KMPH) * 60);
}
const view = (d: any) => ({ dish_id: d.id, name: d.name, price: d.price, spice_level: d.spice_level, veg_type: d.veg_type, allergens: d.allergens, rating: d.rating });

export async function search(u: any, f: any) {
  const eff = withExclusions(u, f.exclude_allergens?.length ? normalizeAllergens(f.exclude_allergens) : undefined);
  const rs = await q("select * from restaurants where city=$1", [eff.city]);
  const ds = await q("select d.* from dishes d join restaurants r on r.id=d.restaurant_id where r.city=$1 order by d.rating desc, d.price", [eff.city]);
  const query = f.query?.toLowerCase();
  return rs.filter((r) => isOpen(r) && (!f.cuisine || r.cuisine.toLowerCase() === f.cuisine.toLowerCase()) && r.rating >= (f.min_rating ?? 0))
    .flatMap((r) => {
      const restMatch = !query || r.name.toLowerCase().includes(query);
      const match = ds.filter((d) => d.restaurant_id === r.id && !violation(d, eff) &&
        (restMatch || d.name.toLowerCase().includes(query)) &&
        (!f.veg_only || d.veg_type === "veg") && d.price <= (f.max_price ?? Infinity) &&
        d.spice_level >= (f.min_spice ?? 0) && d.spice_level <= (f.max_spice ?? 5) &&
        eta(r, eff, d.prep_minutes) <= (f.max_eta_minutes ?? Infinity));
      return match.length ? [{ restaurant_id: r.id, name: r.name, cuisine: r.cuisine, rating: r.rating,
        dishes: match.slice(0, 3).map((d) => ({ ...view(d), eta_minutes: eta(r, eff, d.prep_minutes) })) }] : [];
    }).sort((a, b) => b.rating - a.rating).slice(0, 10);
}
export async function menu(u: any, id: string, excludeAllergens?: string[]) {
  const eff = withExclusions(u, excludeAllergens?.length ? normalizeAllergens(excludeAllergens) : undefined);
  const [r] = await q("select * from restaurants where id=$1 and city=$2", [id, eff.city]);
  if (!r) fail("No such restaurant in your city");
  const ds = await q("select * from dishes where restaurant_id=$1 order by id", [id]);
  const safe = ds.filter((d) => !violation(d, eff));
  return { restaurant_id: r.id, name: r.name, open: isOpen(r), dishes: safe.map(view), hidden_for_safety: ds.length - safe.length };
}

async function lockUser(u: any, run: QueryFn) {
  const [fresh] = await run("select * from users where id=$1 for update", [u.id]);
  if (!fresh) fail("User not found", 404);
  return fresh;
}
async function getCartExclusions(userId: string, run: QueryFn): Promise<string[]> {
  const [row] = await run("select allergens from cart_exclusions where user_id=$1", [userId]);
  return row?.allergens ?? [];
}
async function setCartExclusions(userId: string, allergens: string[], run: QueryFn) {
  if (!allergens.length) {
    await run("delete from cart_exclusions where user_id=$1", [userId]);
    return;
  }
  await run(
    "insert into cart_exclusions(user_id, allergens) values($1,$2) on conflict(user_id) do update set allergens=excluded.allergens",
    [userId, allergens]
  );
}
const rows = (u: any, run: QueryFn = q) => run("select d.*, c.qty from cart_items c join dishes d on d.id=c.dish_id where c.user_id=$1 order by d.id", [u.id]);
const cartView = (u: any, ds: any[]) => {
  const items = ds.map((d) => ({ dish_id: d.id, name: d.name, qty: d.qty, price: d.price, line_total: d.price * d.qty }));
  const total = items.reduce((s, i) => s + i.line_total, 0);
  return { items, total, over_budget: u.budget != null && total > u.budget };
};
export async function cart(u: any, run: QueryFn = q) {
  return cartView(u, await rows(u, run));
}
async function orderable(u: any, restaurantId: string, run: QueryFn = q) {
  const [r] = await run("select * from restaurants where id=$1", [restaurantId]);
  if (!r) fail("No such restaurant");
  if (r.city !== u.city) fail("That restaurant does not deliver to your city");
  if (!isOpen(r)) fail("That restaurant is closed");
  return r;
}
export async function addToCart(u: any, dishId: string, quantity: number, mode: "add" | "set", excludeAllergens?: string[]) {
  const extra = excludeAllergens?.length ? normalizeAllergens(excludeAllergens) : [];
  return tx(async (run) => {
    const fresh = await lockUser(u, run);
    const prevExcl = await getCartExclusions(fresh.id, run);
    const cartExcl = [...new Set([...prevExcl, ...extra])];
    if (mode === "set" && quantity === 0) {
      await run("delete from cart_items where user_id=$1 and dish_id=$2", [fresh.id, dishId]);
      const remaining = await rows(fresh, run);
      if (!remaining.length) await run("delete from cart_exclusions where user_id=$1", [fresh.id]);
      else if (extra.length) await setCartExclusions(fresh.id, cartExcl, run);
      return cartView(fresh, remaining);
    }
    if (quantity < 1) fail("Quantity must be at least 1");
    const [d] = await run("select * from dishes where id=$1", [dishId]);
    if (!d) fail("No such dish");
    const eff = withExclusions(fresh, cartExcl);
    const bad = violation(d, eff);
    if (bad) fail(`${d.name} ${bad}`);
    await orderable(fresh, d.restaurant_id, run);
    const existing = await rows(fresh, run);
    if (existing.some((x) => x.restaurant_id !== d.restaurant_id)) fail("Cart has items from another restaurant. Remove them first.");
    if (extra.length) {
      for (const x of existing) {
        const xb = violation(x, eff);
        if (xb) fail(`${x.name} ${xb}`);
      }
    }
    if (cartExcl.length) await setCartExclusions(fresh.id, cartExcl, run);
    await run(`insert into cart_items values($1,$2,$3) on conflict(user_id,dish_id) do update set qty=${mode === "add" ? "cart_items.qty+" : ""}excluded.qty`, [fresh.id, dishId, quantity]);
    return cart(fresh, run);
  });
}
// Re-validates the whole cart and fingerprints it.
async function checked(u: any, run: QueryFn = q) {
  const items = await rows(u, run);
  if (!items.length) fail("Cart is empty");
  for (const d of items) { const bad = violation(d, u); if (bad) fail(`${d.name} ${bad}`); }
  const r = await orderable(u, items[0].restaurant_id, run);
  return { items, r, total: items.reduce((s, d) => s + d.price * d.qty, 0), hash: sha(JSON.stringify(items.map((d) => [d.id, d.qty, d.price]))) };
}
export async function preview(u: any, maxTotal?: number, excludeAllergens?: string[]) {
  const extra = excludeAllergens?.length ? normalizeAllergens(excludeAllergens) : [];
  return tx(async (run) => {
    const fresh = await lockUser(u, run);
    const prevExcl = await getCartExclusions(fresh.id, run);
    const effectiveExcl = [...new Set([...prevExcl, ...extra])];
    const c = await checked(withExclusions(fresh, effectiveExcl), run);
    const limit = maxTotal ?? fresh.budget;
    if (limit != null && c.total > limit) {
      fail(maxTotal != null
        ? `Total ₹${c.total} exceeds the limit of ₹${maxTotal}`
        : `Total ₹${c.total} exceeds your default budget of ₹${fresh.budget}. Ask the user first, and only if they agree, call preview_order again with max_total=${c.total}.`);
    }
    if (effectiveExcl.length) await setCartExclusions(fresh.id, effectiveExcl, run);
    const id = randomUUID();
    await run("insert into previews(id,user_id,cart_hash,total,expires_at,exclude_allergens) values($1,$2,$3,$4,$5,$6)",
      [id, fresh.id, c.hash, c.total, now() + TTL_MS, effectiveExcl]);
    return { confirmation_id: id, ...cartView(fresh, c.items), eta_minutes: eta(c.r, fresh, Math.max(...c.items.map((d) => d.prep_minutes))),
      needs_high_value_ack: c.total > HIGH_VALUE, expires_in_seconds: TTL_MS / 1000, exclude_allergens: effectiveExcl };
  });
}
export async function place(u: any, id: string, ack?: number) {
  return tx(async (run) => {
    const fresh = await lockUser(u, run);
    const c = await checked(fresh, run);
    const [pv] = await run("select * from previews where id::text=$1 and user_id=$2 and not used and expires_at>$3", [id, fresh.id, now()]);
    if (!pv || pv.cart_hash !== c.hash) fail("Invalid, expired, used or outdated confirmation id. Call preview_order again.");
    const cartExcl = await getCartExclusions(fresh.id, run);
    const combinedExcl = [...new Set([...cartExcl, ...(pv.exclude_allergens ?? [])])];
    if (combinedExcl.length) await checked(withExclusions(fresh, combinedExcl), run);
    if (c.total > HIGH_VALUE && ack !== c.total) fail(`Total ₹${c.total} is above ₹${HIGH_VALUE}. Ask the user again, then pass acknowledged_total=${c.total}.`);
    // Atomic within the transaction so an id can never be used twice and rolls back on failure.
    const [p] = await run("update previews set used=true where id=$1 and user_id=$2 and cart_hash=$3 and not used and expires_at>$4 returning id", [pv.id, fresh.id, c.hash, now()]);
    if (!p) fail("Invalid, expired, used or outdated confirmation id. Call preview_order again.");
    const orderId = randomUUID();
    await run("insert into orders(id,user_id,restaurant_id,items,total,created_at) values($1,$2,$3,$4,$5,$6)",
      [orderId, fresh.id, c.r.id, JSON.stringify(c.items.map((d) => ({ dish_id: d.id, qty: d.qty }))), c.total, now()]);
    await run("delete from cart_items where user_id=$1", [fresh.id]);
    await run("delete from cart_exclusions where user_id=$1", [fresh.id]);
    return track(fresh, orderId, run);
  });
}
// Simulator: status is derived from elapsed time, so it survives restarts.
export async function track(u: any, id: string, run: QueryFn = q) {
  const [o] = await run("select * from orders where id::text=$1 and user_id=$2", [id, u.id]);
  if (!o) fail("No such order");
  const step = Math.min(STATUSES.length - 1, Math.floor((now() - o.created_at) / STEP_MS));
  return { order_id: o.id as string, status: o.cancelled ? "CANCELLED" : STATUSES[step], total: o.total as number };
}
export async function cancel(u: any, id: string) {
  const [updated] = await q(
    "update orders set cancelled=true where id::text=$1 and user_id=$2 and not cancelled and ($3 - created_at) < $4 returning id, total",
    [id, u.id, now(), 2 * STEP_MS]
  );
  if (updated) return { order_id: updated.id as string, status: "CANCELLED", total: updated.total as number };
  const o = await track(u, id);
  fail(`Cannot cancel an order that is ${o.status}`);
}
export async function reorder(u: any, orderId: string) {
  return tx(async (run) => {
    const fresh = await lockUser(u, run);
    const [o] = await run("select * from orders where id::text=$1 and user_id=$2", [orderId, fresh.id]);
    if (!o) fail("No such order", 404);
    const items: Array<{ dish_id: string; qty: number }> = Array.isArray(o.items) ? o.items : [];
    if (!items.length) fail("Order has no items");
    const cartExcl = await getCartExclusions(fresh.id, run);
    const eff = withExclusions(fresh, cartExcl);
    const existing = await rows(fresh, run);
    for (const item of items) {
      const qty = Number(item.qty);
      if (!Number.isInteger(qty) || qty < 1) fail("Invalid item quantity");
      const [d] = await run("select * from dishes where id=$1", [item.dish_id]);
      if (!d) fail("No such dish");
      const bad = violation(d, eff);
      if (bad) fail(`${d.name} ${bad}`);
      await orderable(fresh, d.restaurant_id, run);
      if (existing.some((x) => x.restaurant_id !== d.restaurant_id) || d.restaurant_id !== o.restaurant_id) {
        fail("Cart has items from another restaurant. Remove them first.");
      }
    }
    for (const item of items) {
      await run(
        "insert into cart_items values($1,$2,$3) on conflict(user_id,dish_id) do update set qty=cart_items.qty+excluded.qty",
        [fresh.id, item.dish_id, Number(item.qty)]
      );
    }
    return cart(fresh, run);
  });
}
