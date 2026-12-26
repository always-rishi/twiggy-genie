// Opt-in Postgres concurrency & migration test against a SEPARATE Neon test branch.
// NEVER run against production. Requires TEST_DATABASE_URL AND explicit confirmation.
import assert from "node:assert/strict";

const testUrl = process.env.TEST_DATABASE_URL?.trim();
const confirmed = process.env.CONFIRM_TEST_DB === "yes" || process.argv.includes("--confirm-test-db");

if (!testUrl) {
  console.error("ERROR: Set TEST_DATABASE_URL to your separate Neon test branch URL.");
  process.exit(1);
}
if (!confirmed) {
  console.error("ERROR: Refusing to run without explicit confirmation that TEST_DATABASE_URL is a test branch.");
  console.error("Re-run with CONFIRM_TEST_DB=yes or --confirm-test-db.");
  process.exit(1);
}
if (process.env.DATABASE_URL && process.env.DATABASE_URL.trim() === testUrl) {
  console.error("ERROR: TEST_DATABASE_URL matches DATABASE_URL. Refusing to run against the same database.");
  process.exit(1);
}

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = testUrl;
process.env.FIXED_NOW = "2026-12-25T13:00:00+05:30";
process.env.SIM_STEP_SEC = "60";

const { init, migrate, q } = await import("../src/db.js");
const s = await import("../src/service.js");

const createdUserIds: string[] = [];

async function cleanup() {
  for (const id of createdUserIds) {
    await q("delete from orders where user_id=$1", [id]);
    await q("delete from previews where user_id=$1", [id]);
    await q("delete from cart_exclusions where user_id=$1", [id]);
    await q("delete from cart_items where user_id=$1", [id]);
    await q("delete from mcp_tokens where user_id=$1", [id]);
    await q("delete from sessions where user_id=$1", [id]);
    await q("delete from users where id=$1", [id]);
  }
}

let failed = false;
try {
  console.log("1. Running init() and repeatable migrate()...");
  await init();
  await migrate();
  const versions = (await q<{ version: number }>("select version from schema_migrations order by version")).map((r) => r.version);
  assert.deepEqual(versions, [1, 2, 3], `Expected migrations [1,2,3], got ${JSON.stringify(versions)}`);
  assert.equal((await q("select count(*)::int as n from restaurants"))[0].n, 120);
  assert.equal((await q("select count(*)::int as n from dishes"))[0].n, 3000);

  const tok = await s.createUser({ diet: "nonveg", allergens: [], city: "Bengaluru" });
  const u = await s.authenticate(tok);
  createdUserIds.push(u.id);

  const rs = await q("select id from restaurants where city='Bengaluru' and is_open and open_hours='10:00-23:00' order by id limit 2");
  const [d1] = await q("select id from dishes where restaurant_id=$1 and price<=500 limit 1", [rs[0].id]);
  const [d2] = await q("select id from dishes where restaurant_id=$1 and price<=500 limit 1", [rs[1].id]);

  console.log("2. Concurrent addToCart from two different restaurants...");
  const mix = await Promise.allSettled([s.addToCart(u, d1.id, 1, "add"), s.addToCart(u, d2.id, 1, "add")]);
  assert.equal(mix.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(mix.filter((r) => r.status === "rejected").length, 1);
  const winningDish = (await s.cart(u)).items[0].dish_id;

  console.log("3. Concurrent addToCart increments (no lost updates)...");
  await Promise.all(Array.from({ length: 5 }, () => s.addToCart(u, winningDish, 1, "add")));
  assert.equal((await s.cart(u)).items[0].qty, 6);

  console.log("4. Transaction rollback on mid-place failure...");
  await s.addToCart(u, winningDish, 1, "set");
  const pRoll = await s.preview(u);
  const fnName = `fail_order_insert_${Date.now()}`;
  const trgName = `fail_order_insert_trg_${Date.now()}`;
  await q(`create function ${fnName}() returns trigger as $$ begin raise exception 'pg-rollback-boom'; end; $$ language plpgsql`);
  await q(`create trigger ${trgName} before insert on orders for each row execute function ${fnName}()`);
  try {
    await assert.rejects(() => s.place(u, pRoll.confirmation_id), /pg-rollback-boom/);
  } finally {
    await q(`drop trigger if exists ${trgName} on orders`);
    await q(`drop function if exists ${fnName}()`);
  }
  assert.equal((await q("select used from previews where id=$1", [pRoll.confirmation_id]))[0].used, false);
  assert.equal((await s.cart(u)).items.length, 1);

  console.log("5. Concurrent place() with same confirmation_id...");
  const placed = await Promise.allSettled([s.place(u, pRoll.confirmation_id), s.place(u, pRoll.confirmation_id)]);
  assert.equal(placed.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(placed.filter((r) => r.status === "rejected").length, 1);
  const [order] = await q("select id from orders where user_id=$1", [u.id]);
  assert.ok(order);

  console.log("6. Concurrent atomic cancel()...");
  const cancelled = await Promise.allSettled([s.cancel(u, order.id), s.cancel(u, order.id)]);
  assert.equal(cancelled.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(cancelled.filter((r) => r.status === "rejected").length, 1);
  assert.equal((await s.track(u, order.id)).status, "CANCELLED");

  console.log("ALL Neon Postgres concurrency checks PASSED.");
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  await cleanup().catch((e) => { failed = true; console.error("Cleanup error:", e); });
  process.exit(failed ? 1 : 0);
}
