# Architecture

Status: the service layer, MCP server, token endpoint, accounts, REST commerce API, Genie (5a + 5b: in-process MCP agent on Gemini/Groq, SSE streaming, live cart panel, server-owned confirmation & double-ack), migrations and database are built. Evals and deployment are planned.

```mermaid
flowchart LR
  C[Claude, Cursor, Inspector] -->|MCP + bearer token| M[MCP /mcp]
  U[Browser] --> G[Genie, planned]
  G -->|MCP| M
  G -->|login, confirm| A[REST API, planned]
  M --> S[service.ts: rules]
  A --> S
  S --> D[(Postgres)]
```

## Stack
TypeScript, Express, official MCP SDK, zod, Neon Postgres (PGlite without `DATABASE_URL`). Planned: Next.js, Vercel AI SDK, Gemini or Groq.

## Data model
| Table | Holds |
|---|---|
| restaurants, dishes | Seeded catalogue |
| users | Email, password hash, diet, allergens, city, budget, address, coordinates (nullable legacy `token_hash`) |
| sessions | Hashed session token, CSRF token, expiry |
| mcp_tokens | Hashed revocable bearer tokens per user (eval and user-created) |
| schema_migrations | Applied migration versions |
| cart_items | Quantity per user and dish |
| cart_exclusions | Request-level excluded allergens accumulated until the cart is emptied |
| previews | Confirmation id, user, cart hash, total, expiry, used, stored `exclude_allergens` |
| orders | User, restaurant, items, total, created time, cancelled |
| conversations | User, persisted `constraints` (`max_total`, `exclude_allergens`), `pending_preview` |
| messages | Conversation history (`role`, `content`, tool `trace`) |

## Key decisions
**One rules layer.** Prompts can be ignored or injected; code in `service.ts` cannot be talked out of a check.

**Confirmation id.** `preview_order` stores a random id with a hash of the cart, for 5 minutes. `place_order` consumes it in one atomic update, so it works once and only for that user and cart.

**Approval.** The id proves a preview happened, not that a human agreed. In Genie, the model never gets `place_order`; server code calls it only on a `Confirm` button click (`POST /api/chat/confirm`) or a clear standalone `"yes"` to the latest `pending_preview` (any other message or cart edit clears it; totals above ₹2,000 require two explicit confirmations). External clients rely on their own approval prompt.

**Injection.** Descriptions are never loaded. Names are returned as data. No tool changes the address.

**Ask or act (planned).** Ask one question only when a missing detail would change the order. Otherwise act and state assumptions.

**Simulator.** Status is derived from elapsed time, so no timers and it survives restarts.

**ETA.** Prep time plus straight-line distance at 20 km/h.

## MCP transport
Stateless Streamable HTTP: a new server and transport per POST, bound to the authenticated user.

## Known gaps
- In-memory rate limits (`eval/token`, `login`, `signup`) reset on restart and are per process.
- Not yet verified on Neon or in a desktop MCP client.

## Planned evals
Fresh user per intent, fixed clock, scored from database state and tool traces.
