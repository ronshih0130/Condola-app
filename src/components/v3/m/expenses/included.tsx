import React from "react";
import Link from "@/components/link";
import type { Locale } from "@/i18n";
import { leftOverCopy } from "@/i18n/lanes/brand-v3-left-over";
import { expenseLeftText, plainText, type ExpenseLeft } from "@/server/report-left-over-rules";

/**
 * MGT-228-AC9/AC11: the line 「計入屋主報表」 of an expense (`children`), or in its place what an issued report couldn't deduct of it. `left` is null
 * for somebody who doesn't read owner reports. With `open`, on the expense's own page, the month opens that report.
 */
export function ExpenseIncluded({ id, date, left, reported, locale, open = false, children }: { id: string; date: string; left: Map<string, ExpenseLeft[]> | null | "unreadable";
  /** An issued report holds it. */ reported: boolean; locale: Locale; open?: boolean; children: React.ReactNode }) {
  const warn = { color: "var(--warn)" };
  if (left === "unreadable") return reported ? <span style={warn}>{leftOverCopy(locale).unreadable}</span> : <>{children}</>;
  const found = left?.get(id) ?? [];
  if (!found.length) return <>{children}</>;
  return <>{found.map(item => {
    const text = expenseLeftText(item, date, locale);
    return <span key={item.statementId} style={{ ...warn, display: "block" }}>{open && text.link ? <>{text.before}<Link href={`/m/statements/${item.statementId}`}>{text.link}</Link>{text.after}</> : plainText(text)}</span>;
  })}</>;
}
