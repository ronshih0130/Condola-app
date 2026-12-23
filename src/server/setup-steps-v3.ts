import type { Client } from "pg";
import { brandV3ReadForOrg } from "./brand-v3";
import type { SetupProgress } from "./onboarding-progress";
import { canInvite, firstIncompleteStep, setupChecklist, type SetupDone } from "./onboarding-progress-rules";
import { can } from "./perms";
import type { Session } from "./types";

/**
 * MGT-54-AC8 to AC10: the set-up steps of a Brand 3.0 company are 新增物件, 建立租約, 邀請租客, 租客加入. Sample data and a lease
 * draft never count. "Joined" is the check the reminders and signing use, for a main tenant or co-tenant of a lease that
 * is waiting for signatures or running. 「邀請租客」 opens the first such lease with a tenant: the step is open only while
 * nobody has joined. An invitation counts while it can be used, or once it has been. A list that was completed stays so, and
 * nobody is checked again.
 */
const SQL = `WITH sample AS (SELECT entity_table AS kind, entity_id AS id FROM sample_marks WHERE org_id=$1),
props AS (SELECT p.id FROM properties p WHERE p.org_id=$1 AND p.archived_at IS NULL AND NOT EXISTS (SELECT 1 FROM sample s WHERE s.kind='properties' AND s.id=p.id)),
made AS (
 SELECT l.id, l.status::text AS status, l.created_at FROM leases l JOIN props p ON p.id=l.property_id
 JOIN units u ON u.id=l.unit_id AND u.org_id=l.org_id AND u.archived_at IS NULL
 LEFT JOIN rooms r ON r.id=l.target_room_id AND r.org_id=l.org_id
 WHERE l.org_id=$1 AND l.status NOT IN ('draft','cancelled') AND l.esign_status NOT IN ('declined','voided') AND r.archived_at IS NULL
 AND NOT EXISTS (SELECT 1 FROM sample s WHERE (s.kind='leases' AND s.id=l.id) OR (s.kind='units' AND s.id=u.id) OR (s.kind='rooms' AND s.id=r.id))
), tenants AS (
 SELECT m.id AS lease_id, m.created_at, c.org_id, c.id FROM made m
 JOIN lease_parties lp ON lp.org_id=$1 AND lp.lease_id=m.id AND lp.role IN ('primary','co_tenant')
 JOIN contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id AND c.archived_at IS NULL AND c.is_tenant
 WHERE m.status IN ('pending_signature','active')
 AND NOT EXISTS (SELECT 1 FROM sample s WHERE (s.kind='contacts' AND s.id=c.id) OR (s.kind='lease_parties' AND s.id=lp.id))
)
SELECT o.feature_flags->'brand_v2' AS v2, o.feature_flags->'brand_v3' AS v3,
 EXISTS (SELECT 1 FROM props) AS property, EXISTS (SELECT 1 FROM made) AS lease,
 EXISTS (SELECT 1 FROM invitations i JOIN made m ON m.id=i.lease_id WHERE i.org_id=$1 AND i.kind='tenant' AND (i.status='accepted' OR (i.status='pending' AND i.expires_at>now()))
  AND NOT EXISTS (SELECT 1 FROM sample s WHERE (s.kind='invitations' AND s.id=i.id) OR (s.kind='contacts' AND s.id=i.contact_id))) AS invited,
 CASE WHEN $2::boolean THEN true ELSE EXISTS (SELECT 1 FROM tenants t WHERE app.mgt172_contact_joined(t.org_id,t.id)) END AS joined,
 (SELECT m.id::text FROM made m WHERE m.status IN ('pending_signature','active') ORDER BY m.created_at, m.id LIMIT 1) AS open_lease,
 (SELECT t.lease_id::text FROM tenants t ORDER BY t.created_at, t.lease_id LIMIT 1) AS invite_lease
FROM organizations o WHERE o.id=$1`;
type Facts = { v2: unknown; v3: unknown; property: boolean; lease: boolean; invited: boolean; joined: boolean; open_lease: string | null; invite_lease: string | null };

/** `progress` with the steps of a Brand 3.0 company; any other company keeps it as it is. The caller owns the snapshot and
 * has checked the session. */
export async function setupStepsV3On(client: Client, session: Session, progress: SetupProgress): Promise<SetupProgress> {
  const completedAt = progress.checklist?.completedAt ?? null;
  const facts = (await client.query<Facts>(SQL, [session.orgId, completedAt !== null])).rows[0];
  if (!facts || !await brandV3ReadForOrg(session.orgId, process.env, async () => ({ v2: facts.v2, v3: facts.v3 }))) return progress;
  // Somebody who has joined was invited, also where the invitation wasn't made on the lease.
  const done: SetupDone = [facts.property, facts.lease, facts.invited || facts.joined, facts.joined];
  const step = firstIncompleteStep(done);
  const inviteHref = !canInvite(key => can(session, key)) ? "/m/leases"
    : facts.invite_lease ? `/m/leases/${facts.invite_lease}#tenant-invite` : facts.open_lease ? `/m/leases/${facts.open_lease}` : "/m/leases/new";
  return { ...progress, v3: true, step, tenantJoined: facts.joined, checklist: setupChecklist(done, completedAt, key => can(session, key), true),
    ...(completedAt || step === 4 ? {} : { inviteMode: facts.open_lease ? "lease" : "no_lease", inviteHref }) };
}
