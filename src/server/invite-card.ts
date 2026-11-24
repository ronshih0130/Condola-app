import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { can } from "./perms";
import { mintedLoginEmail, portalLoginReady } from "./portal-invite";
import { portalResendEnabled } from "./portal-resend";
import { inviteSentAt, maskInviteEmail, maskInvitePhone } from "../lib/invite-mask";
import { sameId } from "../lib/portal-page";
import type { Session } from "./types";

/**
 * B-005 S2 (design note s2-design-note-r2.md §3.1): the 3.0 invite card reader for R14-OWN-INVITE / R17-TEN-INVITE
 * (MGT-160-AC1…AC4). It mirrors the one invite writer (issuePortalInvite): one pending owner/tenant invitation per
 * contact, contact-wide; "joined" is the writer's `activated` (a ready login and no pending invitation).
 * - joined: the page renders today's 已啟用 line.
 * - elsewhere: the contact's pending invitation belongs to another kind or lease (the writer answers portalRenew);
 *   not drawn (OQ-S2-7), so the page renders today's controls.
 * - none / pending: the 3.0 card.
 * Raw email and phone never leave this module; only the masked 寄到 does.
 */
export type InviteCardData =
  | { state: "joined" }
  | { state: "elsewhere" }
  | { state: "none" }
  | {
      state: "pending";
      inviteId: string;
      sentAt: string;
      to: string;
      channel: "email" | "phone" | null;
      resend: { sourceId: string; company: string; used: boolean } | null;
    };

type Input = { kind: "owner" | "tenant"; contactId: string; leaseId?: string };

export async function inviteCardV3(session: Session, input: Input): Promise<InviteCardData | null> {
  if (session.kind !== "staff" || !["admin", "manager"].includes(session.role ?? "") || !can(session, "leases.edit")) return null;
  if (input.kind === "tenant" && !input.leaseId) return null;
  session = await guardEffectiveSession(session, "leases.edit");
  const scope = { orgId: session.orgId, environment: session.environment };
  const read = await tx(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
    const contact = (await client.query<{ id: string; user_id: string | null }>(
      input.kind === "owner"
        ? `SELECT c.id::text, c.user_id::text AS user_id FROM contacts c
            WHERE c.id = $1 AND c.org_id = $2 AND c.archived_at IS NULL AND c.is_owner`
        : `SELECT c.id::text, c.user_id::text AS user_id FROM contacts c
            WHERE c.id = $1 AND c.org_id = $2 AND c.archived_at IS NULL AND c.is_tenant
              AND EXISTS (SELECT 1 FROM lease_parties lp WHERE lp.org_id = c.org_id AND lp.contact_id = c.id
                            AND lp.lease_id = $3 AND lp.role IN ('primary', 'co_tenant'))`,
      input.kind === "owner" ? [input.contactId, session.orgId] : [input.contactId, session.orgId, input.leaseId],
    )).rows[0];
    if (!contact) return null;
    // The writer's contact-wide pending read (portal-invite.ts), without its row lock.
    const pending = (await client.query<{
      id: string; kind: string; lease_id: string | null; email: string | null; phone_e164: string | null; created_at: Date; company: string;
    }>(
      `SELECT i.id::text, i.kind::text, i.lease_id::text AS lease_id, i.email::text AS email, i.phone_e164,
              i.created_at, o.name AS company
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
    return { contact, pending, used };
  }), scope, { readOnly: true });
  if (!read) return null;
  const { contact, pending, used } = read;
  if (!pending) return (await portalLoginReady(contact.user_id)) ? { state: "joined" } : { state: "none" };
  const mine = pending.kind === input.kind && (input.kind === "owner" || sameId(pending.lease_id ?? "", input.leaseId ?? ""));
  if (!mine) return { state: "elsewhere" };
  const email = (pending.email ?? "").trim();
  const realEmail = email !== "" && !mintedLoginEmail(email);
  const phone = (pending.phone_e164 ?? "").trim();
  const channel = realEmail ? "email" : phone ? "phone" : null;
  return {
    state: "pending",
    inviteId: pending.id,
    sentAt: inviteSentAt(new Date(pending.created_at)),
    to: channel === "email" ? maskInviteEmail(email) : channel === "phone" ? maskInvitePhone(phone) : "",
    channel,
    resend: used === null ? null : { sourceId: pending.id, company: pending.company, used },
  };
}
