import { EsignDenied } from "./access";
import type { Connection } from "./repo";
import type { Session } from "../types";
import type { SendInput3 } from "./v3";

/** MGT-159-AC6: run before invitations AND inside the lease-locked send transaction. */
export async function requireSelfManagingSigner(c: Connection, session: Session, input: SendInput3) {
  const row = await c.query<{ firm_kind: string | null; created_by: string; admin: boolean }>(
    `SELECT o.firm_kind, o.created_by::text, EXISTS (SELECT 1 FROM org_members m
       WHERE m.org_id=o.id AND m.user_id=o.created_by AND m.role='admin' AND m.status='active') AS admin
     FROM organizations o WHERE o.id=$1`, [session.orgId]);
  const org = row.rows[0];
  if (!org) throw new EsignDenied("Unavailable");
  if (org.firm_kind === "self" && (input.pair !== "company_tenant" ||
      (input.companySignerId ?? session.userId) !== org.created_by || !org.admin)) {
    throw new EsignDenied("Self managing signer required");
  }
}
