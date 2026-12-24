import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import type { RepairDraft, SlotKind } from "./b088-visit-rules";
import { tx } from "./db";
import { FlowError } from "./errors";
import { HELPER_NOTICE_VERSION, helperWindow } from "./line/helper/config";
import { isRepairCategory } from "../lib/repair-category";
import { requireOrgScope } from "./org-guard";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/** What 「修改」 and 「建立報修」 bring to the form: the group's lease and the person's own open draft, if any. */
export type HelperForm = { leaseId: string; draftId?: string; draft: RepairDraft | null };

/** Staging, before the end of the test, and a tenant. Reads no data. */
export function helperTenantAudience(session: Session, env: Record<string, string | undefined> = process.env, now = new Date()): boolean {
  return session.kind === "tenant" && helperWindow(env, now) !== null;
}

async function own<T>(session: Session, sql: string, params: unknown[]): Promise<T> {
  const admitted = await guardEffectiveSession(session, "tickets.update");
  if (admitted.kind !== "tenant") throw new FlowError("errors.notFound");
  return tx(admitted.userId, client => withEffectiveAuthority(client, admitted, "tickets.update", async () =>
    (await client.query<{ value: T }>(sql, [admitted.orgId, ...params])).rows[0]?.value ?? null as T), requireOrgScope(admitted));
}

/** false = this person has no linked group in this company: there is no page. Nothing is saved, and no choice is read. */
export const hasHelperGroup = (session: Session) =>
  own<boolean>(session, "SELECT app.helper_consent_read($1,$2) IS NOT NULL AS value", [HELPER_NOTICE_VERSION]);

type FormRow = { leaseId: string; draftId: string | null; item: string | null; symptom: string | null; started: string | null; slots: SlotKind[] };
export async function readHelperForm(session: Session): Promise<HelperForm | null> {
  const row = await own<FormRow | null>(session, "SELECT app.helper_form_read($1) AS value", []);
  if (!row) return null;
  const title = [row.item, row.symptom].filter(Boolean).join("：");
  return { leaseId: row.leaseId, ...(row.draftId ? { draftId: row.draftId } : {}), draft: row.item ? {
    ...(isRepairCategory(row.item) ? { repairCategory: row.item } : {}), category: "", title,
    description: row.started ? `${title}，${row.started}` : "", visit: "", slots: row.slots, requestId: "" } : null };
}

/** What the sheet shows (PLT-78-AC4): the group's lease, and the one repair the link names. null = no form at all. */
export type HelperSheet = { state: "new" | "sent" | "lost"; leaseId: string } | { state: "open"; leaseId: string; draftId: string; text: string; slots: SlotKind[]; category?: string };
/** The repair this request already made, or null. Only the person's own. */
export const readHelperSheetTicket = (session: Session, setup: string, request: string): Promise<string | null> =>
  own<string | null>(session, "SELECT app.helper_sheet_ticket($1,$2,$3) AS value", [setup, request]);
export async function readHelperSheet(session: Session, setup: string, draft: string | null): Promise<HelperSheet | null> {
  if (!isUuid(setup) || draft !== null && !isUuid(draft)) return null;
  const row = await own<(Omit<FormRow, "draftId"> & { state: HelperSheet["state"]; draftId: string }) | null>(session, "SELECT app.helper_sheet_read($1,$2,$3) AS value", [setup, draft]);
  if (!row || row.state !== "open") return row && { state: row.state as "new", leaseId: row.leaseId };
  return { state: "open", leaseId: row.leaseId, draftId: row.draftId, slots: row.slots,
    text: [`${row.item ?? ""}${row.symptom ?? ""}`, row.started].filter(Boolean).join("，"), ...(isRepairCategory(row.item) ? { category: row.item } : {}) };
}
