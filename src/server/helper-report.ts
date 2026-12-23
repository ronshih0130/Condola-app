import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import type { RepairDraft, SlotKind } from "./b088-visit-rules";
import { tx } from "./db";
import { FlowError } from "./errors";
import { HELPER_CONSENT_VERSION, helperWindow } from "./line/helper/config";
import { isRepairCategory } from "../lib/repair-category";
import { requireOrgScope } from "./org-guard";
import type { Session } from "./types";

/** PLT-69: the signed-in tenant's own choice. null = this version was not answered yet. */
export type HelperChoice = "ai" | "manual";
export type HelperConsent = { choice: HelperChoice | null };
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

/** null = this person has no linked group in this company: there is no page. */
export const readHelperConsent = (session: Session) =>
  own<HelperConsent | null>(session, "SELECT app.helper_consent_read($1,$2) AS value", [HELPER_CONSENT_VERSION]);
/** 「改用自行填寫」 also takes an earlier 「使用 AI 整理」 back, ends the open draft and deletes our copy of its words. */
export const setHelperConsent = (session: Session, choice: HelperChoice) =>
  own<boolean>(session, "SELECT app.helper_consent_set($1,$2,$3) AS value", [choice, HELPER_CONSENT_VERSION]);

type FormRow = { leaseId: string; draftId: string | null; item: string | null; symptom: string | null; started: string | null; slots: SlotKind[] };
export async function readHelperForm(session: Session): Promise<HelperForm | null> {
  const row = await own<FormRow | null>(session, "SELECT app.helper_form_read($1) AS value", []);
  if (!row) return null;
  const title = [row.item, row.symptom].filter(Boolean).join("：");
  return { leaseId: row.leaseId, ...(row.draftId ? { draftId: row.draftId } : {}), draft: row.item ? {
    ...(isRepairCategory(row.item) ? { repairCategory: row.item } : {}), category: "", title,
    description: row.started ? `${title}，${row.started}` : "", visit: "", slots: row.slots, requestId: "" } : null };
}
