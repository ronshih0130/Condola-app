"use server";

import { redirect } from "next/navigation";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { brandV3EnabledForOrg } from "./brand-v3";
import { requireCurrentConsent } from "./consent-gate";
import { createTicket } from "./domain";
import { FlowError } from "./errors";
import { isUuid } from "./repair-rules";
import { getSession } from "./session";
import { respondTime, tenantVisitEnabledForOrg, withdrawEntry, type VisitWriteResult } from "./b088-visit";
import { sheetSlots, visitFormInput } from "./b088-visit-rules";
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

/** RT-REPAIR-NEW 「送出報修」 with the visit choice (TEN-56-AC1): one transaction for the ticket and its visit row. */
export async function actionTenantRepairV3(formData: FormData) {
  await requireCurrentConsent();
  try {
    const session = await tenantV3();
    const leaseId = text(formData.get("leaseId"));
    const requestId = text(formData.get("requestId"));
    if (!isUuid(requestId)) throw new FlowError("errors.notFound");
    const visit = visitFormInput(formData.get("visit"), formData.getAll("slots"));
    if (visit === "required") throw new FlowError("errors.required");
    if (visit === "invalid") throw new FlowError("errors.generic");
    const id = await createTicket(session, {
      leaseId,
      category: text(formData.get("category")) || "other",
      title: text(formData.get("title")),
      description: text(formData.get("description")),
      priority: "normal",
    }, { ...visit, requestId });
    redirect(`/t/repair?done=1&id=${id}`);
  } catch (error) {
    bounce("/t/repair", error);
  }
}

/** 「確定取消授權」 (TEN-56-AC2, AC9): 授權進入 → 在家 with at least one slot. */
export async function actionWithdrawEntry(formData: FormData) {
  await requireCurrentConsent();
  let session: Session;
  try { session = await tenantV3(); } catch (error) { bounce("/t/repair", error); }
  const ticketId = text(formData.get("ticketId"));
  if (!isUuid(ticketId)) bounce("/t/repair", new FlowError("errors.notFound"));
  const raw = formData.getAll("slots").map(String);
  const slots = sheetSlots(raw);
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
