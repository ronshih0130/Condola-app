import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { maybe, tx } from "./db";
import { FlowError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { paidDateProblem } from "./paid-date";
import { lateCostMonth, previewPaymentMonth, type LateMonth } from "./payment-report-month";
import { assertPerm } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/** MGT-200-AC1: what the note under the date says before saving. Null: nothing to say. The month is fixed only when the payment is confirmed. */
export async function leaseMoneyMonth(input: Session, leaseId: string, day: string): Promise<LateMonth | null> {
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

/** The same for an expense: from before the owner's first report (MGT-200-AC7) or in a month whose report is delivered. A closed month has its own rule (errors.monthClosed). */
export async function expenseMoneyMonth(input: Session, propertyId: string, day: string): Promise<LateMonth | null> {
  const session = await guardEffectiveSession(input, "exp.add");
  assertPerm(session, "exp.add");
  if (session.kind !== "staff") throw new FlowError("errors.forbidden");
  if (!isUuid(propertyId) || paidDateProblem(day, day)) return null;
  return tx(session.userId, (client) => withEffectiveReadAuthority(client, session, "exp.add", async () => {
    const property = await maybe<{ currency: string }>(client, "SELECT currency::text FROM properties WHERE id=$1 AND org_id=$2", [propertyId, session.orgId]);
    return property ? lateCostMonth(client, { orgId: session.orgId, propertyId, currency: property.currency, day }) : null;
  }), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
}
