import React, { type ReactNode } from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "@/i18n";

/** Brand 4.0 新增物件 (hub wave5 `nw-*`): the frame around the 3.0 form (B-042b), whose steps and requests are unchanged. */
export function PropertyNewV4({ locale, children }: { locale: Locale; children: ReactNode }) {
  const t = makeT(locale);
  // eslint-disable-next-line @next/next/no-css-tags
  return <><link rel="stylesheet" href="/brand/v3/components.css" /><link rel="stylesheet" href="/brand/v3/property-new.css" />
    <div className="b4"><div className="b4-region"><section className="b4-new" data-testid="b042b-page">
      <div><Link className="b4-back" href="/m/properties"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>{t("s_e03a6ec")}</Link>
        <h1 className="b4-h1">{t("s_aed91da")}</h1></div>
      {children}
    </section></div></div></>;
}
