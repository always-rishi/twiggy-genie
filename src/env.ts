import { existsSync } from "node:fs";

// Load .env before modules read process.env (e.g. DATABASE_URL, SIM_STEP_SEC).
// Skip during tests so a developer's local .env never affects isolated test runs.
const envPath = new URL("../.env", import.meta.url);
if (process.env.NODE_ENV !== "test" && existsSync(envPath)) {
  process.loadEnvFile(envPath);
}
