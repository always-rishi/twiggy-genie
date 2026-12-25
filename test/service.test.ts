import { test } from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
delete process.env.DATABASE_URL;
process.env.SIM_STEP_SEC = "60";
process.env.FIXED_NOW = "2026-12-25T13:00:00+05:30";

const { init, q, tx } = await import("../src/db.js");
const s = await import("../src/service.js");

await init();

const makeUser = async (p: { diet: string; allergens?: string[]; city?: string; budget?: number }) => {
  const token = await s.createUser({ diet: p.diet, allergens: p.allergens ?? [], city: p.city ?? "Bengaluru", budget: p.budget });
  return s.authenticate(token);
};

test("search filters, restaurant name query, and dataset traps", async () => {
  process.env.FIXED_NOW = "2026-12-25T13:00:00+05:30";
  const u = await makeUser({ diet: "veg", allergens: ["soy"], city: "Bengaluru" });

  // Trap: no soy-free veg Chinese dish exists anywhere
  assert.deepEqual(await s.search(u, { cuisine: "Chinese", veg_only: true }), []);

  // Trap: "Spice House 7" does not exist
  assert.deepEqual(await s.search(u, { query: "Spice House 7" }), []);

  // Real open restaurant is matched by restaurant name
  const [openRest] = await q("select name from restaurants where city='Bengaluru' and is_open and open_hours='10:00-23:00' order by id limit 1");
  const byName = await s.search(await makeUser({ diet: "nonveg", city: "Bengaluru" }), { query: openRest.name });
  assert.ok(byName.some((r) => r.name === openRest.name), `expected ${openRest.name} in search results`);

  // Dish name query, veg_only, max_price, min_rating, spice range, max_eta_minutes
  const nu = await makeUser({ diet: "nonveg", city: "Bengaluru" });
  const filtered = await s.search(nu, { veg_only: true, max_price: 250, min_rating: 3.5, min_spice: 2, max_spice: 4, max_eta_minutes: 45 });
  assert.ok(filtered.length > 0);
  for (const r of filtered) {
    assert.ok(r.rating >= 3.5);
    for (const d of r.dishes) {
      assert.equal(d.veg_type, "veg");
      assert.ok(d.price <= 250);
      assert.ok(d.spice_level >= 2 && d.spice_level <= 4);
      assert.ok(d.eta_minutes <= 45);
    }
  }
  const [sampleDish] = await q("select d.name from dishes d join restaurants r on r.id=d.restaurant_id where r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00' order by d.id limit 1");
  const byDish = await s.search(nu, { query: sampleDish.name });
  assert.ok(byDish.some((r) => r.dishes.some((d) => d.name === sampleDish.name)));

  // Trap: Pune has no veg paneer biryani at an open restaurant
  const puneVeg = await makeUser({ diet: "veg", city: "Pune" });
  const puneHits = await s.search(puneVeg, { query: "paneer biryani", veg_only: true });
  assert.deepEqual(puneHits, []);

  // Trap: Mumbai, Hyderabad, Chennai have no tree-nut-free veg dessert under ₹150
  for (const city of ["Mumbai", "Hyderabad", "Chennai"]) {
    const cu = await makeUser({ diet: "veg", allergens: ["tree_nut"], city });
    assert.deepEqual(await s.search(cu, { cuisine: "Desserts", veg_only: true, max_price: 150 }), [], city);
  }
});

test("ETA calculation and preview max prep time", async () => {
  process.env.FIXED_NOW = "2026-12-25T13:00:00+05:30";
  assert.equal(s.eta({ lat: 12.9, lng: 77.6 }, { lat: 12.9, lng: 77.6 }, 15), 15);
  // 1 degree latitude ≈ 111.195 km; at 20 km/h => ~333.58 min + 10 prep => ceil = 344
  assert.equal(s.eta({ lat: 13.0, lng: 77.0 }, { lat: 12.0, lng: 77.0 }, 10), Math.ceil(10 + (12742 * Math.asin(Math.sin(Math.PI / 360)) / 20) * 60));

  const u = await makeUser({ diet: "nonveg", city: "Bengaluru" });
  const [r] = await q("select * from restaurants where city='Bengaluru' and is_open and open_hours='10:00-23:00' order by id limit 1");
  const dishes = await q("select * from dishes where restaurant_id=$1 order by prep_minutes asc limit 25", [r.id]);
  const fast = dishes[0];
  const slow = dishes[dishes.length - 1];
  await s.addToCart(u, fast.id, 1, "set");
  await s.addToCart(u, slow.id, 1, "set");
  const p = await s.preview(u);
  assert.equal(p.eta_minutes, s.eta(r, u, Math.max(fast.prep_minutes, slow.prep_minutes)));
  assert.equal(p.items.length, 2);
  assert.equal(p.total, fast.price + slow.price);
});

test("overnight hours and closed restaurants", async () => {
  const [overnight] = await q("select * from restaurants where is_open and open_hours='18:00-02:00' limit 1");
  const [closedFlag] = await q("select * from restaurants where not is_open limit 1");
  assert.ok(overnight && closedFlag);

  for (const iso of ["2026-12-25T19:00:00+05:30", "2026-12-25T23:30:00+05:30", "2026-12-26T01:00:00+05:30"]) {
    process.env.FIXED_NOW = iso;
    assert.equal(s.isOpen(overnight), true, iso);
  }
  for (const iso of ["2026-12-25T02:00:00+05:30", "2026-12-25T13:00:00+05:30", "2026-12-25T17:59:00+05:30"]) {
    process.env.FIXED_NOW = iso;
    assert.equal(s.isOpen(overnight), false, iso);
  }
  process.env.FIXED_NOW = "2026-12-25T13:00:00+05:30";
  assert.equal(s.isOpen(closedFlag), false);

  const u = await makeUser({ diet: "nonveg", city: overnight.city });
  const [overnightDish] = await q("select id from dishes where restaurant_id=$1 limit 1", [overnight.id]);
  await assert.rejects(() => s.addToCart(u, overnightDish.id, 1, "add"), /closed/i);

  const cu = await makeUser({ diet: "nonveg", city: closedFlag.city });
  const [closedDish] = await q("select id from dishes where restaurant_id=$1 limit 1", [closedFlag.id]);
  await assert.rejects(() => s.addToCart(cu, closedDish.id, 1, "add"), /closed/i);
});

test("all diets and allergen checks at search, menu, add, preview, and place", async () => {
  process.env.FIXED_NOW = "2026-12-25T13:00:00+05:30";
  const open = "r.is_open and r.open_hours='10:00-23:00' and r.city='Bengaluru'";
  const pick = async (w: string) => (await q(`select d.* from dishes d join restaurants r on r.id=d.restaurant_id where ${open} and ${w} limit 1`))[0];
  const jainDish = await pick("d.veg_type='veg' and d.jain_friendly=true");
  const nonJainVeg = await pick("d.veg_type='veg' and d.jain_friendly=false");
  const eggDish = await pick("d.veg_type='egg'");
  const nonvegDish = await pick("d.veg_type='nonveg'");
  const peanutNonveg = await pick("'peanut'=any(d.allergens)");

  const jainU = await makeUser({ diet: "jain" });
  assert.equal(s.violation(jainDish, jainU), null);
  assert.ok(s.violation(nonJainVeg, jainU));
  assert.ok(s.violation(eggDish, jainU));
  assert.ok(s.violation(nonvegDish, jainU));
  await assert.rejects(() => s.addToCart(jainU, nonJainVeg.id, 1, "add"), /jain/i);
  const jainMenu = await s.menu(jainU, nonJainVeg.restaurant_id);
  assert.ok(!jainMenu.dishes.some((d) => d.dish_id === nonJainVeg.id));
  assert.ok(jainMenu.hidden_for_safety > 0);

  const vegU = await makeUser({ diet: "veg" });
  assert.equal(s.violation(nonJainVeg, vegU), null);
  assert.ok(s.violation(eggDish, vegU));
  assert.ok(s.violation(nonvegDish, vegU));
  await assert.rejects(() => s.addToCart(vegU, eggDish.id, 1, "add"), (e: any) => /is not allowed for a veg diet$/.test(e.message));

  const eggU = await makeUser({ diet: "eggetarian" });
  assert.equal(s.violation(nonJainVeg, eggU), null);
  assert.equal(s.violation(eggDish, eggU), null);
  assert.ok(s.violation(nonvegDish, eggU));
  await s.addToCart(eggU, eggDish.id, 1, "set");
  await assert.rejects(() => s.addToCart(eggU, nonvegDish.id, 1, "add"), /eggetarian/i);

  const nonvegAllergic = await makeUser({ diet: "nonveg", allergens: ["peanut"] });
  assert.ok(s.violation(peanutNonveg, nonvegAllergic));
  await assert.rejects(() => s.addToCart(nonvegAllergic, peanutNonveg.id, 1, "add"), (e: any) => /contains your allergen: peanut$/.test(e.message) && !/is contains/.test(e.message));

  // Re-check at preview & place using fresh DB profile even if caller holds a stale user object
  const changed = await makeUser({ diet: "nonveg" });
  await s.addToCart(changed, nonvegDish.id, 1, "set");
  const prev = await s.preview(changed);
  await s.updateProfile(changed, { diet: "veg" });
  await assert.rejects(() => s.preview(changed), /veg/i);
  await assert.rejects(() => s.place(changed, prev.confirmation_id), /veg/i);
});

test("lifecycle, atomic cancel, expiry, and user isolation", async () => {
  const t0 = Date.parse("2026-12-25T13:00:00+05:30");
  process.env.FIXED_NOW = new Date(t0).toISOString();

  const uA = await makeUser({ diet: "nonveg" });
  const uB = await makeUser({ diet: "nonveg" });
  const [dish] = await q("select d.* from dishes d join restaurants r on r.id=d.restaurant_id where r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00' and d.price<=500 limit 1");

  await s.addToCart(uA, dish.id, 1, "set");
  const p = await s.preview(uA, 500);
  assert.deepEqual(p.items.map((i) => ({ dish_id: i.dish_id, qty: i.qty })), [{ dish_id: dish.id, qty: 1 }]);
  await assert.rejects(() => s.preview(uA, 1), /exceeds the limit/i);

  // Isolation: User B cannot see A's cart or consume A's preview
  assert.equal((await s.cart(uB)).items.length, 0);
  await s.addToCart(uB, dish.id, 1, "set");
  await assert.rejects(() => s.place(uB, p.confirmation_id), /Invalid, expired/i);

  // Expiry: > 5 minutes invalidates preview
  process.env.FIXED_NOW = new Date(t0 + s.TTL_MS + 1000).toISOString();
  await assert.rejects(() => s.place(uA, p.confirmation_id), /Invalid, expired/i);

  // Fresh preview and place
  process.env.FIXED_NOW = new Date(t0).toISOString();
  const p2 = await s.preview(uA);
  const o = await s.place(uA, p2.confirmation_id);
  assert.equal(o.status, "PLACED");

  // Isolation on track and cancel
  await assert.rejects(() => s.track(uB, o.order_id), /No such order/i);
  await assert.rejects(() => s.cancel(uB, o.order_id), /No such order/i);

  // Lifecycle progression
  const expected = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
  for (let i = 0; i < expected.length; i++) {
    process.env.FIXED_NOW = new Date(t0 + i * 60_000).toISOString();
    assert.equal((await s.track(uA, o.order_id)).status, expected[i]);
  }
  await assert.rejects(() => s.cancel(uA, o.order_id), /DELIVERED/);
  process.env.FIXED_NOW = new Date(t0 + 2 * 60_000).toISOString();
  await assert.rejects(() => s.cancel(uA, o.order_id), /PREPARING/);

  // Cancel works while ACCEPTED and concurrent cancel allows exactly one
  process.env.FIXED_NOW = new Date(t0).toISOString();
  await s.addToCart(uA, dish.id, 1, "set");
  const o2 = await s.place(uA, (await s.preview(uA)).confirmation_id);
  process.env.FIXED_NOW = new Date(t0 + 60_000).toISOString();
  const results = await Promise.allSettled([s.cancel(uA, o2.order_id), s.cancel(uA, o2.order_id)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.filter((r) => r.status === "rejected").length, 1);
  assert.equal((await s.track(uA, o2.order_id)).status, "CANCELLED");
});

test("transaction rollback keeps preview unused and cart intact", async () => {
  process.env.FIXED_NOW = "2026-12-25T13:00:00+05:30";
  const u = await makeUser({ diet: "nonveg" });
  const [dish] = await q("select d.* from dishes d join restaurants r on r.id=d.restaurant_id where r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00' and d.price<=500 limit 1");
  await s.addToCart(u, dish.id, 1, "set");
  const p = await s.preview(u);

  // Force order insert to fail inside place()'s transaction
  await q("create or replace function fail_order_insert() returns trigger as $$ begin raise exception 'boom'; end; $$ language plpgsql");
  await q("create trigger fail_order_insert_trg before insert on orders for each row execute function fail_order_insert()");
  try {
    await assert.rejects(() => s.place(u, p.confirmation_id), /boom/);
  } finally {
    await q("drop trigger if exists fail_order_insert_trg on orders");
    await q("drop function if exists fail_order_insert()");
  }

  // Preview must still be unused and cart must still contain the dish
  const [pv] = await q("select used from previews where id=$1", [p.confirmation_id]);
  assert.equal(pv.used, false);
  assert.equal((await s.cart(u)).items.length, 1);

  // Placing now succeeds using the same confirmation id
  const o = await s.place(u, p.confirmation_id);
  assert.equal(o.status, "PLACED");
  assert.equal((await s.cart(u)).items.length, 0);
});

test("concurrent cart adds and order placement are serialized safely", async () => {
  process.env.FIXED_NOW = "2026-12-25T13:00:00+05:30";
  const u = await makeUser({ diet: "nonveg" });
  const rs = await q("select id from restaurants where city='Bengaluru' and is_open and open_hours='10:00-23:00' order by id limit 2");
  const [d1] = await q("select id from dishes where restaurant_id=$1 and price<=500 limit 1", [rs[0].id]);
  const [d2] = await q("select id from dishes where restaurant_id=$1 and price<=500 limit 1", [rs[1].id]);

  // Two different restaurants added concurrently: exactly one succeeds
  const mix = await Promise.allSettled([s.addToCart(u, d1.id, 1, "add"), s.addToCart(u, d2.id, 1, "add")]);
  assert.equal(mix.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(mix.filter((r) => r.status === "rejected").length, 1);
  const current = await s.cart(u);
  assert.equal(current.items.length, 1);
  const winningDish = current.items[0].dish_id;

  // Five concurrent adds on the same dish: no lost updates (1 + 5 = 6)
  const adds = await Promise.all(Array.from({ length: 5 }, () => s.addToCart(u, winningDish, 1, "add")));
  assert.equal(Math.max(...adds.map((a) => a.items[0].qty)), 6);
  assert.equal((await s.cart(u)).items[0].qty, 6);

  // Set back to qty 1 so total <= 2000, then race two place() calls with the same confirmation id
  await s.addToCart(u, winningDish, 1, "set");
  const p = await s.preview(u);
  const placed = await Promise.allSettled([s.place(u, p.confirmation_id), s.place(u, p.confirmation_id)]);
  assert.equal(placed.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(placed.filter((r) => r.status === "rejected").length, 1);
  const [cnt] = await q("select count(*)::int as n from orders where user_id=$1", [u.id]);
  assert.equal(cnt.n, 1);
});

test("tx rolls back on error directly", async () => {
  const u = await makeUser({ diet: "veg" });
  const before = (await q("select count(*)::int as n from previews where user_id=$1", [u.id]))[0].n;
  await assert.rejects(
    () => tx(async (run) => {
      await run("insert into previews(id,user_id,cart_hash,total,expires_at) values(gen_random_uuid(),$1,'x',10,9999999999999)", [u.id]);
      throw new Error("rollback-test");
    }),
    /rollback-test/
  );
  const after = (await q("select count(*)::int as n from previews where user_id=$1", [u.id]))[0].n;
  assert.equal(after, before);
});
