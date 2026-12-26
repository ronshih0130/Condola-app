import { cookieName } from "@/lib/cookie-names";
import { RevokeSessionForm } from "@/components/revoke-session-form";
import { requireCurrentConsent } from "@/server/consent-gate";
import { cookies } from "next/headers";
import { PendingSubmit } from "@/components/pending-submit";
import { passwordOtherDevicesCopy } from "@/i18n/lanes/password-other-devices";
import { staffProfileCopy } from "@/i18n/staff-profile";
import { staffProfileView } from "@/server/staff-profile";
import { actionSaveStaffDisplayName } from "@/server/staff-profile-actions";
import { makeT } from "@/i18n";
import { BackupCodes } from "@/components/backup-codes";
import { PasswordFields } from "@/components/password-field";
import { BACKUP_COOKIE, backupDisplay } from "@/server/backup";
import { ErrorBanner, PageHeader } from "@/components/ui";
import {
  actionBeginMfa,
  actionChangePassword,
  actionConfirmMfa,
  actionDisableMfa,
  actionEmailPrefs,
  actionRequireMfa,
  actionRevokeOthers,
  actionRevokeSession,
} from "@/server/auth-actions";
import { CHALLENGE_COOKIE, listSessions, mfaStatus, peekChallenge } from "@/server/auth";
import { memberEmailPrefs } from "@/server/mail-settings";
import { can } from "@/server/perms";
import { getSession } from "@/server/session";
import { pageBrandV4 } from "@/server/brand-v4";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { AccountV3Page, AccountV4Page } from "@/components/v3/m/settings/account-page";

export const dynamic = "force-dynamic";

export default async function AccountPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; saved?: string; enroll?: string; backup?: string; profile?: string; panel?: string }>;
}) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  const t = makeT(session.locale);
  const params = await searchParams;
  // R5-ACCT (MGT-137): under brand_v3 this is 設定 › 我的帳號 over the same account functions and actions. The
  // reminder switches (通知設定, MGT-135) and the company 2FA rule (團隊, MGT-133-AC7) are not on it. Flag OFF as before.
  if (await brandV3EnabledForOrg(session.orgId)) {
    if (await pageBrandV4(session.orgId)) return <AccountV4Page session={session} params={params} />;
    return <AccountV3Page session={session} params={params} />;
  }
  const showMailPrefs = session.kind === "staff" && (session.role === "admin" || session.role === "manager");
  const [sessions, factor, mailPrefs] = await Promise.all([
    listSessions(session.userId),
    mfaStatus(session.userId),
    showMailPrefs ? memberEmailPrefs(session.orgId, session.userId) : Promise.resolve(null),
  ]);
  const profile = session.kind === 'staff' && session.environment === 'live' ? await staffProfileView(session) : {state:'unavailable' as const};
  const profileCopy = staffProfileCopy(session.locale);
  const profileMessage = params.profile && ['stale','invalid','unavailable'].includes(params.profile) ? profileCopy[params.profile as 'stale'|'invalid'|'unavailable'] : null;
  const jar = await cookies();
  const challenge = params.enroll === "1" ? await peekChallenge(jar.get(cookieName(CHALLENGE_COOKIE))?.value ?? "", session.userId) : null;
  const backup = params.backup === "1" ? backupDisplay(jar.get(cookieName(BACKUP_COOKIE))?.value) : null;
  return (
    <>
      <PageHeader title={t("i_account")} />
      <ErrorBanner t={t} error={params.error} />
      {params.saved === "1" ? <div className="alert ok">{t("i_saved")}</div> : null}
      {params.saved === "devices" ? <div className="alert warn" role="status">{passwordOtherDevicesCopy(session.locale).account}</div> : null}
      <div className="grid2">
        <div className="card pad">
          <h3>{t("i_profile")}</h3>
          <p>
            <b>{session.name}</b>
          </p>
          <p className="small">{session.email}</p>
          {session.kind === 'staff' && <p className="small">{profileCopy.scope}</p>}
          {profileMessage && <p role="status">{profileMessage}</p>}
          {session.kind === 'staff' && session.environment === 'sandbox' ? <p>{profileCopy.sandbox} <a href="/api/env?set=live&next=%2Fm%2Faccount">{profileCopy.live}</a></p> : null}
          {profile.state === 'ready' && <form action={actionSaveStaffDisplayName}>
            <label className="f" htmlFor="staff-display-name">{profileCopy.label}</label>
            <input id="staff-display-name" className="inp" name="name" defaultValue={profile.name} maxLength={100} required />
            <input type="hidden" name="version" value={profile.version} />
            <PendingSubmit className="btn sm" idle={profileCopy.save} pending={profileCopy.working} />
          </form>}
        </div>
        <form key={params.saved} className="card pad" action={actionChangePassword}>
          <h3>{t("i_change_password")}</h3>
          <div className="fg">
            <label className="f">{t("i_current_password")}</label>
            <input className="inp" name="current" type="password" autoComplete="current-password" />
          </div>
          <PasswordFields />
          <button className="btn pri" type="submit">
            {t("i_save_password")}
          </button>
        </form>
        <div className="card pad">
          <h3>{t("i_mfa")}</h3>
          <p>{factor.enabled ? t("i_mfa_on") : t("i_mfa_off")}</p>
          {backup?.clearCookie ? <BackupCodes codes={backup.codes} note={t("i_backup_once")} /> : null}
          {challenge?.secret ? (
            <form action={actionConfirmMfa}>
              <div className="alert info">
                <div>{challenge.otpauth}</div>
                <code>{challenge.secret}</code>
              </div>
              <div className="fg">
                <label className="f">{t("i_mfa_code")}</label>
                <input className="inp" name="code" data-testid="account-mfa-code" inputMode="numeric" />
              </div>
              <button className="btn pri" type="submit">
                {t("i_continue")}
              </button>
            </form>
          ) : factor.enabled && factor.required ? (
            <p data-testid="mfa-locked">{t("i_mfa_locked")}</p>
          ) : (
            <div className="row">
              <form action={actionBeginMfa}>
                <button className="btn" type="submit" data-testid="mfa-start">
                  {factor.enabled ? t("i_mfa_reset") : t("i_mfa_setup")}
                </button>
              </form>
              {factor.enabled ? (
                <form action={actionDisableMfa}>
                  <button className="btn" type="submit">
                    {t("i_mfa_off_btn")}
                  </button>
                </form>
              ) : null}
            </div>
          )}
          {can(session, "settings.edit") ? (
            <form action={actionRequireMfa} style={{ marginTop: 12 }}>
              <label className="row">
                <input type="checkbox" name="require" defaultChecked={factor.required} /> {t("i_require_mfa")}
              </label>
              <button className="btn sm" type="submit" data-testid="require-mfa">
                {t("i_save")}
              </button>
            </form>
          ) : null}
        </div>
        {mailPrefs ? (
          <form className="card pad" action={actionEmailPrefs}>
            <h3>{t("i_mail_heading")}</h3>
            <label className="row">
              <input type="checkbox" name="leaseExpiry" defaultChecked={mailPrefs.leaseExpiry} data-testid="mail-lease" />
              {t("i_mail_lease")}
            </label>
            <label className="row">
              <input type="checkbox" name="rentOverdue" defaultChecked={mailPrefs.rentOverdue} data-testid="mail-overdue" />
              {t("i_mail_overdue")}
            </label>
            <p className="small muted">{t("i_mail_off_hint")}</p>
            <button className="btn sm" type="submit">
              {t("i_save")}
            </button>
          </form>
        ) : null}
        <div className="card pad">
          <h3>{t("i_devices")}</h3>
          <form action={actionRevokeOthers}>
            <button className="btn sm" type="submit" data-testid="sign-out-others">
              {t("i_sign_out_others")}
            </button>
          </form>
          <ul>
            {sessions.map((device) => (
              <li key={device.id} style={{ marginTop: 8 }}>
                <div className="small">{device.user_agent || t("i_unknown_device")}</div>
                <div className="tiny muted">{device.ip || t("i_unknown_place")}</div>
                {device.id === session.sessionId ? <span className="chip pri">{t("i_this_device")}</span> : null}
                <RevokeSessionForm action={actionRevokeSession} current={device.id === session.sessionId}>
                  <input type="hidden" name="sessionId" value={device.id} />
                  <button className="btn sm" type="submit">
                    {t("i_sign_out")}
                  </button>
                </RevokeSessionForm>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </>
  );
}
