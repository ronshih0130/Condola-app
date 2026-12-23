import { lineStaffNote, type LineNoteState } from "../../i18n/lanes/brand-v3-line-staff-note";
import { guardEffectiveSession, withEffectiveAuthority } from "../b017-custom-role-governance";
import { svc } from "../db";
import { logServerError } from "../errors";
import { requireOrgScope } from "../org-guard";
import { can, type PermKey } from "../perms";
import { isUuid } from "../repair-rules";
import { displaySampleName } from "../sandbox-data";
import type { Session } from "../types";
import { sendNowOrigin } from "./send-now";

/**
 * PLT-55-AC16: the sentence staff read under a payment result or an agreed visit time that a tenant without an Email
 * address didn't get by LINE, or may not have got. Only staff who may decide the payment or arrange the visit get it,
 * for their own company. Which of the reasons applies is known to the database alone. No sentence while LINE messages
 * are switched off. A failed read shows none and never fails the page.
 */
export async function paymentLineNotes(input: Session, paymentIds: string[]): Promise<Map<string, string>> {
  try {
    const session = await guardEffectiveSession(input, "pay.record");
    return await read(session, "pay.record", "payment", paymentIds);
  } catch (error) {
    logServerError("line_staff_note", error);
    return new Map();
  }
}
/** The same for the agreed time of one repair. */
export async function visitLineNote(input: Session, ticketId: string): Promise<string | undefined> {
  try {
    const session = await guardEffectiveSession(input, "tickets.update");
    return (await read(session, "tickets.update", "visit", [ticketId])).get(ticketId.toLowerCase());
  } catch (error) {
    logServerError("line_staff_note", error);
    return undefined;
  }
}

async function read(session: Session, key: PermKey, about: "payment" | "visit", ids: string[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter(isUuid).map(id => id.toLowerCase()))].slice(0, 50);
  if (!wanted.length || session.kind !== "staff" || session.needsSandbox || session.environment !== "live"
    || session.liveOrgId !== session.orgId || !can(session, key) || !sendNowOrigin()) return new Map();
  requireOrgScope(session);
  const rows = await svc(session.userId, client => withEffectiveAuthority(client, session, key, async () =>
    (await client.query<{ about_id: string; state: LineNoteState; tenant: string }>(
      "SELECT about_id::text,state,tenant FROM app.b120_staff_note($1,$2,$3,$4::uuid[])",
      [session.orgId, process.env.BRAND_V2 === "true", about, wanted])).rows));
  return new Map(rows.map(row => [row.about_id, lineStaffNote(session.locale, about, row.state, displaySampleName(row.tenant))]));
}
