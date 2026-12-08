import type { Client } from "pg";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { can } from "./perms";
import { mintedLoginEmail, portalLoginReady } from "./portal-invite";
import { roomInviteEnabledForOrg } from "./room-invite";
import { readCreateSigningCardFacts, type CreateDeliveryState } from "./esign/create-signing-state";
import { portalResendEnabled } from "./portal-resend";
import { inviteSentAt, maskInviteEmail, maskInvitePhone } from "../lib/invite-mask";
import { sameId } from "../lib/portal-page";
import type { Session } from "./types";

/**
 * B-005 S2a (design note s2-design-note-r2.md §3.1; Round 20 MGT-160-AC7…AC9): the 3.0 invite card readers for
 * R14-OWN-INVITE, R17-TEN-INVITE and R20-*. They mirror the one invite writer (issuePortalInvite): one pending
 * owner/tenant invitation per contact, contact-wide; "joined" is the writer's `activated` (a ready login and no
 * pending invitation).
 * - joined: no card.
 * - elsewhere (MGT-160-AC9): the person's pending invitation belongs to another role or lease; the card only says so
 *   and links to that page. Nothing here can revoke it.
 * - none / pending: the card with its actions (MGT-160-AC1…AC5, AC8 email first).
 * Raw email and phone never leave this module; only the masked 寄到 does.
 */
export type InviteCardData =
  | { state: "joined" }
  | { state: "elsewhere"; role: "owner" | "tenant"; place: string; href: string }
  | { state: "none" }
  | {
      state: "pending";
      inviteId: string;
      sentAt: string;
      to: string;
      channel: "email" | "phone" | null;
      resend: { sourceId: string; company: string; used: boolean } | null;
      delivery?: CreateDeliveryState;
    };
export type TenantInviteCard = { contactId: string; name: string; role: "primary" | "co_tenant"; data: Exclude<InviteCardData, { state: "joined" }> };

type Pending = {
  id: string; kind: string; lease_id: string | null; target_room_id:string|null; target_unit_id:string|null; email: string | null; phone_e164: string | null; created_at: Date; company: string; place: string | null;
};
type Read = { userId: string | null; pending: Pending | null; used: boolean | null; joined?:boolean; delivery?:CreateDeliveryState };

function allowed(session: Session) {
  return session.kind === "staff" && ["admin", "manager"].includes(session.role ?? "") && can(session, "leases.edit");
}

/** The writer's contact-wide pending read (portal-invite.ts), without its row lock, plus the display place. */
async function readOn(client: Client, session: Session, contact: { id: string; user_id: string | null }, tenantCard = false): Promise<Read> {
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
      WHERE i.org_id = $1 AND i.contact_id = $2 AND i.status = 'pending'
        AND i.kind IN ('owner', 'tenant') AND i.expires_at > now()
      ORDER BY i.created_at DESC, i.id LIMIT 1`,
    [session.orgId, contact.id],
  )).rows[0] ?? null;
  let used: boolean | null = null;
  if (pending && await portalResendEnabled(client, session.orgId)) {
    used = (await client.query<{ used: boolean }>(`SELECT app.b005_resend_used($1, $2) AS used`, [session.orgId, pending.id])).rows[0]?.used === true;
  }
  const facts = tenantCard
    ? await readCreateSigningCardFacts(session,contact.id,pending?.id) : null;
  return { userId: contact.user_id, pending, used,
    ...(facts ? {joined:facts.joined,...(facts.delivery?{delivery:facts.delivery}:{})} : {}) };
}

async function decide(read: Read, kind: "owner" | "tenant", contactId: string, leaseId?: string): Promise<InviteCardData> {
  const { pending, used } = read;
  if (!pending) return (read.joined ?? await portalLoginReady(read.userId)) ? { state: "joined" } : { state: "none" };
  const mine = pending.kind === kind && (kind === "owner" || sameId(pending.lease_id ?? "", leaseId ?? ""));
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
  return read ? decide(read, "owner", input.contactId) : null;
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
    for (const party of parties) out.push({ party, read: await readOn(client, session, party, roomInvite) });
    return out;
  }), { orgId: session.orgId, environment: session.environment }, { readOnly: true });
  const cards: TenantInviteCard[] = [];
  for (const { party, read } of reads) {
    const data = await decide(read, "tenant", party.id, leaseId);
    if (data.state !== "joined") cards.push({ contactId: party.id, name: party.name, role: party.role, data });
  }
  return cards;
}
