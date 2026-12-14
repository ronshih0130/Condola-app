"use client";

import React, { createContext, useEffect, useRef, useState } from "react";
import type { Locale } from "../../../../i18n";
import { mgt169Copy } from "../../../../i18n/lanes/brand-v3-mgt169";
import { RejectedToast } from "./rejected-toast";

// Allow the cursor page to load well past the 6–8 s RSC aborts seen in the staging walk.
const REFRESH_TIMEOUT_MS = 15_000;

export const MoneyRejectSaved = createContext<(href: string, refresh: () => void) => void>((_href, refresh) => refresh());

/** Keep the AC3 toast and GS-02 retry with the month list while its replacement is pending. */
export function MoneyRejectFeedback({ locale, panel, children, rejectedToast, retryHref }: {
  locale: Locale; panel: React.ReactNode; children: React.ReactNode; rejectedToast: boolean; retryHref?: string;
}) {
  const [saves, setSaves] = useState(0);
  const [stalled, setStalled] = useState<{ panel: React.ReactNode; href: string }>();
  const timer = useRef<number>(undefined);
  // Replacing the panel with a new server snapshot, or leaving the list, ends this wait.
  useEffect(() => () => window.clearTimeout(timer.current), [panel, rejectedToast]);

  function saved(href: string, refresh: () => void) {
    setSaves(count => count + 1);
    setStalled(undefined);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setStalled({ panel, href }), REFRESH_TIMEOUT_MS);
    try { refresh(); } catch {
      window.clearTimeout(timer.current);
      setStalled({ panel, href });
    }
  }

  const failedHref = rejectedToast ? retryHref : stalled?.panel === panel ? stalled?.href : undefined;
  const copy = mgt169Copy(locale);
  return <MoneyRejectSaved.Provider value={saved}>
    {failedHref && <div className="v3-money-notice" role="alert" data-testid="money-reject-read-failed">
      <p>{copy.readFailed}</p><a href={failedHref}>{copy.retry}</a>
    </div>}
    {children}
    {panel}
    {(saves > 0 || rejectedToast) && <RejectedToast key={saves} message={copy.rejectedToast} consumeFlag={rejectedToast} />}
  </MoneyRejectSaved.Provider>;
}
