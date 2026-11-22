import { withB078QueriesEdits } from "./b078-cash-candidates";

/**
 * B-117 (TEN-53-AC8; Codex code r1 SHOULD): a tenant-withdrawn or tenant-replaced report is never offered as a bank match.
 * The legacy /m/bank suggestions reader (listMatches, queries.ts) gains exactly this read-only clause, next to the B-078
 * cash exclusion. Byte-for-byte pins of queries.ts (today-v3, b090 flag-off parity) apply the B-078 edits and then this
 * one, each exactly once, so any other change to queries.ts still fails those pins. Approving such a suggestion was
 * already refused (approveMatch, errors.paymentChangedByTenant); this only stops listing it.
 */
export const B117_QUERIES_EDITS: ReadonlyArray<readonly [string, string]> = [
  [
    "        WHERE s.org_id = $1 AND s.status = 'suggested'\n          AND p.method IS DISTINCT FROM 'cash'\n        ORDER BY s.score DESC, s.created_at DESC`,",
    "        WHERE s.org_id = $1 AND s.status = 'suggested'\n          AND p.method IS DISTINCT FROM 'cash'\n          AND p.status NOT IN ('withdrawn','replaced')\n        ORDER BY s.score DESC, s.created_at DESC`,",
  ],
];

export function withB117QueriesEdits(text: string): string {
  return B117_QUERIES_EDITS.reduce((out, [from, to]) => {
    if (out.split(from).length - 1 !== 1) throw new Error(`B-117 queries.ts edit does not apply exactly once: ${from.trim().slice(0, 60)}`);
    return out.replace(from, to);
  }, text);
}

/** The queries.ts pins' expected text: a baseline plus the B-078 edits, then the B-117 edit. */
export const withQueriesEdits = (baseline: string) => withB117QueriesEdits(withB078QueriesEdits(baseline));

/**
 * B-117 (PR-060 a): the flag-OFF tenant /t/pay history component never lists a tenant-withdrawn or tenant-replaced report
 * (main has none). Its byte-for-byte pin (b090-flag-off-sql-parity) applies exactly these two edits, each once.
 */
export const B117_TENANT_HISTORY_EDITS: ReadonlyArray<readonly [string, string]> = [
  [
    "import type { tenantPaymentHistory } from '@/server/tenant-payment-history';\n",
    "import type { tenantPaymentHistory } from '@/server/tenant-payment-history';\n// B-117 (PR-060 a): this flag-OFF page never shows a tenant-withdrawn or tenant-replaced report (main has none).\nconst B117_VISIBLE = <R extends { status: string }>(reports: R[]) => reports.filter((r) => r.status !== 'withdrawn' && r.status !== 'replaced');\n",
  ],
  [
    "{data.reports.length === 0 ? <p>{t.empty}</p> : <ol>{data.reports.map(report =>",
    "{B117_VISIBLE(data.reports).length === 0 ? <p>{t.empty}</p> : <ol>{B117_VISIBLE(data.reports).map(report =>",
  ],
];
export function withB117TenantHistoryEdits(text: string): string {
  return B117_TENANT_HISTORY_EDITS.reduce((out, [from, to]) => {
    if (out.split(from).length - 1 !== 1) throw new Error(`B-117 tenant-payment-history.tsx edit does not apply exactly once: ${from.trim().slice(0, 60)}`);
    return out.replace(from, to);
  }, text);
}
