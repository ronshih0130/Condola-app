/**
 * B-079 S0a / R12-ACC-TENANTS (Design Session round 12, hub 3ee27b8; Ron 2026-11-22 decision 2): the legacy lease page
 * reader (leaseDetail, queries.ts) returns no tenant email, and no demo LINE id, to an accountant. Byte-for-byte pins of
 * queries.ts (today-v3, b090 flag-off parity) apply exactly this edit once, after the earlier reviewed sets, so any
 * other change to queries.ts still fails those pins. The lease page renders the same markup (an empty email line).
 */
export const B079_S0A_QUERIES_EDITS: ReadonlyArray<readonly [string, string]> = [
  [
    "              c.email,\n              c.line_user_id,\n",
    "              -- S0a / R12-ACC-TENANTS: no tenant email (or demo LINE id) for an accountant; admin/manager unchanged.\n              CASE WHEN app.has_role(l.org_id, '{accountant}') THEN NULL ELSE c.email END AS email,\n              CASE WHEN app.has_role(l.org_id, '{accountant}') THEN NULL ELSE c.line_user_id END AS line_user_id,\n",
  ],
];

export function withB079S0aQueriesEdits(text: string): string {
  return B079_S0A_QUERIES_EDITS.reduce((out, [from, to]) => {
    if (out.split(from).length - 1 !== 1) throw new Error(`B-079 S0a queries.ts edit does not apply exactly once: ${from.trim().slice(0, 60)}`);
    return out.replace(from, to);
  }, text);
}
