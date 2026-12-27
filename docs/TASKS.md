# Tasks

## Done
- [x] Schema and dataset seed
- [x] Diet, allergen and opening-hours rules
- [x] Eight MCP tools with schemas and per-user tokens
- [x] `/api/eval/token`
- [x] Confirmation id and second approval above ₹2,000
- [x] Order status simulator and cancel
- [x] One end-to-end safety test (passing)

## 1. Hardening
- [x] Transaction around order placement
- [x] Safe concurrent cart changes
- [x] Rate limit on token endpoint
- [x] Tests: filters, ETA, lifecycle, overnight hours, user isolation, expiry, all diets
## 2. Accounts (M1)
- [x] Sign-up, login, secure session, hashed passwords
- [x] Profile and address editing
- [x] Create and revoke MCP tokens
## 3. Commerce API (M2)
- [x] REST routes reusing `service.ts`
## 4. MCP check (M3)
- [x] Verify in MCP Inspector (local and live `/mcp`: peanut rejection, preview, `place_order`, replay rejection)
- [ ] Verify in Claude Desktop or Cursor
- [ ] Elicitation for approval where supported
## 5. Genie (M4, G1)
### 5a. Core, screens, streaming & tool trace
- [x] Shared `createMcpServer`, in-process MCP client, `place_order` withheld from model
- [x] `GEMINI_MODEL` required, server-side conversation history, deterministic constraint injection & follow-up context
- [x] Express conversation/chat SSE routes (session, CSRF, rate limit, step cap)
- [x] Next.js `web/` app (`/signup`, `/login`, `/profile`, `/tokens`, `/chat` with streaming & tool trace)
- [x] Verify streaming works through Next.js rewrite
- [x] Mock-model tests for 5a
### 5b. Cart panel, confirmation & multi-turn
- [x] Live cart panel alongside `/chat` with qty controls and `Preview` / `Confirm` buttons
- [x] Server-owned `place_order` via Confirm button or clear standalone `"yes"` (reject `"yes but change it"` etc.)
- [x] Stale `"yes"`: places an order only if the preview was the last thing shown; any other message or assistant turn clears `pending_preview`
- [x] Render the preview card strictly from the `preview_order` result, never from model text
- [x] Two-step explicit confirmation above ₹2,000
- [x] Post-placement order status card (track & cancel) and multi-turn mock-model tests
## 6. Evals (M6)
- [x] `npm run eval`, fixed clock, fresh user per intent
- [x] Metrics and traces; results in README
- [x] Record one failure and the fix
## 7. Ship
- [x] Deploy web, API/MCP and Neon
- [x] README, update ARCHITECTURE.md, public repo
- [x] Verified live: ordering with `"yes"`, swap, `"make it two"`, live tracking
## 8. Extras
- [x] "Your usual" (G2)
- [x] Live tracking (G3, newest order only)
- [x] Voice (browser speech recognition needed)
- [ ] Hinglish
