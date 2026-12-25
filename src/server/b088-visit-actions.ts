"use server";

import { repairCategoryInput } from "./b128-repair-category";
import { redirect } from "next/navigation";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { brandV3EnabledForOrg } from "./brand-v3";
import { requireCurrentConsent } from "./consent-gate";
import { createTicket } from "./domain";
import { FlowError } from "./errors";
import { isUuid } from "./repair-rules";
import { getSession } from "./session";
import { changeRecordedAnswer, chooseVisitAgain, respondTime, tenantVisitEnabledForOrg, withdrawEntry, type VisitWriteResult } from "./b088-visit";
import { helperDraftInput, repairDraft, repairReturn, sheetSlots, visitFormInput, type RepairCreateState } from "./b088-visit-rules";
import type { Session } from "./types";

/**
 * B-088 TEN-VISIT server actions, used only by the 3.0 RT-REPAIR pages. Each one: current consent, the session (as
 * actionTicket), then brand_v3 and the tenant_visit item flag (PR-008: both ON) for the session's organization before any
 * form field is read; either OFF (or its lookup failing) → notFound. The SQL gateways repeat the admission and both flags.
 */

function isRedirect(error: unknown) {
  return typeof error === "object" && error !== null && "digest" in error
    && String((error as { digest?: string }).digest).startsWith("NEXT_REDIRECT");
}
function text(value: FormDataEntryValue | null) {
  return typeof value === "string" ? value : "";
}
function bounce(path: string, error: unknown): never {
  if (isRedirect(error)) throw error;
  const key = error instanceof FlowError ? error.key : "errors.generic";
  if (key === "errors.generic") console.error("action failed:", error instanceof Error ? error.message : String(error));
  const [pathname, query = ""] = path.split("?");
  const params = new URLSearchParams(query);
  params.set("error", key);
  redirect(`${pathname}?${params.toString()}`);
}
async function tenantV3(): Promise<Session> {
  const session = await guardEffectiveSession(await getSession(), "tickets.update");
  if (session.kind !== "tenant" || !(await brandV3EnabledForOrg(session.orgId)) || !(await tenantVisitEnabledForOrg(session.orgId))) {
    throw new FlowError("errors.notFound");
  }
  return session;
}
const progress = (ticketId: string) => `/t/repair?id=${encodeURIComponent(ticketId)}`;
/** GS-02 save error: back to the same sheet with the typed slots kept, and 「沒有存成功，請再試一次。」. */
function failed(ticketId: string, sheet: "change" | "withdraw" | null, slots: string[]): never {
  const params = new URLSearchParams({ id: ticketId, failed: "1" });
  if (sheet) params.set(sheet, "1");
  if (slots.length) params.set("slots", slots.join(","));
  redirect(`/t/repair?${params.toString()}`);
}

/**
 * RT-REPAIR-NEW 「送出報修」 with the visit choice (TEN-56-AC1): one transaction for the ticket and its visit row.
 * Used with useActionState: a failed save returns the error and the typed draft, so the form comes back with every
 * field kept and the GS-02 「再試一次」 (Codex code r1 SHOULD). The draft keeps the same request id, so a retry after an
 * ambiguous failure cannot record a second visit row (the gateway refuses a reused id with another ticket).
 */
export async function actionTenantRepairV3(prev: RepairCreateState, formData: FormData): Promise<RepairCreateState> {
  await requireCurrentConsent();
  let session: Session;
  try { session = await tenantV3(); } catch (error) { bounce("/t/repair", error); }
  const draft = repairDraft(formData);
  let id: string | undefined;
  try {
    if (!isUuid(draft.requestId)) throw new FlowError("errors.notFound");
    const visit = visitFormInput(draft.visit || null, draft.slots);
    if (visit === "required") throw new FlowError("errors.required");
    if (visit === "invalid") throw new FlowError("errors.generic");
    id = await createTicket(session, {
      ...repairCategoryInput(formData),
      leaseId: text(formData.get("leaseId")),
      ...helperDraftInput(formData),
      category: draft.category || "other",
      title: draft.title,
      description: draft.description,
      priority: "normal",
    }, { ...visit, requestId: draft.requestId });
  } catch (error) {
    if (isRedirect(error)) throw error;
    // Sent again after a lost answer: the first try may have made the repair (its request id is taken, or its LINE draft is closed).
    if (formData.get("again") === "1") id = await (await import("./report-again")).findSentReport(session, text(formData.get("leaseId")), draft).catch(() => null) ?? undefined;
    if (!id) {
      const key = error instanceof FlowError ? error.key : "errors.generic";
      if (key === "errors.notFound" || key === "errors.helperDraftChanged") bounce(repairReturn(formData), error);
      if (key === "errors.generic") console.error("action failed:", error instanceof Error ? error.message : String(error));
      return { error: key, draft, attempt: (prev?.attempt ?? 0) + 1 };
    }
  }
  const href = repairReturn(formData, id);
  // The photos can only be sent now that the repair exists, and the browser holds them: the form stays and sends them.
  if (formData.get("photos") === "1") return { error: "", draft, attempt: (prev?.attempt ?? 0) + 1, sent: { id, href } };
  redirect(href);
}

/** 「確定取消授權」 (TEN-56-AC2, AC9): 授權進入 → 在家 with at least one slot. The sheet of somebody who has moved out has no slots and
 * says so; whether that is true is decided in the database. */
export async function actionWithdrawEntry(formData: FormData) {
  await requireCurrentConsent();
  let session: Session;
  try { session = await tenantV3(); } catch (error) { bounce("/t/repair", error); }
  const ticketId = text(formData.get("ticketId"));
  if (!isUuid(ticketId)) bounce("/t/repair", new FlowError("errors.notFound"));
  const raw = formData.getAll("slots").map(String);
  const slots = formData.get("withoutTimes") === "1" && raw.length === 0 ? [] : sheetSlots(raw);
  if (slots === "required") bounce(`${progress(ticketId)}&withdraw=1`, new FlowError("errors.required"));
  if (slots === "invalid") bounce(`${progress(ticketId)}&withdraw=1`, new FlowError("errors.generic"));
  let result: VisitWriteResult;
  try {
    result = await withdrawEntry(session, { ticketId, requestId: text(formData.get("requestId")), slots });
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.notFound") bounce("/t/repair", error);
    failed(ticketId, "withdraw", slots);
  }
  if (result === "rejected_disabled") bounce("/t/repair", new FlowError("errors.notFound"));
  if (result !== "recorded") failed(ticketId, result === "rejected_conflict" ? null : "withdraw", slots);
  redirect(progress(ticketId));
}

/** 「送出」 on a form with only the three times: 在家 with at least one. `sheet` is where a refused form opens again. */
async function saveTimes(formData: FormData, write: typeof chooseVisitAgain, sheet: "change" | null): Promise<never> {
  let session: Session;
  try { session = await tenantV3(); } catch (error) { bounce("/t/repair", error); }
  const ticketId = text(formData.get("ticketId"));
  if (!isUuid(ticketId)) bounce("/t/repair", new FlowError("errors.notFound"));
  const slots = sheetSlots(formData.getAll("slots").map(String)), back = `${progress(ticketId)}${sheet ? `&${sheet}=1` : ""}`;
  if (slots === "required") bounce(back, new FlowError("errors.required"));
  if (slots === "invalid") bounce(back, new FlowError("errors.generic"));
  let result: VisitWriteResult;
  try {
    result = await write(session, { ticketId, requestId: text(formData.get("requestId")), reopenId: text(formData.get("reopenId")), slots });
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.notFound") bounce("/t/repair", error);
    failed(ticketId, sheet, slots);
  }
  if (result === "rejected_disabled") bounce("/t/repair", new FlowError("errors.notFound"));
  if (result !== "recorded") failed(ticketId, result === "rejected_conflict" ? null : sheet, slots);
  redirect(progress(ticketId));
}

/** The times the tenant chooses when the repair waits for an answer (TEN-56-AC12, MGT-205-AC10). */
export async function actionChooseVisitAgain(formData: FormData) {
  await requireCurrentConsent();
  await saveTimes(formData, chooseVisitAgain, null);
}

/** The 「修改時段」 sheet: the tenant's own times instead of the ones the company wrote down (MGT-205-AC4). */
export async function actionChangeAnswer(formData: FormData) {
  await requireCurrentConsent();
  await saveTimes(formData, changeRecordedAnswer, "change");
}

/** 「可以」 (accepted) or the 「換個時間」 sheet's 「送出」 (change_requested, slot kinds only) (TEN-56-AC3, AC9). */
export async function actionRespondTime(formData: FormData) {
  await requireCurrentConsent();
  let session: Session;
  try { session = await tenantV3(); } catch (error) { bounce("/t/repair", error); }
  const ticketId = text(formData.get("ticketId"));
  if (!isUuid(ticketId)) bounce("/t/repair", new FlowError("errors.notFound"));
  const response = text(formData.get("response"));
  if (response !== "accepted" && response !== "change_requested") bounce(progress(ticketId), new FlowError("errors.generic"));
  let slots: string[] = [];
  if (response === "change_requested") {
    const picked = sheetSlots(formData.getAll("slots").map(String));
    if (picked === "required") bounce(`${progress(ticketId)}&change=1`, new FlowError("errors.required"));
    if (picked === "invalid") bounce(`${progress(ticketId)}&change=1`, new FlowError("errors.generic"));
    slots = picked;
  }
  const sheet = response === "change_requested" ? "change" : null;
  let result: VisitWriteResult;
  try {
    result = await respondTime(session, {
      ticketId, requestId: text(formData.get("requestId")), appointmentId: text(formData.get("appointmentId")),
      response, slots: slots as never,
    });
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.notFound") bounce("/t/repair", error);
    failed(ticketId, sheet, slots);
  }
  if (result === "rejected_disabled") bounce("/t/repair", new FlowError("errors.notFound"));
  // A stale or already-answered proposal: back to the page, which shows the current state, with the save error.
  if (result !== "recorded") failed(ticketId, result === "rejected_conflict" ? null : sheet, slots);
  redirect(progress(ticketId));
}
