"use client";

import React, { useEffect, useState } from "react";
import type { Locale } from "../../../../i18n";
import { latePaymentText } from "../../../../i18n/lanes/brand-v3-late-payment";

/** MGT-200-AC1: under the date, for staff, before saving. A note and never an error: without an answer nothing is said. */
export function PaymentMonthNote({ locale, leaseId, day }: { locale: Locale; leaseId: string; day: string }) {
  const [answer, setAnswer] = useState<{ leaseId: string; day: string; month: string } | null>(null);
  useEffect(() => {
    if (!leaseId || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
    const stop = new AbortController();
    fetch("/api/payments/report-month", { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store",
      body: JSON.stringify({ leaseId, day }), signal: stop.signal })
      .then(async response => response.ok ? (await response.json() as { month?: unknown }).month : null)
      .then(month => { if (!stop.signal.aborted) setAnswer(typeof month === "string" ? { leaseId, day, month } : null); })
      .catch(() => { if (!stop.signal.aborted) setAnswer(null); });
    return () => stop.abort();
  }, [leaseId, day]);
  // An answer for another date or lease is never shown.
  const shown = answer && answer.leaseId === leaseId && answer.day === day ? answer : null;
  return shown ? <p className="small muted" role="status" data-testid="payment-month-note">{latePaymentText(locale, "note", shown.day, shown.month)}</p> : null;
}
