import type { Client } from "pg";
import { inviteSentAt } from "../lib/invite-mask";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { svc } from "./db";
import { logServerError } from "./errors";
import { joinVersionOn, openSigningsOn } from "./join-cancel";
import { joinStateOn } from "./join-records";
import { m176Admitted } from "./mgt176-payee";
import { can } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/** What the confirm dialog must say (PLT-77-AC2). Only for an administrator. */
export type CancelJoinOffer = { version: string; company: string; both: boolean; signing: boolean; signed: boolean; closes: boolean };
export type JoinCard = {
  joined: { method: "line" | "email" | null; at: string | null; offer: CancelJoinOffer | null;
    /** Practice mode: there is nothing to cancel, so the page neither offers it nor names whom to ask. */
    practice?: boolean } | null;
  /** AC9: inviting again is refused here. `promise` is false where the app would refuse the next join anyway. */
  closed: boolean;
  promise: boolean;
  records: { id: string; by: string; at: string; reason: string }[];
  /** AC11. Administrators and managers only, like the repair's own visit card. */
  visits: { ticketId: string; title: string }[];
  /** The record still has the cancelled account's own Email, which nobody else can join with. */
  emailTaken: boolean;
  /** Where the account tenants pay into has to be chosen again. For the roles that can open that setting. */
  payees: { propertyId: string; name: string }[];
};

async function offerOn(client: Client, session: Session, contactId: string, left: string[]): Promise<CancelJoinOffer | null> {
  const version = await joinVersionOn(client, session, contactId);
  if (!version) return null;
  const facts = (await client.query<{ company: string; both: boolean }>(
    `SELECT o.name AS company, c.is_tenant AND c.is_owner AS both FROM contacts c JOIN organizations o ON o.id=c.org_id
      WHERE c.org_id=$1 AND c.id=$2`, [session.orgId, contactId])).rows[0];
  if (!facts) return null;
  return { version, ...facts, signing: (await openSigningsOn(client, session, contactId)).length > 0,
    signed: left.includes("signature"), closes: left.length > 0 };
}

/** The 「已加入」 card and what stays on the page after a cancelled join. Null: nobody has joined yet, or not staff. */
export async function joinCard(session: Session, contactId: string): Promise<JoinCard | null> {
  if (session.kind !== "staff" || !isUuid(contactId)) return null;
  session = await guardEffectiveSession(session, "props.view");
  if (!can(session, "props.view")) return null;
  const practice = session.environment !== "live";
  const admin = !practice && session.role === "admin" && can(session, "leases.edit");
  const card = await svc(session.userId, client => withEffectiveAuthority(client, session, "props.view", async () => {
    const state = await joinStateOn(client, session.orgId, contactId);
    if (!state || (!state.joined && !state.cancellations.length)) return null;
    const names = new Map((await client.query<{ id: string; name: string | null }>(
      "SELECT id::text, nullif(btrim(display_name),'') AS name FROM profiles WHERE id=ANY($1::uuid[])",
      [state.cancellations.map(x => x.by)])).rows.map(x => [x.id, x.name]));
    const refused = !state.joined && (await client.query<{ refused: boolean }>(
      "SELECT app.plt77_join_stays_refused($1,$2) AS refused", [session.orgId, contactId])).rows[0].refused;
    const payees = m176Admitted(session, false) ? (await client.query<{ payees: JoinCard["payees"] }>(
      "SELECT app.plt77_payees_to_choose($1,$2) AS payees", [session.orgId, contactId])).rows[0].payees : [];
    const emailTaken = (await client.query<{ taken: boolean }>(
      "SELECT app.plt77_email_taken($1,$2) AS taken", [session.orgId, contactId])).rows[0].taken;
    return {
      payees,
      emailTaken,
      joined: state.joined ? {
        method: state.method === "line" || state.method === "email" ? state.method : null,
        at: state.joinedAt && joinedAt(new Date(state.joinedAt)),
        offer: admin ? await offerOn(client, session, contactId, state.left ?? []) : null,
        ...(practice ? { practice } : {}),
      } : null,
      closed: state.inviteClosed, promise: !state.inviteClosed && !refused,
      records: state.cancellations.map(x => ({ id: x.id, by: names.get(x.by) ?? "—", at: inviteSentAt(new Date(x.at)), reason: x.reason })),
    };
  }), { readOnly: true });
  if (!card) return null;
  // The database admits the live role again, with row locks, so this can't share the read-only snapshot.
  const visits = card.records.length && ["admin", "manager"].includes(session.role ?? "") && can(session, "tickets.update")
    ? await svc(session.userId, client => withEffectiveAuthority(client, session, "tickets.update", async () =>
      (await client.query<{ visits: JoinCard["visits"] }>("SELECT app.plt77_visits_to_arrange($1,$2,$3,$4,$5) AS visits",
        [session.orgId, session.liveOrgId, session.environment, session.sessionId, contactId])).rows[0].visits)) : [];
  return { ...card, visits };
}

/** 2026/12/22 14:32, in the same time zone as 「邀請時間」. */
function joinedAt(date: Date) {
  const year = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric" }).format(date);
  return `${year}/${inviteSentAt(date)}`;
}

/** AC11, on the repair: 'vendor' when a vendor holds the job, 'none' when nobody does, null when no time is missing. */
export async function joinVisitNotice(session: Session, ticketId: string): Promise<"vendor" | "none" | null> {
  if (session.kind !== "staff" || !isUuid(ticketId)) return null;
  session = await guardEffectiveSession(session, "tickets.update");
  if (!can(session, "tickets.update")) return null;
  return svc(session.userId, client => withEffectiveAuthority(client, session, "tickets.update", async () =>
    (await client.query<{ notice: "vendor" | "none" | null }>("SELECT app.plt77_visit_notice($1,$2,$3) AS notice",
      [session.orgId, session.sessionId, ticketId])).rows[0].notice));
}

/** Who answered the repair's current estimate, when that account's join as this owner was cancelled since. The answer
 * itself stays in the record. `confirm`: an approval on a repair that is not closed or cancelled. Null in every other
 * case, and when it can't be read: a busy session row refuses at once, so it is read once more, then logged. */
export type EstimateAnswerRemoved = { name: string; confirm: boolean };
export async function joinEstimateAnswer(session: Session, ticketId: string): Promise<EstimateAnswerRemoved | null> {
  for (let attempt = 1; ; attempt++) {
    try { return await readEstimateAnswer(session, ticketId); } catch (error) {
      if (attempt === 2) { logServerError("plt77_estimate_answer", error); return null; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
}
async function readEstimateAnswer(session: Session, ticketId: string): Promise<EstimateAnswerRemoved | null> {
  if (session.kind !== "staff" || !["admin", "manager"].includes(session.role ?? "") || !isUuid(ticketId)) return null;
  session = await guardEffectiveSession(session, "tickets.update");
  if (!can(session, "tickets.update")) return null;
  return svc(session.userId, client => withEffectiveAuthority(client, session, "tickets.update", async () =>
    (await client.query<{ answer: EstimateAnswerRemoved | null }>("SELECT app.plt77_estimate_answer($1,$2,$3,$4,$5) AS answer",
      [session.orgId, session.liveOrgId, session.environment, session.sessionId, ticketId])).rows[0].answer));
}
