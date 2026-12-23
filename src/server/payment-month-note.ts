import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { maybe, tx } from "./db";
import { FlowError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { paidDateProblem } from "./paid-date";
import { previewPaymentMonth, type LateMonth } from "./payment-report-month";
import { assertPerm } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

type Of = { leaseId: string } | { propertyId: string };

/** MGT-200-AC1: what the note under the date says before saving. Null: nothing to say. The month is fixed only when the payment is confirmed. */
export async function moneyMonth(input: Session, of: Of, day: string): Promise<LateMonth | null> {
  const lease = "leaseId" in of, id = lease ? of.leaseId : of.propertyId, perm = lease ? "pay.record" : "exp.add";
  const session = await guardEffectiveSession(input, perm);
  assertPerm(session, perm);
  if (session.kind !== "staff") throw new FlowError("errors.forbidden");
  if (!isUuid(id) || paidDateProblem(day, day)) return null;
  return tx(session.userId, (client) => withEffectiveReadAuthority(client, session, perm, async () => {
    const at = await maybe<{ property: string; currency: string }>(client, lease
      ? "SELECT property_id::text AS property, currency::text FROM leases WHERE id=$1 AND org_id=$2"
      : "SELECT id::text AS property, currency::text FROM properties WHERE id=$1 AND org_id=$2", [id, session.orgId]);
    if (!at) return null;
    const late = await previewPaymentMonth(client, { orgId: session.orgId, propertyId: at.property, currency: at.currency, day });
    // An expense in a closed or reported month has its own rules (errors.monthClosed, the corrected report): only AC7 moves it here.
    return lease || late?.start ? late : null;
  }), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
}
