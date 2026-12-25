import { maskInviteEmail } from "@/lib/invite-mask";
import { lineCardEnabled } from "@/server/line/card-gate";
import { handoffSecretReady } from "@/server/line/invite-handoff";
import { LineInviteEntry } from "@/components/line-invite-entry";
import { lineInviteEntry, signedInAsStaff, signedInElsewhere } from "@/server/line/tenant-entry";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { lineTenantCopy } from "@/i18n/line-tenant";
import { openPhoneReturn, phoneCookieNames, phoneReturnFallback } from "@/server/line/phone-return";
import { phoneOutsideLine } from "@/lib/line-phone";
import { shownTerms } from "@/server/shown-terms";
import { TERMS_CHANGED } from "@/lib/shown-terms";
import { makeT } from "@/i18n";
import { AcceptForm, AcceptSubmit } from "@/components/accept-form";
import { AuthBrand } from "@/components/brand";
import { brandV2Enabled } from "@/server/brand-v2";
import { actionAccept, actionAcceptInviteV3 } from "@/server/auth-actions";
import { describeInviteForPage } from "@/server/auth";
import { describeInviteIdentity, ownerInviteProperties } from "@/server/invite-identity";
import { describeInviteSigning } from "@/server/signing-invite";
import { signingDate3 } from "@/lib/esign-signer-v3";
import { InviteAcceptV3 } from "@/components/v3/invite/invite-accept";
import { InviteShellV3 } from "@/components/v3/invite/invite-shell";
import { InviteOtherAccountV3 } from "@/components/v3/invite/invite-states";
import { InviteClosedV4, InviteFrameV4, InviteLostV4, InviteOtherAccountV4 } from "@/components/v4/invite";
import { brandV4InviteCopy } from "@/i18n/lanes/brand-v4-invite";
import { brandV4PublicEnabled } from "@/server/brand-v4";
import { joinEmailCopy, staffStop } from "@/i18n/lanes/join-email-code";
import { inviteAcceptCopy } from "@/i18n/lanes/brand-v3-invite-accept";
import { inviteStateMessageKey } from "@/server/team-invites";
import { readSession, requestPrefs } from "@/server/session";
import { heldJoinOn } from "@/server/join-by-code";

export const dynamic = "force-dynamic";

export default async function AcceptPage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ error?: string; mode?: string; line?: string }>;
}) {
  const { token: address } = await params;
  const query = await searchParams;
  const prefs = await requestPrefs();
  if (`/accept/${address}` === phoneReturnFallback) {
    // Brand 4.0: this page and a dead link know no company, so they follow the site-wide switch.
    if (brandV4PublicEnabled()) return <InviteLostV4 locale={prefs.locale} />;
    const copy = lineTenantCopy(prefs.locale);
    return <InviteShellV3 brand={inviteAcceptCopy(prefs.locale).brand} context="" title={copy.unfinished}>
      <p className="inv-v3-lead">{copy.differentWindow}</p><p>{copy.reopen}</p>
    </InviteShellV3>;
  }
  const slot = /^line-([a-f0-9]{24})$/.exec(address)?.[1];
  const returned = slot ? openPhoneReturn(slot, (await cookies()).get(phoneCookieNames(slot).recovery)?.value) : null;
  const token = slot ? returned?.token : address;
  const lineAgain = !!slot && query.line === "again";
  if (token === undefined) redirect(lineAgain ? phoneReturnFallback : "/login?error=line-invite");
  // PLT-76-AC11: the one card shows once. Its own attempt comes back here only when LINE was cancelled or the Email form refused.
  if (returned?.trip === 2 && query.line !== "incomplete" && !query.mode && !query.error) redirect(phoneReturnFallback);
  const t = makeT(prefs.locale);
  const headerList = await headers();
  const inviteMeta = {
    ip: headerList.get("x-forwarded-for")?.split(",")[0]?.trim() || headerList.get("x-real-ip"),
  };
  const { view: invite, page: invitePage } = await describeInviteForPage(token, inviteMeta);
  if (lineAgain && (invite.state !== "ready" || (invite.kind !== "tenant" && invite.kind !== "owner"))) redirect(phoneReturnFallback);
  if (invite.kind === "team_member") {
    return (
      <div className="auth-wrap">
        <AuthBrand name={t("i_brand")} v2={brandV2Enabled()} />
        <div className="card pad">
          <h1>{t("i_team_join_title")}</h1>
          <div className="alert bad" data-testid="invite-state">{t("i_team_invite_unavailable")}</div>
        </div>
      </div>
    );
  }
  const session = await readSession();
  const otherAccount =
    invite.state === "ready" &&
    (invite.kind === "owner" || invite.kind === "tenant") &&
    invite.email !== "" &&
    (session?.email ?? "").trim() !== "" &&
    (session?.email ?? "").trim().toLowerCase() !== invite.email.trim().toLowerCase();
  const lineEntry = invite.state === "ready" && (invite.kind === "tenant" || invite.kind === "owner") && !otherAccount
    ? await lineInviteEntry(token) : null;
  const invitesOpen = false;
  const stateKey = inviteStateMessageKey(invite.kind, invite.state, invitesOpen);
  const stateMessage = stateKey ? t(stateKey) : "";
  const stop = () => invite.state === "ready" && (invite.kind === "owner" || invite.kind === "tenant") ? staffStop(prefs.locale, invite.kind, invite.collectEmail, invitePage?.firm ?? "") : "";
  const error =
    query.error === "weak"
      ? t("i_pw_weak")
      : query.error === "mismatch"
        ? t("i_pw_mismatch")
          : query.error === "auth"
          ? t("i_portal_password_wrong")
          : query.error === "timeout"
            ? t("i_portal_timeout")
            : query.error === "bound"
              ? t("i_portal_bound")
              : query.error === "failed" || query.error === "account"
                ? t("i_portal_accept_failed")
                : query.error === "email" || query.error === "emailTaken"
                  ? t("i_portal_email_unusable")
                  : query.error === "staff_account"
                    ? stop()
                  : query.error === "consent"
                    ? t("i_reconsent_error")
                  : "";
  // B-005 S1 (R14-ACCEPT, R17-ACCEPT-*, R10-JOIN-DEAD): only when this invitation's organization has brand_v3 ON.
  // #319: unavailable links have no company context and use the unchanged generic state page.
  if (invitePage?.brandV3 === true) {
    if (invite.state === "ready" && (invite.kind === "owner" || invite.kind === "tenant")) {
      const v3Copy = inviteAcceptCopy(prefs.locale);
      const company = invitePage.firm, v4 = invitePage.brandV4 === true;
      // PLT-59: an admitted LINE join always mints a handoff (the start path also sends handoff=true), which
      // needs ESIGN_EMAIL_SECRET. Without it, offer no LINE button at all: 「用 Email 加入」 is solid (PLT-56-AC5).
      const cardOn = !!lineEntry && await lineCardEnabled(lineEntry);
      const line = lineEntry && !(cardOn && !handoffSecretReady()) ? { orgId: lineEntry.orgId, persona: lineEntry.persona, ...(cardOn ? { handoff: true } : {}) } : null;
      const joinHere = !!line?.handoff && (returned?.trip === 1 ? lineAgain : returned?.trip === 2 && query.line === "incomplete")
        && phoneOutsideLine(headerList.get("user-agent") ?? "");
      // Back from LINE: also an invitation without an Email can tell that someone else is signed in.
      const backFromLine = joinHere || (!!line?.handoff && !!returned && query.line === "incomplete");
      const other = otherAccount || (backFromLine && session && await signedInElsewhere(token, session.userId));
      const staffHere = !other && !!session && await signedInAsStaff(session.userId);
      if (other || staffHere) {
        const OtherAccount = v4 ? InviteOtherAccountV4 : InviteOtherAccountV3, copy = staffHere ? joinEmailCopy(prefs.locale) : null;
        return <OtherAccount staff={copy ? { text: stop(), out: invite.collectEmail ? { button: copy.useOther, first: copy.signsOut } : null } : undefined} locale={prefs.locale} company={company} signOutAction={`/api/auth/sign-out?next=${encodeURIComponent(`/accept/${address}` + (returned?.trip && (lineAgain || query.line === "incomplete") ? `?line=${query.line}` : ""))}`} />;
      }
      const identity = await describeInviteIdentity(token, invite.kind, inviteMeta);
      const role = invite.kind === "tenant" ? v3Copy.tenant : v3Copy.owner;
      // OWN-37-AC4: only an invitation sent with a signing that is still open names the property and the deadline.
      const signing = v3Copy.signLead && identity ? await describeInviteSigning(token, invite.kind) : null;
      // PLT-74-AC1: with LINE this page is the card, which says what the owner has here.
      const owned = invite.kind === "owner" && line && identity ? await ownerInviteProperties(token) : identity?.places ?? [];
      const places = owned.length || !signing ? owned : [signing.property];
      const identityLine = identity ? [role, places.join(v3Copy.placeSep)].filter(Boolean).join(v4 ? brandV4InviteCopy(prefs.locale).roleSep : v3Copy.roleSep) : null;
      const mode = query.mode === "create" || query.mode === "signin" ? query.mode : query.error ? "create" : null;
      const title = v3Copy.title.replaceAll("{company}", company);
      // PLT-81-AC9: back from reading the mail. An error, LINE or signing in is about something else.
      const held = mode === "signin" || query.error || query.line ? null : await heldJoinOn(await cookies(), token, invite.email, session?.email ?? "", inviteMeta.ip);
      const card = (
          <InviteAcceptV3 shown={await shownTerms()} termsChanged={query.error === TERMS_CHANGED} {...(v4 && { look: "v4" as const, joinTitle: title })} locale={prefs.locale} token={token} action={actionAcceptInviteV3}
            lead={(signing ? v3Copy.signLead : v3Copy.lead).replaceAll("{company}", company)} identity={identityLine}
            signing={signing ? { label: v3Copy.signDeadline, deadline: signingDate3(signing.signBy, signing.timezone), next: v3Copy.signNext } : null}
            line={line} lineReturn={slot ? address : undefined} lineIncomplete={!!slot && query.line === "incomplete"} lineAgain={lineAgain} joinHere={joinHere}
            email={invite.email} collectEmail={invite.collectEmail} initialMode={mode} error={error} company={company} held={held} kind={invite.kind} />
      );
      if (v4) return <InviteFrameV4 locale={prefs.locale}>{card}</InviteFrameV4>;
      return (
        <InviteShellV3 brand={v3Copy.brand} context={v3Copy.context.replaceAll("{company}", company)} title={title}>
          {card}
        </InviteShellV3>
      );
    }
  }
  if (invite.state !== "ready" && brandV4PublicEnabled()) {
    return <InviteClosedV4 locale={prefs.locale} wait={invite.state === "locked" || invite.state === "timeout" ? stateMessage : null} />;
  }
  return (
    <div className="auth-wrap">
      <AuthBrand name={t("i_brand")} v2={brandV2Enabled()} />
      {invite.state === "ready" && (invite.kind === "owner" || invite.kind === "tenant") && otherAccount ? (
        <div className="card pad">
          <h1 data-testid="portal-invite-title">{t("i_portal_invite_title", { firm: invite.firm })}</h1>
          <div className="fg">
            <label className="f">{t("i_portal_login_email")}</label>
            <input className="inp" type="email" value={maskInviteEmail(invite.email)} readOnly data-testid="portal-email" autoComplete="off" />
          </div>
          <div className="alert info" data-testid="portal-other-account">
            {t("i_portal_signed_in_other", { current: session?.email ?? "", invite: maskInviteEmail(invite.email) })}
          </div>
          <form action={`/api/auth/sign-out?next=${encodeURIComponent(`/accept/${address}`)}`} method="post">
            <button className="btn pri block" type="submit" data-testid="portal-sign-out-continue">
              {t("i_portal_sign_out_continue")}
            </button>
          </form>
        </div>
      ) : (
      <AcceptForm action={actionAccept} requireConsent={needsTeamConsent(invite.state, invite.kind)}>
        {invite.state === "ready" && (invite.kind === "owner" || invite.kind === "tenant") ? (
          <h1 data-testid="portal-invite-title">{t("i_portal_invite_title", { firm: invite.firm })}</h1>
        ) : (
          <h1>{t("i_accept_title")}</h1>
        )}
        {invite.state !== "ready" ? (
          <div className="alert bad" data-testid="invite-state">
            {stateMessage}
          </div>
        ) : invite.kind === "owner" || invite.kind === "tenant" ? (
          <>
            {error ? <div className="alert bad">{error}</div> : null}
            <input type="hidden" name="token" value={token} />
            {slot ? <input type="hidden" name="lineReturn" value={address} /> : null}
            <div className="fg">
              <label className="f">{t("i_portal_login_email")}</label>
              {invite.collectEmail ? (
                <>
                  <input className="inp" name="email" type="email" defaultValue="" data-testid="portal-email" autoComplete="off" />
                  <p className="small muted">{t("i_portal_choose_email")}</p>
                </>
              ) : (
                <input className="inp" name="email" type="email" value={invite.email} readOnly data-testid="portal-email" autoComplete="off" />
              )}
            </div>
            <h2 data-testid="portal-password-title">{t("i_portal_set_password")}</h2>
            <div className="fg">
              <input className="inp" name="password" type="password" data-testid="new-password" autoComplete="current-password" />
            </div>
            <p className="small muted" data-testid="portal-password-help">{t("i_portal_password_help")}</p>
            <p className="small">
              <a href="/forgot" data-testid="portal-forgot">{t("i_portal_forgot")}</a>
            </p>
            <AcceptSubmit idle={t("i_continue")} pending={t("i_portal_working")} testId="portal-submit" />
          </>
        ) : null}
      </AcceptForm>
      )}
      {lineEntry ? <LineInviteEntry token={token} orgId={lineEntry.orgId} persona={lineEntry.persona} locale={prefs.locale} /> : null}
    </div>
  );
}

function needsTeamConsent(state: string, kind: string) {
  return state === "ready" && kind === "team_member";
}
