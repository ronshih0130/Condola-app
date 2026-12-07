import type { Client } from "pg";
import { one } from "./db";
import { FlowError } from "./errors";

/** MGT-169-AC6: the four allocation writers share the same transaction and invoice locks.
 * Only this fixed internal operation temporarily restores the connection owner;
 * SQL checks the confirmed payment and org/lease allocations, and replays are no-ops.
 */
export async function decidePaidFirstBillDeposits(client: Client, orgId: string, paymentId: string, paidInvoiceIds: string[], actorId: string, actorRole: string) {
  if (paidInvoiceIds.length === 0) return;
  const state = await one<{role: string; owner: boolean}>(client, "SELECT current_user::text AS role,current_user=session_user AS owner");
  if (!state.owner && state.role !== "authenticated" && state.role !== "service_role") throw new FlowError("errors.forbidden");
  // SAVEPOINT fails outside an open transaction, before any role change.
  await client.query("SAVEPOINT j32_role_check");
  await client.query("RELEASE SAVEPOINT j32_role_check");
  await client.query("SET LOCAL ROLE NONE");
  let usable = false;
  try {
    await client.query("SELECT app.j32_decide_paid_deposits($1::uuid,$2::uuid,$3::uuid[],$4::uuid,$5::text)",
      [orgId,paymentId,paidInvoiceIds,actorId,actorRole]);
    usable = true;
  } finally {
    // An errored statement aborts the transaction; the enclosing rollback
    // restores its role. Do not mask the original error with 25P02.
    if (usable && !state.owner) {
      if (state.role === "authenticated") await client.query("SET LOCAL ROLE authenticated");
      else if (state.role === "service_role") await client.query("SET LOCAL ROLE service_role");
    }
  }
}
