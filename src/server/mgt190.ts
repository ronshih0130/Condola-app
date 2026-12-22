import { createHash } from "node:crypto";
import type { Client } from "pg";
import { asService } from "./b109b-run-split";
import { assertCustomAuthorityOn, guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { FlowError } from "./errors";
import { esignEnabled, requireEsign } from "./esign/access";
import { EsignRepo } from "./esign/repo";
import { leaseTermsFactsOn } from "./lease-terms";
import { requireOrgScope } from "./org-guard";
import { admitLeaseArchiveAncestry } from "./record-archive-admission";
import { assertCurrentArchiveCaller } from "./record-archive-caller";
import { isUuid } from "./repair-rules";
import { assertStaff, type Session } from "./types";

export type CancelInput = { leaseId: string; reason: string; version: string; idempotencyKey: string };
export type CancelOffer = { version: string; open: boolean; invited: boolean };
/** Nothing but recorded money is in the way, so staff are told why (AC6). */
export type CancelBlocked = { blocked: "money" };
export type Cancellation = { actor: string; at: string; reason: string | null };

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const stale = () => new FlowError("errors.staleLease");

// MGT-160 has one pending portal invitation per contact. A tenant link is
// lease-specific. An owner link is contact-wide until bound to ONE version.
// Never collect invitations by contact, property or target room.
const pending = `FROM invitations i WHERE i.org_id=$1 AND i.status='pending' AND (
  (i.kind='tenant' AND i.lease_id=$2) OR (i.kind='owner' AND EXISTS (
    SELECT 1 FROM esign_versions v JOIN esign_cases c ON c.id=v.case_id
    WHERE v.id=i.signing_version_id AND c.org_id=i.org_id AND c.lease_id=$2))) ORDER BY i.id`;

type Version = { id: string; caseId: string; status: string; open: boolean };
type Terms = Awaited<ReturnType<typeof leaseTermsFactsOn>>;

/** Same projection in the staff page snapshot and after all writer waits.
 * A halted file needs an admin void even though it cannot take another signature. */
async function contextOn(client: Client, orgId: string, leaseId: string, facts: Terms) {
  if (facts.locked) return;
  const args = [orgId, leaseId];
  return asService(client, async () => {
    const lease = (await client.query<{ revision: string; enabled: boolean; state: "clear" | "money" | null }>(
      `SELECT jsonb_build_array(l.updated_at,l.status,l.esign_status,
                (SELECT count(*) FROM lease_signatures WHERE org_id=l.org_id AND lease_id=l.id AND status='signed')
              )::text AS revision, o.feature_flags->'esign'='true'::jsonb AS enabled,
              app.mgt190_cancel_state($1,$2) AS state
       FROM leases l JOIN organizations o ON o.id=l.org_id
       WHERE l.org_id=$1 AND l.id=$2`, args)).rows[0];
    if (!lease?.revision || !lease.state) return;
    if (lease.state === "money") return { blocked: "money" as const };
    const versions = (await client.query<Version>(
      `SELECT v.id, c.id AS "caseId", v.status, (v.status IN ('draft','sent','partially_signed')
          AND (v.sign_by IS NULL OR v.sign_by>clock_timestamp())) AS open
       FROM esign_cases c JOIN esign_versions v ON v.case_id=c.id
       WHERE c.org_id=$1 AND c.lease_id=$2 ORDER BY c.id,v.id`, args)).rows;
    const open = versions.filter(v => v.open);
    if (open.length && (!lease.enabled || !esignEnabled())) return;
    const invitations = (await client.query<{ id: string; live: boolean }>(
      `SELECT i.id, i.expires_at>clock_timestamp() AS live ${pending}`, args)).rows;
    const version = hash([lease.revision, facts.preparedTerms, facts.signatures, versions, invitations]);
    const offer = { version, open: open.length > 0, invited: invitations.some(i => i.live) };
    return { offer, open, ids: invitations.map(i => i.id) };
  });
}

export async function cancelOfferOn(client: Client, orgId: string, leaseId: string, facts: Terms): Promise<CancelOffer | CancelBlocked | undefined> {
  const ctx = await contextOn(client, orgId, leaseId, facts);
  return ctx?.offer ?? (ctx?.blocked && { blocked: ctx.blocked });
}

// Only after MGT-180 staff admission. No reason on leases, signer state or portal DTOs.
export async function cancellationOn(client: Client, orgId: string, leaseId: string) {
  return asService(client, async () => (await client.query<Cancellation>(
    `SELECT coalesce(nullif(btrim(p.display_name),''),a.actor_user_id::text,'—') AS actor,
       to_char(a.occurred_at AT TIME ZONE o.timezone,'YYYY-MM-DD HH24:MI') AS at, a.reason
     FROM audit_log a JOIN organizations o ON o.id=a.org_id LEFT JOIN profiles p ON p.id=a.actor_user_id
     WHERE a.org_id=$1 AND a.table_name='leases' AND a.row_id=$2 AND a.new_row->>'status'='cancelled'
       AND a.old_row->>'status' IS DISTINCT FROM 'cancelled' ORDER BY a.id DESC LIMIT 1`, [orgId, leaseId])).rows[0]);
}

export async function cancelLease(session: Session, input: CancelInput) {
  session = await guardEffectiveSession(session, "leases.edit");
  assertStaff(session, ["admin", "manager"], "leases.edit");
  const { leaseId, version, idempotencyKey } = input;
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!isUuid(leaseId) || !isUuid(idempotencyKey) || !reason || reason.length > 2000) throw new FlowError("errors.required");
  if (typeof version !== "string" || !/^[0-9a-f]{64}$/.test(version)) throw stale();
  const orgId = session.orgId, args = [orgId, leaseId];
  const request = `mgt190:${idempotencyKey}:${version}`;
  return tx(session.userId, client => withEffectiveAuthority(client, session, "leases.edit", async () => {
    await assertCurrentArchiveCaller(client, session);
    await asService(client, async () => {
      const org = await client.query("SELECT id FROM organizations WHERE id=$1 AND feature_flags->'brand_v3'='true'::jsonb FOR SHARE", [orgId]);
      if (!org.rowCount) throw new FlowError("errors.notFound");
    });
    const target = await admitLeaseArchiveAncestry(client, orgId, leaseId);
    const lease = (await client.query<typeof target & { status: string }>(
      `SELECT status,property_id,unit_id,target_room_id FROM leases WHERE org_id=$1 AND id=$2 FOR UPDATE`, args)).rows[0];
    if (!lease || lease.property_id !== target.property_id || lease.unit_id !== target.unit_id || lease.target_room_id !== target.target_room_id) throw stale();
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
    if (lease.status === "cancelled") {
      const replay = await asService(client, () => client.query(`SELECT 1 FROM audit_log
        WHERE org_id=$1 AND table_name='leases' AND row_id=$2 AND actor_user_id=$3
          AND request_id=$4 AND reason=$5 AND new_row->>'status'='cancelled' AND old_row->>'status'<>'cancelled'`,
        [orgId, leaseId, session.userId, request, reason]));
      if (!replay.rowCount) throw stale();
      return { leaseId };
    }
    const ctx = await contextOn(client, orgId, leaseId, await leaseTermsFactsOn(client, orgId, leaseId));
    if (!ctx?.offer || ctx.offer.version !== version) throw stale();
    if (ctx.offer.open) {
      assertStaff(session, ["admin"], "leases.edit");
      requireEsign(session);
      const repo = new EsignRepo({ check: async () => false }, (_, work) => asService(client, () => work(client)));
      for (const v of ctx.open) {
        await repo.voidUnsigned(session, v.caseId, v.id, "Lease cancelled", new Date().toISOString());
      }
    }
    if (ctx.ids.length) await asService(client, async () => {
      // Signing's sync trigger already revoked bound links. Both updates
      // fire portal_invite_secrets_drop for exactly the revoked invitations.
      await client.query("UPDATE invitations SET status='revoked' WHERE org_id=$1 AND id=ANY($2::uuid[]) AND status='pending'", [orgId, ctx.ids]);
    });
    await client.query("SELECT set_config('app.change_reason',$1,true),set_config('app.request_id',$2,true)", [reason, request]);
    const saved = await client.query(`UPDATE leases SET status='cancelled'
      WHERE org_id=$1 AND id=$2 AND status IN ('draft','pending_signature')`, args);
    if (saved.rowCount !== 1) throw stale();
    await assertCurrentArchiveCaller(client, session);
    return { leaseId };
  }), requireOrgScope(session));
}
