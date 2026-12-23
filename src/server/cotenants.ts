import type { Client } from "pg";
import type { TenantOption } from "../tenant-pick";
import { asService } from "./b109b-run-split";
import { assertCustomAuthorityOn, customAuthorityAllowsOn, guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { linkLeaseTenant } from "./domain";
import { FlowError, isDbTimeout } from "./errors";
import { normalizePhone } from "./lease-rules";
import { lockLeaseBrandOn, lockLeaseSigningOn } from "./lease-signing-void";
import { loadOrgCountry } from "./org-country";
import { requireOrgScope } from "./org-guard";
import { lockPortalContact, mintedLoginEmail } from "./portal-invite";
import { lockPortalCotenantFlagOn } from "./portal-tenant-gate";
import { admitLeaseArchiveAncestry } from "./record-archive-admission";
import { assertCurrentArchiveCaller } from "./record-archive-caller";
import { isUuid } from "./repair-rules";
import { assertStaff, type Session } from "./types";

/**
 * MGT-204-AC3 to AC6, AC10 and AC11: a co-tenant on a lease that already exists, added or taken out again by staff.
 *  - A signing that isn't finished (not fully signed, not voided; also a stopped or expired one) blocks both, and so does a lease signed
 *    online: its text names its tenants. A lease that isn't sent yet, was signed on paper or was imported takes another tenant.
 *  - The one row in lease_parties does the rest: the triggers of 20261231235465 let the person into the conversation from now on and name
 *    earlier repairs as the main tenant's. Bills, their addressee and the uploaded paper stay as they are.
 *  - Lock order: company, lease, the person's invitation key (as the invitation writer), signing and invitations, conversation.
 */
export type CoTenantBlock = "unfinished" | "online";
export type CoTenantState = {
  /** Undefined: the action isn't offered at all (the switch is off, the lease has ended, or it already has a follow-up lease). */
  add?: { blocked?: CoTenantBlock; paper: boolean };
  /** Per co-tenant; nobody is listed while a signing is unfinished or after online signing. */
  remove: Record<string, "allowed" | "joined">;
  /** The co-tenants with an open invitation for this lease. */
  invited: string[];
};
type Facts = { open: boolean; flag: boolean; unfinished: boolean; online: boolean; paper: boolean };

/** Service role, after staff admission. Runs again in a fresh statement after every wait. */
async function factsOn(client: Client, orgId: string, leaseId: string) {
  return asService(client, async () => (await client.query<Facts>(
    `WITH versions AS (
       SELECT v.status, v.completed_at FROM esign_cases c JOIN esign_versions v ON v.case_id=c.id WHERE c.org_id=$1 AND c.lease_id=$2),
     paper AS (
       SELECT EXISTS (SELECT 1 FROM lease_signed_pdfs WHERE org_id=$1 AND lease_id=$2)
           OR EXISTS (SELECT 1 FROM audit_log WHERE org_id=$1 AND table_name='lease_paper_contracts'
                AND event_type='paper_contract_recorded' AND new_row->>'leaseId'=$2::uuid::text) AS recorded)
     SELECT l.status IN ('draft','pending_signature','active')
         AND (l.moved_out_on IS NULL OR l.moved_out_on >= (statement_timestamp() AT TIME ZONE p.timezone)::date)
         -- b071_party_guard: once a follow-up lease was made, the people on this one are fixed.
         AND NOT EXISTS (SELECT 1 FROM leases n WHERE n.org_id=l.org_id AND n.previous_lease_id=l.id) AS open,
       (o.feature_flags->'cotenant_portal_invite'='true'::jsonb) IS TRUE AS flag,
       EXISTS (SELECT 1 FROM versions WHERE status IN ('draft','sent','partially_signed')) OR l.esign_status='partially_signed' AS unfinished,
       EXISTS (SELECT 1 FROM versions WHERE status IN ('fully_signed','superseded') OR completed_at IS NOT NULL)
         OR (l.esign_status='fully_signed' AND NOT paper.recorded) AS online,
       l.esign_status='imported' OR paper.recorded AS paper
     FROM leases l JOIN organizations o ON o.id=l.org_id JOIN properties p ON p.org_id=l.org_id AND p.id=l.property_id CROSS JOIN paper
     WHERE l.org_id=$1 AND l.id=$2`, [orgId, leaseId])).rows[0]);
}
const blockOf = (facts: Facts): CoTenantBlock | undefined => facts.online ? "online" : facts.unfinished ? "unfinished" : undefined;

/**
 * Whether each co-tenant can still be taken out (AC10): somebody who hasn't joined can. Somebody who already had an account counts as
 * joined from the start, so they can until they have done something on this lease. Whoever joined through this lease can't.
 */
async function removableOn(client: Client, orgId: string, leaseId: string, contactId: string | null = null) {
  return asService(client, async () => (await client.query<{ contactId: string; state: "allowed" | "joined"; invited: boolean }>(
    `SELECT c.id::text AS "contactId",
       CASE WHEN app.mgt172_contact_joined(c.org_id,c.id) AND (
         EXISTS (SELECT 1 FROM invitations i WHERE i.org_id=$1 AND i.contact_id=c.id AND i.lease_id=$2 AND i.kind='tenant' AND i.status='accepted')
         OR EXISTS (SELECT 1 FROM messages m JOIN message_threads t ON t.id=m.thread_id WHERE t.org_id=$1 AND t.lease_id=$2
              AND (m.sender_contact_id=c.id OR m.sender_user_id=c.user_id))
         OR EXISTS (SELECT 1 FROM payments y WHERE y.org_id=$1 AND y.lease_id=$2 AND (y.payer_contact_id=c.id OR y.submitted_by=c.user_id))
         OR EXISTS (SELECT 1 FROM maintenance_tickets r WHERE r.org_id=$1 AND r.lease_id=$2 AND (r.reported_by_contact_id=c.id OR r.reported_by_user=c.user_id
              OR EXISTS (SELECT 1 FROM ticket_comments k WHERE k.org_id=$1 AND k.ticket_id=r.id AND k.author_user_id=c.user_id)))
         OR EXISTS (SELECT 1 FROM app.handover_replies h WHERE h.org_id=$1 AND h.lease_id=$2 AND h.actor_id=c.user_id)
         OR EXISTS (SELECT 1 FROM app.handover_attachments h WHERE h.org_id=$1 AND h.lease_id=$2 AND h.created_by=c.user_id)
         OR app.mgt204_renewal_answered($1::uuid,$2::uuid,c.id)
         OR EXISTS (SELECT 1 FROM esign_cases e JOIN esign_audit_events a ON a.case_id=e.id WHERE e.org_id=$1 AND e.lease_id=$2
              AND a.event_type='content_open' AND a.payload->>'signerId'=c.user_id::text)
         -- Named as a signer before 3.0: that row alone opens the contract, also after it was voided. A 3.0 signing asks who is on the
         -- lease each time and names everybody with an account when it is sent, so there only an opened contract counts (above).
         OR EXISTS (SELECT 1 FROM esign_cases e JOIN esign_versions v ON v.case_id=e.id JOIN esign_signers s ON s.version_id=v.id
              WHERE e.org_id=$1 AND e.lease_id=$2 AND s.id=c.user_id AND s.party_role='tenant'
              AND v.state->>'v3' IS DISTINCT FROM 'true')
       ) THEN 'joined' ELSE 'allowed' END AS state,
       EXISTS (SELECT 1 FROM invitations i WHERE i.org_id=$1 AND i.contact_id=c.id AND i.lease_id=$2 AND i.kind='tenant'
         AND i.status='pending' AND i.expires_at>clock_timestamp()) AS invited
     FROM lease_parties lp JOIN contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
     WHERE lp.org_id=$1 AND lp.lease_id=$2 AND lp.role='co_tenant' AND ($3::uuid IS NULL OR c.id=$3::uuid)`, [orgId, leaseId, contactId])).rows);
}

/** For the lease page, inside its own read. Only after admitting an administrator or manager who may edit leases. */
export async function coTenantStateOn(client: Client, orgId: string, leaseId: string): Promise<CoTenantState | undefined> {
  const facts = await factsOn(client, orgId, leaseId);
  if (!facts?.open) return;
  const blocked = blockOf(facts);
  const people = blocked ? [] : await removableOn(client, orgId, leaseId);
  return { ...(facts.flag ? { add: { ...(blocked ? { blocked } : {}), paper: facts.paper } } : {}),
    remove: Object.fromEntries(people.map(person => [person.contactId, person.state])), invited: people.filter(person => person.invited).map(person => person.contactId) };
}

export type CoTenantOption = TenantOption & { joined: boolean };
/** The company's tenants for the dialog, read when it opens. `joined`: the lease appears in their account as soon as they are added. */
export async function coTenantOptions(input: Session, leaseId: string): Promise<{ tenants: CoTenantOption[]; callingCode: string }> {
  const session = await admitted(input, leaseId);
  const { callingCode } = await loadOrgCountry(session.orgId);
  const tenants = await tx(session.userId, client => withEffectiveAuthority(client, session, "leases.edit", async () => {
    await assertCurrentArchiveCaller(client, session);
    const contact = await customAuthorityAllowsOn(client, session, "tenants.contact");
    return asService(client, async () => (await client.query<CoTenantOption>(
      `SELECT c.id::text, c.display_name AS name, CASE WHEN $2 THEN c.phone_e164 END AS phone, CASE WHEN $2 THEN c.email::text END AS email,
         app.mgt172_contact_joined(c.org_id,c.id) AS joined
       FROM contacts c WHERE c.org_id=$1 AND c.is_tenant AND c.archived_at IS NULL ORDER BY c.display_name, c.id`, [session.orgId, contact])).rows);
  }), requireOrgScope(session), { readOnly: true });
  return { tenants, callingCode };
}

export type AddCoTenant = { leaseId: string; idempotencyKey: string;
  /** Staff have read that this person sees the lease as soon as they are added. */
  confirmedJoined?: boolean } & ({ contactId: string } | { name: string; phone: string; email: string });
export type AddedCoTenant = { state: "saved"; contactId: string } | { state: "exists" | "joins"; name: string } | { state: CoTenantBlock };
export type RemovedCoTenant = { state: "saved" } | { state: "joined"; name: string } | { state: "stale" };

async function admitted(input: Session, leaseId: string) {
  const session = await guardEffectiveSession(input, "leases.edit");
  assertStaff(session, ["admin", "manager"], "leases.edit");
  if (!isUuid(leaseId)) throw new FlowError("errors.notFound");
  return session;
}

/** The handover pages and visit answers lock the person before the lease, so the two can wait for each other. Nothing is written then. */
const waitedTooLong = (error: unknown) => isDbTimeout(error) || (error as { code?: unknown } | null)?.code === "40P01";

/**
 * Everything both writers wait for, in one order. A signing, a payment, a repair or a message that is being written is waited for, and
 * then counts. One that starts while this holds the lease waits, and can still arrive just after a removal: its sender was checked before.
 */
async function locked<T>(session: Session, leaseId: string, contactId: string, work: (client: Client) => Promise<T>): Promise<T> {
  const args = [session.orgId, leaseId];
  try {
    return await tx(session.userId, client => withEffectiveAuthority(client, session, "leases.edit", async () => {
      await assertCustomAuthorityOn(client, session, "leases.edit");
      await assertCurrentArchiveCaller(client, session);
      await lockLeaseBrandOn(client, session.orgId);
      const target = await admitLeaseArchiveAncestry(client, session.orgId, leaseId);
      const lease = (await client.query<typeof target>("SELECT property_id,unit_id,target_room_id FROM leases WHERE org_id=$1 AND id=$2 FOR UPDATE", args)).rows[0];
      if (!lease || lease.property_id !== target.property_id || lease.unit_id !== target.unit_id || lease.target_room_id !== target.target_room_id)
        throw new FlowError("errors.notFound");
      // Before the invitations: somebody accepting one takes this key first and the invitation second.
      if (contactId) await lockPortalContact(client, contactId);
      await lockLeaseSigningOn(client, session, leaseId);
      await asService(client, () => client.query("SELECT id FROM message_threads WHERE org_id=$1 AND lease_id=$2 AND kind='lease' ORDER BY id FOR UPDATE", args));
      const result = await work(client);
      await assertCurrentArchiveCaller(client, session);
      return result;
    }), requireOrgScope(session));
  } catch (error) {
    if (waitedTooLong(error) || waitedTooLong((error as { cause?: unknown } | null)?.cause)) throw new FlowError("errors.busy");
    throw error;
  }
}

/** Pressed twice, or again after a lost answer: the row of the first press, from the audit trail it left. */
async function replayOn(client: Client, session: Session, leaseId: string, request: string, action: "insert" | "delete") {
  return asService(client, async () => (await client.query<{ contactId: string }>(
    `SELECT coalesce(new_row,old_row)->>'contact_id' AS "contactId" FROM audit_log WHERE org_id=$1 AND table_name='lease_parties' AND action=$5::audit_action
      AND actor_user_id=$3 AND request_id=$4 AND coalesce(new_row,old_row)->>'lease_id'=$2::uuid::text ORDER BY id DESC LIMIT 1`,
    [session.orgId, leaseId, session.userId, request, action])).rows[0]?.contactId);
}

export async function addCoTenant(input: Session, change: AddCoTenant): Promise<AddedCoTenant> {
  const session = await admitted(input, change.leaseId);
  if (!isUuid(change.idempotencyKey)) throw new FlowError("errors.required");
  const orgId = session.orgId, leaseId = change.leaseId.toLowerCase(), request = `mgt204:add:${change.idempotencyKey.toLowerCase()}`;
  const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const picked = "contactId" in change ? text(change.contactId).toLowerCase() : "";
  if ("contactId" in change && !isUuid(picked)) throw new FlowError("errors.notFound");
  const name = "contactId" in change ? "" : text(change.name), typed = "contactId" in change ? "" : text(change.phone);
  const email = "contactId" in change ? null : text(change.email).toLowerCase() || null, phone = typed ? normalizePhone(typed) : null;
  if (!picked) {
    if (!name) throw new FlowError("errors.required", { field: "s_0c5acea" });
    if (!typed) throw new FlowError("errors.required", { field: "s_522cf12" });
    if (!phone) throw new FlowError("errors.phone");
    if (email && (!email.includes("@") || mintedLoginEmail(email))) throw new FlowError("errors.email");
  }
  return locked(session, leaseId, picked, async (client): Promise<AddedCoTenant> => {
    const before = await replayOn(client, session, leaseId, request, "insert");
    if (before) return { state: "saved", contactId: before };
    // AC11: the switch stays as it is until this is saved.
    if (!await asService(client, () => lockPortalCotenantFlagOn(client, orgId))) throw new FlowError("errors.notFound");
    const facts = await factsOn(client, orgId, leaseId);
    if (!facts?.open) throw new FlowError("errors.notFound");
    const blocked = blockOf(facts);
    if (blocked) return { state: blocked };
    // AC6: the first person is the main tenant. A lease without one is not repaired here.
    if (!(await client.query("SELECT 1 FROM lease_parties WHERE org_id=$1 AND lease_id=$2 AND role='primary'", [orgId, leaseId])).rowCount) throw new FlowError("errors.notFound");
    if (picked) {
      const person = (await asService(client, () => client.query<{ name: string; joined: boolean; party: boolean }>(
        `SELECT c.display_name AS name, app.mgt172_contact_joined(c.org_id,c.id) AS joined,
           EXISTS (SELECT 1 FROM lease_parties lp WHERE lp.org_id=c.org_id AND lp.lease_id=$3 AND lp.contact_id=c.id) AS party
         FROM contacts c WHERE c.org_id=$1 AND c.id=$2 AND c.is_tenant AND c.archived_at IS NULL`, [orgId, picked, leaseId]))).rows[0];
      if (!person) throw new FlowError("errors.notFound");
      if (person.party) return { state: "exists", name: person.name };
      if (person.joined && change.confirmedJoined !== true) return { state: "joins", name: person.name };
    }
    const { contactId } = await linkLeaseTenant(client, session, { tenantContactId: picked, name, email, phone, lineId: null });
    await client.query("SELECT set_config('app.request_id',$1,true)", [request]);
    await client.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [orgId, leaseId, contactId]);
    return { state: "saved", contactId };
  });
}

export async function removeCoTenant(input: Session, change: { leaseId: string; contactId: string; idempotencyKey: string }): Promise<RemovedCoTenant> {
  const session = await admitted(input, change.leaseId);
  if (!isUuid(change.contactId)) throw new FlowError("errors.notFound");
  if (!isUuid(change.idempotencyKey)) throw new FlowError("errors.required");
  const orgId = session.orgId, leaseId = change.leaseId.toLowerCase(), contactId = change.contactId.toLowerCase();
  const request = `mgt204:remove:${change.idempotencyKey.toLowerCase()}`;
  return locked(session, leaseId, contactId, async (client): Promise<RemovedCoTenant> => {
    if (await replayOn(client, session, leaseId, request, "delete") === contactId) return { state: "saved" };
    // Somebody who was joining at this moment has finished by now and counts as joined; whoever comes later finds no invitation.
    const facts = await factsOn(client, orgId, leaseId);
    const person = facts?.open && !blockOf(facts) ? (await removableOn(client, orgId, leaseId, contactId))[0] : undefined;
    if (!person) return { state: "stale" };
    if (person.state === "joined") {
      const name = (await client.query<{ name: string }>("SELECT display_name AS name FROM contacts WHERE org_id=$1 AND id=$2", [orgId, contactId])).rows[0].name;
      return { state: "joined", name };
    }
    await asService(client, async () => {
      // This lease's invitation only (MGT-160-AC9). The database drops its link and codes with it.
      await client.query("UPDATE invitations SET status='revoked' WHERE org_id=$1 AND contact_id=$2 AND lease_id=$3 AND kind='tenant' AND status='pending'", [orgId, contactId, leaseId]);
      // A notice about this lease that still waits isn't sent any more. One a sender holds right now is on its way.
      await client.query(`UPDATE notifications SET status='cancelled' WHERE id IN (SELECT id FROM notifications
        WHERE org_id=$1 AND recipient_contact_id=$2 AND lease_id=$3 AND status='queued' FOR UPDATE SKIP LOCKED)`, [orgId, contactId, leaseId]);
    });
    await client.query("SELECT set_config('app.request_id',$1,true)", [request]);
    const gone = await client.query("DELETE FROM lease_parties WHERE org_id=$1 AND lease_id=$2 AND contact_id=$3 AND role='co_tenant'", [orgId, leaseId, contactId]);
    if (gone.rowCount !== 1) throw new FlowError("errors.notFound");
    return { state: "saved" };
  });
}
