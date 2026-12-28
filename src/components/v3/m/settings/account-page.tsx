import { cookieName } from "@/lib/cookie-names";
import { RevokeSessionForm } from "../../../revoke-session-form";
import React, { Suspense } from "react";
import { cookies } from "next/headers";
import { ErrorBanner, PageHeader } from "../../../ui";
import { PendingSubmit } from "../../../pending-submit";
import { BackupCodes } from "../../../backup-codes";
import { PasswordFields } from "../../../password-field";
import { makeT } from "../../../../i18n";
import { brandV3AcctCopy } from "../../../../i18n/lanes/brand-v3-r5-acct";
import { passwordOtherDevicesCopy } from "../../../../i18n/lanes/password-other-devices";
import { staffProfileCopy } from "../../../../i18n/staff-profile";
import { accountRead, type AccountRead } from "../../../../server/b073-account";
import {
  actionBeginMfa,
  actionChangePassword,
  actionConfirmMfa,
  actionDisableMfa,
  actionRevokeOthers,
  actionRevokeSession,
} from "../../../../server/auth-actions";
import { actionSaveStaffDisplayName } from "../../../../server/staff-profile-actions";
import { CHALLENGE_COOKIE } from "../../../../server/auth";
import { BACKUP_COOKIE, backupDisplay } from "../../../../server/backup";
import { hasPersonalReminders } from "../../../../server/perms";
import type { Session } from "../../../../server/types";
import { AccountAlert } from "./account-alert";
import { ACCOUNT_CSS_HREF, ACCOUNT_PAGE_HREF, AccountError, AccountLayout, AccountLoading } from "./account";

/** The query today's account actions send back (`/m/account?…`); read the same way as today. `line` = how connecting LINE went (4.0). */
export type AccountParams = { error?: string; saved?: string; enroll?: string; backup?: string; profile?: string; panel?: string; line?: string };
type V4 = typeof import("../../../v4/account");
const PROFILE_RESULTS = ["stale", "invalid", "unavailable"] as const;

/** A refused code of the set-up. Its sentence depends on what is left of the set-up, so the read comes first. */
const codeRefused = (params: AccountParams) => params.enroll === "1" && params.error === "errors.authInvalid";

// MGT-137: both looks read the same account and post to the same actions.
export async function AccountSection({ session, params, v4 }: { session: Session; params: AccountParams; v4?: V4 }) {
  const jar = await cookies();
  const read = await accountRead(session, params.enroll === "1"
    ? { challengeId: jar.get(cookieName(CHALLENGE_COOKIE))?.value ?? "", ...(codeRefused(params) ? { refused: true } : {}) } : {});
  const banner = !v4 && codeRefused(params) ? <AccountAlert>{read.state === "ready" && read.setUpOver
    ? <div className="alert bad" data-testid="error-banner" style={{ marginBottom: 12 }}>{brandV3AcctCopy(session.locale).setUpOver}</div>
    : <ErrorBanner t={makeT(session.locale)} error={params.error} />}</AccountAlert> : null;
  if (read.state !== "ready") return v4 ? <v4.AccountErrorV4 locale={session.locale} /> : <>{banner}<AccountError locale={session.locale} /></>;
  const backup = params.backup === "1" ? backupDisplay(jar.get(cookieName(BACKUP_COOKIE))?.value) : null;
  const content = AccountContent({ session, params, read, backup, v4, staffLine: v4 ? await staffLineV4(v4, session, params) : null });
  return banner ? <>{banner}{content}</> : content;
}

/** The LINE row and its panel: only in 4.0, and only for whoever may start owners' groups (PLT-60). */
async function staffLineV4(v4: V4, session: Session, params: AccountParams) {
  const line = await (await import("../../../../server/line/staff-connect")).staffLine(session);
  if (!line) return null;
  const { actionConnectStaffLine: connect, actionDisconnectStaffLine: disconnect } = await import("../../../../server/line/staff-connect-actions");
  return { notice: <v4.StaffLineNoticeV4 locale={session.locale} line={line} said={params.line} />, section: <v4.StaffLineSectionV4 locale={session.locale} line={line} />,
    panel: <v4.StaffLinePanelV4 locale={session.locale} line={line} panel={params.panel} said={params.line} connect={connect} disconnect={disconnect} /> };
}

export function AccountContent({ session, params, read, backup, v4, staffLine }: {
  session: Session; params: AccountParams; read: Extract<AccountRead, { state: "ready" }>;
  backup: ReturnType<typeof backupDisplay> | null; v4?: V4; staffLine?: Awaited<ReturnType<typeof staffLineV4>>;
}) {
  const t = makeT(session.locale);
  const profileCopy = staffProfileCopy(session.locale);
  const profileMessage = params.profile && (PROFILE_RESULTS as readonly string[]).includes(params.profile) ? profileCopy[params.profile as typeof PROFILE_RESULTS[number]] : null;
  const challenge = read.challenge;
  const staff = session.kind === "staff";
  const words = v4?.brandV4LoginCopy(session.locale);
  const copy = brandV3AcctCopy(session.locale);
  const named = read.profile.state === "ready";
  const passwordKey = params.error === "errors.mismatch" ? "confirm" : params.error === "errors.weakPassword" ? "password"
    : params.error === "errors.authInvalid" && params.enroll !== "1" ? "current" : null;
  const panel = !v4 ? null : params.backup === "1" ? "codes" : params.enroll === "1" || params.error === "errors.mfaRequired" ? "mfa"
    : profileMessage && named ? "name" : passwordKey ? "password"
    : params.panel === "password" || params.panel === "mfa" || params.panel === "devices" || (params.panel === "name" && named) ? params.panel : null;
  const inMfa = panel === "mfa" && (params.enroll === "1" || params.error === "errors.mfaRequired");
  // A wrong code isn't a wrong password: the sign-in page's own sentence for it.
  const error = v4 && words && inMfa && params.error === "errors.authInvalid" ? read.setUpOver ? copy.setUpOver : words.twoStep.wrong
    // Nobody types an Email here, so a wrong current password isn't the sign-in page's sentence either.
    : v4?.errorText(t, passwordKey === "current" ? "i_portal_password_wrong" : params.error) ?? "";
  const alert = error ? <p className="b4-err" role="alert" data-testid="error-banner">{error}</p> : null;
  const pending = t("i_portal_working");
  const signOutOthers = t("i_sign_out_others");
  // 4.0 says what the name is for beside the field, in the sheet where it is changed.
  const sandbox = staff && session.environment === "sandbox";
  const basicsNote = (v4 ? sandbox || (profileMessage && !named) : staff || profileMessage) ? <div className={v4 ? "b4-m" : "v3-acct-note"}>
    {staff && !v4 ? <p>{profileCopy.scope}</p> : null}
    {profileMessage && (!v4 || !named) ? v4 ? <p className="b4-err" role="alert">{profileMessage}</p> : <p role="status">{profileMessage}</p> : null}
    {sandbox ? <p>{profileCopy.sandbox} <a className={v4 ? "b4-lk" : undefined} href="/api/env?set=live&next=%2Fm%2Faccount">{profileCopy.live}</a></p> : null}
  </div> : null;
  const nameEdit = read.profile.state === "ready" ? <form action={actionSaveStaffDisplayName} className={v4 ? "b4-form" : undefined}>
    <label className={v4 ? "b4-f" : "f"} htmlFor="staff-display-name">{profileCopy.label}</label>
    {v4 ? <>
      <v4.AccountFieldV4 id="staff-display-name" className="b4-inp" name="name" defaultValue={read.profile.name} maxLength={100} required aria-invalid={params.profile === "invalid" || undefined} />
      <p className="b4-help">{profileCopy.scope}</p>
      {profileMessage ? <p className="b4-err" role="alert">{profileMessage}</p> : null}
    </> : <input id="staff-display-name" className="inp" name="name" defaultValue={read.profile.name} maxLength={100} required />}
    <input type="hidden" name="version" value={read.profile.version} />
    <PendingSubmit className={v4 ? "b4-btn pri wide" : "btn sm"} idle={profileCopy.save} pending={profileCopy.working} />
  </form> : null;
  // A new form after a saved password, so its fields are empty.
  const password = <form key={params.saved} action={actionChangePassword} className={v4 ? "b4-form" : undefined}>
    {v4 && words ? <>
      <label className="b4-f">{t("i_current_password")}
        <v4.AccountFieldV4 className="b4-inp" name="current" type="password" autoComplete="current-password" aria-invalid={passwordKey === "current" || undefined} />
        {passwordKey === "current" ? alert : null}
      </label>
      <v4.PasswordFieldsV4 label={words.newPassword} help={words.passwordHelp} error={passwordKey === "password" ? error : ""}
        invalidConfirm={passwordKey === "confirm"} accountErrors />
      <PendingSubmit className="b4-btn pri wide" idle={t("i_save_password")} pending={pending} />
    </> : <>
      <div className="fg">
        <label className="f">{t("i_current_password")}</label>
        <input className="inp" name="current" type="password" autoComplete="current-password" />
      </div>
      <PasswordFields />
      <button className="btn" type="submit">{t("i_save_password")}</button>
    </>}
  </form>;
  const qr = v4 && challenge?.secret ? v4.accountSetupQr(challenge.otpauth) : null;
  const locked = read.mfa.enabled && read.mfa.required;
  const begin = read.mfa.enabled ? t("i_mfa_reset") : t("i_mfa_setup");
  const mfa = <>
    {!v4 && backup?.clearCookie ? <BackupCodes codes={backup.codes} note={t("i_backup_once")} /> : null}
    {inMfa && !challenge?.secret ? alert : null}
    {challenge?.secret ? <form action={actionConfirmMfa} className={v4 ? "b4-form" : undefined}>
      {v4 && words ? <>
        {qr ? <p className="b4-two-wide">{words.twoStep.scanSay}</p> : <p className="b4-two-wide">{words.twoStep.setupSay}</p>}
        <p className="b4-two-phone">{words.twoStep.setupSay}</p>
        <v4.TwoStepKeyV4 secret={challenge.secret} qr={qr} words={words.twoStep} />
        <label className="b4-f">{t("i_mfa_code")}
          <v4.AccountFieldV4 className="b4-inp" name="code" data-testid="account-mfa-code" inputMode="numeric" aria-invalid={Boolean(error) || undefined} />
          {alert}
        </label>
        <PendingSubmit className="b4-btn pri wide" idle={t("i_continue")} pending={pending} />
      </> : <>
        <div className="alert info">
          <div>{challenge.otpauth}</div>
          <code>{challenge.secret}</code>
        </div>
        <div className="fg">
          <label className="f">{t("i_mfa_code")}</label>
          <input className="inp" name="code" data-testid="account-mfa-code" inputMode="numeric" />
        </div>
        <button className="btn" type="submit">{t("i_continue")}</button>
      </>}
    </form> : <>
      {v4 ? <p className="b4-m">{read.mfa.enabled ? copy.mfaOn : copy.mfaOff}</p> : null}
      {locked ? <p data-testid="mfa-locked">{t("i_mfa_locked")}</p> : <div className={v4 ? "b4-row" : "row"}>
        <form action={actionBeginMfa}>
          {v4 ? <PendingSubmit className="b4-btn pri" idle={begin} pending={pending} testId="mfa-start" />
            : <button className="btn" type="submit" data-testid="mfa-start">{begin}</button>}
        </form>
        {read.mfa.enabled ? <form action={actionDisableMfa}>
          {v4 ? <PendingSubmit className="b4-btn" idle={t("i_mfa_off_btn")} pending={pending} />
            : <button className="btn" type="submit">{t("i_mfa_off_btn")}</button>}
        </form> : null}
      </div>}
    </>}
  </>;
  const signOut = <form action={actionRevokeOthers} className={v4 ? "b4-account-revoke" : undefined}>
      {v4 ? <PendingSubmit className="b4-btn" idle={signOutOthers} pending={pending} testId="sign-out-others" />
        : <button className="btn sm" type="submit" data-testid="sign-out-others">{signOutOthers}</button>}
    </form>;
  const devices = <>
    {signOut}
    <ul className={v4 ? "b4-list" : "v3-acct-devices"}>
      {read.devices.map(device => <li key={device.id}>
        {v4 ? <div><b>{v4.accountDeviceLabel(device.userAgent, t("i_unknown_device"), session.locale)}</b><br />
          <span className="b4-m">{device.ip || t("i_unknown_place")}</span>
          {device.id === session.sessionId ? <><br /><span className="b4-st mute">{t("i_this_device")}</span></> : null}</div> : <>
          <div className="small">{device.userAgent || t("i_unknown_device")}</div>
          <div className="tiny muted">{device.ip || t("i_unknown_place")}</div>
          {device.id === session.sessionId ? <span className="chip">{t("i_this_device")}</span> : null}
        </>}
        <RevokeSessionForm action={actionRevokeSession} current={device.id === session.sessionId} guardDuplicate={Boolean(v4)}>
          <input type="hidden" name="sessionId" value={device.id} />
          {v4 ? <PendingSubmit className="b4-lk" idle={t("i_sign_out")} pending={pending} />
            : <button className="btn sm" type="submit">{t("i_sign_out")}</button>}
        </RevokeSessionForm>
      </li>)}
    </ul>
  </>;
  if (v4 && words) {
    const devicesWarning = params.saved === "devices";
    const warning = devicesWarning ? <p className="b4-st warn" role="status">{passwordOtherDevicesCopy(session.locale).account}</p> : null;
    return <v4.AccountLayoutV4 locale={session.locale} t={t} name={session.name} email={session.email}
      phone={read.phone} line={read.line} mfaOn={read.mfa.enabled} deviceCount={read.devices.length}
      nameEdit={nameEdit} basicsNote={basicsNote} password={password} mfa={mfa} devices={devices}
      staffLine={staffLine} panel={panel} mfaTitle={challenge?.secret ? words.twoStep.setup : copy.mfa}
      codesTitle={words.codes.title}
      codes={backup?.clearCookie ? <v4.BackupCodesV4 codes={backup.codes} words={{ ...words.codes, say: t("i_backup_once") }} gone={`${ACCOUNT_PAGE_HREF}?panel=mfa`} /> : null}
      notice={<>
        {(panel === "password" && passwordKey) || inMfa ? null : alert}
        {params.saved === "1" ? <p className="b4-st ok" role="status">{t("i_saved")}</p> : warning}
        {devicesWarning && panel !== "devices" ? signOut : null}
      </>} footer={hasPersonalReminders(session)} />;
  }
  return <AccountLayout locale={session.locale} t={t} name={session.name} email={session.email}
    phone={read.phone} line={read.line} mfaOn={read.mfa.enabled} deviceCount={read.devices.length}
    nameEdit={nameEdit} nameEditOpen={profileMessage !== null} basicsNote={basicsNote}
    password={password} mfa={mfa} mfaOpen={params.enroll === "1" || params.backup === "1"} devices={devices}
    footer={hasPersonalReminders(session)} />;
}

/** /m/account under brand_v3: its own stylesheet, the approved lead, today's result lines, then the cards. */
export function AccountV3Page({ session, params }: { session: Session; params: AccountParams }) {
  const t = makeT(session.locale);
  return <>
    <link rel="stylesheet" href={ACCOUNT_CSS_HREF} />
    <PageHeader title={brandV3AcctCopy(session.locale).lead} />
    <ErrorBanner t={t} error={codeRefused(params) ? undefined : params.error} />
    {params.saved === "1" ? <div className="alert ok">{t("i_saved")}</div>
      : params.saved === "devices" ? <div className="alert warn" role="status">{passwordOtherDevicesCopy(session.locale).account}</div> : null}
    <Suspense fallback={<AccountLoading locale={session.locale} />}><AccountSection session={session} params={params} /></Suspense>
  </>;
}

export async function AccountV4Page({ session, params }: { session: Session; params: AccountParams }) {
  const v4 = await import("../../../v4/account");
  return <Suspense fallback={<v4.AccountLoadingV4 locale={session.locale} />}><AccountSection session={session} params={params} v4={v4} /></Suspense>;
}
