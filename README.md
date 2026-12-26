# Twiggy Genie

Food ordering over MCP (Streamable HTTP) and Genie, Twiggy's own streaming web chat agent — with all safety rules enforced in code.

## Live URLs
- **Genie Web App (Vercel):** https://twiggy-genie-henna-mu.vercel.app/
- **Commerce API & MCP Server (Render):** https://twiggy-genie-a2ty.onrender.com
- **MCP Endpoint:** https://twiggy-genie-a2ty.onrender.com/mcp
- **Health Check:** `GET https://twiggy-genie-a2ty.onrender.com/health` → `{"ok":true}`

## Requirements
- **Node.js `24.x`** (pinned in `engines` in both `package.json` and `web/package.json`; set `NODE_VERSION=24` on Render).
- Optional: Neon Postgres (`DATABASE_URL`). Without it, an in-memory PGlite database is seeded automatically on startup.

## Local setup
```bash
# 1. API + MCP server (port 3000)
cp .env.example .env
npm install
npm test
npm start

# 2. Genie web app (port 3001, rewrites /api/* to API_URL)
cd web
npm install
npm run dev
```

Key environment variables (copy from [.env.example](.env.example); never commit `.env`):
- `DATABASE_URL` — Neon Postgres connection string (`?sslmode=require`). Leave unset locally to use PGlite.
- `PORT` — API/MCP port (default `3000`).
- `NODE_ENV` — `production` on Render; leave unset locally.
- `COOKIE_SECURE` — set `false` for local HTTP dev **only**; leave **unset** (or `true`) in production HTTPS.
- `TRUST_PROXY` — reverse proxy hop count (default `1`). See **Measuring `TRUST_PROXY`** below.
- `FIXED_NOW` — ISO-8601 clock override for tests/evals **only**. **Leave unset in production.**
- `SIM_STEP_SEC` — seconds per order status step (default `60`).
- `LLM_PROVIDER` — `groq` or `gemini`.
- `GROQ_MODEL` — `openai/gpt-oss-120b` (tool-calling model used in evals) and `GROQ_API_KEY`.
- `GEMINI_MODEL` and `GEMINI_API_KEY` (when `LLM_PROVIDER=gemini`).
- `AGENT_MAX_STEPS` — max tool steps per chat turn (default `8`).
- `EVAL_TOKEN_RATE_LIMIT`, `LOGIN_RATE_LIMIT`, `SIGNUP_RATE_LIMIT`, `CHAT_RATE_LIMIT` (optional overrides).
- `API_URL` (in `web/`) — backend URL used by Next.js `/api/*` rewrites (evaluated at **build time** on Vercel).

## Test token (eval contract)
```bash
curl -X POST https://twiggy-genie-a2ty.onrender.com/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```
Returns `{"token":"..."}` usable as `Authorization: Bearer <token>` on `/mcp`. Unknown allergens are rejected (`400`); synonyms (`groundnut`, `milk`, `wheat`, `cashew`, `prawn`, `nut`/`nuts`) are normalized.

## MCP client setup
- **MCP Inspector:** Run `npx @modelcontextprotocol/inspector`, select **Streamable HTTP**, URL `http://localhost:3000/mcp` (or your Render `/mcp` URL), header `Authorization: Bearer <token>`.
- **Claude Desktop / Cursor:** Configure a Streamable HTTP / remote MCP server pointing to `<base-url>/mcp` with header `Authorization: Bearer <token>`. You can also sign up in Genie and create/revoke personal MCP tokens on `/tokens`.
- **Tools:** `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.

## Postgres concurrency check (separate Neon test branch only)
`npm test` always runs on isolated in-memory PGlite. To verify migrations, row locks, transactions, rollback, and concurrent `addToCart` / `place` / `cancel` against real Postgres, point `TEST_DATABASE_URL` at a **separate Neon `test` branch** (never production) and pass explicit confirmation:

```bash
TEST_DATABASE_URL="postgres://..." CONFIRM_TEST_DB=yes npm run test:pg
# or pass --confirm-test-db
```

## Measuring `TRUST_PROXY` safely
Direct calls (`/mcp`, `/api/eval/token`) and Vercel-rewritten calls (`/api/*`) can traverse different numbers of proxies:
- Start with `TRUST_PROXY=1` (safe conservative default; never use `true`).
- **Verify spoofed `X-Forwarded-For` cannot bypass limits (zero extra code):**
  1. **Direct to Render:** Send repeated `POST https://<render>/api/eval/token` requests while changing a fake header (`X-Forwarded-For: 198.51.100.1`, `.2`, `.3`, ...). Once you pass `EVAL_TOKEN_RATE_LIMIT`, it **must** return `429`. If changing the fake header avoids `429`, `TRUST_PROXY` is **too high** — lower it by `1`.
  2. **Through Vercel:** Send repeated `POST https://<vercel>/api/auth/login` requests for the **same email** while changing fake `X-Forwarded-For` prefixes. It **must** return `429` once `LOGIN_RATE_LIMIT` is reached.
- Because `login` limits by **`email + IP`**, shared proxy IPs do not lock out other accounts, and a single attacker cannot bypass limits for a target email by spoofing `X-Forwarded-For`.

## Eval results
> **PLACEHOLDER — Final eval results pending.**
> Baseline and rerun artifacts are tracked in `eval/baseline.jsonl`, `eval/baseline-corrected.jsonl`, and `eval/summary.json` (git-ignored raw traces live in `eval/traces/`).
> Replace this block once the full post-fix eval run finishes, with: model (`openai/gpt-oss-120b`), provider (`groq`), `FIXED_NOW`, date, scored count, pass/fail/`not_exercised`/`infra_error`, task success rate, constraint violations, average tool calls, latency, tokens, estimated cost, and one recorded failure + fix.

## Known limits
- Rate limits (`eval/token`, `login`, `signup`, `chat`) are stored in memory per process and reset on restart.
- Render free-tier web services sleep when idle (~30–60s cold start).
- No email verification, password reset, or paid geocoding (coordinates default to the city centre).
- ETA uses straight-line Haversine distance at 20 km/h plus `prep_minutes`.
- Restaurant descriptions are never loaded or sent to a model.
- External MCP clients rely on their own human-approval prompts; Genie enforces human confirmation (plus double confirmation above ₹2,000) in server code.
