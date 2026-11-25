"use server";

import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { requireCurrentConsent } from "./consent-gate";
import { dailyOpsPanelEnabledForOrg } from "./b057-daily-ops-flags";
import { canManageRepairs, opsInternalNote, opsRepairWrite } from "./b057-repairs";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { logServerError } from "./errors";
import { isUuid } from "./repair-rules";
import { getSession } from "./session";
import { dispatchVendor } from "./vendor-repair";

// B-057 S2 drawer posts. Order: consent, session, flag (brand_v3 + daily_ops_panel, fail closed: OFF → 404 before any
// form field is read), then the field reads and the guarded writer. 0 outbound: dispatchVendor only creates the
// one-time link that staff copy themselves (D6); nothing here sends or queues a message.

const text = (value: FormDataEntryValue | null) => String(value ?? "");
function isRedirect(error: unknown) {
  return typeof error === "object" && error !== null && "digest" in error && String((error as { digest?: string }).digest).startsWith("NEXT_REDIRECT");
}
function listHref(filter: string, extra: Record<string, string> = {}) {
  const p = new URLSearchParams();
  if (["cancelled", "dispatch", "progress"].includes(filter)) p.set("filter", filter);
  for (const [k, v] of Object.entries(extra)) p.set(k, v);
  return `/m/tickets${p.size ? `?${p}` : ""}`;
}
async function requestOrigin() {
  const h = await headers();
  const host = h.get("x-forwarded-host") || h.get("host") || "";
  const proto = h.get("x-forwarded-proto") || (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  return host ? `${proto}://${host}` : "";
}
/** After requireCurrentConsent (each action's first statement): the session, then the flag. */
async function gate() {
  const session = await getSession();
  if (!(await dailyOpsPanelEnabledForOrg(session.orgId))) notFound();
  return session;
}

/** fix-dispatch / R10-DISPATCH-VEN 「確認派工」. */
export async function actionOpsDispatch(formData: FormData) {
  await requireCurrentConsent();
  const session = await gate();
  const ticketId = text(formData.get("ticketId"));
  const filter = text(formData.get("filter"));
  const ticket = isUuid(ticketId) ? ticketId : "";
  const note = text(formData.get("note"));
  try {
    const admitted = await guardEffectiveSession(session, "tickets.update");
    if (text(formData.get("handler")) === "vendor") {
      if (!canManageRepairs(admitted)) throw new Error("forbidden");
      await dispatchVendor(admitted, ticketId,
        { vendorId: text(formData.get("vendorId")), vendorName: "", vendorPhone: "", contactWindow: text(formData.get("contactWindow")) },
        await requestOrigin());
      // The dispatch is committed. A failed 備註 is reported in the link panel, which offers to save it again
      // without dispatching again (Codex S2 r1).
      let noteFailed = false;
      try { await opsInternalNote(admitted, ticketId, note); } catch (error) { noteFailed = true; logServerError("b057_dispatch_note", error); }
      redirect(listHref(filter, { panel: "dispatched", ticket, ...(noteFailed ? { note: "failed" } : {}) }));
    }
    await opsRepairWrite(admitted, ticketId, { mode: "dispatch", target: "assigned", memberId: text(formData.get("memberId")), note });
    redirect(listHref(filter));
  } catch (error) {
    if (isRedirect(error)) throw error;
    logServerError("b057_dispatch", error);
    redirect(listHref(filter, { panel: "dispatch", ...(ticket ? { ticket } : {}), failed: "1" }));
  }
}

/** fix-progress / R10-PROGRESS-REASSIGN 「儲存進度」. */
export async function actionOpsProgress(formData: FormData) {
  await requireCurrentConsent();
  const session = await gate();
  const ticketId = text(formData.get("ticketId"));
  const filter = text(formData.get("filter"));
  const ticket = isUuid(ticketId) ? ticketId : "";
  try {
    const admitted = await guardEffectiveSession(session, "tickets.update");
    await opsRepairWrite(admitted, ticketId, { mode: "progress", target: text(formData.get("target")), memberId: text(formData.get("memberId")) });
    redirect(listHref(filter));
  } catch (error) {
    if (isRedirect(error)) throw error;
    logServerError("b057_progress", error);
    redirect(listHref(filter, { panel: "progress", ...(ticket ? { ticket } : {}), failed: "1" }));
  }
}

/** R10-DISPATCH-LINK after a failed 備註: save the note again (internal comment), never a second dispatch. */
export async function actionOpsDispatchNote(formData: FormData) {
  await requireCurrentConsent();
  const session = await gate();
  const ticketId = text(formData.get("ticketId"));
  const filter = text(formData.get("filter"));
  const ticket = isUuid(ticketId) ? ticketId : "";
  try {
    const admitted = await guardEffectiveSession(session, "tickets.update");
    await opsInternalNote(admitted, ticketId, text(formData.get("note")));
    redirect(listHref(filter, { panel: "dispatched", ...(ticket ? { ticket } : {}) }));
  } catch (error) {
    if (isRedirect(error)) throw error;
    logServerError("b057_dispatch_note", error);
    redirect(listHref(filter, { panel: "dispatched", ...(ticket ? { ticket } : {}), note: "failed" }));
  }
}
