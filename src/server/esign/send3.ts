/**
 * B001-S3a send (design r1 §4): phase 0 read-only check, phase 1 invitations, phase 2 the send transaction.
 * Phase 1 calls issuePortalInvite exactly as the MGT-160 card does, each call in its own transaction and lock
 * order (contact advisory lock → contact → invitations). It never shares a transaction with the e-sign locks.
 */
import { guardEffectiveSession } from "../b017-custom-role-governance";
import { svc } from "../db";
import { FlowError } from "../errors";
import { issuePortalInvite } from "../portal-invite";
import type { Session } from "../types";
import { EsignDenied, EsignUnavailable, esignEnabled, requireEsign, requireManagement } from "./access";
import { esignFlowV3, type EsignFlowV3, type SendInput3 } from "./v3";

type Invite = typeof issuePortalInvite;

export async function sendSigning3(
  session: Session,
  input: SendInput3,
  requestOrigin: string,
  deps: { flow?: EsignFlowV3; invite?: Invite; enabled?: () => boolean; run?: typeof svc } = {},
) {
  session = await guardEffectiveSession(session, "leases.edit");
  const enabled = deps.enabled?.() ?? esignEnabled();
  requireEsign(session, enabled);
  requireManagement(session);
  if (input.pair !== "company_tenant" && input.pair !== "owner_tenant") throw new EsignDenied("Signing pair required");
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(input.leaseId)) throw new EsignDenied("Unavailable");
  const signBy = Date.parse(input.signBy);
  if (!Number.isFinite(signBy) || signBy <= Date.now()) throw new EsignDenied("Signing deadline must be in the future");

  // Phase 0: who has not joined (DB facts; no lock, no write). Phase 2 re-reads everything under the lease lock.
  const unjoined = await (deps.run ?? svc)(session.userId, async (c) => {
    const org = await c.query<{ v3: boolean }>("SELECT app.org_brand_v3_effective($1::uuid) AS v3", [session.orgId]);
    if (org.rows[0]?.v3 !== true) throw new EsignUnavailable("3.0 signing unavailable");
    const rows = await c.query<{ contact_id: string; role: "tenant" | "owner" }>(
      `SELECT DISTINCT c.id::text AS contact_id, 'tenant'::text AS role
         FROM lease_parties lp JOIN contacts c ON c.id=lp.contact_id AND c.org_id=lp.org_id
        WHERE lp.org_id=$1 AND lp.lease_id=$2 AND lp.role IN ('primary','co_tenant') AND c.archived_at IS NULL AND c.user_id IS NULL
       UNION
       SELECT DISTINCT c.id::text, 'owner'::text
         FROM leases l JOIN organizations o ON o.id=l.org_id
         JOIN property_owners po ON po.property_id=l.property_id AND po.org_id=l.org_id
         JOIN contacts c ON c.id=po.owner_contact_id AND c.org_id=po.org_id
        WHERE $3 AND l.org_id=$1 AND l.id=$2 AND c.archived_at IS NULL AND c.user_id IS NULL
          AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
          AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date)
        ORDER BY 2, 1`,
      [session.orgId, input.leaseId, input.pair === "owner_tenant"]);
    return rows.rows;
  });

  // Phase 1: create or reuse each unjoined party's MGT-160 invitation (the signing entry, MGT-158-AC17 / AC19).
  const invite = deps.invite ?? issuePortalInvite;
  for (const party of unjoined) {
    try {
      await invite(session, party.role === "tenant"
        ? { kind: "tenant", contactId: party.contact_id, pageId: input.leaseId, leaseId: input.leaseId }
        : { kind: "owner", contactId: party.contact_id, pageId: party.contact_id }, requestOrigin);
    } catch (error) {
      // MGT-160-AC9 (pending elsewhere), timeouts and other refusals stop the send before phase 2.
      if (error instanceof FlowError) throw new EsignDenied("Invitation unavailable: " + error.key);
      throw error;
    }
  }

  // Phase 2: the send itself.
  return (deps.flow ?? esignFlowV3).send(session, input);
}
