# Twiggy Genie: commerce core and MCP server

    npm install && npm test && npm start

Set `DATABASE_URL` for Postgres; without it data is in memory and lost on restart.
Other settings: `PORT`, `SIM_STEP_SEC` (seconds per order status), `FIXED_NOW` (ISO time, for tests and evals only).

## Test token

    curl -X POST localhost:3000/api/eval/token -H 'content-type: application/json' \
      -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'

Connect MCP Inspector (`npx @modelcontextprotocol/inspector`) to `http://localhost:3000/mcp`
with Streamable HTTP and the header `Authorization: Bearer <token>`.

## Decisions and limits
- ETA = prep time + straight-line distance at 20 km/h. The default address is the centre of the city's restaurants.
- Restaurant descriptions are never loaded, so injected text cannot reach a model.
- The server cannot prove that a human said yes to an external client. Genie must enforce that in its own code.
- `/api/eval/token` is open, as the test contract requires. Add rate limiting before public use.

## Not built yet
Sign-up and login, address editing, REST commerce routes, Genie web app, evals, ARCHITECTURE.md, deployment.
