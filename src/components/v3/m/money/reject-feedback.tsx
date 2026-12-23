"use client";

import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { Locale } from "../../../../i18n";
import { mgt169Copy } from "../../../../i18n/lanes/brand-v3-mgt169";
import { mgt226Copy } from "../../../../i18n/lanes/brand-v3-mgt226";
import { consumeToastFlag, RejectedToast } from "./rejected-toast";

// Allow the cursor page to load well past the 6–8 s RSC aborts seen in the staging walk.
const REFRESH_TIMEOUT_MS = 15_000;

/** What was just saved: 「不通過」, or MGT-226-AC5 「確認是同一筆」. */
export type ReportSaved = "rejected" | "same";
export const MoneyRejectSaved = createContext<(href: string, refresh: () => void, kind?: ReportSaved) => void>((_href, refresh) => refresh());
const MoneyRejectRefresh = createContext<{ bodyReady?: () => void; shownLocally: boolean }>({ shownLocally: false });

/** Keep the AC3 toast and GS-02 timer mounted while the confirm-keyed body switches to the skeleton. */
export function MoneyRejectFeedback({ locale, children }: {
  locale: Locale; children: React.ReactNode;
}) {
  const [saves, setSaves] = useState(0);
  const [savedKind, setSavedKind] = useState<ReportSaved>("rejected");
  const [stalledHref, setStalledHref] = useState<string>();
  const timer = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const bodyReady = useCallback(() => {
    window.clearTimeout(timer.current);
    setStalledHref(undefined);
  }, []);

  function saved(href: string, refresh: () => void, kind: ReportSaved = "rejected") {
    setSavedKind(kind);
    setSaves(count => count + 1);
    bodyReady();
    timer.current = window.setTimeout(() => setStalledHref(href), REFRESH_TIMEOUT_MS);
    try { refresh(); } catch {
      window.clearTimeout(timer.current);
      setStalledHref(href);
    }
  }

  return <MoneyRejectSaved.Provider value={saved}>
    {stalledHref && <MoneyRejectReadError locale={locale} href={stalledHref} />}
    <MoneyRejectRefresh.Provider value={{ bodyReady, shownLocally: saves > 0 }}>{children}</MoneyRejectRefresh.Provider>
    {saves > 0 && <MoneyRejectToast key={saves} locale={locale} kind={savedKind} />}
  </MoneyRejectSaved.Provider>;
}

/** The list has committed. An unavailable read still offers the destination's own retry link. */
export function MoneyRejectReadResult({ locale, rejectedToast, retryHref }: { locale: Locale; rejectedToast: boolean | "same"; retryHref?: string }) {
  const { bodyReady, shownLocally } = useContext(MoneyRejectRefresh);
  useEffect(() => {
    bodyReady?.();
    if (rejectedToast) consumeToastFlag("done");
  }, [bodyReady, rejectedToast]);
  return <>
    {retryHref && <MoneyRejectReadError locale={locale} href={retryHref} />}
    {rejectedToast && !shownLocally && <MoneyRejectToast locale={locale} kind={rejectedToast === "same" ? "same" : "rejected"} />}
  </>;
}

function MoneyRejectToast({ locale, kind }: { locale: Locale; kind: ReportSaved }) {
  return <>
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/mgt169.css" />
    <RejectedToast message={kind === "same" ? mgt226Copy(locale).sameDone : mgt169Copy(locale).rejectedToast} consumeFlag={false} />
  </>;
}

function MoneyRejectReadError({ locale, href }: { locale: Locale; href: string }) {
  const copy = mgt169Copy(locale);
  return <div className="v3-money-notice" role="alert" data-testid="money-reject-read-failed">
    <p>{copy.readFailed}</p><a href={href}>{copy.retry}</a>
  </div>;
}
