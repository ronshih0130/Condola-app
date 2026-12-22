import type { Client } from "pg";
import { asService } from "./b109b-run-split";
import { assertCustomAuthorityOn } from "./b017-custom-role-governance";
import { FlowError } from "./errors";
import { requireEsign } from "./esign/access";
import { EsignRepo } from "./esign/repo";
import { assertCurrentArchiveCaller } from "./record-archive-caller";
import { assertStaff, type Session } from "./types";

// MGT-160 has one pending portal invitation per contact. A tenant link is
// lease-specific. An owner link is contact-wide until bound to ONE version.
// Never collect invitations by contact, property or target room.
export const pending = `FROM invitations i WHERE i.org_id=$1 AND i.status='pending' AND (
  (i.kind='tenant' AND i.lease_id=$2) OR (i.kind='owner' AND EXISTS (
    SELECT 1 FROM esign_versions v JOIN esign_cases c ON c.id=v.case_id
    WHERE v.id=i.signing_version_id AND c.org_id=i.org_id AND c.lease_id=$2))) ORDER BY i.id`;

// MGT-188 / MGT-190. Pin the rollout before taking ancestry and lease locks.
export async function lockLeaseBrandOn(client: Client, orgId: string) {
  await asService(client, async () => {
    const org = await client.query("SELECT id FROM organizations WHERE id=$1 AND feature_flags->'brand_v3'='true'::jsonb FOR SHARE", [orgId]);
    if (!org.rowCount) throw new FlowError("errors.notFound");
  });
}

// Caller holds the lease. Lock in stable order, then renew authority after all waits.
export async function lockLeaseSigningOn(client: Client, session: Session, leaseId: string) {
  await assertCustomAuthorityOn(client, session, "leases.edit");
  const orgId = session.orgId, args = [orgId, leaseId];
  await asService(client, async () => {
    await client.query("SELECT id FROM esign_cases WHERE org_id=$1 AND lease_id=$2 ORDER BY id FOR UPDATE", args);
    await client.query(`SELECT v.id FROM esign_versions v JOIN esign_cases c ON c.id=v.case_id
      WHERE c.org_id=$1 AND c.lease_id=$2 ORDER BY c.id,v.id FOR UPDATE OF v`, args);
    await client.query(`SELECT i.id ${pending} FOR UPDATE OF i`, args);
    const member = await client.query(`SELECT 1 FROM org_members m JOIN auth_sessions s ON s.user_id=m.user_id
      WHERE m.org_id=$1 AND m.user_id=$2 AND m.status='active' AND m.role=$3 AND s.id=$4
        AND NOT app.b056_member_paused(m.org_id,m.user_id) FOR SHARE OF m,s`,
      [session.liveOrgId, session.userId, session.role, session.sessionId]);
    if (!member.rowCount) throw new FlowError("errors.forbidden");
    await client.query("SELECT public.b017_authorize($1,$2,$3,'leases.edit',false)", [orgId, session.userId, session.sessionId]);
  });
  await assertCurrentArchiveCaller(client, session);
  await assertCustomAuthorityOn(client, session, "leases.edit");
}

// The reason belongs to the lease audit only. Never copy it into signing evidence.
// Use this transaction's client so a later failure also restores bound invitations.
export async function voidLeaseSigningOn(client: Client, session: Session,
  versions: readonly { caseId: string; id: string }[], operation: "Lease cancelled" | "Lease terms corrected") {
  assertStaff(session, ["admin"], "leases.edit");
  requireEsign(session);
  const repo = new EsignRepo({ check: async () => false }, (_, work) => asService(client, () => work(client)));
  for (const v of versions) {
    await repo.voidUnsigned(session, v.caseId, v.id, operation, new Date().toISOString());
  }
}
