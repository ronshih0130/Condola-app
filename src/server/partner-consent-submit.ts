import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { svc } from "./db";
import { FlowError } from "./errors";
import { getSession } from "./session";
import { partnerRequestMeta, recordPartnerConsentOn, type PartnerTextRefusal } from "./partner-consent";
import { SHOWN_PRIVACY_FIELD, TERMS_CHANGED } from "../lib/shown-terms";

/** Invoked by the existing, explicitly classified acceptance server action. */
export async function submitPartnerConsent(form: FormData): Promise<PartnerTextRefusal> {
  const session = await getSession();
  if (session.kind !== "staff") redirect("/login");
  // A fresh session already evaluated integrity; do not report the same mismatch twice.
  if (!session.partnerConsent?.active) redirect("/m");
  const meta = partnerRequestMeta(await headers());
  const name = form.get("consenterName");
  let refused: Awaited<ReturnType<typeof recordPartnerConsentOn>>;
  try {
    refused = await svc(session.userId, (client) =>
      recordPartnerConsentOn(client, session, form.get("partnerConsent") === "on",
        form.get("partnerAuthority") === "on", meta, typeof name === "string" ? name : "", form.get(SHOWN_PRIVACY_FIELD)));
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.partnerConsenterNameRequired") {
      redirect("/partner-consent?error=name");
    }
    if (error instanceof FlowError && error.key === "errors.consentRequired") {
      redirect("/partner-consent?error=consent");
    }
    throw error;
  }
  if (refused === "unknown") redirect(`/partner-consent?error=${TERMS_CHANGED}`);
  if (refused) return refused;
  redirect("/m");
}
