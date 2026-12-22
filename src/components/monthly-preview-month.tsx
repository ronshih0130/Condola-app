"use client";

import { useState } from "react";
import { ownerPaymentCopy } from "@/i18n/lanes/brand-v3-owner-payment";

// Native month inputs use the browser locale even with lang="zh-TW".
// Keep the picker, keyboard editing and submitted YYYY-MM value intact.
export function MonthlyPreviewMonth({ month }: { month: string }) {
  const [value, setValue] = useState(month);
  const [year, number] = value.split("-");
  return <div className="v3-preview-month">
    <input id="monthly-preview-month" className="inp" type="month" name="month" lang="zh-TW"
      defaultValue={month} onChange={event => setValue(event.currentTarget.value)} />
    {value && <span aria-hidden="true">{ownerPaymentCopy("zh-TW").recordMonth(year, Number(number))}</span>}
  </div>;
}
