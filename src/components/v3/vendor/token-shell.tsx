import React, { useId, type CSSProperties, type ReactNode } from "react";
import type { Locale } from "../../../i18n";
import { vendorTokenCopy } from "../../../i18n/lanes/brand-v3-vendor-token";
import type { VendorTokenBrand } from "../../../server/vendor-token-brand";
import { VendorTokenTabs } from "./token-tabs";
import { WaitMark } from "../wait-mark";
import { linkShellV4 } from "../link-shell-v4";
import baseTokens from "../../../brand/v2/tokens.json";
import brandTokens from "../../../brand/v3/tokens.json";

// Bearer pages have no session org in RootLayout. Scope canonical tokens here instead
// of mutating the document brand using an unrelated signed-in session or client effect.
const tokens = Object.fromEntries(
  [baseTokens.color, baseTokens.font, baseTokens.size, baseTokens.space, baseTokens.radius,
    baseTokens.shadow, baseTokens.layout, brandTokens.color, brandTokens.radius]
    .flatMap(group => Object.entries(group).map(([key, entry]) => [`--${key}`, entry.value])),
) as CSSProperties;

export type VendorTokenShellProps = {
  locale: Locale; context: VendorTokenBrand; title: string; address: string; window: string;
  status: string; reported: boolean; canReport: boolean; children: ReactNode;
  loginEntry?: ReactNode;
  /** B-105 (vendor_job_v3): RV case content replaces the V-TOKEN job content; bar, tabs and sheet stay. */
  caseView?: ReactNode;
  notificationHref?: string;
  notificationOnly?: boolean;
};

/**
 * PLT-55-AC13: the notification tab can open the sign-in-only token page. Other tabs retain their existing sheet.
 * The legacy token page (brand_v3 OFF) is separate.
 * Drawn on the server: the page's data holds what is on the page. Only the tabs and their sheet run in the browser.
 */
export function VendorTokenShell({ locale, context, title, address, window, status, reported, canReport, loginEntry, caseView, children, notificationHref, notificationOnly }: VendorTokenShellProps) {
  const copy = vendorTokenCopy(locale);
  const reportId = useId();
  // The company's 4.0 look: its name instead of ours at the top, and the 4.0 values and sheets on this element.
  const v4 = linkShellV4(context.brandV4, tokens);
  return <div className={context.brandV4 ? "v-token-v3 b4-vendor" : "v-token-v3"} data-testid="v-token-v3" {...v4.attributes}>
    {/* ON-only asset; every rule is scoped to this shell (including the legacy-header exclusion). */}
    {/* eslint-disable-next-line @next/next/no-css-tags -- bearer-org ON-only stylesheet, like RootLayout */}
    <link rel="stylesheet" href="/brand/v3/vendor-token.css" />
    {/* eslint-disable-next-line @next/next/no-css-tags -- ON-only stylesheet, before the 4.0 page rules */}
    {v4.sheets ? <link rel="stylesheet" href="/brand/v4/components.css" /> : null}
    {v4.sheets}
    <header className="v-token-bar">
      {context.brandV4 ? <div><strong>{context.company}</strong></div> : <div><strong>{copy.brand}</strong><p>{(context.name.trim() ? copy.context : copy.contextNoName)
        .replace("{name}", context.name).replace("{company}", context.company)}</p></div>}
    </header>
    <main className="v-token-main">
      {caseView ?? <>
      <div className="v-token-lead"><h1>{copy.title}</h1></div>
      <p className="v-token-warning" role="status">{copy.off}</p>
      <section className="v-token-card" aria-labelledby={`${reportId}-title`}>
        <h2 id={`${reportId}-title`}>{[context.property, title].filter(Boolean).join("・") || copy.title}</h2>
        <dl>
          <div><dt>{copy.status}</dt><dd>{reported ? <WaitMark /> : null}{status}</dd></div>
          <div><dt>{copy.address}</dt><dd>{address}</dd></div>
          <div><dt>{copy.appointment}</dt><dd>{window}</dd></div>
        </dl>
        <p>{copy.hint}</p>
        {canReport ? <a className="v-token-primary" href={`#${reportId}`}>{copy.report}</a> : null}
        {loginEntry}
      </section>
      <div className="v-token-existing" id={reportId} tabIndex={-1}>{children}</div>
      </>}
    </main>
    {/* MGT-206-AC5, VEN-33-AC4: with vendor accounts or the workbench off there is nothing to sign in to, so the link has no tabs. */}
    {context.accounts && context.workbench !== false && !notificationOnly ? <VendorTokenTabs locale={locale} notificationHref={notificationHref} loginEntry={loginEntry} /> : null}
  </div>;
}
