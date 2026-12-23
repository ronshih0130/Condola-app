"use client";

import React, { useEffect, useState } from "react";
import type { Locale } from "../../../../i18n";
import { lateMoneyText, type LateMoney } from "../../../../i18n/lanes/brand-v3-late-payment";

/** MGT-200-AC1, AC7: under the date, for staff, before saving. A note and never an error: without an answer nothing is said. */
export function PaymentMonthNote({ locale, of, day }: { locale: Locale; of: { leaseId: string } | { propertyId: string }; day: string }) {
  const [answer, setAnswer] = useState<{ key: string; late: LateMoney } | null>(null);
  const lease = "leaseId" in of, id = lease ? of.leaseId : of.propertyId, key = `${id} ${day}`;
  useEffect(() => {
    if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
    const stop = new AbortController();
    fetch("/api/payments/report-month", { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store",
      body: JSON.stringify(lease ? { leaseId: id, day } : { propertyId: id, day }), signal: stop.signal })
      .then(async response => response.ok ? (await response.json() as { late?: { month?: unknown; start?: unknown } | null }).late : null)
      .then(late => { if (!stop.signal.aborted) setAnswer(typeof late?.month === "string"
        ? { key, late: { day, month: late.month, start: typeof late.start === "string" ? late.start : null, item: lease ? "payment" : "expense" } } : null); })
      .catch(() => { if (!stop.signal.aborted) setAnswer(null); });
    return () => stop.abort();
  }, [lease, id, day, key]);
  // An answer for another date or place is never shown.
  return answer?.key === key ? <p className="small muted" role="status" data-testid="payment-month-note">{lateMoneyText(locale, "note", answer.late)}</p> : null;
}
