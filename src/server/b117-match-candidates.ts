import { withB078QueriesEdits } from "./b078-cash-candidates";
import { withB124QueriesEdits } from "./b124-reviewed-edits";
import { withB079S0aQueriesEdits } from "./b079-s0a-reviewed-edits";
import { withUx1207QueriesEdits } from "./ux1207-reviewed-edits";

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

/** The queries.ts pins' expected text: a baseline plus the B-078 edits, the B-124 S2a edits, the B-117 edit, then the
 * B-079 S0a edit, then UX review 12/07 item (a) (five disjoint sets: listMatches cash, leaseDetail/rentRoll written_off,
 * listMatches withdrawn/replaced, leaseDetail accountant email, property list occupancy). */
// Spec-Change: Design 2026-12-10 R1-STMT :149/:150/:209
// CALC-1b: only the two issued-statement readers project the persisted informational amount.
// Preserve the full-file byte pin (including all tenant readers) outside these exact additions.
function withCalc1bStatementQueriesEdits(text: string): string {
  const edits = [
    ['      rent: string;\n      other: string;', '      rent: string;\n      directRent: string | null;\n      other: string;'],
    ['s.rent_received_minor::text AS rent,\n              s.other_income_minor', 's.rent_received_minor::text AS rent,\n              s.direct_rent_minor::text AS "directRent",\n              s.other_income_minor'],
    // CALC-S1: retain property/lock links, suppress zero-applied expense detail only.
    ["WHERE statement_id = $1", "WHERE statement_id = $1 AND org_id = $2 AND (line_type <> 'expense' OR amount_minor <> 0)"],
    ["      [id],", "      [id, session.orgId],"],
  ] as const;
  const pdfEdits = [
    ["      directRent: string | null;", "      directRent: string | null;\n      calculationPolicy: string | null;"],
    ['s.direct_rent_minor::text AS "directRent",', 's.direct_rent_minor::text AS "directRent",\n              s.fee_rule_snapshot->>\'calculation_policy\' AS "calculationPolicy",'],
  ] as const;
  for (const name of ["statementDetail", "statementPdfSource"]) {
    const marker = `export async function ${name}(`;
    if (text.split(marker).length !== 2) throw new Error(`CALC-1b missing or duplicate ${name}`);
    const start = text.indexOf(marker);
    const end = text.indexOf("\n}", start);
    if (end < 0) throw new Error(`CALC-1b missing end of ${name}`);
    const before = text.slice(start, end);
    const expected = name === "statementPdfSource" ? [...edits, ...pdfEdits] : edits;
    const after = expected.reduce<string>((out, [from, to]) => {
      if (out.split(from).length !== 2) throw new Error(`CALC-1b ${name} edit must apply exactly once`);
      return out.replace(from, to);
    }, before);
    text = text.slice(0, start) + after + text.slice(end);
  }
  return text;
}
export const withQueriesEdits = (baseline: string) => withCalc1bStatementQueriesEdits(withUx1207QueriesEdits(withB079S0aQueriesEdits(withB117QueriesEdits(withB124QueriesEdits(withB078QueriesEdits(baseline))))));

/**
 * B-117 (PR-061 a): the legacy readers show a tenant-withdrawn / tenant-replaced report truthfully, with the approved
 * neutral labels (已撤回／已修改), whatever the flag. Their byte-for-byte pins (b090-flag-off-sql-parity) apply exactly
 * these edits, each once: the flag-OFF tenant history component's status label map, and ui.tsx statusKey (legacy staff
 * payments list). Nothing else in either file may change.
 */
const once = (label: string, edits: ReadonlyArray<readonly [string, string]>) => (text: string) => edits.reduce((out, [from, to]) => {
  if (out.split(from).length - 1 !== 1) throw new Error(`B-117 ${label} edit does not apply exactly once: ${from.trim().slice(0, 60)}`);
  return out.replace(from, to);
}, text);
export const B117_TENANT_HISTORY_EDITS: ReadonlyArray<readonly [string, string]> = [[
  "({ submitted: t.submitted, confirmed: t.confirmed, rejected: t.rejected, reversed: t.reversed })[report.status]",
  "({ submitted: t.submitted, confirmed: t.confirmed, rejected: t.rejected, reversed: t.reversed, withdrawn: t.withdrawn, replaced: t.replaced } as Record<string, string>)[report.status]",
]];
export const withB117TenantHistoryEdits = once("tenant-payment-history.tsx", B117_TENANT_HISTORY_EDITS);
export const B117_UI_EDITS: ReadonlyArray<readonly [string, string]> = [[
  '    rejected: "i_pay_rejected",\n',
  '    rejected: "i_pay_rejected",\n    withdrawn: "i_pay_withdrawn",\n    replaced: "i_pay_replaced",\n',
]];
export const withB117UiEdits = once("ui.tsx", B117_UI_EDITS);
