import { depositHoldEnabled } from "../db";
import type { Connection } from "./repo";
import type { OrgRole } from "../types";
import { brandV2Enabled } from "../brand-v2";
import { brandV3ReadForOrg } from "../brand-v3";
import { EsignDenied, EsignUnavailable, esignEnabled, requireEsignOrganization } from "./access";
import { admitLeaseArchiveAncestry } from "../record-archive-admission";
import { assertCurrentArchiveCaller } from "../record-archive-caller";

/** Trusted request context; never populate it from a command payload. */
export type SigningActor = {
  userId: string;
  sessionId: string;
  orgId: string;
  liveOrgId: string;
  environment: "live" | "sandbox";
  kind: "staff" | "owner" | "tenant";
  role: OrgRole | null;
};

/** Fixed SQL expressions for the case lock and v3 listing readers; no request data becomes SQL. */
export function currentSigningPartySql(contact: "s.state->>'contactId'" | "p->>'contactId'", context: "lock" | "tasks" | "lease" = "lock") {
  const { lease, user, role } = context === "lock" ? { lease: "ec.lease_id", user: "$7::uuid", role: "$4" }
    : context === "tasks" ? { lease: "ec.lease_id", user: "$2::uuid", role: "$3" }
    : { lease: "$2::uuid", user: "$3::uuid", role: "$4" };
  return `EXISTS (
          SELECT 1 FROM contacts pc
           WHERE pc.org_id=o.id AND pc.id::text=${contact} AND pc.user_id=${user} AND pc.archived_at IS NULL
             AND ((${role}='tenant' AND EXISTS (
               SELECT 1 FROM lease_parties lp
                WHERE lp.org_id=o.id AND lp.lease_id=${lease} AND lp.contact_id=pc.id
                  AND lp.role IN ('primary','co_tenant')
             )) OR (${role}='owner' AND EXISTS (
               SELECT 1 FROM leases l JOIN property_owners po ON po.org_id=l.org_id AND po.property_id=l.property_id
                WHERE l.org_id=o.id AND l.id=${lease} AND po.owner_contact_id=pc.id
                  AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
                  AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date)
             )))
        )`;
}

/** The database's own rule for who reads a signing (its read policies ask it too), for signings from before 3.0. */
export function signerReadsSql(signing: "ec" | "e") {
  return `app.signing_signer_reads(${signing}.org_id,${signing}.lease_id,s.party_role,s.state->>'contactId',s.id,v.status,s.signed_at)`;
}

/** Who can be named as a signer today: the same rule, asked for a version that is not complete. */
export function signerFitsSql(who: "choice" | "signer") {
  return who === "choice" ? "app.signing_signer_reads(p.org,p.lease,p.role,p.contact,p.id,'sent',NULL)"
    : "app.signing_signer_reads(e.org_id,e.lease_id,s.party_role,s.state->>'contactId',s.id,'sent',NULL)";
}

type SigningScope = "bound" | "consent";

/** A deliberately indistinguishable failed case-admission result, not a database error. */
export class SigningAdmissionDenied extends Error {
  constructor() { super("Signing context unavailable"); }
}
async function authorized(c: Connection, actor: SigningActor, caseId?: string, versionId?: string, scope: SigningScope = "bound") {
  const brand3 = `(o.feature_flags->'brand_v3'='true'::jsonb
         AND (${brandV2Enabled() ? "TRUE" : "FALSE"} OR o.feature_flags->'brand_v2'='true'::jsonb))`;
  // The pending exception is present only for the explicitly named consent/bind surface, not the shared case reader.
  const pending = scope === "consent" && versionId ? `
          UNION ALL
          SELECT 1 FROM esign_versions v
            CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(v.state->'pendingSigners')='array' THEN v.state->'pendingSigners' ELSE '[]'::jsonb END) p
           WHERE v.case_id=ec.id AND v.id=$8::uuid AND v.state->>'v3'='true'
             AND v.status IN ('sent','partially_signed') AND v.sign_by > clock_timestamp()
             AND coalesce(v.state->'halted','null'::jsonb)='null'::jsonb
             AND ${brand3} AND p->>'role'=$4 AND ${currentSigningPartySql("p->>'contactId'")}
          ` : "";
  const result = await c.query<{ lease_id: string | null }>(
    `SELECT ec.lease_id::text FROM organizations o
       LEFT JOIN esign_cases ec ON ec.id=$6::uuid AND ec.org_id=o.id
      WHERE o.id=$1::uuid AND o.environment::text=$2 AND coalesce(o.live_org_id,o.id)=$3::uuid
        AND (($2='live' AND o.id=$3::uuid) OR ($2='sandbox' AND o.live_org_id=$3::uuid))
        AND ($6::uuid IS NULL OR ec.id IS NOT NULL)
        AND ($6::uuid IS NULL OR NOT EXISTS (
          SELECT 1 FROM esign_versions v WHERE v.case_id=ec.id
            AND ($8::uuid IS NULL OR v.id=$8::uuid) AND v.state->>'v3'='true'
        ) OR ${brand3})
        AND (($4='staff' AND $5 IN ('admin','manager') AND EXISTS (
          SELECT 1 FROM org_members m WHERE m.org_id=o.id AND m.user_id=$7::uuid AND m.status='active' AND m.role::text=$5
        )) OR ($4 IN ('owner','tenant') AND $5::text IS NULL AND $6::uuid IS NOT NULL AND EXISTS (
          SELECT 1 FROM esign_versions v JOIN esign_signers s ON s.version_id=v.id
           WHERE v.case_id=ec.id AND ($8::uuid IS NULL OR v.id=$8::uuid) AND s.id=$7::uuid AND s.party_role=$4
             AND ((v.state->>'v3' IS DISTINCT FROM 'true' AND ${signerReadsSql("ec")}) OR (${brand3} AND ${currentSigningPartySql("s.state->>'contactId'")}))
          ${pending}
        ) AND NOT EXISTS (SELECT 1 FROM org_members m WHERE m.org_id=o.id AND m.user_id=$7::uuid AND m.status='active' AND m.role IN ('admin','manager'))))`,
    [actor.orgId, actor.environment, actor.liveOrgId, actor.kind, actor.role, caseId ?? null, actor.userId, versionId ?? null],
  );
  if (result.rowCount !== 1) throw new SigningAdmissionDenied();
  return result.rows[0].lease_id;
}

/** Authorize before locking, acquire lease then case, and reauthorize after waits. */
async function lockCase(c: Connection, actor: SigningActor, caseId: string, versionId: string | undefined, enabled: boolean, requireActiveAncestry: boolean | "if-unbound", scope: SigningScope, requireV3Org = false) {
  await requireEsignOrganization(c, actor, true, enabled);
  // The org rollout row is already pinned. Explicit v3 callers preserve the
  // existing typed OFF refusal before any case-specific admission or lock.
  if (requireV3Org && !await brandV3ReadForOrg(actor.orgId, undefined, async orgId =>
    (await c.query<{ v2: unknown; v3: unknown }>(
      "SELECT feature_flags->'brand_v2' AS v2, feature_flags->'brand_v3' AS v3 FROM organizations WHERE id=$1", [orgId])).rows[0])) {
    throw new EsignUnavailable("3.0 signing unavailable");
  }
  const leaseId = await authorized(c, actor, caseId, versionId, scope);
  if (!leaseId) throw new Error("Signing context unavailable");
  // A pending object command binds first, which is an active-ancestry write. Decide before lease/case locks.
  // Bound signer objections retain their existing archived-ancestry exception.
  const needsActive = requireActiveAncestry === "if-unbound"
    ? (await c.query(`SELECT 1 FROM esign_signers s JOIN esign_versions v ON v.id=s.version_id
         JOIN esign_cases ec ON ec.id=v.case_id
        WHERE ec.org_id=$1 AND ec.id=$2 AND v.id=$3 AND s.id=$4 AND s.party_role=$5`,
        [actor.orgId, caseId, versionId, actor.userId, actor.kind])).rowCount !== 1
    : requireActiveAncestry;
  const target = needsActive ? await admitLeaseArchiveAncestry(c,actor.orgId,leaseId) : null;
  if (target) await assertCurrentArchiveCaller(c,actor);
  const lease = await c.query<{property_id:string;unit_id:string;target_room_id:string|null}>("SELECT property_id::text,unit_id::text,target_room_id::text FROM leases WHERE id=$1 AND org_id=$2 FOR UPDATE", [leaseId,actor.orgId]);
  if (lease.rowCount !== 1) throw new Error("Signing context unavailable");
  if (target && JSON.stringify(lease.rows[0]) !== JSON.stringify(target)) throw new Error("Signing context unavailable");
  const found = await c.query("SELECT id FROM esign_cases WHERE id=$1 AND org_id=$2 AND lease_id=$3 FOR UPDATE", [caseId,actor.orgId,leaseId]);
  if (found.rowCount !== 1) throw new Error("Signing context unavailable");
  if (versionId) {
    const version = await c.query("SELECT id FROM esign_versions WHERE id=$1 AND case_id=$2 FOR UPDATE", [versionId, caseId]);
    if (version.rowCount !== 1) throw new Error("Signing context unavailable");
  }
  if (target) await assertCurrentArchiveCaller(c,actor);
  await requireEsignOrganization(c, actor, true, enabled);
  if (await authorized(c,actor,caseId,versionId,scope) !== leaseId) throw new Error("Signing context unavailable");
  return leaseId;
}

/** Shared PDF/case operations admit bound parties only. */
export function lockSigningCase(c: Connection, actor: SigningActor, caseId: string, versionId?: string, enabled = esignEnabled(), requireActiveAncestry = false, requireV3Org = false) {
  return lockCase(c, actor, caseId, versionId, enabled, requireActiveAncestry, "bound", requireV3Org);
}

/** Narrow consent screen and lazy-bind transaction only. Never use for PDF or generic case operations. */
export function lockSigningConsentCase(c: Connection, actor: SigningActor, caseId: string, versionId: string, enabled = esignEnabled(), requireActiveAncestry: boolean | "if-unbound" = false, requireV3Org = false) {
  return lockCase(c, actor, caseId, versionId, enabled, requireActiveAncestry, "consent", requireV3Org);
}

export async function lockSigningLeaseForCreate(c: Connection, actor: SigningActor, leaseId: string, enabled = esignEnabled()) {
  if (actor.kind !== "staff") throw new Error("Signing context unavailable");
  await requireEsignOrganization(c, actor, true, enabled);
  await authorized(c,actor);
  const target=await admitLeaseArchiveAncestry(c,actor.orgId,leaseId);
  await assertCurrentArchiveCaller(c,actor);
  const lease = await c.query<{property_id:string;unit_id:string;target_room_id:string|null}>("SELECT property_id::text,unit_id::text,target_room_id::text FROM leases WHERE id=$1 AND org_id=$2 AND status<>'cancelled' FOR UPDATE",[leaseId,actor.orgId]);
  if (lease.rowCount !== 1) throw new Error("Signing context unavailable");
  if (JSON.stringify(lease.rows[0]) !== JSON.stringify(target)) throw new Error("Signing context unavailable");
  await assertCurrentArchiveCaller(c,actor);
  await requireEsignOrganization(c, actor, true, enabled);
  await authorized(c,actor);
  const held = await c.query("SELECT 1 FROM leases WHERE org_id=$1 AND id=$2 AND deposit_hold IS NOT NULL", [actor.orgId,leaseId]);
  if (held.rowCount && await depositHoldEnabled(actor.orgId, c)) throw new EsignDenied("Held lease requires paper");
}
