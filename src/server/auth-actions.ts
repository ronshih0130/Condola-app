"use server";

import { cookieName, LEASE_COOKIE, LINE_JOINED_COOKIE, ORG_COOKIE } from "@/lib/cookie-names";
import { paymentReturnTo } from "./payment-return-to";

import { guardEffectiveSession } from "@/server/b017-custom-role-governance";

import { requireCurrentConsent } from "./consent-gate";
import { compareShownTerms, refuseOtherTerms } from "./shown-terms";
import { SHOWN_TERMS_FIELD, TERMS_CHANGED } from "../lib/shown-terms";
import type { JoinAnswer } from "../lib/join-code";
import { heldJoinAnswer, joinByCode, type JoinContext } from "./join-by-code";
import { JOIN_CODE_SECONDS, joinCodeCookie, joinCodeSlot, openJoinCode, sealJoinCode, STAFF_SLOT, type HeldJoinCode } from "./join-code";

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import {
  acceptInvite,
  beginMfa,
  describeInvite,
  describeInviteForPage,
  challengeCookie,
  changePassword,
  CHALLENGE_COOKIE,
  completeSecondFactor,
  confirmMfa,
  disableMfa,
  endSession,
  inviteMember,
  completePasswordReset,
  requestPasswordReset,
  resendInvite,
  revokeInvite,
  revokeOtherSessions,
  revokeSession,
  sessionCookie,
  setMemberActive,
  setMemberRole,
  setOwnerPrivacy,
  setRequireMfa,
  normalizeEmail,
  peekChallenge,
  signIn,
  signInWithLine,
  startSignInStep,
  teamInviteName,
  SESSION_COOKIE,
  type RequestMeta,
} from "./auth";
import { BACKUP_COOKIE } from "./backup";
import { saveMemberEmailPrefs, saveOrgMailSettings } from "./mail-settings";
import { brandV3EnabledForOrg } from "./brand-v3";
import { forgotSentLocation, resetFlashCookie } from "./reset-flash";
import { demoModeEnabled } from "./demo";
import { testMailWithheld } from "./mail";
import { closeMonth, reversePayment } from "./domain";
import { addExpense, approveExpense, createExpense, updateExpense, voidExpense } from "./expenses";
import { FlowError, isDbTimeout } from "./errors";
import { losesPortal } from "./line/tenant-entry";
import { portalPageTarget, sameId, tenantInvitePageMatches, ticketInvitePageMatches } from "@/lib/portal-page";
import { can } from "./perms";
import { issuePortalInvite, portalInviteOrigin } from "./portal-invite";
import { openPhoneReturn, phoneAlias, phoneCookieNames, phoneReturnSeconds, sealPhoneReturn } from "./line/phone-return";
import { acceptInviteV3Core } from "./invite-accept-v3";
import { clearStoredEnvChoice } from "./org-scope";
import { PORTAL_ROLE_COOKIE } from "./portal-role";
import { staysAtStaffCompany } from "./joined-company";
import { appCookieOptions, orgCookieOptions, sameAppPath } from "./public-origin";
import { clearAuthCookies, sessionEntryPath } from "./sign-out";
import { getSession, readSession, requestPrefs } from "./session";
import { assertTeamInvitesAllowed, teamInvitesAllowedForOrg } from "./team-invites";
import type { OrgRole } from "./types";

function isRedirect(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "digest" in error &&
    String((error as { digest?: string }).digest).startsWith("NEXT_REDIRECT")
  );
}

function text(value: FormDataEntryValue | null) {
  return String(value ?? "");
}

function safeNext(value: string) {
  const path = sameAppPath(value);
  if (!path || path.startsWith("/login") || path.startsWith("/auth/continue")) return "";
  return path;
}

async function meta(): Promise<RequestMeta> {
  const h = await headers();
  return {
    ua: h.get("user-agent"),
    ip: h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip"),
  };
}

function bounce(path: string, error: unknown): never {
  if (isRedirect(error)) throw error;
  const key = error instanceof FlowError ? error.key : "errors.generic";
  const [pathname, query = ""] = path.split("?");
  const params = new URLSearchParams(query);
  params.set("error", key);
  redirect(`${pathname}?${params.toString()}`);
}

/** Several vendors have the typed name and nobody said which: the form opens again with that name, so the choice stands there. Only an id is in the address. */
function askWhichVendor(path: string, error: unknown) {
  if (error instanceof FlowError && error.key === "errors.vendorChoose" && error.vars?.vendor) bounce(`${path}${path.includes("?") ? "&" : "?"}vendor=${error.vars.vendor}`, error);
}

async function rememberBackup(codes: string[]) {
  const jar = await cookies();
  jar.set(cookieName(BACKUP_COOKIE), codes.join(" "), appCookieOptions({ maxAge: 300 }));
}

/**
 * OWN-37-AC4 / TEN-60-AC8: after an Email join the next pages open the company that invited, as after a LINE join
 * (portalCookies). `orgId` is only ever the company of the invitation the server just accepted for this person. The lease
 * chosen before goes too: it would open its own company instead. Someone who works at the remembered company keeps both;
 * the company is written again, so that a browser with two copies ends with the one it opens.
 */
async function openJoinedCompany(jar: Awaited<ReturnType<typeof cookies>>, orgId: string | undefined, sessionToken: string) {
  if (!orgId) return;
  const remembered = jar.get(cookieName(ORG_COOKIE))?.value;
  const stays = !!remembered && remembered !== orgId && await staysAtStaffCompany(sessionToken, remembered);
  jar.set(cookieName(ORG_COOKIE), stays ? remembered : orgId, orgCookieOptions({ httpOnly: false }));
  if (stays) return;
  jar.set(cookieName(LEASE_COOKIE), "", appCookieOptions({ httpOnly: false, maxAge: 0 }));
}

export async function actionSignIn(formData: FormData) {
  const next = safeNext(text(formData.get("next")));
  const email = normalizeEmail(text(formData.get("email"))) || text(formData.get("email")).trim();
  const result = await signIn(text(formData.get("email")), text(formData.get("password")), formData.get("remember") === "on", await meta());
  const jar = await cookies();
  const accountNext = "destination" in result && result.destination === "vendor"
    ? (["/vendor-account/notifications", "/v/connect"].includes(next) ? next : "/vendor-account") : next;
  const nextQuery = accountNext ? `&next=${encodeURIComponent(accountNext)}` : "";
  if (result.ok) {
    const cookie = sessionCookie(result.token, result.remember);
    jar.set(cookie.name, cookie.value, cookie.options);
    jar.delete(cookieName(CHALLENGE_COOKIE));
    clearStoredEnvChoice(jar);
    jar.delete(cookieName(PORTAL_ROLE_COOKIE));
    redirect(sessionEntryPath(result.destination === "firm" ? "/signup/firm" : accountNext || "/auth/continue"));
  }
  if ("step" in result) {
    redirect(startSignInStep(jar, result, result.destination === "firm" ? "/signup/firm" : accountNext));
  }
  if (result.error === "unconfirmed") {
    redirect(`/login?error=unconfirmed&email=${encodeURIComponent(email)}${nextQuery}`);
  }
  redirect(`/login?error=${result.error}${nextQuery}`);
}

export async function actionLineLogin() {
  const result = await signInWithLine(await meta());
  const jar = await cookies();
  if (result.ok) {
    const cookie = sessionCookie(result.token, result.remember);
    jar.set(cookie.name, cookie.value, cookie.options);
    jar.delete(cookieName(CHALLENGE_COOKIE));
    clearStoredEnvChoice(jar);
    jar.delete(cookieName(PORTAL_ROLE_COOKIE));
    redirect(sessionEntryPath("/auth/continue"));
  }
  if ("step" in result) {
    const cookie = challengeCookie(result.challengeId);
    jar.set(cookie.name, cookie.value, cookie.options);
    redirect(`/login?step=${result.step}`);
  }
  redirect(`/login?error=${result.error}`);
}

export async function actionSecondFactor(formData: FormData) {
  const jar = await cookies();
  const challengeId = jar.get(cookieName(CHALLENGE_COOKIE))?.value ?? "";
  const next = safeNext(text(formData.get("next")));
  const result = await completeSecondFactor(challengeId, text(formData.get("code")), await meta());
  if (!result.ok) {
    // The wait is longer than the challenge, so the person starts again from sign-in and keeps the return path.
    if (result.error === "locked") redirect(`/login?error=wait${next ? `&next=${encodeURIComponent(next)}` : ""}`);
    if (result.error === "unavailable") redirect(`/login?error=unavailable${next ? `&next=${encodeURIComponent(next)}` : ""}`);
    // The step is over (it ended with the person's sessions, or its time passed): start again from sign-in.
    if (!await peekChallenge(challengeId)) redirect(`/login?error=invalid${next ? `&next=${encodeURIComponent(next)}` : ""}`);
    const step = text(formData.get("step")) === "enroll" ? "enroll" : "2fa";
    redirect(`/login?step=${step}&error=invalid${next ? `&next=${encodeURIComponent(next)}` : ""}`);
  }
  const cookie = sessionCookie(result.token, result.remember);
  jar.set(cookie.name, cookie.value, cookie.options);
  jar.delete(cookieName(CHALLENGE_COOKIE));
  clearStoredEnvChoice(jar);
  jar.delete(cookieName(PORTAL_ROLE_COOKIE));
  await openJoinedCompany(jar, result.inviteOrgId, result.token);
  // Match direct acceptance, including the 3.0 consent card for the accepted portal.
  const home = result.inviteDestination;
  const portal = home && home !== "/auth/continue";
  const target = portal && next === `/consent/portal?next=${encodeURIComponent(home)}&v=3` ? next : home || next;
  if (result.backupCodes?.length) {
    await rememberBackup(result.backupCodes);
    const backup = `/login?step=backup${target ? `&next=${encodeURIComponent(target)}` : ""}`;
    redirect(portal ? backup : sessionEntryPath(backup));
  }
  redirect(portal ? target : sessionEntryPath(target || "/auth/continue"));
}

async function requestOrigin() {
  const h = await headers();
  const host = h.get("x-forwarded-host") || h.get("host") || "";
  const proto = h.get("x-forwarded-proto") || (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  return host ? `${proto}://${host}` : "";
}

export async function actionForgot(formData: FormData) {
  const email = text(formData.get("email"));
  const info = await meta();
  const asked = await requestPasswordReset(email, await requestOrigin(), info);
  const jar = await cookies();
  const cookie = resetFlashCookie(testMailWithheld(email, "password_reset"), "limited" in asked);
  jar.set(cookie.name, cookie.value, cookie.options);
  redirect(forgotSentLocation());
}

export async function actionReset(formData: FormData) {
  const token = text(formData.get("token"));
  const tokenHash = text(formData.get("token_hash")).trim();
  const type = text(formData.get("type")).trim();
  const result = await completePasswordReset({
    token,
    tokenHash,
    type,
    password: text(formData.get("password")),
    confirm: text(formData.get("confirm")),
  });
  if (!result.ok) {
    if (tokenHash) {
      if (result.error === "expired") redirect("/reset?expired=1");
      redirect(`/reset?token_hash=${encodeURIComponent(tokenHash)}&type=recovery&error=${result.error}`);
    }
    redirect(`/reset/${encodeURIComponent(token)}?error=${result.error}`);
  }
  const jar = await cookies();
  jar.delete(cookieName(SESSION_COOKIE));
  redirect(result.othersEnded ? "/login?reset=1" : "/login?reset=devices");
}

export async function actionEmailPrefs(formData: FormData) {
  await requireCurrentConsent();
  try {
    const session = await guardEffectiveSession(await getSession(), null);
    await saveMemberEmailPrefs(session, {
      leaseExpiry: formData.get("leaseExpiry") === "on",
      rentOverdue: formData.get("rentOverdue") === "on",
    });
    redirect("/m/account?saved=1");
  } catch (error) {
    bounce("/m/account", error);
  }
}

export async function actionOrgMail(formData: FormData) {
  await requireCurrentConsent();
  try {
    const session = await guardEffectiveSession(await getSession(), "settings.edit");
    // R5-NOTIFY (MGT-135-AC2): under brand_v3 this form no longer carries the tenant switches (they live on
    // 通知設定), so the save keeps their stored values instead of reading absent checkboxes as off.
    const moved = await brandV3EnabledForOrg(session.orgId);
    await saveOrgMailSettings(session, {
      tenantLease: moved ? null : formData.get("tenantLease") === "on",
      tenantOverdue: moved ? null : formData.get("tenantOverdue") === "on",
      contactEmail: text(formData.get("contactEmail")),
      contactPhone: text(formData.get("contactPhone")),
    });
    redirect("/m/settings?saved=1");
  } catch (error) {
    bounce("/m/settings", error);
  }
}

export async function actionAccept(formData: FormData) {
  const token = text(formData.get("token"));
  const { view: invite, page: company } = await describeInviteForPage(token, await meta());
  if (invite.kind === "team_member") {
    return { ok: false as const, error: "errors.teamInviteUnavailable" };
  }
  const alias = text(formData.get("lineReturn"));
  const page = `/accept/${phoneAlias.test(alias) ? alias : encodeURIComponent(token)}`;
  // PLT-81: this form has no step for the code. The page is loaded anew and shows the company's own form.
  if (company?.brandV3) redirect(`${page}?mode=create&error=${TERMS_CHANGED}`);
  const current = await guardEffectiveSession(await readSession(), null);
  const result = await acceptInvite(
    token,
    text(formData.get("name")),
    text(formData.get("password")),
    text(formData.get("confirm")),
    await meta(),
    text(formData.get("email")),
    current?.email ?? "",
    formData.get("consent") === "on",
  );
  if (!result.ok) {
    if (result.kind === "team_member") {
      return { ok: false as const, error: "errors.teamInviteUnavailable" };
    }
    if ("step" in result) redirect(startSignInStep(await cookies(), result, result.destination));
    const portal = result.kind === "owner" || result.kind === "tenant" || result.kind === "unknown";
    const fieldError =
      result.error === "weak" ||
      result.error === "email" ||
      result.error === "auth" ||
      result.error === "timeout" ||
      result.error === "bound" ||
      result.error === "failed" ||
      result.error === "account";
    if (portal && !fieldError) redirect(page);
    redirect(`${page}?error=${result.error}`);
  }
  const jar = await cookies();
  const cookie = sessionCookie(result.token, true);
  jar.set(cookie.name, cookie.value, cookie.options);
  clearStoredEnvChoice(jar);
  jar.delete(cookieName(PORTAL_ROLE_COOKIE));
  await openJoinedCompany(jar, "orgId" in result ? result.orgId : undefined, result.token);
  if ("destination" in result && result.destination) redirect(result.destination);
  redirect(sessionEntryPath("/auth/continue"));
}

function teamLinkFailure(error: unknown) {
  return {
    ok: false as const,
    error: error instanceof FlowError ? error.key : "errors.generic",
  };
}

/**
 * B-005 S1 — R17-ACCEPT-EMAIL (PLT-56-AC6): the 3.0 in-place Email join (「建立帳號並加入」) and sign-in join
 * (「登入並加入」). The decision logic is acceptInviteV3Core (invite-accept-v3.ts): create mode needs consent and
 * matching passwords; the invitation's organization must have brand_v3 ON (fail closed). A new account comes with a code
 * from the mail (PLT-81, join-by-code.ts); 「登入並加入」 takes the same acceptInvite path as actionAccept, sign-in only.
 * A new session goes through /consent/portal with the 3.0 marker, so a missing consent shows today's form in the
 * 3.0 card (PLT-56-AC7); the gate redirects straight on when consent is current.
 */
export async function actionAcceptInviteV3(formData: FormData) {
  // Before the invitation is read: a refusal costs no attempt, and the link stays usable. Signing in accepts nothing.
  if (text(formData.get("mode")) !== "signin") {
    const alias = text(formData.get("lineReturn")), token = text(formData.get("token"));
    const page = `/accept/${phoneAlias.test(alias) ? alias : encodeURIComponent(token)}`;
    const anew = () => redirect(`${page}?mode=create&error=${TERMS_CHANGED}`);
    const refused = await refuseOtherTerms(formData, anew);
    if (refused) return refused;
    // PLT-81: a form of an earlier release doesn't know the code.
    const step = text(formData.get("step"));
    if (step !== "send" && step !== "resend" && step !== "join") return anew();
    const jar = await cookies(), slot = joinCodeSlot(token), cookie = joinCodeCookie(slot);
    const outcome = await joinByCode({ step, token, email: text(formData.get("email")), password: text(formData.get("password")), confirm: text(formData.get("confirm")),
      consent: formData.get("consent") === "on", shown: text(formData.get(SHOWN_TERMS_FIELD)), code: text(formData.get("code")) }, await joinContext(openJoinCode(slot, jar.get(cookie)?.value, token)));
    if ("closed" in outcome) redirect(page);
    if (!("accepted" in outcome)) {
      if (outcome.hold !== undefined) holdJoinCode(jar, slot, outcome.hold);
      keepPhoneReturn(jar, formData);
      return outcome.answer;
    }
    holdJoinCode(jar, slot, null);
    const { accepted } = outcome;
    const destination = "destination" in accepted && accepted.destination ? accepted.destination : sessionEntryPath("/auth/continue");
    // Nothing asks a new account for a second step today. If that changes, it comes first, as everywhere.
    if ("step" in accepted) redirect(startSignInStep(jar, accepted, `/consent/portal?next=${encodeURIComponent(destination)}&v=3`));
    return openJoinedPortal(jar, accepted.token, "orgId" in accepted ? accepted.orgId : undefined, destination);
  }
  const outcome = await acceptInviteV3Core(formData, {
    describe: describeInviteForPage,
    accept: acceptInvite,
    meta,
    currentEmail: async () => (await guardEffectiveSession(await readSession(), null))?.email ?? "",
  });
  if (outcome.kind === "team") return { ok: false as const, error: "errors.teamInviteUnavailable" };
  if (outcome.kind === "challenge") {
    redirect(startSignInStep(await cookies(), outcome, `/consent/portal?next=${encodeURIComponent(outcome.destination)}&v=3`));
  }
  if (outcome.kind === "redirect") {
    keepPhoneReturn(await cookies(), formData);
    redirect(outcome.to);
  }
  const jar = await cookies();
  holdJoinCode(jar, joinCodeSlot(text(formData.get("token")).trim()), null);
  return openJoinedPortal(jar, outcome.token, outcome.orgId, outcome.destination || sessionEntryPath("/auth/continue"));
}

type Jar = Awaited<ReturnType<typeof cookies>>;

/** The private address of somebody who came back from LINE stays good while they fill in the form. */
function keepPhoneReturn(jar: Jar, formData: FormData) {
  const slot = phoneAlias.exec(text(formData.get("lineReturn")).trim())?.[1];
  if (!slot) return;
  const name = phoneCookieNames(slot).recovery;
  const opened = openPhoneReturn(slot, jar.get(name)?.value);
  if (opened && opened.token === text(formData.get("token")).trim()) {
    jar.set(name, sealPhoneReturn(slot, opened.token, opened.created, opened.trip), { secure: true, httpOnly: true, sameSite: "lax", path: "/", maxAge: phoneReturnSeconds });
  }
}

/** The session of somebody who has joined by Email, and 「已加入{company}」 on their first page (PLT-81-AC4). */
async function openJoinedPortal(jar: Jar, token: string, orgId: string | undefined, next: string): Promise<never> {
  const cookie = sessionCookie(token, true);
  jar.set(cookie.name, cookie.value, cookie.options);
  clearStoredEnvChoice(jar);
  jar.delete(cookieName(PORTAL_ROLE_COOKIE));
  await openJoinedCompany(jar, orgId, token);
  if (orgId) jar.set(cookieName(LINE_JOINED_COOKIE), orgId, orgCookieOptions({ httpOnly: false, maxAge: 900 }));
  redirect(`/consent/portal?next=${encodeURIComponent(next)}&v=3`);
}

async function joinContext(held: HeldJoinCode | null): Promise<JoinContext> {
  const current = await guardEffectiveSession(await readSession(), null);
  return { meta: await meta(), sessionEmail: current?.email ?? "", locale: (await requestPrefs()).locale, held };
}

/** What this browser keeps while somebody reads the mail. Only for this host, and never readable by the page. */
function holdJoinCode(jar: Jar, slot: string, held: HeldJoinCode | null) {
  const name = joinCodeCookie(slot);
  if (held) jar.set(name, sealJoinCode(slot, held), orgCookieOptions({ maxAge: JOIN_CODE_SECONDS }));
  else if (jar.get(name)) jar.set(name, "", orgCookieOptions({ maxAge: 0 }));
}

export async function actionDescribeTeamJoin(token: string) {
  try {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
      return { ok: false as const, error: "errors.teamInviteUnavailable" };
    }
    const invite = await describeInvite(token, await meta());
    if (invite.kind !== "team_member" || invite.state !== "ready") {
      return { ok: false as const, error: "errors.teamInviteUnavailable" };
    }
    const current = await guardEffectiveSession(await readSession(), null);
    if (current && normalizeEmail(current.email) !== normalizeEmail(invite.email)) {
      return { ok: false as const, error: "account" };
    }
    return {
      ok: true as const,
      email: invite.email,
      name: await teamInviteName(token),
      role: invite.role,
      firm: invite.firm,
      inviter: invite.inviter,
      // PLT-76-AC13: signed in as a tenant or an owner. Said at once; the join decides again.
      portal: !!current && await losesPortal(current),
    };
  } catch {
    return { ok: false as const, error: "errors.teamInviteUnavailable" };
  }
}

/** PLT-81-AC9: /join keeps the token out of its address, so a page that is loaded again asks for the code it had. */
export async function actionResumeTeamJoin() {
  const held = openJoinCode(STAFF_SLOT, (await cookies()).get(joinCodeCookie(STAFF_SLOT))?.value);
  if (!held) return null;
  const description = await actionDescribeTeamJoin(held.token);
  if (!description.ok) return null;
  const { meta, sessionEmail } = await joinContext(held);
  const answer = await heldJoinAnswer(held, description.email, sessionEmail, meta);
  return answer && { token: held.token, name: held.name ?? "", description, answer };
}

/** `send`, `resend` and `join` as for tenants and owners. `signin`: the code was right and the account has a password already. */
export async function actionAcceptTeamJoin(input: {
  token: string;
  step?: string;
  code?: string;
  name: string;
  password: string;
  confirm: string;
  consent: boolean;
  /** Checksums of the texts the form showed. */
  shown: string;
}) {
  if (typeof input?.token !== "string") {
    return { ok: false as const, error: "errors.teamInviteUnavailable" };
  }
  const { step } = input;
  // A page of an earlier release doesn't know the code.
  if (step !== "send" && step !== "resend" && step !== "join" && step !== "signin") return { ok: false as const, error: "errors.consentRequired" };
  const description = await actionDescribeTeamJoin(input.token);
  if (!description.ok) return description;
  if (step === "send" && input.consent === true) {
    const refused = await compareShownTerms(input.shown);
    if (refused) return refused === "unknown" ? { ok: false as const, error: "errors.consentRequired" } : refused;
  }
  const string = (value: unknown) => typeof value === "string" ? value : "";
  const jar = await cookies(), held = openJoinCode(STAFF_SLOT, jar.get(joinCodeCookie(STAFF_SLOT))?.value, input.token);
  const context = await joinContext(held);
  let result: Extract<Awaited<ReturnType<typeof joinByCode>>, { accepted: unknown }>["accepted"];
  try {
    if (step === "signin") {
      // The boxes were ticked with the code step, for the texts of then.
      const refused = held ? await compareShownTerms(held.shown) : "unknown";
      if (!held || refused === "unknown") return { step: "form", error: "expired" } satisfies JoinAnswer;
      if (refused) return refused;
      const signedIn = await acceptInvite(input.token, held.name ?? "", string(input.password), string(input.password), context.meta, "", context.sessionEmail, true, true);
      if (!signedIn.ok && !("step" in signedIn)) {
        const known: Record<string, string> = { account: "account", "errors.seatLimit": "errors.seatLimit", failed: "errors.generic", consent: "errors.consentRequired",
          // Somebody is joining with this link right now: it may still be good.
          timeout: "errors.portalTimeout" };
        if (signedIn.error === "portal_account") return { step: signedIn.error, email: held.email } satisfies JoinAnswer;
        const wrong = ["auth", "code", "weak"].includes(signedIn.error);
        return { ok: false as const, error: wrong ? "i_portal_password_wrong" : known[signedIn.error] ?? "errors.teamInviteUnavailable" };
      }
      result = signedIn;
    } else {
      const outcome = await joinByCode({ step, token: input.token, name: string(input.name), password: string(input.password), confirm: string(input.confirm),
        consent: input.consent === true, shown: string(input.shown), code: string(input.code) }, context);
      if ("closed" in outcome) return { ok: false as const, error: "errors.teamInviteUnavailable" };
      if (!("accepted" in outcome)) {
        if (outcome.hold !== undefined) holdJoinCode(jar, STAFF_SLOT, outcome.hold);
        return outcome.answer;
      }
      result = outcome.accepted;
    }
  } catch {
    return { ok: false as const, error: "errors.generic" };
  }
  holdJoinCode(jar, STAFF_SLOT, null);
  if ("step" in result) redirect(startSignInStep(jar, result));
  const cookie = sessionCookie(result.token, true);
  jar.set(cookie.name, cookie.value, cookie.options);
  clearStoredEnvChoice(jar);
  jar.delete(cookieName(PORTAL_ROLE_COOKIE));
  redirect(sessionEntryPath("/auth/continue"));
}

export async function actionIssueTeamInviteLink(input: { invitationId: string }) {
  await requireCurrentConsent();
  try {
    const session = await guardEffectiveSession(await readSession(), "team.manage");
    if (!session || session.kind !== "staff" || session.role !== "admin") {
      return { ok: false as const, error: "errors.forbidden" };
    }
    if (session.environment !== "live" || !teamInvitesAllowedForOrg(session.orgId)) {
      return { ok: false as const, error: "errors.teamInvitesSoon" };
    }
    const issued = await resendInvite(session, typeof input?.invitationId === "string" ? input.invitationId : "");
    return {
      ok: true as const,
      url: `${portalInviteOrigin(await requestOrigin())}/join#t=${issued.token}`,
      expiresAt: issued.expiresAt,
      email: issued.email,
    };
  } catch (error) {
    return teamLinkFailure(error);
  }
}

export async function actionCreateTeamInviteLink(formData: FormData) {
  await requireCurrentConsent();
  try {
    const session = await guardEffectiveSession(await readSession(), "team.manage");
    if (!session || session.kind !== "staff" || session.role !== "admin") {
      return { ok: false as const, error: "errors.forbidden" };
    }
    if (session.environment !== "live" || !teamInvitesAllowedForOrg(session.orgId)) {
      return { ok: false as const, error: "errors.teamInvitesSoon" };
    }
    const issued = await inviteMember(session, {
      email: text(formData.get("email")),
      name: text(formData.get("name")),
      role: text(formData.get("role")),
    });
    return {
      ok: true as const,
      url: `${portalInviteOrigin(await requestOrigin())}/join#t=${issued.token}`,
      expiresAt: issued.expiresAt,
      email: issued.email,
    };
  } catch (error) {
    const open = error instanceof FlowError && error.key === "errors.teamInviteOpen" ? String(error.vars?.invitationId ?? "") : "";
    return { ...teamLinkFailure(error), ...(open ? { openInvitationId: open } : {}) };
  }
}

export async function actionIssuePortalInvite(input: {
  kind: string;
  contactId: string;
  pageId: string;
  leaseId?: string;
  /** The owner's signer row sits on this lease's page (MGT-158-AC19). */
  hostLeaseId?: string;
  /** The tenant's invitation sits on the page of a reopened repair that waits for their answer (MGT-205-AC8). */
  hostTicketId?: string;
  targetId?: string;
  qrInviteId?: string;
  rotate?: boolean;
  // Only the legacy copy notice still displays the recipient address.
  legacyCopyNotice?: true;
}) {
  await requireCurrentConsent();
  try {
    const session = await guardEffectiveSession(await getSession(), "leases.edit");
    const kind = input.kind === "owner" || input.kind === "tenant" ? input.kind : "";
    if (!kind || !input.contactId || !input.pageId) return { ok: false as const, error: "errors.required" };
    const path = (await headers()).get("x-pathname") || "";
    const tenantPage = kind === "tenant" && tenantInvitePageMatches(path,input.contactId) && sameId(input.pageId,input.contactId);
    if (tenantPage) {
      if (session.locale !== "zh-TW") return {ok:false as const,error:"errors.portalMismatch"};
      const { brandTenantOne, tenantOverview } = await import("./b3-tenant-one");
      // Read the same admitted R42 page projection; do not trust a posted lease or room.
      const overview = await tenantOverview(session,input.contactId,{page174:true});
      let scope = overview.state==="ready" ? overview.invite : undefined;
      // The plain 3.0 page only offers a fresh invitation after a correction.
      if (overview.state==="off" && !input.rotate && input.qrInviteId===undefined) {
        const plain = await brandTenantOne(session,input.contactId);
        if (plain.state==="ready" && plain.canViewContact) {
          const { directoryContactEditView } = await import("./tenant-directory-edit");
          const { correctedTenantInvite } = await import("../components/v3/m/tenants/overview-data");
          const view = await directoryContactEditView(session,input.contactId,"v3");
          scope = await correctedTenantInvite(session,plain,view);
        }
      }
      if (!scope || scope.data.state === "elsewhere" || scope.data.state === "joined" ||
          !sameId(scope.leaseId ?? "",input.leaseId ?? "") ||
          !sameId(scope.targetId ?? "",input.targetId ?? "")) {
        return {ok:false as const,error:"errors.portalMismatch"};
      }
    }
    const page = portalPageTarget(path);
    const signingHost = kind === "owner" && page?.kind === "tenant" && sameId(page.pageId, input.hostLeaseId ?? "") ? page.pageId : undefined;
    let ticketHost = false;
    if (kind === "tenant" && input.hostTicketId && ticketInvitePageMatches(path, input.hostTicketId)) {
      const { loadStaffVisitAgain } = await import("./b095-vendor-visit");
      const again = await loadStaffVisitAgain(session, input.hostTicketId);
      ticketHost = again !== null && sameId(again.leaseId, input.leaseId ?? "") && again.tenants.some(t => sameId(t.contactId, input.contactId));
    }
    if (!tenantPage && !signingHost && !ticketHost && (!page || page.kind !== kind || !sameId(page.pageId, input.pageId))) {
      return { ok: false as const, error: "errors.portalMismatch" };
    }
    if (kind === "owner" && !sameId(input.pageId, input.contactId)) {
      return { ok: false as const, error: "errors.portalMismatch" };
    }
    if (kind === "tenant" && !tenantPage && !sameId(input.pageId, input.leaseId || "")) {
      return { ok: false as const, error: "errors.portalMismatch" };
    }
    const issued = await issuePortalInvite(
      session,
      {
        kind,
        contactId: input.contactId,
        pageId: tenantPage ? (input.leaseId || input.targetId || "") : input.pageId,
        leaseId: input.leaseId || undefined,
        ...(tenantPage ? {tenantPage:true, targetId:input.leaseId ? undefined : input.targetId} : {}),
        ...(signingHost ? { signingLeaseId: signingHost } : {}),
        rotate: input.rotate === true,
        ...(input.qrInviteId !== undefined ? { qrInviteId: input.qrInviteId } : {}),
      },
      await requestOrigin(),
    );
    if (issued.activated) return { ok: true as const, activated: true as const, contactId: issued.contactId };
    return {
      ok: true as const,
      activated: false as const,
      url: issued.url,
      contactId: issued.contactId,
      name: issued.name,
      ...(input.legacyCopyNotice === true ? { email: issued.email } : {}),
    };
  } catch (error) {
    if (isRedirect(error)) throw error;
    if (error instanceof FlowError) return { ok: false as const, error: error.key };
    if (isDbTimeout(error)) return { ok: false as const, error: "errors.portalTimeout" };
    return { ok: false as const, error: "errors.generic" };
  }
}

export async function actionInvite(formData: FormData) {
  await requireCurrentConsent();
  const back = "/m/team";
  try {
    const session = await guardEffectiveSession(await getSession(), "team.manage");
    assertTeamInvitesAllowed(session.orgId);
    const invited = await inviteMember(session, {
      email: text(formData.get("email")),
      name: text(formData.get("name")),
      role: text(formData.get("role")),
    });
    const link = demoModeEnabled() ? invited.token : "";
    redirect(link ? `${back}?invited=1&token=${encodeURIComponent(link)}` : `${back}?invited=1`);
  } catch (error) {
    bounce(back, error);
  }
}

export async function actionResendInvite(formData: FormData) {
  await requireCurrentConsent();
  const back = "/m/team";
  try {
    const session = await guardEffectiveSession(await getSession(), "team.manage");
    assertTeamInvitesAllowed(session.orgId);
    const invited = await resendInvite(session, text(formData.get("invitationId")));
    redirect(demoModeEnabled() ? `${back}?invited=1&token=${encodeURIComponent(invited.token)}` : `${back}?invited=1`);
  } catch (error) {
    bounce(back, error);
  }
}

export async function actionRevokeInvite(formData: FormData) {
  await requireCurrentConsent();
  try {
    const session = await guardEffectiveSession(await getSession(), "team.manage");
    await revokeInvite(session, text(formData.get("invitationId")));
    redirect("/m/team");
  } catch (error) {
    bounce("/m/team", error);
  }
}

export async function actionMemberRole(formData: FormData) {
  await requireCurrentConsent();
  try {
    const session = await guardEffectiveSession(await getSession(), "team.manage");
    await setMemberRole(session, text(formData.get("memberId")), text(formData.get("role")) as OrgRole);
    redirect("/m/team");
  } catch (error) {
    bounce("/m/team", error);
  }
}

export async function actionMemberActive(formData: FormData) {
  await requireCurrentConsent();
  try {
    const session = await guardEffectiveSession(await getSession(), "team.manage");
    const active = text(formData.get("active")) === "1";
    await setMemberActive(session, text(formData.get("memberId")), active, text(formData.get("confirm")) === "yes", text(formData.get("handoverTarget")));
    redirect("/m/team");
  } catch (error) {
    bounce("/m/team", error);
  }
}

export async function actionChangePassword(formData: FormData) {
  await requireCurrentConsent();
  try {
    const session = await getSession();
    const { othersEnded } = await changePassword(session, text(formData.get("current")), text(formData.get("password")), text(formData.get("confirm")));
    redirect(othersEnded ? "/m/account?saved=1" : "/m/account?saved=devices");
  } catch (error) {
    bounce("/m/account", error);
  }
}

export async function actionBeginMfa() {
  await requireCurrentConsent();
  try {
    const session = await getSession();
    const started = await beginMfa(session);
    const jar = await cookies();
    const cookie = challengeCookie(started.challengeId);
    jar.set(cookie.name, cookie.value, cookie.options);
    redirect("/m/account?enroll=1");
  } catch (error) {
    bounce("/m/account", error);
  }
}

export async function actionConfirmMfa(formData: FormData) {
  await requireCurrentConsent();
  try {
    const session = await getSession();
    const jar = await cookies();
    const codes = await confirmMfa(session, jar.get(cookieName(CHALLENGE_COOKIE))?.value ?? "", text(formData.get("code")));
    jar.delete(cookieName(CHALLENGE_COOKIE));
    await rememberBackup(codes);
    redirect("/m/account?backup=1");
  } catch (error) {
    bounce("/m/account?enroll=1", error);
  }
}

export async function actionDisableMfa() {
  await requireCurrentConsent();
  try {
    const session = await getSession();
    await disableMfa(session);
    redirect("/m/account?saved=1");
  } catch (error) {
    bounce("/m/account", error);
  }
}

export async function actionRequireMfa(formData: FormData) {
  await requireCurrentConsent();
  try {
    const session = await guardEffectiveSession(await getSession(), "settings.edit");
    await setRequireMfa(session, formData.get("require") === "on");
    redirect("/m/account?saved=1");
  } catch (error) {
    bounce("/m/account", error);
  }
}

export async function actionOwnerPrivacy(formData: FormData) {
  await requireCurrentConsent();
  try {
    const session = await guardEffectiveSession(await getSession(), "settings.edit");
    await setOwnerPrivacy(session, {
      showName: formData.get("showName") === "on",
      showPhone: formData.get("showPhone") === "on",
    });
    redirect("/m/roles?saved=1");
  } catch (error) {
    bounce("/m/roles", error);
  }
}

export async function actionRevokeSession(formData: FormData, clientHandlesLogout = false) {
  const session = await getSession();
  const id = text(formData.get("sessionId"));
  await revokeSession(session.userId, id);
  if (id === session.sessionId) {
    const jar = await cookies();
    clearAuthCookies(jar);
    if (clientHandlesLogout === true) return;
    redirect("/login");
  }
  redirect("/m/account");
}

export async function actionRevokeOthers() {
  const session = await getSession();
  await revokeOtherSessions(session.userId, session.sessionId);
  redirect("/m/account?saved=1");
}

export async function actionClearBackup() {
  const jar = await cookies();
  jar.delete(cookieName(BACKUP_COOKIE));
}

export async function actionSignOut() {
  const jar = await cookies();
  const token = jar.get(cookieName(SESSION_COOKIE))?.value;
  clearAuthCookies(jar);
  await endSession(token);
  redirect("/login");
}

function expenseFields(formData: FormData) {
  return {
    propertyId: text(formData.get("propertyId")),
    unitId: text(formData.get("unitId")),
    category: text(formData.get("category")),
    amountText: text(formData.get("amount")),
    incurredOn: text(formData.get("incurredOn")),
    vendorName: text(formData.get("vendorName")),
    vendorId: text(formData.get("vendorId")),
    ...(formData.has("vendorFor") && { vendorFor: text(formData.get("vendorFor")) }),
    description: text(formData.get("note")),
  };
}

export async function actionAddExpense(formData: FormData) {
  await requireCurrentConsent();
  try {
    const session = await guardEffectiveSession(await getSession(), "exp.add");
    await addExpense(session, {
      propertyId: text(formData.get("propertyId")),
      description: text(formData.get("description")),
      amountText: text(formData.get("amount")),
      receiptName: text(formData.get("receipt")),
      requestId: text(formData.get("requestId")),
    });
    redirect("/m/statements?saved=1");
  } catch (error) {
    bounce("/m/statements", error);
  }
}

/** Saved: the expense opens. Refused: the form gets the reason and keeps what was typed. errors.generic doesn't say whether it was saved; the form then sends the same requestId with `again`, which gives that expense as it is by now, or saves it once. */
export async function actionCreateExpense(formData: FormData): Promise<{ error: string }> {
  await requireCurrentConsent();
  try {
    const session = await guardEffectiveSession(await getSession(), "exp.add");
    const again = formData.get("again") === "1", created = await createExpense(session, { ...expenseFields(formData), requestId: text(formData.get("requestId")), again });
    // Changed or voided since: the page shows it as it is, without saying that this was saved. After a retry it looks for 更正 too.
    redirect(`/m/expenses/${created.expenseId}${created.changed ? "" : again ? "?saved=1&again=1" : "?saved=1"}`);
  } catch (error) {
    if (isRedirect(error)) throw error;
    askWhichVendor("/m/expenses/new", error);
    return { error: error instanceof FlowError ? error.key : "errors.generic" };
  }
}

export async function actionUpdateExpense(formData: FormData) {
  await requireCurrentConsent();
  const id = text(formData.get("expenseId"));
  try {
    const session = await guardEffectiveSession(await getSession(), "exp.add");
    await updateExpense(session, id, { ...expenseFields(formData), seen: text(formData.get("seen")),
      ...(formData.has("vendorShown") && { vendorShown: { id: text(formData.get("vendorShownId")), name: text(formData.get("vendorShown")) } }) });
    redirect(`/m/expenses/${id}?saved=1`);
  } catch (error) {
    if (id) askWhichVendor(`/m/expenses/${id}?edit=1`, error);
    bounce(id ? `/m/expenses/${id}` : "/m/expenses", error);
  }
}

export async function actionApproveExpense(formData: FormData) {
  await requireCurrentConsent();
  const id = text(formData.get("expenseId"));
  try {
    const session = await guardEffectiveSession(await getSession(), "exp.add");
    await approveExpense(session, id, { seenPayer: text(formData.get("seenPayer")), ownerPart: text(formData.get("ownerPart")) });
    redirect(`/m/expenses/${id}?approved=1`);
  } catch (error) {
    bounce(id ? `/m/expenses/${id}` : "/m/expenses", error);
  }
}

export async function actionVoidExpense(formData: FormData) {
  await requireCurrentConsent();
  const id = text(formData.get("expenseId"));
  try {
    const session = await guardEffectiveSession(await getSession(), "exp.add");
    const { ticketId } = await voidExpense(session, id, text(formData.get("reason")));
    // MGT-218-AC5: back to the repair, where the cost can be confirmed again.
    redirect(ticketId && can(session, "tickets.update") ? `/m/tickets/${ticketId}?voided=1` : `/m/expenses/${id}?voided=1`);
  } catch (error) {
    bounce(id ? `/m/expenses/${id}` : "/m/expenses", error);
  }
}

export async function actionReversePayment(formData: FormData) {
  await requireCurrentConsent();
  const returnTo = paymentReturnTo(formData.get("returnTo"));
  try {
    const session = await guardEffectiveSession(await getSession(), "pay.reverse");
    await reversePayment(session, text(formData.get("paymentId")), text(formData.get("reason")));
    redirect(returnTo);
  } catch (error) {
    bounce(returnTo, error);
  }
}

export async function actionCloseMonth(formData: FormData) {
  await requireCurrentConsent();
  try {
    const session = await guardEffectiveSession(await getSession(), "month.close");
    const month = text(formData.get("month"));
    const checked = await closeMonth(session, month, text(formData.get("note")), [...text(formData.get("unreadReports")).split(","), ...text(formData.get("missingReports")).split(",")]);
    redirect(checked ? `/m/close?month=${month}&saved=1` : "/m/close?saved=1");
  } catch (error) {
    // CoS 12/21: every bounce keeps a well-formed ?month= so the picker stays on the month the user chose.
    const month = text(formData.get("month"));
    bounce(/^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? `/m/close?month=${month}` : "/m/close", error);
  }
}
