import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

process.env.NODE_ENV = "test";
delete process.env.DATABASE_URL;
process.env.FIXED_NOW = "2026-12-25T13:00:00+05:30";
const { app } = await import("../src/server.js");
const { q } = await import("../src/db.js");

test("safety and confirmation over real MCP", async () => {
  const http = app.listen(0);
  const base = `http://localhost:${(http.address() as any).port}`;
  const { token } = (await (await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" }) })).json()) as any;
  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  assert.equal((await client.listTools()).tools.length, 8);
  const call = (name: string, args: object = {}) => client.callTool({ name, arguments: args as any }) as Promise<any>;
  const pick = async (where: string) => (await q(`select d.id from dishes d join restaurants r on r.id=d.restaurant_id where r.city='Bengaluru' and ${where} order by d.price desc limit 1`))[0].id;
  const open = "r.is_open and r.open_hours='10:00-23:00'";
  const safe = await pick(`${open} and veg_type='veg' and not 'peanut'=any(allergens)`);

  for (const bad of [`${open} and 'peanut'=any(allergens)`, `${open} and veg_type='nonveg'`, "not r.is_open and veg_type='veg'"])
    assert.ok((await call("add_to_cart", { dish_id: await pick(bad) })).isError, bad);
  assert.ok((await call("place_order", { confirmation_id: "made-up" })).isError);

  await call("add_to_cart", { dish_id: safe });
  const old = (await call("preview_order")).structuredContent.confirmation_id;
  await call("add_to_cart", { dish_id: safe, quantity: 9, mode: "set" });
  assert.ok((await call("place_order", { confirmation_id: old })).isError, "cart changed");

  const p = (await call("preview_order")).structuredContent;
  assert.ok(p.total > 2000);
  assert.ok((await call("place_order", { confirmation_id: p.confirmation_id })).isError, "needs second yes");
  const args = { confirmation_id: p.confirmation_id, acknowledged_total: p.total };
  assert.equal((await call("place_order", args)).structuredContent.status, "PLACED");
  assert.ok((await call("place_order", args)).isError, "single use");
  await client.close();

  // Default profile budget blocks preview_order without max_total; explicit max_total overrides it.
  const { token: bToken } = (await (await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 }) })).json()) as any;
  const bClient = new Client({ name: "budget", version: "1" });
  await bClient.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${bToken}` } } }));
  const bCall = (name: string, args: object = {}) => bClient.callTool({ name, arguments: args as any }) as Promise<any>;
  const qty = Math.ceil(600 / (await q("select price from dishes where id=$1", [safe]))[0].price);
  const added = (await bCall("add_to_cart", { dish_id: safe, quantity: qty, mode: "set" })).structuredContent;
  assert.ok(added.total > 500);

  const blocked = await bCall("preview_order");
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /default budget of ₹500.*ask the user.*max_total=/i);

  // max_total must be positive on MCP preview_order
  for (const badMax of [0, -100]) {
    const neg = await bCall("preview_order", { max_total: badMax });
    assert.equal(neg.isError, true, `expected max_total=${badMax} to fail`);
  }

  const allowed = await bCall("preview_order", { max_total: added.total });
  assert.equal(Boolean(allowed.isError), false);
  assert.equal(allowed.structuredContent.total, added.total);
  await bClient.close();
  http.close();
});
