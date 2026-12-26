"use server";
import { cookieName } from "@/lib/cookie-names";
import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { brandV3SignupEnabled, SIGNUP_ENTRY_CHECKED } from "./signup-admission";
import { previewPartnerCodeLimited, partnerCodeAttemptKey } from "./partner-code-limit";
import { attemptLocked } from "./invite-attempts";
import { startSignup, createFirm, readSignupIdentity, changeSignupEmail, signupResendAcknowledgement } from "./signup";
import { sessionCookie, startSignInStep } from "./auth";
import { clearStoredEnvChoice, ORG_COOKIE, ENV_COOKIE_MAX_AGE } from "./org-scope";
import { orgCookieOptions } from "./public-origin";
import { sessionEntryPath } from "./sign-out";
import { requestPrefs } from "./session";
import { keepSignupProof } from "./signup-browser";
import { unitQrClientIp, unitQrIngress } from "./unit-qr-ingress";
import { refuseOtherTerms } from "./shown-terms";
import { SHOWN_PRIVACY_FIELD, TERMS_CHANGED, type TermsRefusal } from "../lib/shown-terms";
import type { PartnerTextRefusal } from "./partner-consent";

async function gate() { if (!await brandV3SignupEnabled()) notFound(); }
async function request() {
  const h = await headers();
  const host = h.get("x-forwarded-host") || h.get("host") || "";
  const proto = h.get("x-forwarded-proto") || (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  // P84: Without trusted ingress evidence, use the shared unknown-IP bucket.
  let ip: string | null = null;
  try { ip = unitQrClientIp(h, unitQrIngress()); } catch { /* No trusted IP available. */ }
  return { origin: host ? `${proto}://${host}` : "", meta: { ua: h.get("user-agent"), ip } };
}
function value(form: FormData, key: string) { return String(form.get(key) ?? "").trim(); }
export async function previewSignupV3(code: string): Promise<"empty" | "valid" | "invalid" | "unavailable"> {
  await gate();
  const { meta } = await request();
  try {
    const result = await previewPartnerCodeLimited(code, meta.ip);
    if (result.state === "invalid" && await attemptLocked(partnerCodeAttemptKey(meta.ip))) return "unavailable";
    return result.state;
  } catch { return "unavailable"; }
}
export async function startSignupV3(_previous: string, form: FormData): Promise<string | TermsRefusal> {
  await gate();
  const refused = await refuseOtherTerms(form, () => redirect(`/signup?error=${TERMS_CHANGED}`));
  if (refused) return refused;
  const { origin, meta } = await request();
  let result;
  try { result = await startSignup({ entryCheck:SIGNUP_ENTRY_CHECKED,email: value(form,"email"), password: String(form.get("password") ?? ""), confirm: String(form.get("confirm") ?? ""), partnerCode: value(form,"partnerCode"), consent: form.get("consent")==="on", origin, meta, v3: true }); }
  catch { return "save"; }
  if ("step" in result) redirect(startSignInStep(await cookies(), result, "/signup/firm"));
  if (!result.ok && result.error === "unavailable") redirect("/login?error=unavailable");
  if (!result.ok) return result.error;
  if (result.status === "firm") {
    const jar = await cookies(); const cookie = sessionCookie(result.token,true);
    jar.set(cookie.name,cookie.value,cookie.options); clearStoredEnvChoice(jar);
    redirect(sessionEntryPath("/signup/firm"));
  }
  keepSignupProof(await cookies(), result.proof);
  redirect(`/signup/verify?${new URLSearchParams({ email: result.email, lane: "v3", ...(result.mail ? {error:result.mail === "wait" ? "wait" : "save"} : {}) })}`);
}
export async function resendSignupV3(_previous: string, form: FormData): Promise<string> {
  if (!await brandV3SignupEnabled()) return "load";
  const {origin,meta} = await request();
  await signupResendAcknowledgement(value(form,"email"),origin,meta.ip);
  return "ack";
}
export async function changeSignupEmailV3(_previous: string, form: FormData): Promise<string> {
  if (!await brandV3SignupEnabled()) return "load";
  const {origin,meta} = await request();
  let result;
  try { result = await changeSignupEmail({ currentEmail:value(form,"email"), nextEmail:value(form,"nextEmail"), password:String(form.get("password") ?? ""),origin,ip:meta.ip }); }
  catch { return "save"; }
  if (!result.ok) return result.error === "mail_limit" || result.error === "recipient" ? result.error : "save";
  if (result.mail === "wait") return "wait";
  if (result.mail) return "save";
  redirect(`/signup/verify?${new URLSearchParams({email:result.email,lane:"v3",changed:"1"})}`);
}
export async function createFirmV3(_previous: string, form: FormData): Promise<string | PartnerTextRefusal> {
  await gate();
  const identity = await readSignupIdentity();
  if (!identity?.confirmed) redirect("/signup");
  const {meta} = await request();
  if (form.has("kind") && value(form,"kind") !== "firm") return "required";
  let result;
  try { result = await createFirm({ entryCheck:SIGNUP_ENTRY_CHECKED,userId:identity.user_id,email:identity.email,kind:"firm",name:value(form,"name"),contactName:value(form,"contactName"),phone:value(form,"phone"),phoneCountry:value(form,"phoneCountry"),country:value(form,"country"),partnerCode:identity.partner_code || "",partnerShown:form.get(SHOWN_PRIVACY_FIELD),partnerConsent:form.get("partnerConsent")==="on",partnerAuthority:form.get("partnerAuthority")==="on",partnerLocale:(await requestPrefs()).locale,partnerMeta:{ip:meta.ip,ua:meta.ua?.slice(0,512) ?? null},v3:true,ip:meta.ip }); }
  catch { return "save"; }
  if (!result.ok && result.refused) return result.refused === "unknown" ? redirect(`/signup/firm?error=${TERMS_CHANGED}`) : result.refused;
  if (!result.ok) return result.error;
  const jar = await cookies(); clearStoredEnvChoice(jar);
  jar.set(cookieName(ORG_COOKIE),result.orgId,orgCookieOptions({httpOnly:false,maxAge:ENV_COOKIE_MAX_AGE}));
  if (result.dupName || result.codeIgnored) return `created:${result.dupName ? "duplicate" : ""}:${result.codeIgnored ? "lost" : ""}`;
  redirect("/signup/waiting");
}
