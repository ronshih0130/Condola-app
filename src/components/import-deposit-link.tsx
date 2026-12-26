"use client";

import React, { useEffect, useState } from "react";
import Link from "@/components/link";
import { importDepositCopy } from "@/i18n/lanes/import-deposit-list";
import { IMPORT_DEPOSITS_API, IMPORT_DEPOSITS_PATH } from "@/lib/import-deposit-list";
import { useLocale } from "./locale";

/** MGT-240-AC7: stands on an import's last page only. The server says whether the page would open for this person with at least one row; no answer shows nothing. */
export function ImportDepositLink({ className }: { className: string }) {
  const locale = useLocale();
  const [offered, setOffered] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void fetch(IMPORT_DEPOSITS_API, { cache: "no-store", signal: controller.signal })
      .then(async response => response.ok && await response.json() === true)
      .then(answer => { if (!controller.signal.aborted) setOffered(answer); })
      .catch(() => {});
    return () => controller.abort();
  }, []);
  return offered ? <Link className={className} href={IMPORT_DEPOSITS_PATH}>{importDepositCopy(locale).title}</Link> : null;
}
