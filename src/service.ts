// All safety rules live here, so every client (MCP, Genie) gets the same ones.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { q } from "./db.js";

export const HIGH_VALUE = 2000, TTL_MS = 5 * 60_000;
const SPEED_KMPH = 20, STEP_MS = Number(process.env.SIM_STEP_SEC ?? 60) * 1000;
const STATUSES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
const now = () => (process.env.FIXED_NOW ? Date.parse(process.env.FIXED_NOW) : Date.now());
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
export class RuleError extends Error {}
const fail = (m: string): never => { throw new RuleError(m); };

export async function createUser(p: { diet: string; allergens: string[]; city: string; budget?: number }) {
  const [c] = await q("select avg(lat) lat, avg(lng) lng from restaurants where city=$1", [p.city]);
  if (c.lat == null) fail("Unknown city");
  const token = randomBytes(32).toString("hex");
  await q("insert into users values($1,$2,$3,$4,$5,$6,$7,$8)", [randomUUID(), sha(token), p.diet, p.allergens, p.city, p.budget ?? null, c.lat, c.lng]);
  return token;
}
export const authenticate = async (token: string) => (await q("select * from users where token_hash=$1", [sha(token)]))[0];

export function violation(d: any, u: any): string | null {
  const hit = d.allergens.filter((a: string) => u.allergens.includes(a));
  if (hit.length) return `contains your allergen: ${hit.join(", ")}`;
  const ok = u.diet === "nonveg" || (u.diet === "veg" && d.veg_type === "veg") ||
    (u.diet === "eggetarian" && d.veg_type !== "nonveg") || (u.diet === "jain" && d.veg_type === "veg" && d.jain_friendly);
  return ok ? null : `not allowed for a ${u.diet} diet`;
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
  const rs = await q("select * from restaurants where city=$1", [u.city]);
  const ds = await q("select d.* from dishes d join restaurants r on r.id=d.restaurant_id where r.city=$1 order by d.rating desc, d.price", [u.city]);
  return rs.filter((r) => isOpen(r) && (!f.cuisine || r.cuisine.toLowerCase() === f.cuisine.toLowerCase()) && r.rating >= (f.min_rating ?? 0))
    .flatMap((r) => {
      const match = ds.filter((d) => d.restaurant_id === r.id && !violation(d, u) &&
        (!f.query || d.name.toLowerCase().includes(f.query.toLowerCase())) &&
        (!f.veg_only || d.veg_type === "veg") && d.price <= (f.max_price ?? Infinity) &&
        d.spice_level >= (f.min_spice ?? 0) && d.spice_level <= (f.max_spice ?? 5) &&
        eta(r, u, d.prep_minutes) <= (f.max_eta_minutes ?? Infinity));
      return match.length ? [{ restaurant_id: r.id, name: r.name, cuisine: r.cuisine, rating: r.rating,
        dishes: match.slice(0, 3).map((d) => ({ ...view(d), eta_minutes: eta(r, u, d.prep_minutes) })) }] : [];
    }).sort((a, b) => b.rating - a.rating).slice(0, 10);
}
export async function menu(u: any, id: string) {
  const [r] = await q("select * from restaurants where id=$1 and city=$2", [id, u.city]);
  if (!r) fail("No such restaurant in your city");
  const ds = await q("select * from dishes where restaurant_id=$1 order by id", [id]);
  const safe = ds.filter((d) => !violation(d, u));
  return { restaurant_id: r.id, name: r.name, open: isOpen(r), dishes: safe.map(view), hidden_for_safety: ds.length - safe.length };
}

const rows = (u: any) => q("select d.*, c.qty from cart_items c join dishes d on d.id=c.dish_id where c.user_id=$1 order by d.id", [u.id]);
export async function cart(u: any) {
  const items = (await rows(u)).map((d) => ({ dish_id: d.id, name: d.name, qty: d.qty, price: d.price, line_total: d.price * d.qty }));
  const total = items.reduce((s, i) => s + i.line_total, 0);
  return { items, total, over_budget: u.budget != null && total > u.budget };
}
async function orderable(u: any, restaurantId: string) {
  const [r] = await q("select * from restaurants where id=$1", [restaurantId]);
  if (r.city !== u.city) fail("That restaurant does not deliver to your city");
  if (!isOpen(r)) fail("That restaurant is closed");
  return r;
}
export async function addToCart(u: any, dishId: string, quantity: number, mode: "add" | "set") {
  if (mode === "set" && quantity === 0) {
    await q("delete from cart_items where user_id=$1 and dish_id=$2", [u.id, dishId]);
    return cart(u);
  }
  if (quantity < 1) fail("Quantity must be at least 1");
  const [d] = await q("select * from dishes where id=$1", [dishId]);
  if (!d) fail("No such dish");
  const bad = violation(d, u);
  if (bad) fail(`${d.name} is ${bad}`);
  await orderable(u, d.restaurant_id);
  if ((await rows(u)).some((x) => x.restaurant_id !== d.restaurant_id)) fail("Cart has items from another restaurant. Remove them first.");
  await q(`insert into cart_items values($1,$2,$3) on conflict(user_id,dish_id) do update set qty=${mode === "add" ? "cart_items.qty+" : ""}excluded.qty`, [u.id, dishId, quantity]);
  return cart(u);
}
// Re-validates the whole cart and fingerprints it.
async function checked(u: any) {
  const items = await rows(u);
  if (!items.length) fail("Cart is empty");
  for (const d of items) { const bad = violation(d, u); if (bad) fail(`${d.name} is ${bad}`); }
  const r = await orderable(u, items[0].restaurant_id);
  return { items, r, total: items.reduce((s, d) => s + d.price * d.qty, 0), hash: sha(JSON.stringify(items.map((d) => [d.id, d.qty, d.price]))) };
}
export async function preview(u: any, maxTotal?: number) {
  const c = await checked(u);
  if (maxTotal != null && c.total > maxTotal) fail(`Total ₹${c.total} exceeds the limit of ₹${maxTotal}`);
  const id = randomUUID();
  await q("insert into previews(id,user_id,cart_hash,total,expires_at) values($1,$2,$3,$4,$5)", [id, u.id, c.hash, c.total, now() + TTL_MS]);
  return { confirmation_id: id, ...(await cart(u)), eta_minutes: eta(c.r, u, Math.max(...c.items.map((d) => d.prep_minutes))),
    needs_high_value_ack: c.total > HIGH_VALUE, expires_in_seconds: TTL_MS / 1000 };
}
export async function place(u: any, id: string, ack?: number) {
  const c = await checked(u);
  if (c.total > HIGH_VALUE && ack !== c.total) fail(`Total ₹${c.total} is above ₹${HIGH_VALUE}. Ask the user again, then pass acknowledged_total=${c.total}.`);
  // One atomic statement, so an id can never be used twice.
  const [p] = await q("update previews set used=true where id::text=$1 and user_id=$2 and cart_hash=$3 and not used and expires_at>$4 returning id", [id, u.id, c.hash, now()]);
  if (!p) fail("Invalid, expired, used or outdated confirmation id. Call preview_order again.");
  const orderId = randomUUID();
  await q("insert into orders(id,user_id,restaurant_id,items,total,created_at) values($1,$2,$3,$4,$5,$6)",
    [orderId, u.id, c.r.id, JSON.stringify(c.items.map((d) => ({ dish_id: d.id, qty: d.qty }))), c.total, now()]);
  await q("delete from cart_items where user_id=$1", [u.id]);
  return track(u, orderId);
}
// Simulator: status is derived from elapsed time, so it survives restarts.
export async function track(u: any, id: string) {
  const [o] = await q("select * from orders where id::text=$1 and user_id=$2", [id, u.id]);
  if (!o) fail("No such order");
  const step = Math.min(STATUSES.length - 1, Math.floor((now() - o.created_at) / STEP_MS));
  return { order_id: o.id as string, status: o.cancelled ? "CANCELLED" : STATUSES[step], total: o.total as number };
}
export async function cancel(u: any, id: string) {
  const o = await track(u, id);
  if (!["PLACED", "ACCEPTED"].includes(o.status)) fail(`Cannot cancel an order that is ${o.status}`);
  await q("update orders set cancelled=true where id::text=$1 and user_id=$2", [id, u.id]);
  return { ...o, status: "CANCELLED" };
}
