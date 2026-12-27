"use server";

import { cookieName, LEASE_COOKIE, TENANT_FOCUS_COOKIE } from "@/lib/cookie-names";
import { repairCategoryInput } from "./b128-repair-category";
import { helperDraftInput, repairReturn } from "./b088-visit-rules";
import { paymentReturnTo } from "./payment-return-to";
import { tenantPayHome } from "../lib/tenant-pay-home";

import { guardEffectiveSession } from "@/server/b017-custom-role-governance";

import { requireCurrentConsent } from "./consent-gate";

import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";
import { appCookieOptions } from "./public-origin";
import { redirect } from "next/navigation";
import {
  approveMatch,
  confirmPayment,
  createProperty,
  createTicket,
  generateStatement,
  importBankCsv,
  inviteTeammate,
  postMessage,
  recordPayment,
  rejectPayment,
  setMeterSerial,
  setOwnerPhoneVisibility,
  signLease,
  simulateTenantSignature,
  uploadSignedLeasePdf,
  updateLease,
  updateTicket,
  type PropertyInput,
} from "./domain";
import { createOwner, createSpace, updateOwner, updateProperty, updateSpace, type SpaceKind } from "./portfolio";
import { SESSION_COOKIE } from "./auth";
import { FlowError, logServerError } from "./errors";
import { finalizeTenantId, issuePhotoUrlsForToken, reviewIdCheck } from "./id-docs";
import { normalizePhone } from "./lease-rules";
import { typedStreet } from "@/property-address";
import { loadOrgCountry } from "./org-country";
import { createLeaseFromForm } from "./lease-form";
import { addTicketComment, cancelTenantRepair, saveRepairRecord } from "./repairs";
import { repairSeen } from "./repair-seen-rules";
import { addVendor, confirmVendorCost, dispatchVendor, revokeVendorJob, submitVendorReport } from "./vendor-repair";
import { taipeiToday } from "./money";
import { getSession, sessionTokenHash } from "./session";
import { assertTeamInvitesAllowed } from "./team-invites";
import type { OrgRole } from "./types";
import { meterUsageKwh } from "./utility-post";
import { brandV3ReadForOrg } from "./brand-v3";
import { confirmElectricityReview, reviewElectricity } from "./utility-correction";
import { typedReadingParams } from "../lib/typed-readings";
import { confirmUtilityRun, prepareUtilityRun, voidUtilityRun } from "./utility-posting";

export type ActionState = {
  signingRefusal?: import("./esign/failure-v3").SigningFailureReason;
  error: string;
  field?: string;
  step?: number;
  vars?: Record<string, string>;
  propertyId?: string;
  leaseHref?: string;
  signing?: import("./esign/create-signing-state").CreateSigningResult;
};

const EMPTY_ACTION: ActionState = { error: "" };

function isRedirect(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "digest" in error &&
    String((error as { digest?: string }).digest).startsWith("NEXT_REDIRECT")
  );
}

function bounce(path: string, error: unknown): never {
  if (isRedirect(error)) throw error;
  const key = error instanceof FlowError ? error.key : "errors.generic";
  if (key === "errors.generic") {
    const message = error instanceof Error ? error.message : String(error);
    console.error("action failed:", message);
  }
  const [pathname, query = ""] = path.split("?");
  const params = new URLSearchParams(query);
  params.set("error", key);
  if (error instanceof FlowError && error.vars?.held) params.set("held", String(error.vars.held));
  redirect(`${pathname}?${params.toString()}`);
}

function num(value: FormDataEntryValue | null) {
  const parsed = Number(String(value ?? "").trim());
  return Number.isFinite(parsed) ? parsed : NaN;
}

function text(value: FormDataEntryValue | null) {
  return String(value ?? "");
}

function optionalNum(value: FormDataEntryValue | null) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function propertyIds(formData: FormData) {
  return formData.getAll("propertyId").map((value) => String(value));
}

function spaceInput(formData: FormData) {
  return {
    propertyId: text(formData.get("propertyId")),
    ownerContactId: text(formData.get("ownerContactId")),
    kind: text(formData.get("kind")),
    floor: text(formData.get("floor")),
    roomLabel: text(formData.get("roomLabel")),
    roomType: text(formData.get("roomType")),
    area: optionalNum(formData.get("area")),
    rentMajor: num(formData.get("rent")),
    electricityMethod: text(formData.get("electricityMethod")),
    ratePerKwh: optionalNum(formData.get("ratePerKwh")),
    rateCapReason: text(formData.get("rateCapReason")),
    taipowerKwh: optionalNum(formData.get("taipowerKwh")),
    taipowerAmountMajor: optionalNum(formData.get("taipowerAmount")),
    notes: text(formData.get("notes")),
  };
}

function submittedPhone(formData: FormData, name: string) {
  const raw = text(formData.get(name));
  if (!raw.trim()) return "";
  const calling = text(formData.get(`${name}Country`)) || "+886";
  return normalizePhone(raw, calling) ?? raw;
}

function postedRooms(formData: FormData, prefix: string, count: number) {
  return Array.from({ length: Math.min(count, 30) }, (_, index) => ({
    label: text(formData.get(`${prefix}${index}label`)),
    roomType: text(formData.get(`${prefix}${index}type`)),
    baseRentMajor: num(formData.get(`${prefix}${index}rent`)) || 0,
  }));
}

function propertyInput(formData: FormData): PropertyInput {
  const rawCurrency = text(formData.get("currency"));
  const splitRaw = text(formData.get("electricSplit"));
  const split = splitRaw === "even" || splitRaw === "sub" || splitRaw === "owner" || splitRaw === "reading" || splitRaw === "days" ? splitRaw : "";
  // The create-property wizard always presents the shared-meter step; owner pays is an explicit choice.
  if (!split) throw new FlowError("errors.required", { field: "i_split", step: 4 });
  const rateRaw = text(formData.get("electricRate")).trim();
  const roomCount = Number(text(formData.get("roomCount"))) || 0;
  const rooms = postedRooms(formData, "room", roomCount);
  const unitCount = Math.min(Math.max(Number(text(formData.get("unitCount"))) || 1, 1), 20);
  return {
    name: text(formData.get("name")),
    city: text(formData.get("city")),
    district: text(formData.get("district")),
    street: typedStreet(text(formData.get("street")), text(formData.get("number"))),
    currency: rawCurrency === "USD" ? "USD" : "TWD",
    ownerMode: text(formData.get("ownerMode")) || "new",
    ownerName: text(formData.get("ownerName")),
    ownerPhone: submittedPhone(formData, "ownerPhone"),
    ownerEmail: text(formData.get("ownerEmail")),
    canViewTenantPhone: formData.get("canViewTenantPhone") === "on",
    unitLabel: text(formData.get("unitLabel")),
    floor: text(formData.get("floor")),
    doorSupplement: text(formData.get("doorSupplement")),
    rentalMode: text(formData.get("rentalMode")) === "whole_unit" ? "whole_unit" : "by_room",
    rooms,
    extraUnits: Array.from({ length: unitCount - 1 }, (_, index) => {
      const unit = index + 1;
      const count = Number(text(formData.get(`unit${unit}roomCount`))) || 0;
      return {
        label: text(formData.get(`unit${unit}label`)),
        floor: text(formData.get(`unit${unit}floor`)),
        door: text(formData.get(`unit${unit}door`)),
        rooms: postedRooms(formData, `unit${unit}room`, count),
      };
    }),
    electric: split
      ? {
          split,
          rateMajor: rateRaw === "" ? null : num(formData.get("electricRate")),
          openings: rooms.map((_, index) => {
            const raw = text(formData.get(`room${index}opening`)).trim();
            if (!raw) return null;
            const parsed = Number(raw);
            return Number.isFinite(parsed) ? parsed : null;
          }),
        }
      : null,
    submitToken: text(formData.get("submitToken")).trim().slice(0, 80),
  };
}

function actionError(error: unknown, fallback = "errors.generic"): ActionState {
  if (isRedirect(error)) throw error;
  if (!(error instanceof FlowError)) return { error: fallback };
  const key = error.key === "errors.generic" ? fallback : error.key;
  const field = typeof error.vars?.field === "string" ? error.vars.field : undefined;
  const step = typeof error.vars?.step === "number" ? error.vars.step : undefined;
  const vars: Record<string, string> = {};
  if (error.vars) {
    for (const [name, value] of Object.entries(error.vars)) {
      if (name === "field" || name === "step") continue;
      vars[name] = String(value);
    }
  }
  return {
    error: key,
    ...(field ? { field } : {}),
    ...(step != null ? { step } : {}),
    ...(Object.keys(vars).length ? { vars } : {}),
  };
}

export async function actionCreateProperty(prev: ActionState = EMPTY_ACTION, formData: FormData): Promise<ActionState> {
  await requireCurrentConsent();
  void prev;
  try {
    const session = await guardEffectiveSession(await getSession(), "props.edit");
    const input = propertyInput(formData);
    if (!text(formData.get("currency"))) {
      const country = await loadOrgCountry(session.orgId);
      input.currency = country.currency === "USD" ? "USD" : "TWD";
    }
    const created = await createProperty(session, input);
    redirect(`/m/properties/${created.propertyId}?created=1`);
  } catch (error) {
    if (!(error instanceof FlowError) || error.key === "errors.generic") console.error("createProperty", error);
    return actionError(error);
  }
}

export async function actionCreateLease(prev: ActionState = EMPTY_ACTION, formData: FormData): Promise<ActionState> {
  await requireCurrentConsent();
  void prev;
  try {
    const session = await guardEffectiveSession(await getSession(), "leases.edit");
    const created = await createLeaseFromForm(session, formData);
    const jar = await cookies();
    jar.set(cookieName(TENANT_FOCUS_COOKIE), created.tenantUserId, appCookieOptions({ httpOnly: false }));
    const notice = new URLSearchParams();
    if (created.utilityKept) notice.set("utility", "kept");
    if (created.billKept) notice.set("bill", "kept");
    const signing = "signing" in created ? created.signing : undefined;
    if (signing) notice.set("signing", signing.state);
    const extra = notice.toString();
    revalidatePath("/m/leases");
    revalidatePath(`/m/leases/${created.leaseId}`);
    return { error: "", leaseHref: `/m/leases/${created.leaseId}?created=1${extra ? `&${extra}` : ""}`, ...(signing ? {signing} : {}) };
  } catch (error) {
    const { EsignDenied, EsignUnavailable } = await import("./esign/access");
    if (error instanceof EsignDenied || error instanceof EsignUnavailable) {
      const { signingFailure } = await import("./esign/failure-v3");
      return { error: "errors.leaseFailed", signingRefusal: signingFailure(error).reason };
    }
    return actionError(error, "errors.leaseFailed");
  }
}

export async function actionUpdateLease(prev: ActionState = EMPTY_ACTION, formData: FormData): Promise<ActionState> {
  await requireCurrentConsent();
  void prev;
  const leaseId = text(formData.get("leaseId"));
  try {
    const session = await guardEffectiveSession(await getSession(), "leases.edit");
    const firstPeriodChoice = formData.get("firstPeriodProrate");
    if (firstPeriodChoice !== null && firstPeriodChoice !== "true" && firstPeriodChoice !== "false") throw new FlowError("errors.required");
    await updateLease(session, {
      leaseId,
      rentMajor: optionalNum(formData.get("rent")),
      depositMonths: optionalNum(formData.get("depositMonths")),
      depositReason: text(formData.get("depositReason")),
      updatedAt: text(formData.get("updatedAt")),
      ...(firstPeriodChoice === null ? {} : { firstPeriodProrate: firstPeriodChoice === "true" }),
    });
    revalidatePath(`/m/leases/${leaseId}`);
    redirect(`/m/leases/${leaseId}?saved=rent`);
  } catch (error) {
    return actionError(error, "errors.leaseFailed");
  }
}

export async function actionSimulateSign(formData: FormData) {
  await requireCurrentConsent();
  const leaseId = text(formData.get("leaseId"));
  const back = `/m/leases/${leaseId}?tab=sign`;
  try {
    const session = await guardEffectiveSession(await getSession(), "leases.edit");
    const result = await simulateTenantSignature(session, leaseId);
    redirect(result.invoiceId ? `/m/leases/${leaseId}?tab=ledger` : back);
  } catch (error) {
    bounce(back, error);
  }
}

export async function actionUploadSignedPdf(formData: FormData) {
  await requireCurrentConsent();
  const leaseId = text(formData.get("leaseId"));
  const back = `/m/leases/${leaseId}?tab=sign`;
  try {
    const session = await guardEffectiveSession(await getSession(), "leases.edit");
    const file = formData.get("signedPdf");
    if (!(file instanceof File) || file.size === 0) throw new FlowError("errors.pdf");
    const bytes = new Uint8Array(await file.arrayBuffer());
    await uploadSignedLeasePdf(session, leaseId, {
      bytes,
      fileName: file.name || "signed.pdf",
      replaceReason: formData.get("replaceReason"),
    });
    redirect(`/m/leases/${leaseId}?tab=sign`);
  } catch (error) {
    bounce(back, error);
  }
}

export async function actionSign(formData: FormData) {
  await requireCurrentConsent();
  const leaseId = text(formData.get("leaseId"));
  const back = `/m/leases/${leaseId}?tab=sign`;
  try {
    const session = await guardEffectiveSession(await getSession(), "leases.edit");
    const result = await signLease(session, {
      leaseId,
      signedName: text(formData.get("signedName")),
      consent: formData.get("consent") === "on",
    });
    redirect(result.invoiceId ? `/m/leases/${leaseId}?tab=ledger` : `/m/leases/${leaseId}?tab=sign`);
  } catch (error) {
    bounce(back, error);
  }
}

/** MGT-226-AC2: staff's 「登錄繳款」 dialog. When a report arrived that it didn't show, nothing is saved, and the answer is the
 * reports that wait now, so that the dialog can ask and keep what was typed. AC10: the same with money that already counts. */
export async function actionRecordByHand(formData: FormData): Promise<WaitingReportRow[] | RecordingQuestion | undefined> {
  await requireCurrentConsent();
  formData.set("returnTo", "staff");
  const refused = await recordFromForm(formData);
  if (!refused) return;
  const session = await getSession(), leaseId = text(formData.get("leaseId"));
  if (refused === "errors.paymentReportWaiting") return waitingReportRows(session, leaseId);
  const question = await recordingQuestion(session, { leaseId, amountMajor: num(formData.get("amount")), paidOn: text(formData.get("paidOn")) || taipeiToday() }, session.locale);
  return question ?? bounce(`/m/leases/${leaseId}?tab=ledger`, new FlowError(refused));
}

export async function actionRecordPayment(formData: FormData): Promise<void> {
  await requireCurrentConsent();
  const refused = await recordFromForm(formData);
  if (refused) bounce(`/m/leases/${text(formData.get("leaseId"))}?tab=ledger`, new FlowError(refused));
}

/** Refused with a question: a report waits that the form didn't show, or money that already counts may be this payment. Both
 * actions above check the consent first. */
async function recordFromForm(formData: FormData): Promise<"errors.paymentReportWaiting" | "errors.paymentMaybeRecorded" | undefined> {
  const leaseId = text(formData.get("leaseId"));
  const staff = text(formData.get("returnTo")) !== "tenant";
  const back = staff ? `/m/leases/${leaseId}?tab=ledger` : tenantPayHome(formData);
  try {
    const session = await guardEffectiveSession(await getSession(), "pay.record");
    await recordPayment(session, {
      leaseId,
      amountMajor: num(formData.get("amount")),
      paidOn: text(formData.get("paidOn")) || taipeiToday(),
      last5: text(formData.get("last5")).trim(),
      reference: text(formData.get("reference")),
      requestId: text(formData.get("requestId")) || undefined,
      ...(staff ? { reportsShown: text(formData.get("reportsShown")), recordedShown: text(formData.get("recordedShown")) } : {}),
      ...(formData.has("screenshotIntentId") ? { screenshotIntentId: text(formData.get("screenshotIntentId")) } : {}),
    });
    redirect(staff ? back : `${back}?done=1`);
  } catch (error) {
    if (staff && error instanceof FlowError && (error.key === "errors.paymentReportWaiting" || error.key === "errors.paymentMaybeRecorded")) return error.key;
    bounce(back, error);
  }
}

import { ERRORS } from "../i18n/errors";
import { readProxyOwnerConfirmed } from "./b010-proxy-confirm-rules";
import { confirmedHref } from "./mgt195-after-confirm";
import { reportPanelOn } from "./payment-panel-links";
import { recordingQuestion, type RecordingQuestion } from "./recording-question";
import { recordSamePayment } from "./same-payment";
import { waitingReportRows, type WaitingReportRow } from "./waiting-report-rows";
import { reportHref } from "../lib/report-href";
import type { Session } from "./types";

export async function actionConfirmPayment(formData: FormData) {
  await requireCurrentConsent();
  const returnTo = paymentReturnTo(formData.get("returnTo"));
  const id = text(formData.get("paymentId"));
  const panel = formData.get("confirmPanel") === "1" && returnTo.startsWith("/m/payments?")
    && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
  const reopen = `${returnTo}&confirm=${encodeURIComponent(id)}`;
  const proxy = readProxyOwnerConfirmed(formData.get("proxyOwnerConfirmed"));
  const shownOwner = text(formData.get("proxyOwnerContactId"));
  const confirmPlan = formData.has("confirmPlan") ? text(formData.get("confirmPlan")) : undefined;
  const proxyOwnerContactId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(shownOwner) ? shownOwner.toLowerCase() : undefined;
  let session: Session | undefined;
  try {
    session = await guardEffectiveSession(await getSession(), "pay.record");
    const result = await confirmPayment(session, id, {
      proxyOwnerConfirmed: proxy,
      source: "staff_ui",
      ...(confirmPlan === undefined ? {} : { confirmPlan }),
      ...(formData.has("recordedShown") ? { recordedShown: text(formData.get("recordedShown")) } : {}),
      ...(panel ? { confirmPanel: true, ...(proxy && proxyOwnerContactId ? { proxyOwnerContactId } : {}),
        ...(proxy && formData.has("depositShown") ? { depositShown: text(formData.get("depositShown")) } : {}) } : {}),
    });
    redirect(panel ? await confirmedHref(session, returnTo, id, result.proxied === true) : returnTo);
  } catch (error) {
    if (isRedirect(error)) throw error;
    const key = error instanceof FlowError ? error.key : "errors.generic";
    // MGT-226-AC4, AC9: the question, in the panel or, where there is none, on the report's row of the older list.
    if (session && key === "errors.paymentMaybeRecorded") redirect(panel ? reopen : reportHref(await reportPanelOn(session), id));
    if (panel && (key === "errors.proxyOwnerConfirmRequired" || key === "errors.proxyCollectorChanged")) redirect(reopen);
    if (panel && (key === "errors.proxyAlreadyConfirmed" || key === "errors.firstBillCustodianMissing" || key === "errors.paymentPlanChanged" || proxy && key === "errors.paymentChangedByTenant")) {
      bounce(reopen, error);
    }
    if (panel && proxy && (key === "errors.generic" || !Object.hasOwn(ERRORS, key))) {
      logServerError("b010_f1_confirm", error);
      redirect(`${reopen}&error=errors.proxySaveFailed`);
    }
    bounce(returnTo, error);
  }
}

/** MGT-226-AC5 on the older list: 「確認是同一筆」. The panel uses samePaymentAction. */
export async function actionSamePayment(formData: FormData) {
  await requireCurrentConsent();
  const paymentId = text(formData.get("paymentId"));
  const session = await guardEffectiveSession(await getSession(), "pay.record");
  const result = await recordSamePayment(session, { paymentId, recordedShown: text(formData.get("recordedShown")) });
  redirect(result.ok ? "/m/payments/list?done=same" : `/m/payments/list?error=${result.reason === "changed" ? "errors.joinChanged" : "errors.generic"}`);
}

export async function actionRejectPayment(formData: FormData) {
  await requireCurrentConsent();
  const returnTo = paymentReturnTo(formData.get("returnTo"));
  const id = text(formData.get("paymentId"));
  try {
    const session = await guardEffectiveSession(await getSession(), "pay.record");
    await rejectPayment(session, id, text(formData.get("reason")));
    redirect(returnTo);
  } catch (error) {
    bounce(returnTo, error);
  }
}

export async function actionImportCsv(formData: FormData) {
  await requireCurrentConsent();
  try {
    const session = await guardEffectiveSession(await getSession(), "bank.reconcile");
    await importBankCsv(session, text(formData.get("csv")));
    redirect("/m/bank");
  } catch (error) {
    bounce("/m/bank", error);
  }
}

export async function actionApproveMatch(formData: FormData) {
  await requireCurrentConsent();
  try {
    const session = await guardEffectiveSession(await getSession(), "bank.reconcile");
    await approveMatch(session, text(formData.get("suggestionId")));
    redirect("/m/bank");
  } catch (error) {
    // MGT-226-AC7: the sentence and 「查看回報」 stand on that row.
    if (error instanceof FlowError && error.key === "errors.paymentMaybeRecorded") redirect(`/m/bank?recorded=${encodeURIComponent(text(formData.get("suggestionId")))}`);
    bounce("/m/bank", error);
  }
}

export async function actionStatement(formData: FormData) {
  await requireCurrentConsent();
  try {
    const session = await guardEffectiveSession(await getSession(), "stmt.generate");
    const result = await generateStatement(session, {
      ownerContactId: text(formData.get("ownerContactId")),
      month: text(formData.get("month")),
      previewFingerprint: text(formData.get("previewFingerprint")),
    });
    revalidatePath("/m/statements");
    revalidatePath("/m/statements/preview");
    revalidatePath(`/m/statements/${result.statementId}`);
    redirect(`/m/statements/${result.statementId}`);
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.statementPreviewChanged") {
      const params = new URLSearchParams({ owner: text(formData.get("ownerContactId")), month: text(formData.get("month")), changed: "1" });
      redirect(`/m/statements/preview?${params.toString()}`);
    }
    if (error instanceof FlowError && error.key === "errors.earlierReportMissing") {
      redirect(`/m/statements/preview?${new URLSearchParams({ owner: text(formData.get("ownerContactId")), month: text(formData.get("month")) })}`);
    }
    bounce("/m/statements", error);
  }
}

export async function actionTicket(formData: FormData) {
  await requireCurrentConsent();
  const leaseId = text(formData.get("leaseId"));
  const back = text(formData.get("returnTo")) === "staff" ? "/m/tickets" : repairReturn(formData);
  try {
    const session = await guardEffectiveSession(await getSession(), "tickets.update");
    const id = await createTicket(session, {
      ...repairCategoryInput(formData),
      ...helperDraftInput(formData),
      leaseId,
      category: text(formData.get("category")) || "other",
      title: text(formData.get("title")),
      description: text(formData.get("description")),
      priority: text(formData.get("priority")) || "normal",
    });
    redirect(back === "/m/tickets" ? `/m/tickets/${id}` : repairReturn(formData, id));
  } catch (error) {
    bounce(back, error);
  }
}

export async function actionSaveRepair(formData: FormData) {
  await requireCurrentConsent();
  const ticketId = text(formData.get("ticketId"));
  const back = `/m/tickets/${ticketId}`;
  try {
    const session = await guardEffectiveSession(await getSession(), "tickets.update");
    const expense = await saveRepairRecord(session, ticketId, {
      status: text(formData.get("status")),
      note: text(formData.get("note")),
      internal: formData.get("internal") === "on",
      vendorName: formData.has("vendorName") ? text(formData.get("vendorName")) : undefined,
      estimated: text(formData.get("estimated")),
      finalCost: text(formData.get("finalCost")),
      costBearer: text(formData.get("costBearer")) || "undecided",
      scheduledOn: text(formData.get("scheduledOn")),
      completedOn: text(formData.get("completedOn")),
      postExpense: formData.get("postExpense") === "on",
      seen: repairSeen(formData),
    });
    // A new value each time, so a second save says so again.
    redirect(`${back}?saved=${Date.now()}${expense ? `&expense=${expense}` : ""}`);
  } catch (error) {
    bounce(back, error);
  }
}

export async function actionCancelRepair(formData: FormData) {
  await requireCurrentConsent();
  const ticketId = text(formData.get("ticketId"));
  const back = `/t/repair?id=${ticketId}`;
  try {
    const session = await guardEffectiveSession(await getSession(), "tickets.update");
    await cancelTenantRepair(session, ticketId);
    redirect(`${back}&cancelled=1`);
  } catch (error) {
    bounce(back, error);
  }
}

export async function actionTicketComment(formData: FormData) {
  await requireCurrentConsent();
  const ticketId = text(formData.get("ticketId"));
  const back = text(formData.get("returnTo")) === "tenant" ? `/t/repair?id=${ticketId}` : `/m/tickets/${ticketId}`;
  try {
    const session = await guardEffectiveSession(await getSession(), "tickets.update");
    await addTicketComment(session, ticketId, text(formData.get("body")), formData.get("internal") === "on");
    redirect(back);
  } catch (error) {
    bounce(back, error);
  }
}

async function requestOrigin() {
  const h = await headers();
  const host = h.get("x-forwarded-host") || h.get("host") || "";
  const proto = h.get("x-forwarded-proto") || (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  return host ? `${proto}://${host}` : "";
}

export async function actionAddVendor(formData: FormData) {
  await requireCurrentConsent();
  const ticketId = text(formData.get("ticketId"));
  const back = `/m/tickets/${ticketId}`;
  try {
    const session = await guardEffectiveSession(await getSession(), "tickets.update");
    const vendorId = await addVendor(session, ticketId, {
      name: text(formData.get("vendorName")),
      phone: text(formData.get("vendorPhone")),
      trade: text(formData.get("vendorTrade")),
    });
    redirect(`${back}?vendor=${vendorId}`);
  } catch (error) {
    bounce(back, error);
  }
}

export async function actionDispatchVendor(formData: FormData) {
  await requireCurrentConsent();
  const ticketId = text(formData.get("ticketId"));
  const back = `/m/tickets/${ticketId}`;
  try {
    const session = await guardEffectiveSession(await getSession(), "tickets.update");
    await dispatchVendor(
      session,
      ticketId,
      {
        vendorId: text(formData.get("vendorId")),
        vendorName: text(formData.get("vendorName")),
        vendorPhone: text(formData.get("vendorPhone")),
        vendorTrade: text(formData.get("vendorTrade")),
        contactWindow: text(formData.get("contactWindow")),
      },
      await requestOrigin(),
    );
    redirect(back);
  } catch (error) {
    bounce(back, error);
  }
}

export async function actionRevokeVendor(formData: FormData) {
  await requireCurrentConsent();
  const ticketId = text(formData.get("ticketId"));
  const back = `/m/tickets/${ticketId}`;
  try {
    const session = await guardEffectiveSession(await getSession(), "tickets.update");
    await revokeVendorJob(session, ticketId, text(formData.get("jobId")));
    redirect(back);
  } catch (error) {
    bounce(back, error);
  }
}

export async function actionConfirmVendor(formData: FormData) {
  await requireCurrentConsent();
  const ticketId = text(formData.get("ticketId"));
  const back = `/m/tickets/${ticketId}`;
  try {
    const session = await guardEffectiveSession(await getSession(), "tickets.update");
    await confirmVendorCost(session, ticketId, text(formData.get("jobId")), {
      payer: text(formData.get("payer")),
      ownerPart: text(formData.get("ownerPart")),
      seenPayer: text(formData.get("seenPayer")),
      seenCost: text(formData.get("seenCost")),
    });
    redirect(back);
  } catch (error) {
    bounce(back, error);
  }
}

export async function actionVendorReport(formData: FormData) {
  const token = text(formData.get("token")).trim();
  const back = `/v/${encodeURIComponent(token)}`;
  try {
    await submitVendorReport(token, { done: formData.get("done") === "on", cost: text(formData.get("cost")) });
    redirect(back);
  } catch (error) {
    bounce(back, error);
  }
}

export async function actionUpdateTicket(formData: FormData) {
  await requireCurrentConsent();
  try {
    const session = await guardEffectiveSession(await getSession(), "tickets.update");
    await updateTicket(session, text(formData.get("ticketId")), {
      status: text(formData.get("status")) || undefined,
      note: text(formData.get("note")),
    });
    redirect("/m/tickets");
  } catch (error) {
    bounce("/m/tickets", error);
  }
}

export async function actionMessage(formData: FormData) {
  await requireCurrentConsent();
  const threadId = text(formData.get("threadId"));
  const back = text(formData.get("returnTo")) === "tenant" ? "/t/messages" : `/m/messages/${threadId}`;
  try {
    const session = await guardEffectiveSession(await getSession(), "messages.send");
    await postMessage(session, threadId, text(formData.get("body")));
    redirect(back);
  } catch (error) {
    bounce(back, error);
  }
}

/** B-019: tenant starts the lease conversation (flag tenant_thread_create OFF by default). */
export async function actionStartTenantThread(formData: FormData) {
  await requireCurrentConsent();
  const session = await getSession();
  const { startTenantThread } = await import("./tenant-thread");
  const result = await startTenantThread(session, { leaseId: text(formData.get("leaseId")), requestId: text(formData.get("requestId")), body: text(formData.get("body")) });
  redirect(result.state === "started" ? "/t/messages" : `/t/messages?error=${result.state === "invalid" ? "errors.required" : "errors.forbidden"}`);
}

export async function actionInvite(formData: FormData) {
  await requireCurrentConsent();
  try {
    const session = await guardEffectiveSession(await getSession(), "team.manage");
    assertTeamInvitesAllowed(session.orgId);
    const role = text(formData.get("role")) as OrgRole;
    const result = await inviteTeammate(session, { email: text(formData.get("email")), role });
    redirect(`/m/team?code=${encodeURIComponent(result.code)}`);
  } catch (error) {
    bounce("/m/team", error);
  }
}

export async function actionSetMeter(formData: FormData) {
  await requireCurrentConsent();
  const propertyId = text(formData.get("propertyId"));
  const back = `/m/properties/${propertyId}`;
  try {
    const session = await guardEffectiveSession(await getSession(), "props.edit");
    await setMeterSerial(session, propertyId, text(formData.get("serial")));
    redirect(back);
  } catch (error) {
    bounce(back, error);
  }
}

export async function actionPhoneVisibility(formData: FormData) {
  await requireCurrentConsent();
  const propertyId = text(formData.get("propertyId"));
  try {
    const session = await guardEffectiveSession(await getSession(), "settings.edit");
    await setOwnerPhoneVisibility(session, text(formData.get("propertyOwnerId")), formData.get("canView") === "on");
    redirect(`/m/properties/${propertyId}`);
  } catch (error) {
    bounce(`/m/properties/${propertyId}`, error);
  }
}

export async function actionCreateOwner(formData: FormData) {
  await requireCurrentConsent();
  const back = "/m/owners/new";
  try {
    const session = await guardEffectiveSession(await getSession(), "props.edit");
    await createOwner(session, {
      name: text(formData.get("name")),
      email: text(formData.get("email")),
      phone: submittedPhone(formData, "phone"),
      propertyIds: propertyIds(formData),
    });
    redirect("/m/owners");
  } catch (error) {
    bounce(back, error);
  }
}

export async function actionUpdateOwner(formData: FormData) {
  await requireCurrentConsent();
  const ownerId = text(formData.get("ownerId"));
  const back = `/m/owners/${ownerId}`;
  try {
    const session = await guardEffectiveSession(await getSession(), "props.edit");
    await updateOwner(session, ownerId, {
      name: text(formData.get("name")),
      email: text(formData.get("email")),
      phone: submittedPhone(formData, "phone"),
      propertyIds: propertyIds(formData),
      shownPropertyIds: formData.getAll("shownPropertyId").map(String),
    });
    redirect("/m/owners");
  } catch (error) {
    bounce(back, error);
  }
}

/** A refusal goes back to the open form, which keeps what was typed; a finished save leaves by redirect. */
export async function actionUpdateProperty(formData: FormData): Promise<ActionState> {
  await requireCurrentConsent();
  const propertyId = text(formData.get("propertyId"));
  try {
    const session = await guardEffectiveSession(await getSession(), "props.edit");
    await updateProperty(session, propertyId, {
      name: text(formData.get("name")),
      city: text(formData.get("city")),
      district: text(formData.get("district")),
      street: text(formData.get("street")),
      ownerContactId: text(formData.get("ownerContactId")),
      electricity: {
        serial: text(formData.get("meterSerial")),
        split: text(formData.get("split")),
        bill: text(formData.get("bill")),
        usage: text(formData.get("usage")),
        rate: text(formData.get("rate")),
        ...(formData.has("openedBill") ? { opened: { bill: text(formData.get("openedBill")), usage: text(formData.get("openedUsage")),
          ...(formData.has("openedSplit") ? { split: text(formData.get("openedSplit")), rate: text(formData.get("openedRate")) } : {}),
          ...(formData.has("openedRates") ? { rooms: true } : {}) } } : {}),
      },
    });
    redirect(`/m/properties/${propertyId}`);
  } catch (error) {
    if (!(error instanceof FlowError) && !isRedirect(error)) console.error("action failed:", error instanceof Error ? error.message : String(error));
    return actionError(error);
  }
}

export async function actionCreateSpace(formData: FormData) {
  await requireCurrentConsent();
  const back = "/m/units/new";
  try {
    const session = await guardEffectiveSession(await getSession(), "props.edit");
    await createSpace(session, spaceInput(formData));
    redirect("/m/units");
  } catch (error) {
    bounce(back, error);
  }
}

export async function actionUpdateSpace(formData: FormData) {
  await requireCurrentConsent();
  const kind = text(formData.get("kind")) === "whole_unit" ? "whole_unit" : "room";
  const spaceId = text(formData.get("spaceId"));
  const back = kind === "whole_unit" ? `/m/units/whole/${spaceId}` : `/m/units/room/${spaceId}`;
  try {
    const session = await guardEffectiveSession(await getSession(), "props.edit");
    await updateSpace(session, kind satisfies SpaceKind, spaceId, spaceInput(formData));
    redirect("/m/units");
  } catch (error) {
    bounce(back, error);
  }
}

export async function actionFinalizeId(formData: FormData): Promise<{ error: string } | void> {
  await requireCurrentConsent();
  try {
    const session = await guardEffectiveSession(await getSession(), "leases.edit");
    await finalizeTenantId(session, {
      leaseId: text(formData.get("leaseId")),
      docType: text(formData.get("docType")),
      number: text(formData.get("number")),
      consent: text(formData.get("consent")) === "on",
      noticeSha: text(formData.get("noticeSha")),
      fullTextSha: text(formData.get("fullTextSha")),
      uploadTextSha: text(formData.get("uploadTextSha")),
      noticeBinding: text(formData.get("noticeBinding")),
    });
    redirect("/t/id?sent=1");
  } catch (error) {
    if (isRedirect(error)) throw error;
    if (!(error instanceof FlowError) || error.key === "errors.generic") logServerError("actionFinalizeId", error);
    return { error: error instanceof FlowError ? error.key : "errors.generic" };
  }
}

export async function actionViewIdPhotos(documentId: string) {
  await requireCurrentConsent();
  try {
    const jar = await cookies();
    const token = jar.get(cookieName(SESSION_COOKIE))?.value;
    if (!token) redirect("/login");
    const session = await guardEffectiveSession(await getSession(), "leases.edit");
    return await issuePhotoUrlsForToken(
      {
        tokenHash: sessionTokenHash(token),
        userId: session.userId,
        preferredOrg: session.liveOrgId,
        env: session.environment,
      },
      documentId,
    );
  } catch (error) {
    if (isRedirect(error)) throw error;
    return { error: error instanceof FlowError ? error.key : "errors.generic" };
  }
}

export async function actionMarkIdChecked(formData: FormData): Promise<{ error: string } | void> {
  await requireCurrentConsent();
  const leaseId = text(formData.get("leaseId"));
  try {
    const session = await guardEffectiveSession(await getSession(), "leases.edit");
    await reviewIdCheck(session, text(formData.get("documentId")), "checked");
    revalidatePath(`/m/leases/${leaseId}`);
  } catch (error) {
    if (isRedirect(error)) throw error;
    return { error: error instanceof FlowError ? error.key : "errors.generic" };
  }
}

export async function actionReturnId(formData: FormData): Promise<{ error: string } | void> {
  await requireCurrentConsent();
  const leaseId = text(formData.get("leaseId"));
  try {
    const session = await guardEffectiveSession(await getSession(), "leases.edit");
    await reviewIdCheck(session, text(formData.get("documentId")), "returned", text(formData.get("reason")));
    revalidatePath(`/m/leases/${leaseId}`);
  } catch (error) {
    if (isRedirect(error)) throw error;
    return { error: error instanceof FlowError ? error.key : "errors.generic" };
  }
}

function fieldAt(formData: FormData, name: string, index: number) {
  const value = formData.getAll(name)[index];
  return typeof value === "string" ? value : null;
}

/** `byRoom` (3.0): every row brings its own price. One that is missing is asked for, never replaced by another. */
function utilityInput(formData: FormData, byRoom: boolean) {
  const spaceIds = formData.getAll("spaceId").map((value) => String(value));
  const total = optionalNum(formData.get("totalKwh"));
  const bill = optionalNum(formData.get("billTotal"));
  return {
    unitId: text(formData.get("unitId")),
    sourceRunId: text(formData.get("sourceRunId")) || undefined,
    periodStart: text(formData.get("periodStart")),
    periodEnd: text(formData.get("periodEnd")),
    rateMajor: num(formData.get("rate")),
    totalKwh: total,
    billTotalMajor: bill,
    overrideReason: text(formData.get("overrideReason")),
    taipowerPayer: text(formData.get("taipowerPayer")) || undefined,
    twoMeters: text(formData.get("meters")) === "2",
    readings: spaceIds.map((spaceId, index) => {
      const previousText = String(fieldAt(formData, "prevKwh", index) ?? "").trim();
      const currentText = String(fieldAt(formData, "currKwh", index) ?? "").trim();
      const hasEnds = previousText !== "" || currentText !== "";
      const previousKwh = optionalNum(fieldAt(formData, "prevKwh", index));
      const currentKwh = optionalNum(fieldAt(formData, "currKwh", index));
      const direct = optionalNum(fieldAt(formData, "kwh", index));
      return {
        spaceId,
        kwh: hasEnds ? meterUsageKwh(previousKwh ?? Number.NaN, currentKwh ?? Number.NaN) : (direct ?? Number.NaN),
        previousKwh: hasEnds ? previousKwh : null,
        currentKwh: hasEnds ? currentKwh : null,
        ...(byRoom && { rateMajor: num(fieldAt(formData, "roomRate", index)) }),
      };
    }),
  };
}

/** `keep` (3.0): the readings and the price too, so a refused registration isn't typed again. */
function utilityBack(formData: FormData, keep = false) {
  const params = new URLSearchParams();
  const unitId = text(formData.get("unitId"));
  const month = text(formData.get("periodStart")).slice(0, 7);
  if (unitId) params.set("unit", unitId);
  const sourceRunId = text(formData.get("sourceRunId"));
  if (sourceRunId) { params.set("run", sourceRunId); if (unitId) params.set("historyUnit", unitId); }
  if (/^\d{4}-\d{2}$/.test(month)) params.set("month", month);
  const bill = text(formData.get("billTotal")).trim().slice(0, 16);
  const kwh = text(formData.get("totalKwh")).trim().slice(0, 16);
  if (bill) params.set("bill", bill);
  if (kwh) params.set("kwh", kwh);
  if (keep) {
    for (const [key, field] of [["bill", "billTotal"], ["kwh", "totalKwh"], ["again", "again"], ["meters", "meters"]]) if (formData.has(field)) params.set(key, text(formData.get(field)).trim().slice(0, 16));
    // MGT-198-AC4c: a new registration's days are typed. A correction keeps its own.
    if (!sourceRunId) for (const [key, field] of [["from", "periodStart"], ["to", "periodEnd"]]) params.set(key, text(formData.get(field)).trim().slice(0, 10));
    if (formData.has("rate")) params.set("rate", text(formData.get("rate")).trim().slice(0, 16));
    for (const row of typedReadingParams(formData.getAll("spaceId").map((space, index) => ({ space: String(space), prev: fieldAt(formData, "prevKwh", index) ?? "", curr: fieldAt(formData, "currKwh", index) ?? "", ...(formData.has("roomRate") && { rate: fieldAt(formData, "roomRate", index) ?? "" }) })))) params.append("typed", row);
  }
  const query = params.toString();
  return query ? `/m/rent/utilities?${query}` : "/m/rent/utilities";
}

export async function actionPrepareUtility(formData: FormData) {
  await requireCurrentConsent();
  const unitId = text(formData.get("unitId"));
  const month = text(formData.get("periodStart")).slice(0, 7);
  let keep = false;
  try {
    const session = await guardEffectiveSession(await getSession(), "leases.edit");
    keep = await brandV3ReadForOrg(session.orgId);
    const result = keep ? await reviewElectricity(session, utilityInput(formData, true), text(formData.get("again"))) : { ...await prepareUtilityRun(session, utilityInput(formData, false)), review: null };
    redirect(`/m/rent/utilities?run=${result.runId}&unit=${encodeURIComponent(unitId)}&month=${encodeURIComponent(month)}${result.review ? `&review=${result.review}` : ""}`);
  } catch (error) {
    bounce(utilityBack(formData, keep), error);
  }
}

export async function actionConfirmUtility(formData: FormData) {
  await requireCurrentConsent();
  const runId = text(formData.get("runId"));
  const month = text(formData.get("month"));
  const unitId = text(formData.get("unitId"));
  const next = new URLSearchParams({ run: runId });
  if (/^\d{4}-\d{2}$/.test(month)) next.set("month", month);
  if (unitId) next.set("unit", unitId);
  try {
    const session = await guardEffectiveSession(await getSession(), "leases.edit");
    const review = text(formData.get("review"));
    if (review) next.set("review", review);
    await (review ? confirmElectricityReview(session, runId, review) : confirmUtilityRun(session, runId));
    next.delete("review");
    revalidatePath("/m/rent/utilities");
    revalidatePath("/m/expenses");
    revalidatePath("/m/statements");
    next.set("saved", "posted");
    redirect(`/m/rent/utilities?${next.toString()}`);
  } catch (error) {
    bounce(`/m/rent/utilities?${next.toString()}`, error);
  }
}

export async function actionVoidUtility(formData: FormData) {
  await requireCurrentConsent();
  const runId = text(formData.get("runId"));
  try {
    const session = await guardEffectiveSession(await getSession(), "leases.edit");
    await voidUtilityRun(session, runId, text(formData.get("reason")));
    redirect(`/m/rent/utilities?run=${runId}&saved=void`);
  } catch (error) {
    bounce(`/m/rent/utilities?run=${runId}`, error);
  }
}

export async function actionPickLease(formData: FormData) {
  await requireCurrentConsent();
  await guardEffectiveSession(await getSession(), null);
  const leaseId = text(formData.get("leaseId"));
  const jar = await cookies();
  jar.set(cookieName(LEASE_COOKIE), leaseId, appCookieOptions({ httpOnly: false }));
  redirect("/t");
}
