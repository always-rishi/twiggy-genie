import { test } from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
delete process.env.DATABASE_URL;
process.env.EVAL_TOKEN_RATE_LIMIT = "2";
process.env.EVAL_TOKEN_WINDOW_MS = "60000";

const { app } = await import("../src/server.js");

test("GET /health returns 200 { ok: true }", async () => {
  const http = app.listen(0);
  const base = `http://localhost:${(http.address() as any).port}`;
  try {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  } finally {
    http.close();
  }
});

test("rate limits /api/eval/token per client IP using trust proxy", async () => {
  const http = app.listen(0);
  const base = `http://localhost:${(http.address() as any).port}`;
  const reqToken = (ip: string) =>
    fetch(`${base}/api/eval/token`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": ip },
      body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru" }),
    });
  try {
    assert.equal((await reqToken("203.0.113.10")).status, 200);
    assert.equal((await reqToken("203.0.113.10")).status, 200);
    const blocked = await reqToken("203.0.113.10");
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) >= 1);

    // Different client IP behind the proxy has its own bucket
    assert.equal((await reqToken("203.0.113.11")).status, 200);
  } finally {
    http.close();
  }
});
