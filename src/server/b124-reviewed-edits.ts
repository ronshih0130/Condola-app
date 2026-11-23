/**
 * B-124 S2a (LPQ-50; MGT-157-AC1/AC7; design note r2 §1.2, Codex r2 PASS): a stopped bill (void or written_off) is
 * never receivable. Byte-for-byte pins of queries.ts (today-v3, b090 flag-off parity) and of the lease page
 * (b3-leases) apply exactly these edits to their baselines, each exactly once, so any other change still fails them.
 */
export const B124_QUERIES_EDITS: ReadonlyArray<readonly [string, string]> = [
  // leaseDetail: the 帳單 tab's invoices, 未收餘額 and line sums.
  ["         FROM invoices WHERE lease_id = $1 AND status <> 'void' ORDER BY issue_date, created_at`,",
    "         FROM invoices WHERE lease_id = $1 AND status NOT IN ('void','written_off') ORDER BY issue_date, created_at`,"],
  // rentRoll: 應收 `due` and `received` for the month (balance already used the open/partially paid allow-list).
  ["            WHERE l.id IS NOT NULL AND i.lease_id = l.id AND i.status <> 'void'\n",
    "            WHERE l.id IS NOT NULL AND i.lease_id = l.id AND i.status NOT IN ('void','written_off')\n"],
];

function applyOnce(text: string, edits: ReadonlyArray<readonly [string, string]>, label: string) {
  return edits.reduce((out, [from, to]) => {
    if (out.split(from).length - 1 !== 1) throw new Error(`B-124 ${label} edit does not apply exactly once: ${from.trim().slice(0, 60)}`);
    return out.replace(from, to);
  }, text);
}
export function withB124QueriesEdits(text: string): string {
  return applyOnce(text, B124_QUERIES_EDITS, "queries.ts");
}

/** The lease page's 帳單 tab chip 「已退租・待收」 (MGT-157-AC7, legacy pages where they still render), behind the flag. */
export const B124_LEASE_PAGE_EDITS: ReadonlyArray<readonly [string, string]> = [
  ['import { paymentRequestCopy } from "@/i18n/lanes/reminders";\n',
    'import { paymentRequestCopy } from "@/i18n/lanes/reminders";\nimport { leaseEndOwing } from "@/server/b124-lease-end";\nimport { leaseEndCopy } from "@/i18n/lanes/b124-lease-end";\n'],
  ["  const paymentRequestScoped = tab === \"ledger\" && detail.dueMinor > 0 && await paymentRequestEnabled(session);\n",
    "  const paymentRequestScoped = tab === \"ledger\" && detail.dueMinor > 0 && await paymentRequestEnabled(session);\n" +
    "  // B-124 MGT-157-AC7: 「已退租・待收」 on the 帳單 tab while lease_end_invoices is ON (and only then).\n" +
    "  const leaseEndBadge = tab === \"ledger\" && await leaseEndOwing(session, id);\n"],
  ["                  <td>{t(\"i_open_balance\")}</td>\n",
    "                  <td>{t(\"i_open_balance\")}{leaseEndBadge ? <> <span className=\"chip warn\" data-testid=\"lease-end-badge\">{leaseEndCopy(session.locale).leaseEnded}</span></> : null}</td>\n"],
];
/** Reverse of B124_LEASE_PAGE_EDITS: the current page minus exactly these edits (each must be present once). */
export function withoutB124LeasePageEdits(text: string): string {
  return applyOnce(text, B124_LEASE_PAGE_EDITS.map(([from, to]) => [to, from] as const), "lease page");
}
