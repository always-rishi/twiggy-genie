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
- [x] Verify in MCP Inspector
- [ ] Verify in Claude Desktop or Cursor
- [ ] Elicitation for approval where supported
## 5. Genie (M4, G1)
- [ ] Next.js chat with streaming and tool trace
- [ ] Live cart panel
- [ ] Confirm button and typed "yes", handled by server code
- [ ] Multi-turn edits and clarifying questions
## 6. Evals (M6)
- [ ] `npm run eval`, fixed clock, fresh user per intent
- [ ] Metrics and traces; results in README
- [ ] Record one failure and the fix
## 7. Ship
- [ ] Deploy web, API/MCP and Neon
- [ ] README, update ARCHITECTURE.md, public repo
## 8. Extras
- [ ] "Your usual" (G2)
- [ ] Live tracking (G3)
- [ ] Hinglish, voice
