import React, { type ReactNode } from "react";
import { translate, type Locale } from "../../i18n";
import { moneyPageCopy } from "../../i18n/lanes/brand-v3-money";

/** B3A-PAY / O-RPT. Each page supplies only its available destinations. */
export function MonthSwitch({ month, locale, label = month, previous, next }: {
  month: string; locale: Locale; label?: string; previous: ReactNode; next: ReactNode;
}) {
  return <nav className="v3-money-month" aria-label={label}>
    {previous || <span aria-hidden="true" />}
    <span>{translate(moneyPageCopy(locale), "month", { month: Number(month.slice(5)) })}</span>
    {next || <span aria-hidden="true" />}
  </nav>;
}
