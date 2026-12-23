import type { Client } from "pg";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { brandV3ReadForOrg } from "./brand-v3";
import { many, maybe, one, tx } from "./db";
import { FlowError } from "./errors";
import { toMinor } from "./money";
import { firstOpenMonth, previewOpenMonth } from "./owner-open-month";
import { requireOrgScope } from "./org-guard";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";
import { syncVacantOwnerExpense, TAIPOWER_BILL_DESCRIPTION } from "./utility-expense";

const MAX_BILL_MAJOR = 1_000_000_000;

/** MGT-198 (Ron 2026-12-22, 「每個物件不同」): who pays the Taipower bill, answered once per property. */
export type TaipowerPayer = "company" | "owner";
/** What a registration keeps: the answer it used, and the whole bill as typed (null: no bill entered yet). */
export type TaipowerRecord = { payer: TaipowerPayer; billMinor: number | null };

export const isTaipowerPayer = (value: unknown): value is TaipowerPayer => value === "company" || value === "owner";

/** Registrations made before MGT-198 have no record and keep their three owner expenses (「已登記的不變」). */
export function taipowerRecord(inputs: unknown): TaipowerRecord | null {
  const value = inputs && typeof inputs === "object" ? (inputs as { taipower?: unknown }).taipower : null;
  if (!value || typeof value !== "object") return null;
  const { payer, billMinor } = value as { payer?: unknown; billMinor?: unknown };
  if (!isTaipowerPayer(payer)) return null;
  return { payer, billMinor: typeof billMinor === "number" && Number.isSafeInteger(billMinor) ? billMinor : null };
}

export async function readTaipowerPayer(client: Client, orgId: string, propertyId: string): Promise<TaipowerPayer | null> {
  const row = await one<{ payer: string | null }>(client, "SELECT app.taipower_payer($1::uuid,$2::uuid) AS payer", [orgId, propertyId]);
  return isTaipowerPayer(row.payer) ? row.payer : null;
}

/** AC1: the first answer. A colleague's different answer in the meantime stays, and this one is refused. */
export async function answerTaipowerPayer(client: Client, orgId: string, propertyId: string, payer: TaipowerPayer) {
  const row = await one<{ payer: string | null }>(client, "SELECT app.set_taipower_payer($1::uuid,$2::uuid,$3,false) AS payer", [orgId, propertyId, payer]);
  if (row.payer !== payer) throw new FlowError("errors.taipowerAnswered");
}

/** AC2: an administrator changes the answer on the property page. Registrations already made keep theirs. */
export async function changeTaipowerPayer(session: Session, propertyId: string, payer: string) {
  session = await guardEffectiveSession(session, "props.edit");
  if (session.role !== "admin") throw new FlowError("errors.forbidden");
  if (!isUuid(propertyId) || !await brandV3ReadForOrg(session.orgId)) throw new FlowError("errors.notFound");
  if (!isTaipowerPayer(payer)) throw new FlowError("errors.taipowerPayer");
  return tx(session.userId, async client => withEffectiveAuthority(client, session, "props.edit", async () => {
    const before = await readTaipowerPayer(client, session.orgId, propertyId);
    if (before === payer) return { changed: false };
    try {
      await client.query("SELECT app.set_taipower_payer($1::uuid,$2::uuid,$3,true)", [session.orgId, propertyId, payer]);
    } catch (error) {
      if ((error as { code?: string }).code === "22023") throw new FlowError("errors.notFound");
      throw error;
    }
    return { changed: true };
  }), requireOrgScope(session));
}

export async function propertyTaipowerPayer(session: Session, propertyId: string) {
  session = await guardEffectiveSession(session, "props.view");
  return tx(session.userId, async client => withEffectiveAuthority(client, session, "props.view",
    async () => ({
      payer: await readTaipowerPayer(client, session.orgId, propertyId),
      // Rooms whose tenant pays Taipower directly aren't registered, so such a property is never asked (AC1).
      asked: (await one<{ asked: boolean }>(client, `SELECT EXISTS (SELECT 1 FROM units u LEFT JOIN rooms r ON r.unit_id = u.id AND r.archived_at IS NULL
        WHERE u.org_id = $1 AND u.property_id = $2 AND u.archived_at IS NULL AND coalesce(r.electricity_method, u.electricity_method) IN ('submeter','by_reading','even')) AS asked`, [session.orgId, propertyId])).asked,
    })), requireOrgScope(session));
}

/** The owners on the bill's last day; a company that started later has only links that begin after it, so then the first ones. */
async function ownersOn(client: Client, orgId: string, propertyId: string, day: string) {
  return (await many<{ id: string }>(client, `WITH links AS (SELECT po.owner_contact_id, po.effective_from FROM property_owners po JOIN properties p ON p.id = po.property_id AND p.org_id = $1
      WHERE po.property_id = $2 AND (po.effective_to IS NULL OR po.effective_to >= $3::date))
    SELECT DISTINCT owner_contact_id::text AS id FROM links WHERE effective_from <= greatest($3::date, (SELECT min(effective_from) FROM links)) ORDER BY 1`, [orgId, propertyId, day])).map(row => row.id);
}

/**
 * AC4: the first day of the LATER month the bill counts in, or null when it counts in its own. With `place` the owner
 * months are locked until commit: call it before touching invoices (see lockOwnerMonths).
 */
export async function taipowerReportMonth(client: Client, item: { orgId: string; propertyId: string; currency: string; day: string }, place: boolean) {
  const owners = await ownersOn(client, item.orgId, item.propertyId, item.day);
  const own = item.day.slice(0, 7);
  let month = own;
  if (owners.length) {
    // The expense stands in the report of every owner of the property, so the month must be open for all of them.
    for (let settled = false; !settled;) {
      const day = month === own ? item.day : `${month}-01`;
      settled = true;
      for (const ownerContactId of owners) {
        const ask = { orgId: item.orgId, ownerContactId, currency: item.currency.trim(), day };
        const open = place ? await firstOpenMonth(client, ask) : await previewOpenMonth(client, ask);
        if (open > month) { month = open; settled = false; }
      }
    }
  } else {
    // No owner, no report: only a closed month moves the bill.
    if (place) await client.query("SELECT app.lock_owner_months($1::uuid)", [item.orgId]);
    month = (await one<{ month: string }>(client, `SELECT to_char(greatest(date_trunc('month', $2::date::timestamp),
      (SELECT max(date_trunc('month', m.period_month::timestamp)) + interval '1 month' FROM month_closes m WHERE m.org_id = $1)), 'YYYY-MM') AS month`, [item.orgId, item.day])).month;
  }
  return month > own ? `${month}-01` : null;
}

/**
 * One Taipower bill per unit and day (also a constraint in the database), and no bill over days whose owner share was
 * already written the old way, before MGT-198. The lock is this module's own, taken after any registration lock and before the owner
 * months, so recording a bill and confirming a registration can wait for each other but never both ways.
 */
export async function assertTaipowerDaysFree(client: Client, bill: { orgId: string; unitId: string; from: string; to: string; runId: string | null }) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [bill.orgId, `taipower-bill:${bill.unitId}`]);
  const [taken] = await many<{ bill: boolean }>(client, `SELECT e.period_start IS NOT NULL AS bill FROM expenses e LEFT JOIN utility_allocation_runs r ON r.id = e.utility_run_id AND r.org_id = e.org_id
    WHERE e.org_id = $1 AND coalesce(r.unit_id, e.unit_id) = $2 AND e.status <> 'void' AND (e.period_start IS NOT NULL OR r.id IS NOT NULL)
      AND coalesce(e.period_start, r.period_start) <= $4::date AND coalesce(e.period_end, r.period_end) >= $3::date
      AND ($5::uuid IS NULL OR e.utility_run_id IS DISTINCT FROM $5::uuid) ORDER BY 1 DESC LIMIT 1`,
  [bill.orgId, bill.unitId, bill.from, bill.to, bill.runId]);
  if (taken) throw new FlowError(taken.bill ? "errors.taipowerBillExists" : "errors.taipowerOldShare");
}

/** The bill a registration wrote, whatever its text on 支出 says now. Null: none, or voided there. */
export async function registeredBill(client: Client, orgId: string, runId: string) {
  const row = await maybe<{ amount: string; month: string }>(client, `SELECT amount_minor::text AS amount, to_char(coalesce(report_month, incurred_on), 'YYYY-MM') AS month
    FROM expenses WHERE org_id = $1 AND utility_run_id = $2 AND period_start IS NOT NULL AND status <> 'void'`, [orgId, runId]);
  return row && { amountMinor: Number(row.amount), month: row.month };
}

export type TaipowerBillInput = { unitId: string; amountMajor: number; from: string; to: string };
const dayOk = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);

/** AC4b: the bill arrives after the tenants were charged. One owner expense for the whole bill, with its own first and last day. */
export async function recordTaipowerBill(session: Session, input: TaipowerBillInput) {
  session = await guardEffectiveSession(session, "leases.edit");
  if (session.role !== "admin" && session.role !== "manager") throw new FlowError("errors.forbidden");
  if (!isUuid(input.unitId) || !await brandV3ReadForOrg(session.orgId)) throw new FlowError("errors.notFound");
  if (!Number.isFinite(input.amountMajor) || input.amountMajor <= 0 || input.amountMajor > MAX_BILL_MAJOR) throw new FlowError("errors.amount");
  if (!dayOk(input.from) || !dayOk(input.to) || input.from > input.to || Date.parse(input.to) - Date.parse(input.from) > 366 * 86_400_000) throw new FlowError("errors.date");
  return tx(session.userId, async client => withEffectiveAuthority(client, session, "leases.edit", async () => {
    const unit = await maybe<{ property_id: string; currency: string }>(client, `SELECT u.property_id::text, p.currency FROM units u JOIN properties p ON p.id = u.property_id
      WHERE u.id = $1 AND u.org_id = $2 AND u.archived_at IS NULL AND p.archived_at IS NULL`, [input.unitId, session.orgId]);
    if (!unit) throw new FlowError("errors.notFound");
    if (await readTaipowerPayer(client, session.orgId, unit.property_id) !== "company") throw new FlowError("errors.taipowerOwnerPays");
    await assertTaipowerDaysFree(client, { orgId: session.orgId, unitId: input.unitId, from: input.from, to: input.to, runId: null });
    const reportMonth = await taipowerReportMonth(client, { orgId: session.orgId, propertyId: unit.property_id, currency: unit.currency, day: input.to }, true);
    await syncVacantOwnerExpense(client, session, { runId: null, propertyId: unit.property_id, unitId: input.unitId, currency: unit.currency,
      incurredOn: input.to, amountMinor: toMinor(input.amountMajor), description: TAIPOWER_BILL_DESCRIPTION,
      bill: { from: input.from, to: input.to, reportMonth } });
    return { reportMonth };
  }), requireOrgScope(session));
}

export type TaipowerEffect = TaipowerRecord & {
  tenantsMinor: number; currency: string;
  /** Month of the bill's last day, and the month it counts in (null for a viewer who can't see the owner's months). */
  billMonth: string; countsIn: string | null;
  /** AC4b: the bill for these days, entered on its own after the registration. */
  recorded: { amountMinor: number; from: string; to: string; countsIn: string } | null;
  /** AC7: an expense entered by hand that may be the same bill. */
  earlierExpense: { id: string; description: string; amountMinor: number } | null;
};
export type TaipowerView = { payer: TaipowerPayer | null; effect: TaipowerEffect | null };

/** What 電費登記 shows about the Taipower bill. Null outside 3.0. */
export async function taipowerView(session: Session, propertyId: string, runId: string | null): Promise<TaipowerView | null> {
  if (!await brandV3ReadForOrg(session.orgId)) return null;
  session = await guardEffectiveSession(session, "stmt.view");
  if (!isUuid(propertyId) || (runId !== null && !isUuid(runId))) throw new FlowError("errors.notFound");
  return tx(session.userId, async client => withEffectiveAuthority(client, session, "stmt.view", async () => {
    const payer = await readTaipowerPayer(client, session.orgId, propertyId);
    const run = runId && await maybe<{ id: string; unit_id: string; currency: string; from: string; to: string; status: string; inputs: unknown; tenants: string }>(client, `SELECT r.id::text, r.unit_id::text, r.currency::text, r.status::text,
        r.period_start::text AS from, r.period_end::text AS to, r.inputs,
        coalesce((SELECT sum(l.amount_minor) FROM utility_allocation_lines l WHERE l.run_id = r.id AND l.bearer = 'tenant'), 0)::text AS tenants
      FROM utility_allocation_runs r JOIN units u ON u.id = r.unit_id AND u.property_id = $3 WHERE r.id = $1 AND r.org_id = $2 AND r.status <> 'void'`, [runId, session.orgId, propertyId]);
    const kept = run ? taipowerRecord(run.inputs) : null;
    if (!run || !kept) return { payer, effect: null };
    const written = await registeredBill(client, session.orgId, run.id);
    // Once registered, what counts is the expense itself: its amount can be corrected on 支出, or the bill voided there.
    const record = kept.payer === "company" && run.status === "posted" ? { ...kept, billMinor: written?.amountMinor ?? null } : kept;
    const billMonth = run.to.slice(0, 7);
    const seesMonths = session.role === "admin" || session.role === "manager" || session.role === "accountant";
    const countsIn = record.payer !== "company" || !record.billMinor ? null : written ? written.month
      : seesMonths ? (await taipowerReportMonth(client, { orgId: session.orgId, propertyId, currency: run.currency, day: run.to }, false))?.slice(0, 7) ?? billMonth : null;
    const recorded = record.payer === "company" && !record.billMinor ? await maybe<{ amount: string; from: string; to: string; month: string }>(client, `SELECT amount_minor::text AS amount, period_start::text AS from, period_end::text AS to, to_char(coalesce(report_month, incurred_on), 'YYYY-MM') AS month
      FROM expenses WHERE org_id = $1 AND unit_id = $2 AND status <> 'void' AND utility_run_id IS NULL
        AND period_start <= $4::date AND period_end >= $3::date ORDER BY period_end DESC, id LIMIT 1`, [session.orgId, run.unit_id, run.from, run.to]) : null;
    // Typed by hand on 支出: category 水電, or 「台電」/「電費」 in the text; a water bill never counts.
    const earlier = record.payer === "company" ? await maybe<{ id: string; description: string; amount: string }>(client, `SELECT id::text, coalesce(nullif(btrim(description), ''), category) AS description, amount_minor::text AS amount
      FROM expenses WHERE org_id = $1 AND property_id = $2 AND status <> 'void' AND bill_to = 'owner' AND utility_run_id IS NULL AND period_end IS NULL
        AND date_trunc('month', incurred_on::timestamp) BETWEEN date_trunc('month', $3::date::timestamp) AND date_trunc('month', $4::date::timestamp)
        AND (category = 'utility' OR description ~ '台電|電費') AND coalesce(description, '') !~ '水費|自來水' ORDER BY incurred_on DESC, id LIMIT 1`, [session.orgId, propertyId, run.from, run.to]) : null;
    return { payer, effect: { ...record, billMinor: record.billMinor || null, tenantsMinor: Number(run.tenants), currency: run.currency.trim(), billMonth, countsIn,
      recorded: recorded && { amountMinor: Number(recorded.amount), from: recorded.from, to: recorded.to, countsIn: recorded.month },
      earlierExpense: earlier && { id: earlier.id, description: earlier.description, amountMinor: Number(earlier.amount) } } };
  }), requireOrgScope(session));
}
