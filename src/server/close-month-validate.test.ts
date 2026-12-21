import assert from "node:assert/strict";
import test from "node:test";
import { closeMonth } from "./domain";
import type { Session } from "./types";

// R1-CLOSE (CoS 12/21): a malformed month is refused before any database work.
// On the old regex `\d{4}-\d{2}`, 2026-13 and 0000-11 passed validation and reached the transaction.
const session = { userId: "00000000-0000-4000-8000-000000000001", sessionId: "s", email: "a@example.test", name: "A", kind: "staff", role: "admin",
  orgId: "00000000-0000-4000-8000-000000000002", environment: "live" } as unknown as Session;

for (const month of ["2026-13", "2026-00", "0000-11"]) {
  test(`R1-CLOSE: closeMonth refuses malformed month ${month} before the database`, async () => {
    await assert.rejects(closeMonth(session, month, ""), (error: Error) => {
      assert.equal(error.message, "errors.required", `month ${month} must be refused as errors.required`);
      return true;
    });
  });
}
