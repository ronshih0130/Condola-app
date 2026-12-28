// Loaded into the test server by scripts/run-e2e.ts. Next's development server leaves with 77 when it restarts itself; note only the time.
import { appendFileSync } from "node:fs";

process.on("exit", code => {
  if (code === 77 && process.env.E2E_RESTARTS) appendFileSync(process.env.E2E_RESTARTS, `${new Date().toISOString().slice(11, 19)}\n`);
});
