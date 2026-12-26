import type { Client } from "pg";
import { makeT } from "@/i18n";
import { withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { FlowError } from "./errors";
import { isUuid } from "./repair-rules";
import { reconcileSnapshot } from "./owner-net-ledger-rules";
import type { SettledLine } from "@/i18n/lanes/brand-v3-settled-report";
import type { CorrectionNote } from "./correction-notes";
import type { SettledOpen } from "./statement-settled";
import type { Session } from "./types";

/** `date` is the day of a cost (MGT-213-AC1). */
export type StatementLine = SettledLine & { line_type: string; description: string | null; amount: string; date?: string | null;
  /** MGT-198-AC8h: a correction of an earlier report, and what this one should take of it. */ due?: string; correction?: CorrectionNote;
  /** MGT-218-AC3: only the owner's part of a cost that is split, as the report was issued. */ ownerPart?: boolean };
type Identity = { versionId: string | null; versionNo: number };
export type Figures = Identity & {
  opening: string; rent: string; directRent: string | null; other: string; fee: string;
  expenses: string; payouts: string; closing: string; prepayDraws: string;
  deposit: string | null; calculationPolicy: string | null;
  /** How the fee was set when this version was issued. The deduction is stored separately. */
  feeKind?: string | null; feePercentBp?: string | null;
  feeHybridMode?: string | null;
  feeFixedMinor?: string | null;
  /** MGT-213-AC5: less than the full fee was deducted from this version. Null when it did not store that. */
  feeLimited?: boolean | null;
  /** MGT-236-AC15: the part of the fee that comes back at other terms than this report's. Absent when there is none. */
  feeReturned?: string | null;
};
type Header = {
  id: string; owner_id: string; owner_name: string; period_start: string;
  period_end: string; currency: string; status: string;
};
type History = Figures & { lines: StatementLine[] };
type Document = History & { properties: string; addresses: string[];
  /** MGT-236-AC12: rent that later reports still take back, as this version was issued. */ settledOpen?: Omit<SettledOpen, "net">[];
  /** MGT-236-AC15 */ settledTaken?: string[] };
type Roster = Figures & { properties: string; feeRule: string | null };
type Projection = { list: Figures; detail: Document; properties: Document; roster: Roster };
export type UnavailableStatement = Header & { unavailable: true } & { [K in keyof Figures]?: never };
type Mode = keyof Projection;
type Current<M extends Mode> = Projection[M] & { unavailable?: false };
type StatementRow<M extends Mode> = (Header & Current<M>) | UnavailableStatement;
const unavailable = () => new FlowError("Statement unavailable");

export function monetarySnapshot(row: Figures) {
  return {
    opening_minor: row.opening, company_rent_minor: row.rent, direct_rent_minor: row.directRent ?? "0",
    other_income_minor: row.other, management_fee_minor: row.fee, expenses_minor: row.expenses,
    payouts_minor: row.payouts, closing_minor: row.closing, prepay_draws_minor: row.prepayDraws,
    calculation_policy: row.calculationPolicy,
  };
}

/** D8: validate a single projection. An empty corrected set of lines is valid. */
export function checkStatement<T extends Figures>(row: T, withLines: boolean, session: Session): T {
  if (!row || typeof row !== "object" || "unavailable" in row || !Number.isSafeInteger(row.versionNo) || row.versionNo < 1 ||
      (row.versionNo === 1 ? row.versionId !== null : !row.versionId || !isUuid(row.versionId) || row.directRent == null || row.deposit == null) ||
      (row.deposit !== null && (typeof row.deposit !== "string" || !/^-?\d+$/.test(row.deposit))) ||
      (row.calculationPolicy !== null && typeof row.calculationPolicy !== "string") ||
      !reconcileSnapshot(monetarySnapshot(row))) throw unavailable();
  if (withLines) {
    if (!("lines" in row) || !Array.isArray(row.lines)) throw unavailable();
    const sums = new Map<string, bigint>();
    for (const line of row.lines as StatementLine[]) {
      if (!line || typeof line.line_type !== "string" || typeof line.amount !== "string" ||
          !/^-?\d+$/.test(line.amount) || (line.description !== null && typeof line.description !== "string")) throw unavailable();
      sums.set(line.line_type, (sums.get(line.line_type) ?? BigInt(0)) + BigInt(line.amount));
      if (line.description === null && session.kind === "owner") line.description = makeT(session.locale)("i_tenant_hidden");
    }
    // Legacy v1 may predate itemization. Never accept an incomplete correction.
    if (row.versionId !== null) {
      const expected = { rent: row.rent, other_income: row.other, management_fee: row.fee, expense: row.expenses };
      for (const [key, total] of Object.entries(expected)) {
        if ((sums.get(key) ?? BigInt(0)) !== BigInt(total)) throw unavailable();
        sums.delete(key);
      }
      if (sums.size) throw unavailable();
    }
  }
  return row;
}

/** One SQL snapshot per batch. Only immutable versioned projections supply
 * money. The RLS join supplies identifiers and the current contact label. */
export async function resolveStatements<M extends Mode>(client: Client, session: Session, mode: M,
  ids: readonly string[] | null = null, month?: string): Promise<StatementRow<M>[]> {
  const projection = mode === "properties" ? "detail" : mode;
  if (session.needsSandbox || !["staff", "owner"].includes(session.kind)) return [];
  const { rows } = await withEffectiveReadAuthority(client, session, "stmt.view", () =>
    client.query<Header & { doc: Current<M> | { unavailable: true } | null }>(
      `SELECT s.id::text, s.owner_contact_id::text AS owner_id, c.display_name AS owner_name,
              s.period_start::text, s.period_end::text, s.currency, s.status::text,
              app.statement_document(s.id,$2,$3,$4) AS doc
         FROM public.owner_statements s JOIN public.contacts c ON c.org_id=s.org_id AND c.id=s.owner_contact_id
        WHERE s.org_id=$1 AND s.status<>'void' AND ($5::uuid[] IS NULL OR s.id=ANY($5::uuid[]))
          AND ($6::date IS NULL OR s.period_start=$6::date)
        ORDER BY s.period_start DESC,c.display_name,s.currency,s.id`,
      [session.orgId, session.kind, session.sessionId, projection, ids, month ? month+"-01" : null]));
  const result: StatementRow<M>[] = [];
  for (const { doc, ...header } of rows) {
    if (doc === null) continue; // Denied, not even a placeholder.
    try {
      if (doc?.unavailable) throw unavailable();
      const checked = checkStatement(doc, projection === "detail", session);
      if (projection !== "list" && (!("properties" in checked) || typeof checked.properties !== "string")) throw unavailable();
      if (projection === "detail" && (!("addresses" in checked) || !Array.isArray(checked.addresses) ||
          checked.addresses.some(a => typeof a !== "string"))) throw unavailable();
      result.push({ ...header, ...checked });
    } catch (error) {
      // A single document (including PDF) must still refuse. Batched property
      // lookups use the same projection, even when the final batch has one id.
      if (!(error instanceof FlowError) || (mode === "detail" && ids?.length === 1)) throw error;
      result.push({ ...header, unavailable: true });
    }
  }
  return result;
}

/** MGT-27: history is separately scoped per version. Older totals-only
 * corrections have no readable detail. They are never a current document. */
export async function statementHistory(client: Client, session: Session, id: string, versions: string[]) {
  const history = new Map<string | null, History>();
  if (session.needsSandbox || !["staff", "owner"].includes(session.kind)) return history;
  const { rows } = await withEffectiveReadAuthority(client, session, "stmt.view", () =>
    client.query<{ version: string | null; doc: History | null }>(
      `SELECT version, app.statement_document($1,$2,$3,'history',version) AS doc
         FROM unnest($4::uuid[]) AS ids(version)`, [id, session.kind, session.sessionId, [null, ...versions]]));
  for (const { version, doc } of rows) {
    if (!doc || "unavailable" in doc) continue;
    if (doc.versionId !== version) throw unavailable();
    history.set(version, checkStatement(doc, true, session));
  }
  return history;
}
