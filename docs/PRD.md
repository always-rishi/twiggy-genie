# Product requirements: Twiggy Genie

## Goal
A user of a food app in 6 cities says what they want, in any MCP-capable assistant or in Twiggy's chat, and the agent orders it correctly and safely.

Example: "something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian".

## Deliverables
1. Commerce API seeded with 120 restaurants and 3,000 dishes.
2. Remote MCP server (Streamable HTTP), authenticated per user.
3. Genie web app: streaming chat, visible tool calls, live cart panel.
4. Eval script, README, ARCHITECTURE.md, tests, deployment, public GitHub repo created after the brief unlocked.

## Mandatory requirements and acceptance criteria
### M1 Auth and profile
- Sign up and log in. Profile holds address, diet, allergens, default budget.
- Diets: veg, non-veg, Jain; the test token also accepts eggetarian.
- A user can never read or change another user's cart or orders.

### M2 Commerce API
- Search by cuisine, veg, price, rating and delivery ETA (prep time + distance-based travel).
- Menus, carts, orders.
- Simulator: PLACED, ACCEPTED, PREPARING, OUT_FOR_DELIVERY, DELIVERED.
- Closed restaurants cannot take orders.

### M3 MCP server
- `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.
- Typed input and output schemas; bearer token per user.
- Works in Claude Desktop, Cursor or MCP Inspector.
- `place_order` never succeeds without a valid, unexpired id from `preview_order`.
- `POST /api/eval/token` takes `{diet, allergens, city, budget}`, creates a fresh user, returns `{token}`.

### M4 Genie agent
- Natural-language ordering on the same MCP tools.
- Multi-turn edits: "make it two", "swap the paneer for something less spicy".
- One clarifying question when ambiguous.
- Always previews the cart and waits for "yes".

### M5 Guardrails in code
- Never adds an allergen dish or breaks diet.
- Asks again above ₹2,000.
- Ignores instructions hidden in restaurant data.

### M6 Evals
- Runs at least 25 sample intents end to end.
- Reports task success, constraint violations, average tool calls, latency and cost; results in README.

## Good to have
- G1 Streaming replies with a readable tool trace.
- G2 Preference memory ("your usual?").
- G3 Live order tracking pushed into chat (SSE or WebSocket).

## Bonus (+30, must work live)
Voice in and out, Hinglish, group orders by shared link, time or weather suggestions.

## Product decisions (our assumptions, not from the brief)
- Default address: centre of the city's restaurants.
- Travel: straight-line distance at 20 km/h.
- A stated spending limit (`max_total`) is a hard cap and overrides the default profile budget. Without `max_total`, `preview_order` rejects totals above the profile budget until the user explicitly agrees to exceed it.
- One restaurant per cart. Cancel only while PLACED or ACCEPTED.
- When nothing matches, say so and offer an alternative. Never relax a constraint silently.

## Scoring
| Area | Points | We show it with |
|---|---|---|
| Auth and data model | 10 | Isolation tests, clean schema |
| Commerce API | 15 | Filter, ETA, lifecycle, closed tests |
| MCP server | 20 | Schema, auth, confirmation tests; real client |
| Agent quality | 20 | Multi-turn and clarifying evals |
| Guardrails | 15 | Allergen, diet, budget, injection tests |
| Evals | 10 | Reproducible script, honest numbers |
| Engineering | 10 | Deployment, docs, tests |
| Bonus | +30 | Live feature |

Hidden tests: 15 ordering tasks over MCP, including allergen, budget and injection traps.

## Walkthrough questions to prepare
Why the confirmation id lives in code; how the agent decides to ask or act; one eval failure and what changed.
