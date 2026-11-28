/**
 * B-011 MGT-110 S-b (MGT-110-AC1, Round 33): the flag-gated 押金 entry on the lease page.
 * Reverse exactly these edits, each exactly once, so any other change still fails the byte-for-byte pin.
 */
export const B011_DEPOSIT_ENTRY_EDITS: ReadonlyArray<readonly [string, string]> = [
  ["", 'import { receiptsEnabled } from "@/server/b011-receipts";\n'],
  ["", '  // MGT-110-AC8: no deposit entry while either presentation or deposit flag is OFF.\n' +
    '  const depositEntry = tab === "summary" && session.kind === "staff" && can(session, "pay.record")\n' +
    '    && await brandV3EnabledForOrg(session.orgId) && await receiptsEnabled(session);\n'],
  ["", '      {depositEntry && <Link className="btn sec" href={`/m/leases/${id}/deposit`}>押金</Link>}\n'],
];

/** The current lease page minus exactly the deposit entry edits (each must be present once). */
export function withoutB011DepositEntryEdits(text: string): string {
  return B011_DEPOSIT_ENTRY_EDITS.reduce((out, [from, to]) => {
    if (out.split(to).length - 1 !== 1) throw new Error(`B-011 deposit entry edit does not apply exactly once: ${to.trim().slice(0, 60)}`);
    return out.replace(to, from);
  }, text);
}

/**
 * B-011 R3-MO (MGT-168, Round 30): the settlement entry on the lease summary. The component gates itself
 * on deposit_settlement + brand_v3 (OFF test: b073 'settlement-r3mo/entry'); reverse exactly these lines.
 */
export const B011_R3MO_ENTRY_EDITS: ReadonlyArray<readonly [string, string]> = [
  ["", 'import { SettlementEntry } from "@/components/v3/settlement-r3mo/entry";\n'],
  ["", '      {tab === "summary" ? <SettlementEntry session={session} leaseId={id} /> : null}\n'],
];

/** The lease page minus exactly the R3-MO settlement entry lines (each must be present once). */
export function withoutB011R3moEntryEdits(text: string): string {
  return B011_R3MO_ENTRY_EDITS.reduce((out, [from, to]) => {
    if (out.split(to).length - 1 !== 1) throw new Error(`B-011 R3-MO entry edit does not apply exactly once: ${to.trim().slice(0, 60)}`);
    return out.replace(to, from);
  }, text);
}
