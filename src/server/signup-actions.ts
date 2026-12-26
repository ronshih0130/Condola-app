"use server";
import { cookieName } from "@/lib/cookie-names";
import { brandV3SignupEnabled, signupCohort, SIGNUP_ENTRY_CHECKED } from "./signup-admission";

import { guardEffectiveSession } from "@/server/b017-custom-role-governance";

import { requireCurrentConsent } from "./consent-gate";

import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { sessionCookie, startSignInStep, type RequestMeta } from "./auth";
import { FlowError } from "./errors";
import { clearStoredEnvChoice, ENV_COOKIE_MAX_AGE, ORG_COOKIE } from "./org-scope";
import { PORTAL_ROLE_COOKIE } from "./portal-role";
import {
  clearFirmOverride,
  createPartnerCode,
  requestUpgrade,
  setFirmOverride,
} from "./partners";
import { previewPartnerCodeLimited } from "./partner-code-limit";
import { isPlatformAdmin } from "./platform";
import { FREE_UNITS } from "./billing";
import { orgCookieOptions } from "./public-origin";
import { getSession, requestPrefs } from "./session";
import { partnerRequestMeta } from "./partner-consent";
import { refuseOtherTerms } from "./shown-terms";
import { SHOWN_PRIVACY_FIELD, TERMS_CHANGED } from "../lib/shown-terms";
import { sessionEntryPath } from "./sign-out";
import { signupVerifyType } from "./signup-gotrue";
import { clearSignupBrowser, keepSignupProof, keepSignupTicket, signupProofOf, signupTicketOf } from "./signup-browser";
import {
  changeSignupEmail,
  confirmSignupToken,
  confirmSupabaseAccessToken,
  confirmSupabaseTokenHash,
  createFirm,
  readSignupIdentity,
  setSignupPassword,
  signupResendAcknowledgement,
  startSignup,
} from "./signup";

function text(value: FormDataEntryValue | null) {
  return String(value ?? "").trim();
}

function isRedirect(error: unknown) {
  return typeof error === "object" && error !== null && "digest" in error && String((error as { digest?: unknown }).digest).startsWith("NEXT_REDIRECT");
}

async function meta(): Promise<RequestMeta> {
  const h = await headers();
  return { ua: h.get("user-agent"), ip: h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip") };
}

async function origin() {
  const h = await headers();
  const host = h.get("x-forwarded-host") || h.get("host") || "";
  const proto = h.get("x-forwarded-proto") || (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  return host ? `${proto}://${host}` : "";
}

async function setSession(token: string) {
  const jar = await cookies();
  const cookie = sessionCookie(token, true);
  jar.set(cookie.name, cookie.value, cookie.options);
  clearStoredEnvChoice(jar);
  jar.delete(cookieName(PORTAL_ROLE_COOKIE));
}

function bounce(path: string, error: unknown): never {
  if (isRedirect(error)) throw error;
  const key = error instanceof FlowError ? error.key : "errors.generic";
  const [pathname, query = ""] = path.split("?");
  const params = new URLSearchParams(query);
  params.set("error", key);
  redirect(`${pathname}?${params.toString()}`);
}

export async function actionPreviewCode(code: string) {
  try {
    return await previewPartnerCodeLimited(code, (await meta()).ip);
  } catch {
    return { state: "invalid" as const, reason: "unknown" as const };
  }
}

export async function actionStartSignup(formData: FormData) {
  if (await brandV3SignupEnabled()) notFound();
  const refused = await refuseOtherTerms(formData, () => redirect(`/signup?error=${TERMS_CHANGED}`));
  if (refused) return refused;
  const result = await startSignup({
    entryCheck: SIGNUP_ENTRY_CHECKED,
    email: text(formData.get("email")),
    password: String(formData.get("password") ?? ""),
    confirm: String(formData.get("confirm") ?? ""),
    partnerCode: text(formData.get("partnerCode")),
    origin: await origin(),
    meta: await meta(),
    consent: formData.get("consent") === "on",
  });
  if ("step" in result) redirect(startSignInStep(await cookies(), result, "/signup/firm"));
  if (!result.ok) {
    if (result.error === "unavailable") redirect("/login?error=unavailable");
    redirect(`/signup?error=${result.error}`);
  }
  if (result.status === "firm") {
    await setSession(result.token);
    redirect(sessionEntryPath("/signup/firm"));
  }
  keepSignupProof(await cookies(), result.proof);
  redirect(verifyTarget(result.email, result, false));
}

function verifyTarget(email: string, result: { devToken: string | null; mail?: "failed" | "wait" }, resent: boolean) {
  const params = new URLSearchParams({ email });
  if (result.mail) params.set("mail", result.mail);
  else if (resent) params.set("resent", "1");
  if (!result.mail && result.devToken) params.set("dev", result.devToken);
  return `/signup/verify?${params.toString()}`;
}

export async function actionResendSignup(formData: FormData) {
  const request = await meta();
  const email = text(formData.get("email"));
  redirect(await signupResendAcknowledgement(email, await origin(), request.ip));
}

export async function actionChangeSignupEmail(formData: FormData) {
  const request = await meta();
  const result = await changeSignupEmail({
    currentEmail: text(formData.get("email")),
    password: String(formData.get("password") ?? ""),
    nextEmail: text(formData.get("nextEmail")),
    origin: await origin(),
    ip: request.ip,
  });
  if (!result.ok) redirect(`/signup/verify?email=${encodeURIComponent(text(formData.get("email")))}&error=${result.error}`);
  redirect(verifyTarget(result.email, result, true));
}

export async function actionConfirmToken(formData: FormData) {
  const result = await confirmSignupToken(text(formData.get("token")), await meta(), signupProofOf(await cookies()));
  return finishConfirmation(result);
}

export async function actionConfirmSupabaseHash(formData: FormData) {
  const type = signupVerifyType(text(formData.get("type")));
  if (!type) redirect("/signup/confirm?expired=1");
  const result = await confirmSupabaseTokenHash(text(formData.get("token_hash")), type, await meta(), signupProofOf(await cookies()));
  return finishConfirmation(result);
}

async function finishConfirmation(result: Awaited<ReturnType<typeof confirmSignupToken>>) {
  const jar = await cookies();
  if ("ticket" in result) {
    keepSignupTicket(jar, result.ticket);
    redirect("/signup/password");
  }
  if ("step" in result) {
    clearSignupBrowser(jar);
    redirect(startSignInStep(jar, result, "/signup/firm"));
  }
  if (!result.ok) redirect(result.error === "unavailable" ? "/login?error=unavailable" : "/signup/confirm?expired=1");
  clearSignupBrowser(jar);
  await setSession(result.token);
  redirect(sessionEntryPath("/signup/firm"));
}

/** The confirmation came from another browser than the sign-up: this one sets the password, then goes on to the company. */
export async function actionSetSignupPassword(formData: FormData) {
  const jar = await cookies();
  const result = await setSignupPassword({
    ticket: signupTicketOf(jar),
    password: String(formData.get("password") ?? ""),
    confirm: String(formData.get("confirm") ?? ""),
  }, await meta());
  if ("error" in result && (result.error === "weak" || result.error === "mismatch")) redirect(`/signup/password?error=${result.error}`);
  if ("error" in result && result.error === "expired") redirect("/signup/password?expired=1");
  return finishConfirmation(result as Awaited<ReturnType<typeof confirmSignupToken>>);
}

export async function actionConfirmSupabase(accessToken: string) {
  try {
    const result = await confirmSupabaseAccessToken(accessToken, await meta(), signupProofOf(await cookies()));
    return await finishConfirmation(result);
  } catch (error) {
    if (isRedirect(error)) throw error;
    // Do not log error. A server-action failure can include the argument.
    console.error("confirm access token failed");
    redirect("/signup/confirm?expired=1");
  }
}

export async function actionCreateFirm(formData: FormData) {
  if (await brandV3SignupEnabled()) notFound();
  const identity = await readSignupIdentity();
  if (!identity) redirect("/signup");
  if (!identity.confirmed) redirect(`/signup/verify?email=${encodeURIComponent(identity.email)}`);
  if (await signupCohort(identity.user_id)) notFound();
  if (identity.org_id) redirect("/m");
  try {
    const created = await createFirm({
      entryCheck: SIGNUP_ENTRY_CHECKED,
      userId: identity.user_id,
      email: identity.email,
      kind: text(formData.get("kind")),
      name: text(formData.get("name")),
      contactName: text(formData.get("contactName")),
      phone: text(formData.get("phone")),
      phoneCountry: text(formData.get("phoneCountry")),
      country: text(formData.get("country")),
      partnerCode: text(formData.get("partnerCode")) || identity.partner_code || "",
      partnerConsent: formData.get("partnerConsent") === "on",
      partnerAuthority: formData.get("partnerAuthority") === "on",
      partnerShown: formData.get(SHOWN_PRIVACY_FIELD),
      partnerLocale: (await requestPrefs()).locale,
      partnerMeta: partnerRequestMeta(await headers()),
    });
    if (!created.ok && created.refused) {
      if (created.refused === "unknown") redirect(`/signup/firm?error=${TERMS_CHANGED}`);
      return created.refused;
    }
    if (!created.ok) redirect(`/signup/firm?error=${created.error}`);
    const jar = await cookies();
    const persisted = orgCookieOptions({ httpOnly: false, maxAge: ENV_COOKIE_MAX_AGE });
    clearStoredEnvChoice(jar);
    jar.set(cookieName(ORG_COOKIE), created.orgId, persisted);
    const params = new URLSearchParams();
    if (created.dupName) params.set("dupFirm", "1");
    if (created.codeIgnored) params.set("code", "list");
    redirect(params.size ? `/m?${params.toString()}` : "/m");
  } catch (error) {
    bounce("/signup/firm", error);
  }
}

export async function actionRequestUpgrade(formData: FormData) {
  await requireCurrentConsent();
  const session = await guardEffectiveSession(await getSession(), null);
  const tier = text(formData.get("tier")) === "pro" ? "pro" : "standard";
  try {
    const result = await requestUpgrade(session, tier, text(formData.get("partnerCode")));
    const params = new URLSearchParams({ sent: "1", tier });
    if (result.codeIgnored) params.set("code", "list");
    redirect(`/m/upgrade?${params.toString()}`);
  } catch (error) {
    bounce("/m/upgrade", error);
  }
}

async function requirePlatformAdmin() {
  const session = await getSession();
  if (!isPlatformAdmin(session.email)) redirect("/m/noperm");
  return session;
}

export async function actionCreatePartnerCode(formData: FormData) {
  await requireCurrentConsent();
  let session = await requirePlatformAdmin();
  session = await guardEffectiveSession(session, null);
  const number = (name: string, fallback: number) => {
    const raw = text(formData.get(name));
    if (!raw) return fallback;
    const value = Number(raw);
    return Number.isInteger(value) ? value : Number.NaN;
  };
  try {
    await createPartnerCode(session.userId, {
      code: text(formData.get("code")),
      partnerName: text(formData.get("partnerName")),
      standardPrice: number("standardPrice", 0),
      proPrice: number("proPrice", 0),
      freeUnits: number("freeUnits", FREE_UNITS),
      trialMonths: number("trialMonths", 3),
      lockMonths: number("lockMonths", 12),
      maxUses: number("maxUses", 1),
      expiresAt: text(formData.get("expiresAt")) || null,
    });
  } catch (error) {
    bounce("/m/admin", error);
  }
  redirect("/m/admin?saved=1");
}

export async function actionSetPriceOverride(formData: FormData) {
  await requireCurrentConsent();
  let session = await requirePlatformAdmin();
  session = await guardEffectiveSession(session, null);
  try {
    await setFirmOverride(session.userId, text(formData.get("orgId")), Number(text(formData.get("rate"))));
  } catch (error) {
    bounce("/m/admin", error);
  }
  redirect("/m/admin?saved=1");
}

export async function actionClearPriceOverride(formData: FormData) {
  await requireCurrentConsent();
  let session = await requirePlatformAdmin();
  session = await guardEffectiveSession(session, null);
  try {
    await clearFirmOverride(session.userId, text(formData.get("orgId")));
  } catch (error) {
    bounce("/m/admin", error);
  }
  redirect("/m/admin?saved=1");
}
