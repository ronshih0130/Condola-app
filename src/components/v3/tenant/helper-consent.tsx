import React from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "@/i18n";
import { errorText } from "@/i18n/errors";
import { helperConsentCopy as copy } from "@/i18n/lanes/line-helper";
import type { HelperConsent } from "@/server/helper-report";
import { HelperConsentForm } from "./helper-consent-form";

/** PLT-69-AC1: what is read, what is kept, who else handles it and where, before the choice. Approved words only. */
export function HelperConsentPage({ consent, locale }: { consent: HelperConsent; locale: Locale }) {
  const t = makeT(locale);
  return <section className="v3-tenant-repair" data-testid="helper-consent">
    <h1 className="t-rp-lead">{copy.title}</h1>
    <div className="t-rp-card">
      <p>{copy.check}</p>
      <h2>{copy.usage}</h2>
      <p>{copy.reads}</p>
      <p>{copy.keeps}</p>
      <p>{copy.third}</p>
      <p>{copy.abroad}</p>
      <Link className="t-rp-text" href="/privacy">{copy.privacy}</Link>
      <HelperConsentForm choice={consent.choice} labels={{ useAi: copy.useAi, manual: copy.manual, saved: t("i_saved"), error: errorText(t, "errors.generic") }} />
    </div>
  </section>;
}
