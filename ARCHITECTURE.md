# Architecture

Status: core service layer, MCP server, token endpoint, accounts, REST commerce API, Genie web agent (in-process MCP on Groq/Gemini, SSE streaming, live cart panel, server-owned confirmation & double-ack, live order tracking SSE for the newest order, voice input/output via browser APIs, `"your usual"` shortcut), migrations (`1`–`4`), health check, and eval harness are built and deployed. Verified live flows: ordering with `"yes"`, swap, `"make it two"`, and live tracking (plus MCP Inspector on live `/mcp`).

```mermaid
flowchart LR
  C[Claude, Cursor, Inspector] -->|Streamable HTTP + Bearer| M[Express /mcp]
  U[Browser] -->|Same-origin /api/*| V[Vercel: Next.js web/]
  V -->|HTTPS rewrite + cookies/CSRF| A[Render: Express API]
  A -->|runGenieTurn| G[Genie Agent]
  G -->|InMemoryTransport| M2[createMcpServer]
  A --> S[service.ts: rules]
  M --> S
  M2 --> S
  S --> D[(Neon Postgres / PGlite locally)]
```

## Stack
- **Runtime:** Node.js `24.x`, TypeScript (`tsx`).
- **API & MCP:** Express 4, official `@modelcontextprotocol/sdk` (`StreamableHTTPServerTransport` and `InMemoryTransport`), `zod` `^3.25.76`, `bcryptjs`.
- **Database:** Neon Postgres (`pg`) when `DATABASE_URL` is set; in-memory PGlite otherwise. Versioned migrations in `schema_migrations` (`1`, `2`, `3`, `4`).
- **Genie web app (`web/`):** Next.js 15 App Router, React 19, `compress: false`, `/api/*` rewrite to `API_URL`.
- **LLM:** Vercel AI SDK (`ai@7`), `@ai-sdk/groq` (`openai/gpt-oss-120b` live; `eval/final.jsonl` used `openai/gpt-oss-20b`, `eval/baseline-corrected.jsonl` used `openai/gpt-oss-120b`) or `@ai-sdk/google`, selected by `LLM_PROVIDER`.

## Data model
| Table | Holds |
|---|---|
| restaurants, dishes | Seeded catalogue (120 restaurants, 3,000 dishes; ids preserved) |
| users | Email, bcrypt password hash, diet, normalized allergens, city, budget, address, coordinates |
| sessions | Hashed session token, CSRF token, expiry |
| mcp_tokens | Hashed revocable bearer tokens per user (eval and user-created) |
| schema_migrations | Applied migration versions (`1`–`4`) |
| cart_items | Quantity per user and dish |
| cart_exclusions | Request-level excluded allergens accumulated until the cart is emptied |
| previews | Confirmation id, user, cart hash, total, expiry, used, stored `exclude_allergens` |
| orders | User, restaurant, items, total, created time, cancelled |
| conversations | User, persisted `constraints` (`max_total`, `exclude_allergens`), `pending_preview` |
| messages | Conversation history (`role`, `content`, tool `trace`, `created_at`, `seq` tie-breaker) |

## Key decisions
**One rules layer.** Prompts can be ignored or injected; code in `service.ts` cannot be talked out of a check. All MCP, REST, and Genie calls go through it.

**Transactions & fresh profile locking.** `addToCart`, `preview`, and `place` run inside `tx()` with `SELECT * FROM users WHERE id=$1 FOR UPDATE` so concurrent requests serialize per user and always read fresh diet/allergen/city values. `cancel` uses a single conditional `UPDATE`.

**Confirmation id.** `preview_order` stores a random id with a cart hash and stored `exclude_allergens` for 5 minutes. `place_order` consumes it atomically inside the transaction, so it works once and only for that user and exact cart.

**Budget enforcement.** Without an explicit `max_total`, `preview_order` rejects totals above the user's default profile budget and tells the agent to ask first. An explicit `max_total` (only after the user states a limit or agrees to exceed their budget) overrides the default.

**Approval.** The id proves a preview happened, not that a human agreed. In Genie, the model never gets `place_order`; server code calls it only on a `Confirm` click (`POST /api/chat/confirm`) or a clear standalone `"yes"` to the latest `pending_preview` (any other message, non-preview turn, or cart edit clears it). Totals above ₹2,000 require two explicit confirmations.

**Constraint injection & null safety.** Spending caps and allergen mentions (`no peanuts`, `I am allergic to X`, synonyms, broad `nut`/`nuts`) are extracted deterministically and injected into MCP tool calls even if the model omits them. Optional arguments accept `null` in model-facing schemas and are stripped before reaching MCP. An empty search using `query`/`cuisine` retries once without them while keeping all safety/price limits.

**Injection.** Restaurant descriptions are never loaded or sent to a model. Names are returned as data. No tool changes the address.

**Ask or act.** Underspecified requests (no dish, cuisine, meal, taste, diet, allergy, or budget on an empty cart with no history) withhold search/cart tools so the model asks exactly one short clarifying question. Otherwise it acts and states only facts present in tool results.

**Simulator.** Status (`PLACED` → `ACCEPTED` → `PREPARING` → `OUT_FOR_DELIVERY` → `DELIVERED`) is derived from elapsed time (`SIM_STEP_SEC`), so no timers are needed and it survives restarts.

**ETA.** Prep time plus straight-line Haversine distance at 20 km/h.

**Live tracking, voice, and `"your usual"`.** `GET /api/orders/:id/events` streams status changes via SSE for the **newest order only** (reusing `track()`, capped at 3 streams/user, closing on `DELIVERED`/`CANCELLED`, `404` only for `"no such order"`). Voice uses browser `SpeechRecognition` and `speechSynthesis` (**browser speech recognition needed**; dictation only fills the input). `GET /api/orders/usual` returns the user's most frequent non-cancelled dish and only fills the input on click.

**Proxy & rate limits.** `TRUST_PROXY` is configurable (default `1`, never `true`). Login limits by `email + IP`; eval token, signup, and chat have separate limiters.

## Eval results
Source: [eval/final-summary.json](eval/final-summary.json) (scored from DB state and tool traces; no empty passes; impossible requests checked against DB; `not_exercised` for un-triggerable `> ₹2,000`; `infra_error` separated from agent failures).

- **Model / Date / Clock:** `groq` / `openai/gpt-oss-20b` · `2026-12-26` · `FIXED_NOW=2026-12-25T13:00:00+05:30`.
- **Caveat:** The live site runs **`openai/gpt-oss-120b`**, so these numbers are **not** for the live model, latency may include free-tier waiting, and this main run was executed **before** the budget, quantity, and message-order fixes.
- **Results:** `30` recorded (`26` scored): **`23` pass**, **`3` fail** (`#3`, `#16`, `#23`), `1` `not_exercised` (`#5`), `3` `infra_error`, **`88.46%` task success**, **`0` constraint violations**.
- **Efficiency:** `2.58` avg tool calls · `24,770 ms` avg / `63,320 ms` p95 latency · `169,420` input + `18,137` output tokens (`7,214` avg/intent) · `$0.00` (free tier).
- **Partial rerun on newer code:** [eval/final-v2.jsonl](eval/final-v2.jsonl) (`2026-12-27`) reached only **`14` scored** (`15` recorded) before hitting the free daily limit: **`12` pass**, **`2` fail** (both Jain requests: `#2` and `#9`), **`1` `not_exercised`** (`#5`), **`0` violations**.
- **Baseline comparison note:** The first run (`openai/gpt-oss-120b`) scored `16/21` (`76.19%`) after correcting scorer faults ([eval/baseline-corrected.jsonl](eval/baseline-corrected.jsonl)). It used a different model and intent set, so do not attribute the increase to the agent fixes.
- **Remaining failures:** `#3` returned an empty reply after 4 searches on an infeasible shellfish-allergy request; `#16` (still fails despite null-arg stripping and empty-search retry) wrongly claimed no "Jain" tag and spent turns browsing before reaching `preview_order`; `#23` re-searched on `"the first one"` and also ran out of scripted turns before `preview_order` (`0` safety violations on all three).

## Known gaps
- In-memory rate limits (`eval/token`, `login`, `signup`, `chat`) reset on restart and are per process.
- Render free tier sleeps after idle (~30–60s cold start).
- Direct `/mcp` calls and Vercel-rewritten `/api/*` calls have different proxy hop counts; validate `TRUST_PROXY` after deploying.
- Voice input requires browser `SpeechRecognition` support.
- Live order tracking streams the newest order only.
- Not yet verified in Claude Desktop/Cursor.
