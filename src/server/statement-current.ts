import type { Client } from "pg";
import { makeT } from "@/i18n";
import { withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { FlowError } from "./errors";
import { isUuid } from "./repair-rules";
import { reconcileSnapshot } from "./owner-net-ledger-rules";
import type { Session } from "./types";

export type StatementLine = { line_type: string; description: string | null; amount: string };
type Identity = { versionId: string | null; versionNo: number };
export type Figures = Identity & {
  opening: string; rent: string; directRent: string | null; other: string; fee: string;
  expenses: string; payouts: string; closing: string; prepayDraws: string;
  deposit: string | null; calculationPolicy: string | null;
};
type Header = {
  id: string; owner_id: string; owner_name: string; period_start: string;
  period_end: string; currency: string; status: string;
};
type History = Figures & { lines: StatementLine[] };
type Document = History & { properties: string; addresses: string[] };
type Roster = Figures & { properties: string; feeRule: string | null };
type Projection = { list: Figures; detail: Document; roster: Roster };
type Mode = keyof Projection;
const unavailable = () => new FlowError("Statement unavailable");

export function monetarySnapshot(row: Figures) {
  return {
    opening_minor: row.opening, company_rent_minor: row.rent, direct_rent_minor: row.directRent ?? "0",
    other_income_minor: row.other, management_fee_minor: row.fee, expenses_minor: row.expenses,
    payouts_minor: row.payouts, closing_minor: row.closing, prepay_draws_minor: row.prepayDraws,
    calculation_policy: row.calculationPolicy,
  };
}

/** D8: a denied row is omitted. An unreadable or malformed row aborts the
 * entire read. In particular, [] is a valid corrected set of lines. */
export function checkStatement<T extends Figures>(row: T, withLines: boolean, session: Session): T {
  if (!row || !Number.isSafeInteger(row.versionNo) || row.versionNo < 1 ||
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
  ids: readonly string[] | null = null, month?: string) {
  if (session.needsSandbox || !["staff", "owner"].includes(session.kind)) return [];
  const { rows } = await withEffectiveReadAuthority(client, session, "stmt.view", () =>
    client.query<Header & { doc: Projection[M] | null }>(
      `SELECT s.id::text, s.owner_contact_id::text AS owner_id, c.display_name AS owner_name,
              s.period_start::text, s.period_end::text, s.currency, s.status::text,
              app.statement_document(s.id,$2,$3,$4) AS doc
         FROM public.owner_statements s JOIN public.contacts c ON c.org_id=s.org_id AND c.id=s.owner_contact_id
        WHERE s.org_id=$1 AND s.status<>'void' AND ($5::uuid[] IS NULL OR s.id=ANY($5::uuid[]))
          AND ($6::date IS NULL OR s.period_start=$6::date)
        ORDER BY s.period_start DESC,c.display_name,s.currency,s.id`,
      [session.orgId, session.kind, session.sessionId, mode, ids, month ? month+"-01" : null]));
  return rows.flatMap(({ doc, ...header }) => {
    if (doc === null) return [];
    const checked = checkStatement(doc, mode === "detail", session);
    if (mode !== "list" && (!("properties" in checked) || typeof checked.properties !== "string")) throw unavailable();
    if (mode === "detail" && (!("addresses" in checked) || !Array.isArray(checked.addresses) ||
        checked.addresses.some(a => typeof a !== "string"))) throw unavailable();
    return [{ ...header, ...checked }];
  });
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
