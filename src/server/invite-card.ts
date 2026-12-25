import type { Client } from "pg";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { asService } from "./b109b-run-split";
import { svc, tx } from "./db";
import { joinStateOn, reinviteClosedOn } from "./join-records";
import { can } from "./perms";
import { mintedLoginEmail, portalLoginReady } from "./portal-invite";
import { assertCurrentArchiveCaller } from "./record-archive-caller";
import { TENANTS_ADMISSION_SQL } from "./b3-tenants";
import { roomInviteTargetSql } from "./portal-tenant-gate";
import { roomInviteEnabledForOrg } from "./room-invite";
import { leaseHoldsHomeSql } from "./lease-last-day";
import { readCreateSigningCardFacts, type CreateDeliveryState } from "./esign/create-signing-state";
import { portalResendControl, portalResendEnabled } from "./portal-resend";
import { realEmailLaneEnabled } from "./real-email-lane";
import { inviteSentAt, maskInviteEmail, maskInvitePhone } from "../lib/invite-mask";
import { sameId } from "../lib/portal-page";
import { displaySampleName } from "./sandbox-data";
import type { Session } from "./types";

/**
 * B-005 S2a (design note s2-design-note-r2.md §3.1; Round 20 MGT-160-AC7…AC9): the 3.0 invite card readers for
 * R14-OWN-INVITE, R17-TEN-INVITE and R20-*. They mirror the one invite writer (issuePortalInvite): one pending
 * owner/tenant invitation per contact, contact-wide; "joined" is the writer's `activated` (a ready login and no
 * pending invitation), or a join on record: joining with LINE sets no password (PLT-74-AC7).
 * - joined: no card.
 * - elsewhere (MGT-160-AC9): the person's pending invitation belongs to another role or lease; the card only says so
 *   and links to that page. Nothing here can revoke it.
 * - none / pending: the card with its actions (MGT-160-AC1…AC5, AC8 email first).
 * Raw email and phone never leave this module; only the masked contact does (「邀請對象」; 「寄到」 once sending is live).
 */
export type InviteCardData =
  | { state: "joined" }
  | { state: "elsewhere"; role: "owner" | "tenant"; place: string; href: string }
  /** closed: PLT-77-AC9, a cancelled join left data on this contact. */
  /** lapsed: invited before, not joined, and that invitation is over (the rule of 今天, MGT-191). */
  | { state: "none"; closed?: true; lapsed?: true }
  | {
      state: "pending";
      inviteId: string;
      sentAt: string;
      to: string;
      channel: "email" | "phone" | null;
      resend: { sourceId: string; company: string; used: boolean } | null;
      delivery?: CreateDeliveryState;
      /** MGT-160-AC11: an invitation can really be sent. Absent = no text may say or offer it. */
      sendLive?: true;
    };
export type TenantInviteCard = { contactId: string; name: string; role: "primary" | "co_tenant"; data: Exclude<InviteCardData, { state: "joined" }> };

type Pending = {
  id: string; kind: string; lease_id: string | null; target_room_id:string|null; target_unit_id:string|null; email: string | null; phone_e164: string | null; created_at: Date; company: string; place: string | null;
};
type Read = { userId: string | null; pending: Pending | null; used: boolean | null; joined?:boolean; recorded?:boolean; closed?:boolean; asked?:boolean; lapsed?:boolean; delivery?:CreateDeliveryState };

function allowed(session: Session) {
  return session.kind === "staff" && ["admin", "manager"].includes(session.role ?? "") && can(session, "leases.edit");
}

// Shared single live contact invitation (MGT-160 / MGT-174).
export const LIVE_CONTACT_INVITE_SQL = "i.status = 'pending' AND i.kind IN ('owner', 'tenant') AND i.expires_at > now()";
/** The card's second read, for a contact the first one admitted. The check for a linked LINE takes a lock, which a read-only
 *  transaction refuses, so it has its own.
 *  - recorded: the join itself wrote it, for this contact and the account it has now, and it's gone once the join is cancelled. A LINE
 *    that is only connected, an invitation nobody accepted and a join at another company leave none here.
 *  - lapsed: never for somebody who can sign in here in any way, even where that proves no join. */
async function withJoin(session: Session, contactId: string, read: Read, ownerCard = false): Promise<Read> {
  // While the owner's page missed a join with LINE, staff could make another link. The owner has joined all the same.
  if (read.joined || read.pending && !(ownerCard && read.pending.kind === "owner")) return read;
  const { signsIn, recorded } = !read.userId ? { signsIn: false, recorded: false } : await svc(session.userId, async client => {
    const signsIn = read.joined ?? (await client.query<{ joined: boolean }>(
      "SELECT app.mgt172_contact_joined($1, $2) AS joined", [session.orgId, contactId])).rows[0]?.joined !== false;
    const state = signsIn ? await joinStateOn(client, session.orgId, contactId) : null;
    return { signsIn, recorded: state?.joined === true && state.method !== "unknown" };
  });
  return recorded ? { ...read, pending: null, recorded } : { ...read, ...(read.asked && !signsIn ? { lapsed: true } : {}) };
}
/** The writer's contact-wide pending read (portal-invite.ts), without its row lock, plus the display place. */
async function readOn(client: Client, session: Session, contact: { id: string; user_id: string | null }): Promise<Read> {
  const pending = (await client.query<Pending>(
    `SELECT i.id::text, i.kind::text, i.lease_id::text AS lease_id, i.target_room_id::text, i.target_unit_id::text, i.email::text AS email, i.phone_e164,
            i.created_at, o.name AS company,
            CASE i.kind
              WHEN 'tenant' THEN coalesce((SELECT p.name || ' ' || u.label || coalesce(' ' || r.label, '')
                                    FROM leases l JOIN properties p ON p.id = l.property_id AND p.org_id = l.org_id
                                    JOIN units u ON u.id = l.unit_id AND u.org_id = l.org_id
                                    LEFT JOIN rooms r ON r.id = l.target_room_id AND r.org_id = l.org_id
                                   WHERE l.id = i.lease_id AND l.org_id = i.org_id),
                 (SELECT concat_ws(' ',p.name,u.label,r.label)
                   FROM units u JOIN properties p ON p.org_id=u.org_id AND p.id=u.property_id
                   LEFT JOIN rooms r ON r.org_id=u.org_id AND r.unit_id=u.id AND r.id=i.target_room_id
                   WHERE u.org_id=i.org_id AND (u.id=i.target_unit_id OR r.id IS NOT NULL)))
              WHEN 'owner' THEN (SELECT string_agg(p.name, '、' ORDER BY p.name, p.id)
                                   FROM property_owners po JOIN properties p ON p.id = po.property_id AND p.org_id = po.org_id
                                  WHERE po.owner_contact_id = i.contact_id AND po.org_id = i.org_id AND p.archived_at IS NULL)
            END AS place
       FROM invitations i JOIN organizations o ON o.id = i.org_id
      WHERE i.org_id = $1 AND i.contact_id = $2 AND ${LIVE_CONTACT_INVITE_SQL}
      ORDER BY i.created_at DESC, i.id LIMIT 1`,
    [session.orgId, contact.id],
  )).rows[0] ?? null;
  let used: boolean | null = null;
  if (pending && await portalResendEnabled(client, session.orgId)) {
    used = (await client.query<{ used: boolean }>(`SELECT app.b005_resend_used($1, $2) AS used`, [session.orgId, pending.id])).rows[0]?.used === true;
  }
  const closed = !pending && await asService(client, () => reinviteClosedOn(client, session.orgId, contact.id));
  const asked = !pending && !closed && (await client.query(
    `SELECT 1 FROM invitations WHERE org_id = $1 AND contact_id = $2 AND kind IN ('owner', 'tenant') LIMIT 1`, [session.orgId, contact.id])).rowCount === 1;
  return { userId: contact.user_id, pending, used, ...(closed ? {closed} : {}), ...(asked ? {asked} : {}) };
}
/** Joined, and whether the invitation was sent. Read once the card's transaction has ended: these facts have a connection of their own, and a
 *  request that holds one while it waits for a second can wait forever. When they can't be read, the card stands without them. */
async function withFacts(session: Session, contactId: string, read: Read): Promise<Read> {
  const facts = await readCreateSigningCardFacts(session, contactId, read.pending?.id);
  return facts ? { ...read, joined: facts.joined, ...(facts.delivery ? { delivery: facts.delivery } : {}) } : read;
}

async function decide(read: Read, orgId: string, kind: "owner" | "tenant", contactId: string, leaseId?: string, targetId?: string): Promise<InviteCardData> {
  const { pending, used } = read;
  if (!pending) return read.recorded || (read.joined ?? await portalLoginReady(read.userId)) ? { state: "joined" }
    : { state: "none", ...(read.closed ? { closed: true as const } : {}), ...(read.lapsed ? { lapsed: true as const } : {}) };
  const mine = pending.kind === kind && (kind === "owner" || (targetId ? !pending.lease_id && sameId(pending.target_room_id ?? pending.target_unit_id ?? "", targetId) : !!leaseId && sameId(pending.lease_id ?? "", leaseId)));
  if (!mine) {
    const role = pending.kind === "owner" ? "owner" : "tenant";
    const href = role === "owner" ? `/m/owners/${contactId}`
      : pending.target_room_id ? `/m/rooms/${pending.target_room_id}`
      : pending.target_unit_id ? `/m/units/${pending.target_unit_id}`
      : `/m/leases/${pending.lease_id ?? ""}`;
    return { state: "elsewhere", role, place: pending.place ?? "", href };
  }
  const email = (pending.email ?? "").trim();
  const realEmail = email !== "" && !mintedLoginEmail(email);
  const phone = (pending.phone_e164 ?? "").trim();
  // MGT-160-AC8 (Round 20 Q3 = A): email first; the phone only when there is no email.
  const channel = realEmail ? "email" : phone ? "phone" : null;
  return {
    state: "pending",
    inviteId: pending.id,
    sentAt: inviteSentAt(new Date(pending.created_at)),
    to: channel === "email" ? maskInviteEmail(email) : channel === "phone" ? maskInvitePhone(phone) : "",
    channel,
    resend: used === null ? null : { sourceId: pending.id, company: pending.company, used },
    ...(read.delivery ? {delivery:read.delivery} : {}),
    ...(realEmailLaneEnabled(orgId, process.env) ? {sendLive:true as const} : {}),
  };
}

/** R14-OWN-INVITE / R20-INVITE-ELSEWHERE-O: the owner page's 「邀請」 card. */
export async function inviteCardV3(session: Session, input: { kind: "owner"; contactId: string }): Promise<InviteCardData | null> {
  if (!allowed(session) || input.kind !== "owner") return null;
  session = await guardEffectiveSession(session, "leases.edit");
  const read = await tx(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
    const contact = (await client.query<{ id: string; user_id: string | null }>(
      `SELECT c.id::text, c.user_id::text AS user_id FROM contacts c
        WHERE c.id = $1 AND c.org_id = $2 AND c.archived_at IS NULL AND c.is_owner`,
      [input.contactId, session.orgId],
    )).rows[0];
    return contact ? readOn(client, session, contact) : null;
  }), { orgId: session.orgId, environment: session.environment }, { readOnly: true });
  return read ? decide(await withJoin(session, input.contactId, read, true), session.orgId, "owner", input.contactId) : null;
}

/**
 * R17-TEN-INVITE / R20-TEN-INVITE-MULTI / R20-INVITE-ELSEWHERE-L (MGT-160-AC2, AC7): one card per not-joined
 * primary tenant or co-tenant of the lease (contact not archived), primary first, then co-tenants in party order.
 * Occupants and guarantors never have one (MGT-158-AC18). `null` = not allowed or the read failed.
 */
export async function leaseInviteCardsV3(session: Session, leaseId: string): Promise<TenantInviteCard[] | null> {
  if (!allowed(session)) return null;
  session = await guardEffectiveSession(session, "leases.edit");
  const roomInvite = await roomInviteEnabledForOrg(session.orgId);
  const reads = await tx(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
    const parties = (await client.query<{ id: string; user_id: string | null; name: string; role: "primary" | "co_tenant" }>(
      `SELECT c.id::text, c.user_id::text AS user_id, c.display_name AS name, lp.role::text AS role
         FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id AND c.org_id = lp.org_id
        WHERE lp.org_id = $1 AND lp.lease_id = $2 AND lp.role IN ('primary', 'co_tenant')
          AND c.archived_at IS NULL AND c.is_tenant
        ORDER BY CASE lp.role WHEN 'primary' THEN 0 ELSE 1 END, lp.created_at, lp.id`,
      [session.orgId, leaseId],
    )).rows;
    const out: Array<{ party: (typeof parties)[number]; read: Read }> = [];
    for (const party of parties) out.push({ party, read: await readOn(client, session, party) });
    return out;
  }), { orgId: session.orgId, environment: session.environment }, { readOnly: true });
  const cards: TenantInviteCard[] = [];
  for (const { party, read } of reads) {
    const data = await decide(await withJoin(session, party.id, roomInvite ? await withFacts(session, party.id, read) : read), session.orgId, "tenant", party.id, leaseId);
    if (data.state !== "joined") cards.push({ contactId: party.id, name: party.name, role: party.role, data });
  }
  return cards;
}

export type SigningInviteElsewhere = { name: string; role: "owner" | "tenant"; place: string; href: string };
/**
 * MGT-160-AC9 for a refused 送出簽署: which signer of this lease still has an open invitation from this company for another
 * page, and where it is. Same staff, same organization and same reader as the invitation card. `null` when there is
 * none or its place can't be read by this person; an invitation from another company is never looked for.
 */
export async function signingInviteElsewhere(session: Session, leaseId: string, owners: boolean): Promise<SigningInviteElsewhere | null> {
  if (!allowed(session)) return null;
  session = await guardEffectiveSession(session, "leases.edit");
  const reads = await tx(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
    const signers = (await client.query<{ id: string; user_id: string | null; name: string; kind: "owner" | "tenant" }>(
      `SELECT c.id::text, c.user_id::text AS user_id, c.display_name AS name, 'tenant' AS kind
         FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id AND c.org_id = lp.org_id
        WHERE lp.org_id = $1 AND lp.lease_id = $2 AND lp.role IN ('primary', 'co_tenant') AND c.archived_at IS NULL
       UNION
       SELECT c.id::text, c.user_id::text, c.display_name, 'owner'
         FROM leases l JOIN organizations o ON o.id = l.org_id
         JOIN property_owners po ON po.property_id = l.property_id AND po.org_id = l.org_id
         JOIN contacts c ON c.id = po.owner_contact_id AND c.org_id = po.org_id
        WHERE $3 AND l.org_id = $1 AND l.id = $2 AND c.archived_at IS NULL
          AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
          AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date)
        ORDER BY 4 DESC, 1`,
      [session.orgId, leaseId, owners],
    )).rows;
    const out: Array<{ signer: (typeof signers)[number]; read: Read }> = [];
    for (const signer of signers) out.push({ signer, read: await readOn(client, session, signer) });
    return out;
  }), { orgId: session.orgId, environment: session.environment }, { readOnly: true });
  for (const { signer, read: found } of reads) {
    const read = await withFacts(session, signer.id, found);
    if (read.joined) continue;
    const data = await decide(read, session.orgId, signer.kind, signer.id, leaseId);
    if (data.state === "elsewhere" && data.place) return { name: displaySampleName(signer.name), role: data.role, place: data.place, href: data.href };
  }
  return null;
}

export type TenantPageInvite = {data: InviteCardData; leaseId?: string; targetId?: string; place?: string; associationDate?: string | null};

// Match OVERVIEW_LEASE_IDS_SQL and the MGT-175 history lateral's admitted party scope.
export const tenantHistoryPartySql = (directory: boolean) => `(lp.role='primary' OR (${directory} AND lp.role='co_tenant'))`;

// overview-rules.ts formerTenantLease/currentRoomAssociation: take the latest
// move-out across ALL scoped former leases, not the lease ordered by start_date.
export const tenantRoomAssociationSql = (directory: boolean) => `
      WITH former AS (
        SELECT max(coalesce(l.moved_out_on,l.terminated_on,l.end_date)) AS ended_on
        FROM leases l JOIN lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id
        WHERE l.org_id=$1 AND lp.contact_id=$2 AND ${tenantHistoryPartySql(directory)} AND l.status IN ('ended','terminated')
      ), targets AS (
        SELECT coalesce(r.id,u.id) AS id, u.id AS unit_id, r.id AS room_id,
          concat_ws(' ',p.name,u.label,r.label) AS place, p.timezone,
          EXISTS (SELECT 1 FROM leases l WHERE l.org_id=u.org_id AND l.status NOT IN ('ended','terminated','cancelled')
            AND (l.target_room_id=r.id OR l.target_unit_id=u.id OR (r.id IS NULL AND l.unit_id=u.id))) AS leaving
        FROM units u JOIN properties p ON p.org_id=u.org_id AND p.id=u.property_id
        LEFT JOIN rooms r ON r.org_id=u.org_id AND r.unit_id=u.id AND r.archived_at IS NULL AND u.rental_mode='by_room'
        WHERE u.org_id=$1 AND u.archived_at IS NULL AND p.archived_at IS NULL
          AND (u.rental_mode='whole_unit' OR r.id IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.org_id=u.org_id AND ${leaseHoldsHomeSql("l")}
            AND (l.target_room_id=r.id OR l.target_unit_id=u.id OR (r.id IS NULL AND l.unit_id=u.id)))
          -- Whoever still has a lease for this room or the whole unit is the present tenant, not the next one. One for another room says nothing.
          AND NOT EXISTS (SELECT 1 FROM lease_parties lp JOIN leases l ON l.org_id=lp.org_id AND l.id=lp.lease_id
            WHERE lp.org_id=$1 AND lp.contact_id=$2 AND l.status NOT IN ('ended','terminated','cancelled')
              AND (l.target_room_id=r.id OR l.target_unit_id=u.id OR (r.id IS NULL AND l.unit_id=u.id)))
      ), associations AS (
        SELECT t.id,t.place,t.timezone,t.leaving,i.created_at AS at
        FROM invitations i JOIN targets t ON t.id=coalesce(i.target_room_id,i.target_unit_id)
        WHERE i.org_id=$1 AND i.contact_id=$2 AND i.kind='tenant' AND ${roomInviteTargetSql("i")}
        UNION ALL
        SELECT t.id,t.place,t.timezone,t.leaving,b.bound_at FROM app.unit_bindings b
        JOIN targets t ON t.unit_id=b.unit_id AND (b.room_id=t.room_id OR (b.room_id IS NULL AND t.room_id IS NULL))
        JOIN contacts c ON c.org_id=b.org_id AND c.id=b.contact_id AND c.user_id=b.user_id
        WHERE b.org_id=$1 AND b.contact_id=$2 AND b.status='pending'
        UNION ALL
        SELECT t.id,t.place,t.timezone,t.leaving,NULL::timestamptz FROM targets t
        CROSS JOIN LATERAL app.mgt172_unit_qr_joined($1,t.unit_id) a
        WHERE t.room_id IS NULL AND a.contact_id=$2
      )
      SELECT id::text AS "targetId",place,(at AT TIME ZONE timezone)::date::text AS "associationDate",leaving
      FROM associations CROSS JOIN former
      -- The QR helper exposes no timestamp; it cannot prove a new association
      -- after a known move-out. Preserve it only when no former lease exists.
      WHERE ended_on IS NULL OR (at AT TIME ZONE timezone)::date > ended_on
      ORDER BY at DESC NULLS LAST,id LIMIT 1`;

/** MGT-174: a lease card is a selection of the existing MGT-160 list, never
 * a second invitation lookup. For a pre-lease tenant, preserve the room
 * association even after expiry/replacement; only the shared live reader
 * determines what actions may be offered. */
export async function tenantPageInviteV3(session: Session, contactId: string, leaseId?: string, leaseReader = leaseInviteCardsV3): Promise<TenantPageInvite | null> {
  if (!allowed(session)) return null;
  if (leaseId) {
    const cards = await leaseReader(session, leaseId);
    return cards ? {leaseId, data: cards.find(card => sameId(card.contactId,contactId))?.data ?? {state:"joined"}} : null;
  }
  if (!await roomInviteEnabledForOrg(session.orgId)) return null;
  session = await guardEffectiveSession(session, "leases.edit");
  // Room associations are the same invitations/bindings that MGT-172 uses,
  // plus the expired/revoked invitation history required by R42.
  const scope = await svc(session.userId, c => withEffectiveAuthority(c,session,"leases.edit",async () => {
    await assertCurrentArchiveCaller(c,session);
    const context = (await c.query<{directory:boolean}>(TENANTS_ADMISSION_SQL,
      [session.orgId,session.sessionId,session.userId,session.environment,session.liveOrgId])).rows[0];
    if (!context) return null;
    return (await c.query<{targetId:string;place:string;associationDate:string|null;leaving:boolean}>(tenantRoomAssociationSql(context.directory),[session.orgId,contactId])).rows[0] ?? null;
  }),{readOnly:true});
  if (!scope) return null;
  const {leaving,...at} = scope;
  const read = await tx(session.userId, c=>withEffectiveAuthority(c,session,"leases.edit",async()=>{
    const contact = (await c.query<{id:string;user_id:string|null}>(
      "SELECT id::text,user_id::text FROM contacts WHERE org_id=$1 AND id=$2 AND is_tenant AND archived_at IS NULL",
      [session.orgId,contactId])).rows[0];
    return contact ? readOn(c,session,contact) : null;
  }),{orgId:session.orgId,environment:session.environment},{readOnly:true});
  if (!read) return null;
  const data = await decide(await withJoin(session,contactId,await withFacts(session,contactId,read)),session.orgId,"tenant",contactId,undefined,at.targetId);
  // app.b005_resend_claim refuses 「再寄一次」 while the former tenant's lease still runs, so it isn't offered. The link can be copied or renewed.
  if (leaving && data.state === "pending" && data.resend) return {...at,data:{...data,resend:null}};
  if (data.state === "pending" && data.resend) {
    // Use the existing room/unit resend adapter and keep the card's contact-wide
    // invitation selection. A concurrent rotation must not switch its source.
    const control = await portalResendControl(session,contactId,"tenant",undefined,at.targetId);
    if (!control || !sameId(control.id,data.inviteId)) return {...at,data:{...data,resend:null}};
  }
  return {...at,data};
}
