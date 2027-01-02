import { stagingCsrfCookieName } from "@/lib/cookie-names";
import type { Metadata, Viewport } from "next";
import Link from "@/components/link";
import { makeT } from "@/i18n";
import { AuthHashForward } from "@/components/auth-hash";
import { ChunkReloadListener } from "@/components/chunk-reload";
import { BrandLink, LocaleLinks, ResetButton, SignOutButton } from "@/components/chrome";
import { ReportDraftLifecycle } from "@/components/report-draft-lifecycle";
import { RequiredValidity } from "@/components/required-validity";
import { EnvBanner } from "@/components/env-mode";
import { LocaleProvider } from "@/components/locale";
import { demoModeEnabled } from "@/server/demo";
import { brandV2EnabledForOrg, brandMetadata, BRAND_V2_THEME_COLOR, LEGACY_THEME_COLOR } from "@/server/brand-v2";
import { sandboxChrome } from "@/server/sandbox";
import { readSession, requestPrefs } from "@/server/session";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { BRAND_V4_THEME_COLOR, brandV4ForRequest } from "@/server/brand-v4";
import { attachBrandV4, brandRoot } from "@/lib/brand-root";
import { BrandV4FrameProvider } from "@/components/brand-v4-frame";
import { RoleAvatar } from "@/components/v3/role-avatar";
import { headerName } from "@/server/header-name";
import { vendorWorkbenchBrandOrg } from "@/server/vendor-workbench";
import "./globals.css";
import "./ui-targets.css";

export const dynamic = "force-dynamic";

export async function generateViewport(): Promise<Viewport> {
  const session = await readSession();
  const brandOrg = session?.orgId ?? await vendorWorkbenchBrandOrg();
  const v2 = await brandV2EnabledForOrg(brandOrg);
  if (v2 && await brandV4ForRequest(brandOrg)) return { themeColor: BRAND_V4_THEME_COLOR };
  return { themeColor: v2 ? BRAND_V2_THEME_COLOR : LEGACY_THEME_COLOR };
}

export async function generateMetadata(): Promise<Metadata> {
  const prefs = await requestPrefs();
  return { title: makeT(prefs.locale)("i_brand"), ...brandMetadata(prefs.locale) };
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const prefs = await requestPrefs();
  const session = await readSession();
  const name = session ? await headerName(session.name) : null;
  const chrome = await sandboxChrome(session);
  const t = makeT(prefs.locale);
  const showReset = demoModeEnabled() && session?.kind === "staff" && session.role === "admin";
  // B-063: a signed-in vendor has no app session here; the open workbench supplies its organization's brand.
  const brandOrg = session?.orgId ?? await vendorWorkbenchBrandOrg();
  const v2 = await brandV2EnabledForOrg(brandOrg);
  const v3 = await brandV3EnabledForOrg(brandOrg);
  const root = brandRoot({ v2, v3 });
  // Brand 4.0 step 0: brand_v4 for a known organization, BRAND_V4_PUBLIC on the sign-in pages. Both default OFF.
  const v4 = v2 && await brandV4ForRequest(brandOrg);
  if (v4) attachBrandV4(root);
  const pageStylesheets = root.stylesheets.slice(1);
  const body = (
    <body data-line-csrf-cookie={stagingCsrfCookieName()}>
      <LocaleProvider locale={prefs.locale}>
        <ReportDraftLifecycle userId={session?.kind === "tenant" ? session.userId : undefined} orgId={session?.kind === "tenant" ? session.orgId : undefined} />
        <RequiredValidity message={t("i_field_required")} />
        <AuthHashForward />
        <ChunkReloadListener />
        <header className="top">
          <label htmlFor="nav-open" className="nav-toggle" data-testid="nav-toggle" aria-label={t("i_menu")}>
            <span aria-hidden="true">☰</span>
          </label>
          {v2 ? <BrandLink v2 /> : <BrandLink />}
          <span className="top-extra">
            {session ? <span className="small">{v3 && name !== null ? <RoleAvatar role={session.kind === "staff" ? "m" : session.kind === "owner" ? "o" : "t"} locale={prefs.locale} name={name} decorative /> : null}{name}</span> : <a href="/login">{t("i_sign_in")}</a>}
          </span>
          <span className="locale-slot">
            <LocaleLinks />
          </span>
          <span className="top-extra-end">
            {session?.portals?.owner && session.portals.tenant && session.kind !== "staff" ? (
              <a
                className="small"
                data-testid="switch-role"
                href={session.kind === "owner" ? "/t" : "/o/statements"}
                style={{ marginRight: 10 }}
              >
                {session.kind === "owner" ? t("i_switch_role_tenant") : t("i_switch_role_owner")}
              </a>
            ) : null}
            {session ? <SignOutButton /> : null}
            {showReset ? <ResetButton /> : null}
          </span>
        </header>
        {chrome.environment === "sandbox" ? <EnvBanner showBack={session?.kind === "staff" && Boolean(session.liveOrgId)} /> : null}
        {v4 ? <BrandV4FrameProvider>{children}</BrandV4FrameProvider> : children}
        <footer className="foot site-foot" data-testid="site-footer" style={{ margin: "16px" }}>
          <nav className="site-legal" aria-label={t("i_legal_nav")}>
            <Link href="/terms">{t("i_legal_terms")}</Link>
            <Link href="/privacy">{t("i_legal_privacy")}</Link>
            <Link href="/licenses">{t("i_legal_licenses")}</Link>
            <Link href="/refund">{t("i_legal_refund")}</Link>
          </nav>
          {session?.kind !== "staff" ? <p data-testid="app-version">{process.env.NEXT_PUBLIC_COMMIT || "unknown"}</p> : null}
        </footer>
      </LocaleProvider>
    </body>
  );

  if (!v2) {
    return <html lang={prefs.locale === "zh-TW" ? "zh-Hant-TW" : "en"}>{body}</html>;
  }

  return (
    <html lang={prefs.locale === "zh-TW" ? "zh-Hant-TW" : "en"} {...root.attributes}>
      <head>
        <link
          rel="preload"
          as="font"
          type="font/woff2"
          crossOrigin="anonymous"
          href="/brand/v2/fonts/Inter-latin-wght.woff2"
        />
        {
          // Load the external theme only for v2 to preserve OFF behavior without changing globals.css.
          // eslint-disable-next-line @next/next/no-css-tags
          root.stylesheets[0] === "/brand/v2/theme.css" ? <link rel="stylesheet" href="/brand/v2/theme.css" /> : null
        }
        {pageStylesheets.map((href) => (
          <link key={href} rel="stylesheet" href={href} />
        ))}
      </head>
      {body}
    </html>
  );
}
