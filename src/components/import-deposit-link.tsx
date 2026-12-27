"use client";

import React, { createContext, useContext, useEffect, useState } from "react";
import Link from "@/components/link";
import { importDepositCopy } from "@/i18n/lanes/import-deposit-list";
import { IMPORT_DEPOSITS_API, IMPORT_DEPOSITS_PATH } from "@/lib/import-deposit-list";
import { useLocale } from "./locale";

const Offered = createContext(false);
/** Around an import: `on` is the page's switch. While it is off, nothing is asked. */
export function ImportDepositOffer({ on, children }: { on: boolean; children: React.ReactNode }) {
  return <Offered.Provider value={on}>{children}</Offered.Provider>;
}

/** MGT-240-AC7: stands on an import's last page only. The server says whether the page would open for this person with at least one row; no answer shows nothing. */
export function ImportDepositLink({ className }: { className: string }) {
  const locale = useLocale(), on = useContext(Offered);
  const [offered, setOffered] = useState(false);
  useEffect(() => {
    if (!on) return;
    const controller = new AbortController();
    void fetch(IMPORT_DEPOSITS_API, { cache: "no-store", signal: controller.signal })
      .then(async response => response.ok && await response.json() === true)
      .then(answer => { if (!controller.signal.aborted) setOffered(answer); })
      .catch(() => {});
    return () => controller.abort();
  }, [on]);
  return offered ? <Link className={className} href={IMPORT_DEPOSITS_PATH}>{importDepositCopy(locale).title}</Link> : null;
}
