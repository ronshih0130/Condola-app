import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { maybe, tx } from "./db";
import { FlowError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { paidDateProblem } from "./paid-date";
import { previewPaymentMonth } from "./payment-report-month";
import { assertPerm } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/** MGT-200-AC1: what the note under the date says before saving. Null: nothing to say. The month is fixed only when the payment is confirmed. */
export async function leasePaymentMonth(input: Session, leaseId: string, day: string): Promise<string | null> {
  const session = await guardEffectiveSession(input, "pay.record");
  assertPerm(session, "pay.record");
  if (session.kind !== "staff") throw new FlowError("errors.forbidden");
  if (!isUuid(leaseId) || paidDateProblem(day, day)) return null;
  return tx(session.userId, (client) => withEffectiveReadAuthority(client, session, "pay.record", async () => {
    const lease = await maybe<{ property: string; currency: string }>(client,
      "SELECT property_id::text AS property, currency::text FROM leases WHERE id=$1 AND org_id=$2", [leaseId, session.orgId]);
    return lease ? previewPaymentMonth(client, { orgId: session.orgId, propertyId: lease.property, currency: lease.currency, day }) : null;
  }), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
}
