import type { Client } from "pg";
import { b087Enabled } from "./b087-report-guard";
import { FlowError } from "./errors";

/**
 * B-078 (MGT-143-AC4, CAP-M-49): the staff record-payment path may say how the money came in.
 * - No `method` (every caller before B-078) keeps the legacy behaviour byte for byte: `zelle` for USD,
 *   `bank_transfer` for TWD, last five required for TWD, and the same B-010 retry digest.
 * - `cash` is staff only, needs effective brand_v3, takes no last five (stored NULL).
 * - `bank_transfer` is the legacy default made explicit, so it resolves to `zelle` for USD (selected default).
 * The tenant branch refuses any method; see recordPayment in domain.ts.
 */
export type RecordMethod = "bank_transfer" | "cash";
export type StoredRecordMethod = "bank_transfer" | "cash" | "zelle";

/** Body fields come from `/api/flows` as `never`, so the value is checked here. Only an absent key is "no method". */
export function parseRecordMethod(raw: unknown): RecordMethod | undefined {
  if (raw === undefined) return undefined;
  if (raw === "cash" || raw === "bank_transfer") return raw;
  throw new FlowError("errors.generic");
}

export function legacyRecordMethod(currency: string): "zelle" | "bank_transfer" {
  return currency === "USD" ? "zelle" : "bank_transfer";
}

export function resolveRecordMethod(currency: string, method: RecordMethod | undefined): StoredRecordMethod {
  return method === "cash" ? "cash" : legacyRecordMethod(currency);
}

/** Last five: required (five digits) only for a TWD transfer, as before; must be empty for cash. */
export function assertRecordLast5(currency: string, method: RecordMethod | undefined, last5: unknown): void {
  if (method === "cash") {
    if (last5 !== undefined && last5 !== "") throw new FlowError("errors.generic");
    return;
  }
  if (currency === "TWD" && !/^\d{5}$/.test(last5 as string)) throw new FlowError("errors.last5");
}

/**
 * B-010 retry digest payload. The legacy object is unchanged; `method` is added only when the stored method
 * differs from the legacy default (that is, only for cash), so every stored command digest stays valid.
 */
export function recordDigestPayload(
  input: { leaseId: string; paidOn: string; last5: string; reference: string; proxyOwnerConfirmed?: boolean; proxyOwnerContactId?: string; proxyPayeeBankAccountId?: string },
  amount: number,
  currency: string,
  method: RecordMethod | undefined,
): Record<string, unknown> {
  const payload = { leaseId: input.leaseId, amount, paidOn: input.paidOn, last5: input.last5, reference: input.reference,
    ...(input.proxyOwnerConfirmed !== undefined ? { proxyOwnerConfirmed: input.proxyOwnerConfirmed } : {}),
    ...(input.proxyOwnerContactId !== undefined ? { proxyOwnerContactId: input.proxyOwnerContactId } : {}),
    ...(input.proxyPayeeBankAccountId !== undefined ? { proxyPayeeBankAccountId: input.proxyPayeeBankAccountId } : {}) };
  const stored = resolveRecordMethod(currency, method);
  return stored === legacyRecordMethod(currency) ? payload : { ...payload, method: stored };
}

/**
 * A present method needs the org's effective brand_v3, read in the caller's transaction before any write.
 * A missing org row, a query failure or flag OFF all refuse with errors.generic. No method: no read at all.
 */
export async function assertRecordMethodAllowed(
  client: Client,
  orgId: string,
  method: RecordMethod | undefined,
  read: (client: Client, orgId: string) => Promise<boolean> = b087Enabled,
): Promise<void> {
  if (method === undefined) return;
  let enabled: boolean;
  try {
    enabled = await read(client, orgId);
  } catch {
    throw new FlowError("errors.generic");
  }
  if (!enabled) throw new FlowError("errors.generic");
}
