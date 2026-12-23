"use server";

import { redirect } from "next/navigation";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { requireCurrentConsent } from "./consent-gate";
import { createTicket } from "./domain";
import { FlowError } from "./errors";
import { canonicalSlots } from "./b088-visit-rules";
import { isUuid } from "./repair-rules";
import { getSession } from "./session";
import { recordStaffAnswer, staffAnswerFields, staffAnswerFormOn, type StaffAnswerResult } from "./staff-visit-answer";
import type { Session } from "./types";

/**
 * MGT-205: the staff side of the tenant's visit answer. Each action: current consent, the session, then the seat and both
 * flags (brand_v3 and tenant_visit) before any form field is read. The SQL gateway repeats all of it.
 */
export type StaffRepairDraft = { requestId: string; leaseId: string; category: string; title: string; description: string;
  answer: string; slots: string[]; tenant: string };
/** Null until a save fails; then the error key and what was typed, so nothing has to be entered twice. */
export type StaffRepairState = null | { error: string; draft: StaffRepairDraft; attempt: number };
export type RecordAnswerState = null | { error: string };

function isRedirect(error: unknown) {
  return typeof error === "object" && error !== null && "digest" in error
    && String((error as { digest?: string }).digest).startsWith("NEXT_REDIRECT");
}
const text = (value: FormDataEntryValue | null) => (typeof value === "string" ? value : "");
function keyOf(error: unknown) {
  const key = error instanceof FlowError ? error.key : "errors.generic";
  if (key === "errors.generic") console.error("action failed:", error instanceof Error ? error.message : String(error));
  return key;
}
async function staffV3(): Promise<Session> {
  let key = "errors.notFound";
  try {
    const session = await guardEffectiveSession(await getSession(), "tickets.update");
    if (await staffAnswerFormOn(session)) return session;
  } catch (error) {
    if (isRedirect(error)) throw error;
    key = keyOf(error);
  }
  redirect(`/m/tickets?error=${key}`);
}

/** 「代租客新增報修」 with the visit question (AC1, AC5, AC7): the repair, whose it is and the answer are saved together. */
export async function actionStaffRepair(prev: StaffRepairState, formData: FormData): Promise<StaffRepairState> {
  await requireCurrentConsent();
  const session = await staffV3();
  const draft: StaffRepairDraft = {
    requestId: text(formData.get("requestId")), leaseId: text(formData.get("leaseId")), category: text(formData.get("category")),
    title: text(formData.get("title")), description: text(formData.get("description")), answer: text(formData.get("answer")),
    slots: formData.getAll("slots").map(text), tenant: text(formData.get("tenant")),
  };
  let id: string;
  try {
    if (!isUuid(draft.requestId)) throw new FlowError("errors.notFound");
    const said = staffAnswerFields(draft);
    if (said === "required" || !isUuid(draft.leaseId)) throw new FlowError("errors.required");
    if (said === "invalid") throw new FlowError("errors.generic");
    id = await createTicket(session, { leaseId: draft.leaseId, category: draft.category || "other", title: draft.title,
      description: draft.description, priority: "normal" }, undefined, undefined, { ...said, requestId: draft.requestId, asked: true });
  } catch (error) {
    if (isRedirect(error)) throw error;
    return { error: keyOf(error), draft, attempt: (prev?.attempt ?? 0) + 1 };
  }
  redirect(`/m/tickets/${id}`);
}

/** 「記下租客的回覆」 on the repair page (AC2, AC4, AC5). A conflict shows the page again, with whatever changed meanwhile. */
export async function actionRecordStaffAnswer(_prev: RecordAnswerState, formData: FormData): Promise<RecordAnswerState> {
  await requireCurrentConsent();
  const session = await staffV3();
  const ticketId = text(formData.get("ticketId")), tenant = text(formData.get("tenant")), reopenId = text(formData.get("reopenId"));
  if (!isUuid(ticketId)) redirect("/m/tickets?error=errors.notFound");
  const slots = canonicalSlots(formData.getAll("slots"));
  if (!slots || (tenant && !isUuid(tenant)) || (reopenId && !isUuid(reopenId))) return { error: "errors.generic" };
  if (!slots.length) return { error: "errors.required" };
  let result: StaffAnswerResult;
  try {
    result = await recordStaffAnswer(session, { ticketId, requestId: text(formData.get("requestId")), contactId: tenant || null, reopenId: reopenId || null, slots });
  } catch (error) {
    if (isRedirect(error)) throw error;
    return { error: keyOf(error) };
  }
  if (result === "rejected_invalid" || result === "busy") return { error: "errors.generic" };
  redirect(result === "rejected_disabled" ? "/m/tickets?error=errors.notFound" : `/m/tickets/${ticketId}`);
}
