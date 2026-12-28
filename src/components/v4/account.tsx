import React, { type ReactNode } from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "@/i18n";
import { brandV3AcctCopy } from "@/i18n/lanes/brand-v3-r5-acct";
import { brandV3NavigationCopy } from "@/i18n/lanes/brand-v3";
import { brandV3NotifyCopy } from "@/i18n/lanes/brand-v3-r5-notify";
import { inviteQrSvg } from "@/lib/staff-invite-qr";
import { signingDeviceLabel } from "../v3/m/leases/esign-model";
import { ACCOUNT_PAGE_HREF, accountLocaleHref, type AccountLayoutProps } from "../v3/m/settings/account";
import { NOTIFY_PAGE_HREF } from "../v3/m/settings/notify";
import { SheetV4 } from "./sheet";

export { AccountFieldV4 } from "./account-field";
export { BackupCodesV4 } from "./backup-codes";
export { PasswordFieldsV4 } from "./password";
export { StaffLineNoticeV4, StaffLinePanelV4, StaffLineSectionV4 } from "./staff-line";
export { TwoStepKeyV4 } from "./two-step";

export type AccountPanel = "name" | "password" | "mfa" | "devices" | "codes";
const panelHref = (panel: AccountPanel) => `${ACCOUNT_PAGE_HREF}?panel=${panel}`;

export function accountDeviceLabel(agent: string | null, unknown: string, locale: Locale = "zh-TW") {
  const label = signingDeviceLabel(agent);
  if (!label) return agent || unknown;
  const [device, browser] = label.split("・");
  return `${browser}${locale === "zh-TW" ? "，" : ", "}${device === "Mac" ? "macOS" : device}`;
}

export function accountSetupQr(address: string | null) {
  if (!address) return null;
  try { return <div dangerouslySetInnerHTML={{ __html: inviteQrSvg(address) }} />; } catch { return null; }
}

function AccountFrameV4({ locale, children }: { locale: Locale; children: ReactNode }) {
  return <div className="b4"><div className="b4-region"><div className="b4-account">
    <Link className="b4-lk b4-phone" href="/m/more"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>{brandV3NavigationCopy(locale).more}</Link>
    <h1 className="b4-h1">{makeT(locale)("i_account")}</h1>
    {children}
  </div></div></div>;
}

export function AccountLoadingV4({ locale }: { locale: Locale }) {
  return <AccountFrameV4 locale={locale}><div aria-busy="true" aria-label={makeT(locale)("i_account")} data-testid="account-loading">
    {Array.from({ length: 6 }, (_, line) => <div className="b4-account-skeleton" key={line} aria-hidden="true" />)}
  </div></AccountFrameV4>;
}

export function AccountErrorV4({ locale }: { locale: Locale }) {
  const copy = brandV3AcctCopy(locale);
  return <AccountFrameV4 locale={locale}><div className="b4-empty" data-testid="account-error">
    <p className="b4-err" role="alert">{copy.readFailed}</p>
    <Link className="b4-lk" href={ACCOUNT_PAGE_HREF}>{copy.retry}</Link>
  </div></AccountFrameV4>;
}

export function AccountLayoutV4(props: AccountLayoutProps & {
  panel: AccountPanel | null; mfaTitle: string; codesTitle: string; codes: ReactNode;
  notice: ReactNode;
  /** null = this person has no LINE account to connect here. */
  staffLine?: { notice: ReactNode; section: ReactNode; panel: ReactNode } | null;
}) {
  const { locale, t, panel } = props;
  const copy = brandV3AcctCopy(locale), moved = brandV3NotifyCopy(locale);
  const mfaStatus = props.mfaOn ? copy.mfaOn : copy.mfaOff;
  const sheets = { name: [copy.edit, props.nameEdit], password: [t("i_change_password"), props.password],
    mfa: [props.mfaTitle, props.mfa], devices: [copy.devices, props.devices], codes: [props.codesTitle, props.codes] } as const;
  const active = panel && sheets[panel];
  return <AccountFrameV4 locale={locale}>
    {props.notice}{props.staffLine?.notice}
    <div className="b4-account-sections" data-testid="account-v4">
      <section aria-labelledby="account-basics-v4">
        <h2 className="b4-h2" id="account-basics-v4">{copy.basics}</h2>
        <ul className="b4-list">
          <li data-testid="account-name"><span>{copy.name}</span><b>{props.name}</b>
            {props.nameEdit ? <Link className="b4-lk" href={panelHref("name")} scroll={false} data-testid="account-edit">{copy.edit}</Link> : null}</li>
          <li data-testid="account-email"><span>{copy.email}</span><b>{props.email}</b></li>
          {props.phone !== null ? <li data-testid="account-phone"><span>{copy.phone}</span><b>{props.phone}</b></li> : null}
        </ul>
        {props.basicsNote}
      </section>
      <section aria-labelledby="account-security-v4">
        <h2 className="b4-h2" id="account-security-v4">{copy.security}</h2>
        <ul className="b4-list">
          <li data-testid="account-password"><b>{copy.password}</b><Link className="b4-lk" href={panelHref("password")} scroll={false}>{copy.edit}</Link></li>
          {props.line !== null ? <li data-testid="account-line"><b>{copy.line}</b><span>{props.line ? copy.linked : copy.notLinked}</span></li> : null}
          <li data-testid="account-mfa"><Link className="b4-lk" href={panelHref("mfa")} scroll={false}><b>{copy.mfa}</b><span>{mfaStatus}</span></Link></li>
          <li data-testid="account-devices"><Link className="b4-lk" href={panelHref("devices")} scroll={false}><b>{copy.devices}</b><span>{copy.deviceCount(props.deviceCount)}</span></Link></li>
          <li data-testid="account-language"><b>{copy.language}</b><span className="b4-row">
            {(["zh-TW", "en"] as const).map(option => <a className="b4-lk" key={option} href={accountLocaleHref(option)} lang={option}
              aria-current={option === locale ? "true" : undefined} data-testid={`account-locale-${option}`}>{t(option === "zh-TW" ? "i_lang_zh" : "i_lang_en")}</a>)}
          </span></li>
        </ul>
      </section>
      {props.staffLine?.section}
      {props.footer ? <p className="b4-m" data-testid="notify-moved">{moved.movedBefore}<Link className="b4-lk" href={NOTIFY_PAGE_HREF}>{moved.movedLink}</Link>{moved.movedAfter}</p> : null}
    </div>
    {active && active[1] ? <SheetV4 key={panel} title={active[0]} close={t("i_close")} back={ACCOUNT_PAGE_HREF}>{active[1]}</SheetV4> : null}
    {active ? null : props.staffLine?.panel}
  </AccountFrameV4>;
}

export { errorText } from "@/i18n/errors";
export { brandV4LoginCopy } from "@/i18n/lanes/brand-v4-login";
