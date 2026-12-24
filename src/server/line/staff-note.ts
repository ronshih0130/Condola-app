import { lineStaffNote, type LineNoteAbout, type LineNoteState } from "../../i18n/lanes/brand-v3-line-staff-note";
import { guardEffectiveSession, withEffectiveAuthority } from "../b017-custom-role-governance";
import { svc } from "../db";
import { logServerError } from "../errors";
import { requireOrgScope } from "../org-guard";
import { can, type PermKey } from "../perms";
import { isUuid } from "../repair-rules";
import { displaySampleName } from "../sandbox-data";
import type { Session } from "../types";

/** Who may read which line: whoever does this work, for their own company. The owner's line holds the owner's name, so it
 * also needs the permission to see owners. Maintenance staff don't have that, and the database isn't asked for them. */
const NEEDS: Record<LineNoteAbout, readonly [PermKey, ...PermKey[]]> = {
  payment: ["pay.record"], visit: ["tickets.update"], question: ["tickets.update"], confirmed: ["tickets.update"], approval: ["tickets.update", "props.view"],
  reopened: ["tickets.update"], handover: ["leases.edit"],
};

/**
 * PLT-55-AC16: the sentences staff read where somebody didn't get a LINE message, or may not have. The database alone
 * decides whether there is one, from what stands on the message: turning a switch off later changes nothing. A failed
 * read shows none and never fails the page. `otherwise` is asked in the same transaction, when `about` has no sentence.
 */
async function notes(input: Session, about: LineNoteAbout, ids: string[], otherwise?: LineNoteAbout): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>();
  try {
    const key = NEEDS[about][0], session = await guardEffectiveSession(input, key);
    const wanted = [...new Set(ids.filter(isUuid).map(id => id.toLowerCase()))].slice(0, 50);
    if (!wanted.length || session.kind !== "staff" || session.needsSandbox || session.environment !== "live"
      || session.liveOrgId !== session.orgId || ![about, otherwise ?? about].every(one => NEEDS[one].every(need => can(session, need)))) return found;
    requireOrgScope(session);
    const answer = await svc(session.userId, client => withEffectiveAuthority(client, session, key, async () => {
      const ask = async (one: LineNoteAbout) => ({ about: one, rows: (await client.query<{ about_id: string; state: LineNoteState; person: string }>(
        "SELECT about_id::text,state,person FROM app.line_now_staff_note($1,$2,$3::uuid[])", [session.orgId, one, wanted])).rows });
      const first = await ask(about);
      return first.rows.length || !otherwise ? first : ask(otherwise);
    }));
    for (const row of answer.rows) {
      const line = lineStaffNote(session.locale, answer.about, row.state, displaySampleName(row.person)), all = found.get(row.about_id) ?? [];
      if (!all.includes(line)) found.set(row.about_id, [...all, line]);
    }
    return found;
  } catch (error) {
    logServerError("line_staff_note", error);
    return new Map();
  }
}
const one = async (session: Session, about: LineNoteAbout, id: string, otherwise?: LineNoteAbout) => (await notes(session, about, [id], otherwise)).get(id.toLowerCase()) ?? [];

/** Under the result of each payment. */
export async function paymentLineNotes(session: Session, paymentIds: string[]): Promise<Map<string, string>> {
  return new Map([...await notes(session, "payment", paymentIds)].map(([id, lines]) => [id, lines[0]]));
}
/** Under the visit time of one repair: the agreed time for the tenant or for the vendor, or the time the tenant is asked about. */
export async function visitLineNote(session: Session, ticketId: string, about: "visit" | "question" | "confirmed" = "visit"): Promise<string | undefined> {
  return (await one(session, about, ticketId))[0];
}
/** Under the agreed time: the tenant who doesn't know it, else the vendor. */
export const agreedTimeLineNote = async (session: Session, ticketId: string): Promise<string | undefined> => (await one(session, "visit", ticketId, "confirmed"))[0];
/** Under 「待屋主核准」, one line for each owner. */
export const approvalLineNotes = (session: Session, ticketId: string) => one(session, "approval", ticketId);
/** Under the vendor of a repair that was reopened. */
export const reopenedLineNotes = (session: Session, ticketId: string) => one(session, "reopened", ticketId);
/** On the staff's page of a handover record, one line for each tenant. */
export const handoverLineNotes = (session: Session, versionId: string) => one(session, "handover", versionId);
