/**
 * B-078 CEO ruling 2026-11-21 16:55 PST (a): a cash payment is never a bank-match candidate. The legacy /m/bank page
 * readers in queries.ts gain exactly these edits. Byte-for-byte pins of queries.ts (today-v3, b090 flag-off parity)
 * apply them to their baseline, each exactly once, so any other change to queries.ts still fails those pins.
 */
export const B078_QUERIES_EDITS: ReadonlyArray<readonly [string, string]> = [
  // listMatches: the suggestions shown with an approve button.
  [
    "        WHERE s.org_id = $1 AND s.status = 'suggested'\n        ORDER BY s.score DESC, s.created_at DESC`,",
    "        WHERE s.org_id = $1 AND s.status = 'suggested'\n          AND p.method IS DISTINCT FROM 'cash'\n        ORDER BY s.score DESC, s.created_at DESC`,",
  ],
  // latestUnmatchedPayment: the payment the import sample row is built to match.
  [
    "        WHERE org_id = $1 AND bank_transaction_id IS NULL AND status IN ('submitted','confirmed')\n        ORDER BY created_at DESC LIMIT 1`,",
    "        WHERE org_id = $1 AND bank_transaction_id IS NULL AND status IN ('submitted','confirmed')\n          AND method IS DISTINCT FROM 'cash'\n        ORDER BY created_at DESC LIMIT 1`,",
  ],
];

export function withB078QueriesEdits(text: string): string {
  return B078_QUERIES_EDITS.reduce((out, [from, to]) => {
    if (out.split(from).length - 1 !== 1) throw new Error(`B-078 queries.ts edit does not apply exactly once: ${from.trim().slice(0, 60)}`);
    return out.replace(from, to);
  }, text);
}

/**
 * bankBoard (bank-matching.ts): its payment list and its suggestions exclude cash. SQL-trace parity tests against an
 * older bankBoard apply exactly these clause insertions to the baseline statements.
 */
export const B078_BANK_BOARD_EDITS: ReadonlyArray<readonly [string, string]> = [
  ["AND p.status IN ('submitted','confirmed') ORDER BY p.paid_on DESC,p.id", "AND p.status IN ('submitted','confirmed') AND p.method IS DISTINCT FROM 'cash' ORDER BY p.paid_on DESC,p.id"],
  ["WHERE s.org_id=$1 AND s.status='suggested' AND p.bank_transaction_id IS NULL AND p.status IN ('submitted','confirmed')", "WHERE s.org_id=$1 AND s.status='suggested' AND p.bank_transaction_id IS NULL AND p.status IN ('submitted','confirmed') AND p.method IS DISTINCT FROM 'cash'"],
];

/** Applies the bankBoard edits to one SQL statement; returns how many applied (a statement matches at most one). */
export function withB078BankBoardSql(sql: string): { sql: string; applied: number } {
  let applied = 0;
  for (const [from, to] of B078_BANK_BOARD_EDITS) {
    if (sql.includes(from) && !sql.includes(to)) { sql = sql.replace(from, to); applied += 1; }
  }
  return { sql, applied };
}
