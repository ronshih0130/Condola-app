import type { Client } from "pg";
import { effectiveReadOptions, guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { many, maybe, tx } from "./db";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/**
 * MGT-207: the lease conversations, with who wrote each message and when.
 * Staff get full names. A tenant gets the company's name and, for a roommate, the name the database masked
 * (app.mgt207_message_senders): no contact id, member id or read time in any answer here.
 */
export type ConversationMessage = {
  id: string; body: string | null; at: string; mine: boolean;
  /** null: a tenant's own message (the time is enough) or a system line. */
  from: string | null; roommate: boolean; timezone: string;
  /** Staff reads only: somebody of the company wrote it, whoever that was. */
  company?: boolean;
};
export type ConversationHead = { leaseId: string; tenants: string[]; place: string };
export type ConversationRow = { id: string; tenants: string[]; place: string; preview: string | null; waiting: boolean };

const AT = `to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
const PLACE = `concat_ws(' ', p.name, u.label, r.label)`;
const ZONE = `coalesce((SELECT p.timezone FROM message_threads t JOIN properties p ON p.org_id = t.org_id AND p.id = t.property_id WHERE t.id = m.thread_id), o.timezone)`;
/** The lease of a conversation, its home and the tenants on it today, main tenant first. */
const LEASE = `JOIN leases l ON l.org_id = t.org_id AND l.id = t.lease_id
  JOIN properties p ON p.org_id = l.org_id AND p.id = l.property_id
  LEFT JOIN units u ON u.org_id = l.org_id AND u.id = l.unit_id
  LEFT JOIN rooms r ON r.org_id = l.org_id AND r.id = l.target_room_id
  CROSS JOIN LATERAL (SELECT coalesce(array_agg(c.display_name ORDER BY lp.role = 'primary' DESC, lp.created_at, lp.id), '{}') AS names
    FROM lease_parties lp JOIN contacts c ON c.org_id = lp.org_id AND c.id = lp.contact_id
   WHERE lp.org_id = l.org_id AND lp.lease_id = l.id AND lp.role IN ('primary','co_tenant','occupant')) who`;

async function read<T>(session: Session, fn: (client: Client, session: Session) => Promise<T>): Promise<T> {
  session = await guardEffectiveSession(session, "messages.send");
  if (session.kind === "staff") assertPerm(session, "messages.send");
  return tx(session.userId, client => withEffectiveReadAuthority(client, session, "messages.send", () => fn(client, session)),
    requireOrgScope(session), effectiveReadOptions(session));
}

/**
 * MGT-207-AC4: the latest message first, whoever wrote it, read from the messages themselves
 * (message_threads.last_message_at is written by staff replies only). `waiting` is 待你回覆 (MGT-105-AC1)
 * for everybody who writes in the conversation, an occupant included.
 */
export async function listConversations(session: Session): Promise<ConversationRow[]> {
  return read(session, (client, viewer) => many<ConversationRow>(client,
    `SELECT t.id::text, who.names AS tenants, ${PLACE} AS place, last.body AS preview,
            EXISTS (SELECT 1 FROM lease_parties lp WHERE lp.org_id = t.org_id AND lp.lease_id = t.lease_id
              AND lp.contact_id = turn.sender_contact_id AND lp.role IN ('primary','co_tenant','occupant')) AS waiting
       FROM message_threads t ${LEASE}
       LEFT JOIN LATERAL (SELECT m.body, m.created_at FROM messages m
         WHERE m.org_id = t.org_id AND m.thread_id = t.id AND m.deleted_at IS NULL ORDER BY m.created_at DESC, m.id DESC LIMIT 1) last ON true
       LEFT JOIN LATERAL (SELECT m.sender_contact_id FROM messages m
         WHERE m.org_id = t.org_id AND m.thread_id = t.id AND m.deleted_at IS NULL
           AND (m.sender_contact_id IS NOT NULL OR m.sender_member_id IS NOT NULL) ORDER BY m.created_at DESC, m.id DESC LIMIT 1) turn ON true
      WHERE t.org_id = $1 AND t.kind = 'lease'
      ORDER BY last.created_at DESC NULLS LAST, t.id`, [viewer.orgId]));
}

/** MGT-207-AC3: whose conversation this is. null when it isn't one of this company's lease conversations. */
export async function conversationHead(session: Session, threadId: string): Promise<ConversationHead | null> {
  if (session.kind !== "staff" || !isUuid(threadId)) return null;
  return read(session, (client, viewer) => maybe<ConversationHead>(client,
    `SELECT l.id::text AS "leaseId", who.names AS tenants, ${PLACE} AS place
       FROM message_threads t ${LEASE} WHERE t.id = $1 AND t.org_id = $2 AND t.kind = 'lease'`, [threadId, viewer.orgId]));
}

/** MGT-207-AC1: oldest to newest. What a tenant may read is the database's rule (MGT-204-AC9). */
export async function conversationMessages(session: Session, threadId: string): Promise<ConversationMessage[]> {
  if (!isUuid(threadId)) return [];
  return read(session, (client, viewer) => viewer.kind === "tenant"
    ? many<ConversationMessage>(client,
      `SELECT m.id::text, m.body, ${AT} AS at, s.sender = 'me' AS mine,
              CASE s.sender WHEN 'company' THEN o.name WHEN 'roommate' THEN s.masked_name END AS "from", s.sender = 'roommate' AS roommate, ${ZONE} AS timezone
         FROM messages m JOIN app.mgt207_message_senders($1) s ON s.message_id = m.id JOIN organizations o ON o.id = m.org_id
        WHERE m.thread_id = $1 AND m.org_id = $2 ORDER BY m.created_at, m.id`, [threadId, viewer.orgId])
    : many<ConversationMessage>(client,
      `SELECT m.id::text, m.body, ${AT} AS at, m.sender_user_id IS NOT DISTINCT FROM $3::uuid AS mine,
              CASE WHEN m.sender_member_id IS NOT NULL THEN coalesce(nullif(s.display_name, ''), o.name) ELSE c.display_name END AS "from",
              false AS roommate, m.sender_member_id IS NOT NULL AS company, ${ZONE} AS timezone
         FROM messages m JOIN organizations o ON o.id = m.org_id
         LEFT JOIN contacts c ON c.org_id = m.org_id AND c.id = m.sender_contact_id
         LEFT JOIN profiles s ON s.id = m.sender_user_id
        WHERE m.thread_id = $1 AND m.org_id = $2 AND m.deleted_at IS NULL ORDER BY m.created_at, m.id`, [threadId, viewer.orgId, viewer.userId]));
}

/** MGT-207-AC2: another tenant on this lease can read along. */
export async function sharesLease(session: Session, leaseId: string): Promise<boolean> {
  if (session.kind !== "tenant" || !isUuid(leaseId)) return false;
  return read(session, async (client, viewer) =>
    (await client.query<{ yes: boolean }>("SELECT app.mgt207_shares_lease($1::uuid, $2::uuid) AS yes", [viewer.orgId, leaseId])).rows[0]?.yes === true);
}
