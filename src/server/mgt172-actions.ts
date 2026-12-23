"use server";

import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { requireCurrentConsent } from "./consent-gate";
import { getSession } from "./session";
import { roomInviteEnabledForOrg } from "./room-invite";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { brandV3EnabledForOrg } from "./brand-v3";
import { can } from "./perms";
import { issuePortalInvite } from "./portal-invite";
import { normalizePhone } from "./lease-rules";
import { FlowError } from "./errors";
import { maskInviteEmail } from "../lib/invite-mask";
import { retryCreateSigningMail } from "./esign/create-signing-state";
import { realEmailLaneEnabled } from "./real-email-lane";

// Spec-Change: MGT-172. Consent/session and flag precede all form fields.
async function admitted() {
  const session = await getSession();
  if (session.kind !== "staff" || !["admin", "manager"].includes(session.role ?? "") ||
      !can(session, "leases.edit") || !await roomInviteEnabledForOrg(session.orgId) || !await brandV3EnabledForOrg(session.orgId)) notFound();
  return guardEffectiveSession(session, "leases.edit");
}

export async function actionMgt172RoomInvite(form: FormData) {
  await requireCurrentConsent();
  const session = await admitted();
  const targetId = String(form.get("targetId") ?? "");
  const email = String(form.get("tenantEmail") ?? "").trim();
  const phone = normalizePhone(String(form.get("tenantPhone") ?? ""), String(form.get("tenantPhoneCountry") ?? "+886"));
  try {
    const h = await headers();
    const host = h.get("x-forwarded-host") || h.get("host") || "";
    const proto = h.get("x-forwarded-proto") || (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
    const origin = host ? `${proto}://${host}` : "";
    if (!phone) throw new FlowError("errors.required");
    const issued = await issuePortalInvite(session, { kind: "tenant", contactId: "", pageId: targetId, targetId,
      roomContact: {name: String(form.get("tenantName") ?? ""), phone, email} }, origin);
    if (issued.activated) return { state: "joined" as const };
    // AC2: the approved toast means enqueued, not provider acceptance.
    // MGT-160-AC11: until invitations can really be sent, an Email changes nothing: the manager gets the link sheet.
    const live = realEmailLaneEnabled(session.orgId, process.env);
    const maskedEmail = maskInviteEmail(issued.email);
    if (live && issued.emailQueued && maskedEmail) return { state: "queued" as const, maskedEmail };
    return live && email ? { state: "created" as const } : { state: "link" as const, url: issued.url, name: issued.name };
  } catch (error) {
    return { state: "error" as const, error: error instanceof FlowError ? error.key : "errors.generic" };
  }
}

export async function actionMgt172RetryMail(form: FormData) {
  await requireCurrentConsent();
  const session = await admitted();
  try {
    const state = await retryCreateSigningMail(session, { invitationId: String(form.get("invitationId") ?? ""), requestId: String(form.get("requestId") ?? "") });
    return { state };
  } catch {
    return { state: null };
  }
}

/** MGT-172 step 8: prospective, read-only signer options. */
export async function actionMgt172SigningOptions(form: FormData) {
  await requireCurrentConsent();
  const session = await admitted();
  const { esignFlowV3 } = await import("./esign/v3");
  return esignFlowV3.sendFormForCreate(session, {
    roomId: String(form.get("roomId") ?? ""),
    tenantContactId: String(form.get("tenantContactId") ?? "") || undefined,
    tenantName: String(form.get("tenantName") ?? ""),
  });
}
