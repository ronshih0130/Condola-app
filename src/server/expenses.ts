import { recordStoredFileUsage } from './usage-events';
import { guardEffectiveSession, withEffectiveAuthority } from "@/server/b017-custom-role-governance";
import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { maybe, many, one, tx } from "./db";
import { FlowError } from "./errors";
import { taipeiToday } from "./money";
import { normalizeIdempotencyKey } from "./lease-rules";
import { assertPerm } from "./perms";
import type { Session } from "./types";
import { requireOrgScope } from "./org-guard";
import { lockOwnerMonths } from "./owner-open-month";
import { expenseReportMonth, placeLateCost, reportStartSql } from "./payment-report-month";
import { MAX_EXPENSE_CENTS, parseAmountCents } from "./expense-amount";
import { expenseFigures } from "./expense-seen-rules";
import { BOOKED_STATUSES, repairCostBooking } from "./repair-cost-rules";
import { asService } from "./b109b-run-split";
import { writeAudit } from "./audit";
import { expenseVendors } from "./expense-vendor-rules";
import { VENDOR_LAST_ON_SQL, vendorLine } from "./vendor-line";
import { makeT } from "../i18n";

export { MAX_EXPENSE_CENTS, parseAmountCents };

/** Statuses the owner monthly statement includes. Keep this list in the SQL fragment below. */
export const STATEMENT_EXPENSE_STATUSES = ["approved", "posted"] as const;
export const STATEMENT_EXPENSE_STATUS_SQL = "status IN ('approved','posted')";

/** Same predicate as generateStatement and the partial index. bill_to stays owner. */
export const STATEMENT_EXPENSE_SQL = `${STATEMENT_EXPENSE_STATUS_SQL} AND bill_to = 'owner'`;

/** MGT-218-AC3: the whole cost of the repair this expense was booked for, when that cost is split. Only the amount, no word of the repair. */
export const SPLIT_COST_SQL = `(SELECT t.final_cost_minor::text FROM maintenance_tickets t WHERE t.org_id = expenses.org_id
  AND t.id = expenses.ticket_id AND t.expense_id = expenses.id AND t.cost_bearer = 'split')`;

export const EXPENSE_CATEGORIES = ["repair", "cleaning", "utility", "tax", "insurance", "other"] as const;

export const EXPENSE_STATUSES = ["draft", "submitted", "approved", "rejected", "posted", "void"] as const;

/** Repair drafts and other unposted rows staff can approve onto the books. */
export const APPROVABLE_EXPENSE_STATUSES = ["draft", "submitted", "rejected"] as const;

export function expenseCanBeApproved(status: string) {
  return (APPROVABLE_EXPENSE_STATUSES as readonly string[]).includes(status);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What 「計入屋主報表」 says: STATEMENT_EXPENSE_SQL, nothing else. A repair's own status decides nothing, so it isn't asked (MGT-218-AC4). */
export function expenseCountsOnStatement(status: string, billTo: string) {
  return billTo === "owner" && (STATEMENT_EXPENSE_STATUSES as readonly string[]).includes(status);
}

/** A month is closed when its YYYY-MM is on or before the latest month_closes row. */
export function monthIsClosed(isoDate: string, closedThrough: string | null) {
  if (!closedThrough) return false;
  return isoDate.slice(0, 7) <= closedThrough.slice(0, 7);
}

/** Major-unit string for an edit field. Whole amounts stay without a decimal. */
export function majorInput(minor: string | number) {
  const value = Number(minor) / 100;
  if (!Number.isFinite(value)) return "";
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(2);
}

export type ExpenseDraft = {
  propertyId: string;
  unitId?: string;
  category: string;
  /** Already integer cents, for callers that did not start from form text. */
  amountCents?: number;
  /** Form text. Parsed to cents inside normalizeExpense. */
  amountText?: string;
  incurredOn?: string;
  vendorName?: string;
  /** Which vendor of that name the form means. */
  vendorId?: string;
  /** The name `vendorId` was chosen for. Other than `vendorName`: the choice belongs to an earlier text of the field and doesn't count. */
  vendorFor?: string;
  /** Only for a change: the vendor the page showed when it was opened. The same one sent back means that nobody touched the field. */
  vendorShown?: { id: string; name: string };
  description?: string;
  receiptName?: string;
  /** One id per press of the form's button. A repeat of the same press returns the expense already recorded. */
  requestId?: string;
  /** The same press once more, because its answer got lost: an expense this person already recorded with this requestId is the answer, whatever it says by now. */
  again?: boolean;
  /** Only for a change: the figures the page showed when it was opened (expenseFigures). */
  seen?: string;
};

type NormalizedExpense = {
  propertyId: string;
  unitId: string;
  category: string;
  amount: number;
  incurredOn: string | null;
  vendorName: string;
  description: string;
  receiptName: string;
};

const vendorText = (value: string | undefined) => (value ?? "").trim().slice(0, 200);

export function normalizeExpense(input: ExpenseDraft, allowCategory?: string): NormalizedExpense {
  const propertyId = input.propertyId.trim();
  const unitId = (input.unitId ?? "").trim();
  const category = input.category.trim();
  const vendorName = vendorText(input.vendorName);
  const description = (input.description ?? "").trim().slice(0, 2000);
  const receiptName = (input.receiptName ?? "").trim().slice(0, 180);
  if (!UUID.test(propertyId)) throw new FlowError("errors.required");
  if (unitId && !UUID.test(unitId)) throw new FlowError("errors.notFound");
  const known = (EXPENSE_CATEGORIES as readonly string[]).includes(category);
  if (!category || (!known && category !== allowCategory)) throw new FlowError("errors.required");
  let incurredOn: string | null = null;
  if (input.incurredOn !== undefined) {
    const value = input.incurredOn.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new FlowError("errors.required");
    incurredOn = value;
  }
  const amount = input.amountText !== undefined ? parseAmountCents(input.amountText) : input.amountCents;
  if (amount === undefined || !Number.isInteger(amount) || amount <= 0 || amount > MAX_EXPENSE_CENTS) {
    throw new FlowError("errors.expenseAmount");
  }
  return { propertyId, unitId, category, amount, incurredOn, vendorName, description, receiptName };
}

export type ExpenseListRow = {
  id: string;
  property_id: string;
  property_name: string;
  unit_id: string | null;
  unit_label: string | null;
  category: string;
  description: string;
  currency: string;
  amount_minor: string;
  incurred_on: string;
  status: string;
  bill_to: string;
  vendor_name: string | null;
  vendor_id?: string | null;
  receipt_name: string | null;
  ticket_id: string | null;
  ticket_number: string | null;
  included: boolean;
  /** MGT-218: who pays and what it cost, as saved on the repair it was made from. */
  repair_payer?: string | null;
  repair_cost?: string | null;
  /** The last day of a Taipower bill (MGT-198). */
  period_end?: string | null;
};

export type ExpenseDetail = ExpenseListRow & {
  on_issued: boolean;
  month_closed: boolean;
  /** MGT-198-AC4: first day of the later month it counts in; null: its own month. */
  report_month?: string | null;
  /** Set for a Taipower bill: its date and property are fixed. */
  period_start?: string | null;
  /** YYYY-MM of the owner's first report, when the expense is dated before it and counts there or later. */
  report_start?: string | null;
};

type ChoiceProperty = { id: string; name: string; archiveState: "active" | "archived" };
type ChoiceUnit = { id: string; property_id: string; label: string; property_name: string; archiveState: "active" | "archived" | "inherited" };

function day(value: string) {
  return value.slice(0, 10);
}

async function setReason(client: Client, reason: string) {
  await client.query(`SELECT set_config('app.change_reason', $1, true)`, [reason.slice(0, 500)]);
}

async function closedThrough(client: Client, orgId: string) {
  const row = await maybe<{ m: string | null }>(
    client,
    `SELECT max(period_month)::text AS m FROM month_closes WHERE org_id = $1`,
    [orgId],
  );
  return row?.m ? day(row.m) : null;
}

async function loadProperty(client: Client, orgId: string, propertyId: string, allowArchived = false) {
  const row = await maybe<{ id: string; currency: string }>(
    client,
    `SELECT id::text, currency FROM properties WHERE id = $1 AND org_id = $2 AND (archived_at IS NULL OR $3::boolean)`,
    [propertyId, orgId, allowArchived],
  );
  if (!row) throw new FlowError("errors.notFound");
  return row;
}

async function loadUnit(client: Client, orgId: string, propertyId: string, unitId: string, allowArchived = false) {
  if (!unitId) return null;
  const row = await maybe<{ id: string }>(
    client,
    `SELECT id::text FROM units
      WHERE id = $1 AND org_id = $2 AND property_id = $3 AND (archived_at IS NULL OR $4::boolean)`,
    [unitId, orgId, propertyId, allowArchived],
  );
  if (!row) throw new FlowError("errors.notFound");
  return row.id;
}

/** The vendors a form offers: the active ones, and of a saved expense its own also when that one is archived. `name`: only those. */
async function vendorRows(client: Client, orgId: string, own: string | null, name: string | null = null) {
  return many<{ id: string; name: string; same: boolean }>(client,
    `SELECT id::text, display_name AS name, count(*) OVER (PARTITION BY display_name) > 1 AS same FROM contacts
      WHERE org_id = $1 AND ((is_vendor AND archived_at IS NULL) OR id = $2::uuid) AND ($3::text IS NULL OR display_name = $3)
      ORDER BY display_name, created_at, id`, [orgId, own, name]);
}

/** The same for the form, with a line for each of several with one name. Only for those are the trade, the last job and the phone read. */
async function vendorChoices(client: Client, session: Session, own: string | null) {
  const rows = await vendorRows(client, session.orgId, own), same = rows.filter((row) => row.same).map((row) => row.id), t = makeT(session.locale);
  const more = new Map(same.length ? (await many<{ id: string; phone: string | null; trade: string | null; last_on: string | null }>(client,
    `SELECT c.id::text, c.phone_e164 AS phone, c.vendor_trade AS trade, ${VENDOR_LAST_ON_SQL} AS last_on FROM contacts c WHERE c.org_id = $1 AND c.id = ANY($2::uuid[])`,
    [session.orgId, same])).map((row) => [row.id, row]) : []);
  return expenseVendors(rows.map((row) => ({ ...row, phone: more.get(row.id)?.phone ?? null })),
    ({ id }, name) => vendorLine({ name, trade: more.get(id)?.trade ?? "", lastOn: more.get(id)?.last_on ?? null }, t));
}

/** The id a form sends for its vendor, or "". */
function vendorIdOf(input: ExpenseDraft) {
  const id = (input.vendorId ?? "").trim();
  return UUID.test(id) && (input.vendorFor === undefined || vendorText(input.vendorFor) === vendorText(input.vendorName)) ? id : "";
}

/** The vendor with this id, while it is one of this company's; `own` is who is stored on a saved expense. */
const vendorById = (client: Client, orgId: string, id: string, own: string | null) => maybe<{ id: string }>(client,
  "SELECT id::text FROM contacts WHERE org_id = $1 AND id = $2 AND (is_vendor OR id = $3::uuid)", [orgId, id, own]);

/** The vendor a form means. The id decides, also when that vendor was renamed or archived meanwhile; `own` is who is stored on a saved expense. */
async function chosenVendor(client: Client, orgId: string, input: ExpenseDraft, own: string | null = null) {
  const name = vendorText(input.vendorName), id = vendorIdOf(input), shown = input.vendorShown;
  // Untouched: whoever is stored stays, also under a new name, archived, or chosen by somebody else meanwhile.
  if (shown && vendorText(shown.name) === name && (!id || id === shown.id)) return own;
  if (!name) return null;
  const chosen = id ? await vendorById(client, orgId, id, own) : null;
  if (chosen) return chosen.id;
  const rows = await vendorRows(client, orgId, own, name), meant = rows.length > 1 ? rows.find((row) => row.id === own) : rows[0];
  if (meant) return meant.id;
  // Several have that name and nobody said which: the form asks, and here nobody guesses.
  if (rows.length) throw new FlowError("errors.vendorChoose", { vendor: rows[0].id });
  return vendorIdFor(client, orgId, name);
}

async function vendorIdFor(client: Client, orgId: string, name: string) {
  if (!name) return null;
  const existing = await maybe<{ id: string }>(
    client,
    `SELECT id::text FROM contacts
      WHERE org_id = $1 AND is_vendor AND archived_at IS NULL AND display_name = $2
      ORDER BY created_at
      LIMIT 1`,
    [orgId, name],
  );
  if (existing) return existing.id;
  const created = await one<{ id: string }>(
    client,
    `INSERT INTO contacts (org_id, is_vendor, display_name) VALUES ($1, true, $2) RETURNING id::text`,
    [orgId, name],
  );
  return created.id;
}

async function insertReceipt(client: Client, session: Session, name: string) {
  const file = await one<{ id: string }>(
    client,
    `INSERT INTO files (org_id, storage_bucket, storage_path, file_name, mime_type, size_bytes, uploaded_by)
     VALUES ($1, 'receipts', $2, $3, 'text/plain', $4, $5) RETURNING id::text`,
    [session.orgId, `demo/${randomUUID()}.txt`, name, Buffer.byteLength(name), session.userId],
  );
  await recordStoredFileUsage(client, session.orgId, file.id);
  return file.id;
}

async function firstOpenDay(client: Client, orgId: string) {
  const closed = await closedThrough(client, orgId);
  const today = taipeiToday();
  if (!closed || today.slice(0, 7) > closed.slice(0, 7)) return today;
  const [year, month] = closed.slice(0, 7).split("-").map(Number);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return `${nextYear}-${String(nextMonth).padStart(2, "0")}-01`;
}

/** Owner-billed expenses only. Posts expense debit and owner_payable credit. */
async function postLedger(
  client: Client,
  session: Session,
  row: { expenseId: string; propertyId: string; currency: string; incurred: string; memo: string; amount: number },
) {
  const txn = await one<{ id: string }>(
    client,
    `INSERT INTO ledger_transactions (
       org_id, property_id, kind, currency, effective_date, description, source_table, source_id, created_by
     ) VALUES ($1,$2,'expense',$3,$4,$5,'expenses',$6,$7) RETURNING id::text`,
    [session.orgId, row.propertyId, row.currency, row.incurred, row.memo, row.expenseId, session.userId],
  );
  await client.query(
    `INSERT INTO ledger_entries (org_id, transaction_id, account, amount_minor, currency, property_id, memo)
     VALUES ($1,$2,'expense',$3,$4,$5,$6), ($1,$2,'owner_payable',$7,$4,$5,$6)`,
    [session.orgId, txn.id, row.amount, row.currency, row.propertyId, row.memo, -row.amount],
  );
  await client.query(`UPDATE expenses SET ledger_transaction_id = $2 WHERE id = $1 AND org_id = $3`, [
    row.expenseId,
    txn.id,
    session.orgId,
  ]);
}

async function onIssuedStatement(client: Client, orgId: string, expenseId: string) {
  const row = await maybe<{ linked: boolean }>(
    client,
    `SELECT EXISTS (
       SELECT 1 FROM owner_statement_lines l
       JOIN owner_statements s ON s.id = l.statement_id
       WHERE l.expense_id = $1 AND s.org_id = $2 AND s.status <> 'void'
     ) OR app.staff_expense_in_correction($1) AS linked`,
    [expenseId, orgId],
  );
  return Boolean(row?.linked);
}

/** Repair `t` names expense `e` as its own. */
const EXPENSE_REPAIR_SQL = "t.org_id = e.org_id AND t.expense_id = e.id";

const LIST_SQL = `SELECT e.id::text, e.property_id::text, p.name AS property_name,
            e.unit_id::text,
            CASE
              WHEN u.label IS NOT NULL AND rm.label IS NOT NULL THEN u.label || ' · ' || rm.label
              ELSE coalesce(u.label, rm.label)
            END AS unit_label,
            e.category, coalesce(e.description, '') AS description,
            e.currency, e.amount_minor::text, e.incurred_on::text, e.report_month::text, e.period_start::text, e.period_end::text,
            CASE WHEN e.report_month IS NOT NULL THEN ${reportStartSql("e.org_id", "e.property_id", "e.currency", "e.incurred_on")} END AS report_start, e.status::text, e.bill_to::text,
            c.display_name AS vendor_name, c.id::text AS vendor_id, f.file_name AS receipt_name,
            e.ticket_id::text, t.ticket_number::text AS ticket_number,
            CASE WHEN ${EXPENSE_REPAIR_SQL} THEN t.cost_bearer::text END AS repair_payer,
            CASE WHEN ${EXPENSE_REPAIR_SQL} THEN t.final_cost_minor::text END AS repair_cost
       FROM expenses e
       JOIN properties p ON p.id = e.property_id
       LEFT JOIN units u ON u.id = e.unit_id
       LEFT JOIN contacts c ON c.id = e.vendor_contact_id
       LEFT JOIN files f ON f.id = e.receipt_file_id
       LEFT JOIN maintenance_tickets t ON t.id = e.ticket_id AND t.org_id = e.org_id
       LEFT JOIN rooms rm ON rm.id = t.room_id`;

function mapRow(row: Omit<ExpenseListRow, "included" | "incurred_on"> & { incurred_on: string }): ExpenseListRow {
  const incurred_on = day(row.incurred_on);
  return {
    ...row,
    incurred_on,
    included: expenseCountsOnStatement(row.status, row.bill_to),
  };
}

export async function expenseFormOptions(session: Session, expenseId?: string) {
  session = await guardEffectiveSession(session, "exp.add");
  assertPerm(session, "exp.add");
  if (expenseId !== undefined && !UUID.test(expenseId)) throw new FlowError("errors.notFound");
  return tx(session.userId, async (client) => withEffectiveAuthority(client, session, "exp.add", async () => {
    const stored = expenseId ? await maybe<{ property_id: string; unit_id: string | null; vendor_id: string | null }>(client,
      `SELECT property_id::text, unit_id::text, vendor_contact_id::text AS vendor_id FROM expenses WHERE org_id = $1 AND id = $2`, [session.orgId, expenseId]) : null;
    if (expenseId && !stored) throw new FlowError("errors.notFound");
    const properties = await many<ChoiceProperty>(
      client,
      `SELECT id::text, name, CASE WHEN archived_at IS NULL THEN 'active' ELSE 'archived' END AS "archiveState" FROM properties WHERE org_id = $1 AND (archived_at IS NULL OR id = $2::uuid) ORDER BY name`,
      [session.orgId, stored?.property_id ?? null],
    );
    const units = await many<ChoiceUnit>(
      client,
      `SELECT u.id::text, u.property_id::text, u.label, p.name AS property_name,
              CASE WHEN u.archived_at IS NOT NULL THEN 'archived' WHEN p.archived_at IS NOT NULL THEN 'inherited' ELSE 'active' END AS "archiveState"
         FROM units u
         JOIN properties p ON p.id = u.property_id AND p.org_id = u.org_id
        WHERE u.org_id = $1 AND ((u.archived_at IS NULL AND p.archived_at IS NULL) OR (u.id = $2::uuid AND u.property_id = $3::uuid))
        ORDER BY p.name, u.label`,
      [session.orgId, stored?.unit_id ?? null, stored?.property_id ?? null],
    );
    const vendors = await vendorChoices(client, session, stored?.vendor_id ?? null);
    return { properties, units, vendors };
  }), requireOrgScope(session));
}

export async function listExpenses(
  session: Session,
  filters: { propertyId?: string; unitId?: string; status?: string } = {},
) {
  session = await guardEffectiveSession(session, "exp.add");
  assertPerm(session, "exp.add");
  const propertyId = filters.propertyId && UUID.test(filters.propertyId) ? filters.propertyId : null;
  const unitId = filters.unitId && UUID.test(filters.unitId) ? filters.unitId : null;
  const status = (EXPENSE_STATUSES as readonly string[]).includes(filters.status ?? "") ? filters.status : null;
  return tx(session.userId, async (client) => withEffectiveAuthority(client, session, "exp.add", async () => {
    const rows = await many<Omit<ExpenseListRow, "included">>(
      client,
      `${LIST_SQL}
        WHERE e.org_id = $1
          AND ($2::uuid IS NULL OR e.property_id = $2)
          AND ($3::uuid IS NULL OR e.unit_id = $3)
          AND ($4::text IS NULL OR e.status::text = $4)
        ORDER BY e.incurred_on DESC, e.created_at DESC`,
      [session.orgId, propertyId, unitId, status],
    );
    return rows.map((row) => mapRow(row));
  }), requireOrgScope(session));
}

export async function getExpense(session: Session, expenseId: string): Promise<ExpenseDetail | null> {
  session = await guardEffectiveSession(session, "exp.add");
  assertPerm(session, "exp.add");
  if (!UUID.test(expenseId)) return null;
  return tx(session.userId, async (client) => withEffectiveAuthority(client, session, "exp.add", async () => {
    const row = await maybe<Omit<ExpenseListRow, "included">>(
      client,
      `${LIST_SQL} WHERE e.org_id = $1 AND e.id = $2`,
      [session.orgId, expenseId],
    );
    if (!row) return null;
    const mapped = mapRow(row);
    const closed = await closedThrough(client, session.orgId);
    return {
      ...mapped,
      on_issued: await onIssuedStatement(client, session.orgId, expenseId),
      month_closed: monthIsClosed(countsIn(mapped), closed),
    };
  }), requireOrgScope(session));
}

/** `changed`: the retried press had recorded this expense, and it was changed or voided since. */
export async function createExpense(session: Session, input: ExpenseDraft): Promise<{ expenseId: string; incurred: string; changed?: boolean }> {
  session = await guardEffectiveSession(session, "exp.add");
  assertPerm(session, "exp.add");
  const fields = normalizeExpense(input);
  const request = normalizeIdempotencyKey(input.requestId);
  if (!request.ok) throw new FlowError("errors.required");
  return tx(session.userId, async (client) => withEffectiveAuthority(client, session, "exp.add", async () => {
    await setReason(client, "expense_create");
    let id = request.value ?? randomUUID();
    if (request.value) {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('expense-create:' || $1 || ':' || $2, 0))`, [session.orgId, id]);
      const chosen = vendorIdOf(input), prior = await priorPress(client, session, id, fields, chosen ? (await vendorById(client, session.orgId, chosen, null))?.id : undefined);
      if (prior?.own && input.again) return { expenseId: id, incurred: prior.incurred, changed: !prior.same };
      if (prior?.same) return { expenseId: id, incurred: prior.incurred };
      if (prior) id = randomUUID();
    }
    const property = await loadProperty(client, session.orgId, fields.propertyId);
    const unitId = await loadUnit(client, session.orgId, fields.propertyId, fields.unitId);
    const incurred = fields.incurredOn ?? (await firstOpenDay(client, session.orgId));
    const reportMonth = await placeLateCost(client, { orgId: session.orgId, propertyId: fields.propertyId, currency: property.currency, day: incurred });
    const closed = await closedThrough(client, session.orgId);
    if (monthIsClosed(reportMonth ?? incurred, closed)) throw new FlowError("errors.monthClosed");
    const vendorId = await chosenVendor(client, session.orgId, input);
    const receiptId = fields.receiptName ? await insertReceipt(client, session, fields.receiptName) : null;
    const memo = fields.description || fields.category;
    const expense = await one<{ id: string }>(
      client,
      `INSERT INTO expenses (
         id, org_id, property_id, unit_id, vendor_contact_id, category, description, currency, amount_minor,
         incurred_on, paid_by, bill_to, receipt_file_id, status, approved_by, approved_at, created_by, report_month
       ) VALUES (
         $12,$1,$2,$3,$4,$5,NULLIF($6, ''),$7,$8,$9,'manager_firm','owner',$10,'posted',$11,now(),$11,$13::date
       ) RETURNING id::text`,
      [
        session.orgId,
        fields.propertyId,
        unitId,
        vendorId,
        fields.category,
        fields.description,
        property.currency,
        fields.amount,
        incurred,
        receiptId,
        session.userId,
        id,
        reportMonth,
      ],
    );
    await postLedger(client, session, {
      expenseId: expense.id,
      propertyId: fields.propertyId,
      currency: property.currency,
      incurred: reportMonth ?? incurred,
      memo,
      amount: fields.amount,
    });
    return { expenseId: expense.id, incurred };
  }), requireOrgScope(session));
}

/** The expense this press already recorded. `same` is false once it was voided or edited, or when the form says something else. `own`: this person recorded it. */
async function priorPress(client: Client, session: Session, id: string, fields: NormalizedExpense, vendorId = "") {
  return maybe<{ same: boolean; own: boolean; incurred: string }>(
    client,
    `SELECT e.incurred_on::text AS incurred, coalesce(e.created_by = $3, false) AS own,
            (e.status <> 'void' AND e.created_by = $3 AND e.property_id = $4 AND e.unit_id IS NOT DISTINCT FROM NULLIF($5, '')::uuid
             AND e.category = $6 AND e.amount_minor = $7 AND ($8::date IS NULL OR e.incurred_on = $8::date)
             AND coalesce(e.description, '') = $9 AND CASE WHEN $12 = '' THEN coalesce(c.display_name, '') = $10 ELSE e.vendor_contact_id::text = $12 END AND coalesce(f.file_name, '') = $11) AS same
       FROM expenses e
       LEFT JOIN contacts c ON c.id = e.vendor_contact_id
       LEFT JOIN files f ON f.id = e.receipt_file_id
      WHERE e.id = $1 AND e.org_id = $2`,
    [id, session.orgId, session.userId, fields.propertyId, fields.unitId, fields.category, fields.amount, fields.incurredOn,
      fields.description, fields.vendorName, fields.receiptName, vendorId],
  );
}

type StoredExpense = {
  id: string;
  property_id: string;
  unit_id: string | null;
  vendor_contact_id: string | null;
  status: string;
  amount_minor: string;
  incurred_on: string;
  ledger_transaction_id: string | null;
  category: string;
  bill_to: string;
  currency: string;
  description: string | null;
  ticket_id: string | null;
  /** Set only on a Taipower bill. */
  period_start: string | null;
  report_month: string | null;
};

/** The month a row counts in: a late Taipower bill keeps its real date and counts later (MGT-198-AC4). */
const countsIn = (row: { incurred_on: string; report_month?: string | null }) => row.report_month ?? row.incurred_on;

async function loadStored(client: Client, orgId: string, expenseId: string) {
  const row = await maybe<StoredExpense>(
    client,
    `SELECT id::text, property_id::text, unit_id::text, vendor_contact_id::text, status::text, amount_minor::text, incurred_on::text,
            ledger_transaction_id::text, category, bill_to::text, currency, description, ticket_id::text, report_month::text,
            period_start::text
       FROM expenses WHERE id = $1 AND org_id = $2
       FOR UPDATE`,
    [expenseId, orgId],
  );
  if (!row) throw new FlowError("errors.notFound");
  return { ...row, incurred_on: day(row.incurred_on) };
}

/**
 * Holds that repair until commit, so nobody changes its payer or cost meanwhile. After the owner months, before the expense: everybody
 * locks a repair before its expense. As service_role, because an accountant may change expenses and not repairs; the caller has
 * checked the right to change expenses.
 */
async function lockRepair(client: Client, orgId: string, expenseId: string) {
  return asService(client, () => maybe<{ id: string; payer: string; cost: string | null }>(client,
    `SELECT t.id::text, t.cost_bearer::text AS payer, t.final_cost_minor::text AS cost
       FROM maintenance_tickets t JOIN expenses e ON ${EXPENSE_REPAIR_SQL}
      WHERE e.id = $1 AND e.org_id = $2 FOR UPDATE OF t`, [expenseId, orgId]));
}

/** MGT-218-AC5: 「實際費用」 on that repair follows its expense. Only this column, for the reason above, with its own audit line. */
async function setRepairCost(client: Client, session: Session, expenseId: string, repair: { id: string; cost: string | null }, cost: number) {
  await asService(client, async () => {
    const written = await client.query(
      `UPDATE maintenance_tickets t SET final_cost_minor = $4 FROM expenses e
        WHERE ${EXPENSE_REPAIR_SQL} AND t.id = $1 AND t.org_id = $2 AND e.id = $3`, [repair.id, session.orgId, expenseId, cost]);
    if (written.rowCount !== 1) throw new FlowError("errors.notFound");
    await writeAudit(session.orgId, session.userId, "repair_cost_from_expense",
      { ticketId: repair.id, expenseId, fromMinor: repair.cost === null ? null : Number(repair.cost), costMinor: cost }, client);
  });
}

export async function updateExpense(session: Session, expenseId: string, input: ExpenseDraft) {
  session = await guardEffectiveSession(session, "exp.add");
  assertPerm(session, "exp.add");
  if (!UUID.test(expenseId)) throw new FlowError("errors.notFound");
  return tx(session.userId, async (client) => withEffectiveAuthority(client, session, "exp.add", async () => {
    await lockOwnerMonths(client, session.orgId);
    const repair = await lockRepair(client, session.orgId, expenseId);
    const current = await loadStored(client, session.orgId, expenseId);
    if (current.status === "void") throw new FlowError("errors.expenseVoid");
    const fields = normalizeExpense(input, current.category);
    await setReason(client, "expense_update");
    const closed = await closedThrough(client, session.orgId);
    if (monthIsClosed(countsIn(current), closed)) throw new FlowError("errors.monthClosed");
    const incurred = fields.incurredOn ?? current.incurred_on;
    // MGT-237-AC1: a page left open must not put old figures back. The same change sent twice is no clash.
    const stored = expenseFigures({ propertyId: current.property_id, unitId: current.unit_id, category: current.category, amount: Number(current.amount_minor), day: current.incurred_on });
    if (input.seen && input.seen !== stored && stored !== expenseFigures({ ...fields, day: incurred })) throw new FlowError("errors.expenseChanged");
    // MGT-198-AC4: unit and period say which bill this is, and its date gave it the month it counts in.
    if (current.period_start && (incurred !== current.incurred_on || fields.propertyId !== current.property_id || (fields.unitId || null) !== current.unit_id)) {
      throw new FlowError("errors.taipowerBillFixed");
    }
    const sameProperty = fields.propertyId === current.property_id;
    const sameTarget = sameProperty && (fields.unitId || null) === current.unit_id;
    const property = await loadProperty(client, session.orgId, fields.propertyId, sameTarget);
    const unitId = await loadUnit(client, session.orgId, fields.propertyId, fields.unitId, sameTarget);
    if (sameProperty) property.currency = current.currency;
    // The same date and property keep the month they were given; anything else is placed again. A draft is placed on every edit and once more on approval.
    const reportMonth = sameProperty && incurred === current.incurred_on && (current.period_start || !expenseCanBeApproved(current.status)) ? current.report_month
      : current.bill_to !== "owner" ? null : await placeLateCost(client, { orgId: session.orgId, propertyId: fields.propertyId, currency: property.currency, day: incurred });
    if (monthIsClosed(reportMonth ?? incurred, closed)) throw new FlowError("errors.monthClosed");
    const financial =
      fields.amount !== Number(current.amount_minor) ||
      incurred !== current.incurred_on ||
      fields.propertyId !== current.property_id;
    // MGT-218-AC6: utilities are paid from the money for utilities first (CALC-S3), so moving a cost into or out of them changes the owner's amount too.
    const utilityChange = (fields.category === "utility") !== (current.category === "utility");
    if ((financial || utilityChange) && (await onIssuedStatement(client, session.orgId, expenseId))) {
      throw new FlowError(financial ? "errors.expenseLocked" : "errors.expenseCategoryLocked");
    }
    // MGT-218-AC5: once booked, the repair's cost follows. Of a split cost this is the owner's part, and the repair keeps the whole.
    const corrected = repair && BOOKED_STATUSES.includes(current.status) && fields.amount !== Number(current.amount_minor) ? repair : null;
    const ownerPart = corrected?.payer === "split" && current.bill_to === "owner";
    if (ownerPart && corrected?.cost && fields.amount >= Number(corrected.cost)) throw new FlowError("errors.ownerPart");
    const vendorId = await chosenVendor(client, session.orgId, input, current.vendor_contact_id);
    const receiptId = fields.receiptName ? await insertReceipt(client, session, fields.receiptName) : null;
    const ownerLedger = current.bill_to === "owner" && (current.status === "posted" || Boolean(current.ledger_transaction_id));
    if (financial && ownerLedger && current.ledger_transaction_id) {
      const reversed = await maybe<{ id: string }>(
        client,
        `SELECT id::text FROM ledger_transactions WHERE reverses_transaction_id = $1 LIMIT 1`,
        [current.ledger_transaction_id],
      );
      if (!reversed) await client.query(`SELECT post_reversal($1::uuid, $2)`, [current.ledger_transaction_id, "expense_update"]);
    }
    const updated = await client.query(
      `UPDATE expenses SET
         property_id = $2,
         unit_id = $3,
         vendor_contact_id = $4,
         category = $5,
         description = NULLIF($6, ''),
         currency = $7,
         amount_minor = $8,
         incurred_on = $9,
         report_month = $12::date,
         receipt_file_id = COALESCE($10::uuid, receipt_file_id)
       WHERE id = $1 AND org_id = $11 AND status <> 'void'`,
      [
        expenseId,
        fields.propertyId,
        unitId,
        vendorId,
        fields.category,
        fields.description,
        property.currency,
        fields.amount,
        incurred,
        receiptId,
        session.orgId,
        reportMonth,
      ],
    );
    if (updated.rowCount !== 1) throw new FlowError("errors.expenseVoid");
    if (financial && ownerLedger) {
      await postLedger(client, session, {
        expenseId,
        propertyId: fields.propertyId,
        currency: property.currency,
        incurred: reportMonth ?? incurred,
        memo: fields.description || fields.category,
        amount: fields.amount,
      });
    }
    if (corrected && !ownerPart) await setRepairCost(client, session, expenseId, corrected, fields.amount);
    return { expenseId };
  }), { orgId: session.orgId, environment: session.environment });
}

/** Returns the repair it was for, where its cost can be booked again. */
export async function voidExpense(session: Session, expenseId: string, reason: string) {
  session = await guardEffectiveSession(session, "exp.add");
  assertPerm(session, "exp.add");
  const note = reason.trim();
  if (!UUID.test(expenseId)) throw new FlowError("errors.notFound");
  if (!note) throw new FlowError("errors.required");
  return tx(session.userId, async (client) => withEffectiveAuthority(client, session, "exp.add", async () => {
    // A report being issued either holds this cost already or waits and leaves it out.
    await lockOwnerMonths(client, session.orgId);
    const current = await loadStored(client, session.orgId, expenseId);
    if (current.status === "void") throw new FlowError("errors.expenseVoid");
    if (await onIssuedStatement(client, session.orgId, expenseId)) throw new FlowError("errors.expenseLocked");
    const closed = await closedThrough(client, session.orgId);
    if (monthIsClosed(countsIn(current), closed)) throw new FlowError("errors.monthClosed");
    await setReason(client, note);
    if (current.bill_to === "owner" && current.ledger_transaction_id) {
      const reversed = await maybe<{ id: string }>(
        client,
        `SELECT id::text FROM ledger_transactions WHERE reverses_transaction_id = $1 LIMIT 1`,
        [current.ledger_transaction_id],
      );
      if (!reversed) await client.query(`SELECT post_reversal($1::uuid, $2)`, [current.ledger_transaction_id, note]);
    }
    const updated = await client.query(
      `UPDATE expenses SET status = 'void', ticket_id = NULL WHERE id = $1 AND org_id = $2 AND status <> 'void'`,
      [expenseId, session.orgId],
    );
    if (updated.rowCount !== 1) throw new FlowError("errors.expenseVoid");
    await releaseRepairLink(client, session.orgId, expenseId, current.ticket_id);
    return { ticketId: current.ticket_id };
  }), { orgId: session.orgId, environment: session.environment });
}

/** Drop this row's repair link and point the ticket at another open expense, if that column exists. */
async function releaseRepairLink(client: Client, orgId: string, expenseId: string, ticketId: string | null) {
  if (!ticketId) return;
  const column = await maybe<{ ok: boolean }>(
    client,
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'maintenance_tickets' AND column_name = 'expense_id'
     ) AS ok`,
  );
  if (!column?.ok) return;
  const next = await maybe<{ id: string }>(
    client,
    `SELECT id::text FROM expenses
      WHERE org_id = $1 AND ticket_id = $2 AND id <> $3 AND status <> 'void'
      ORDER BY created_at DESC
      LIMIT 1`,
    [orgId, ticketId, expenseId],
  );
  await client.query(`UPDATE maintenance_tickets SET expense_id = $3::uuid WHERE org_id = $1 AND expense_id = $2`, [
    orgId,
    expenseId,
    next?.id ?? null,
  ]);
}

/**
 * The posted expense of a confirmed vendor cost, for whoever pays it. Only an owner's cost gets a ledger entry, as on approval.
 * The date stays the real one. When its month is closed, or the owner pays and that owner's report is delivered, it counts in the next open month.
 */
export async function insertPostedRepairExpense(
  client: Client,
  session: Session,
  input: {
    propertyId: string;
    unitId: string | null;
    ticketId: string;
    vendorName: string;
    /** The vendor who had the job. Without one the name decides. */
    vendorId?: string | null;
    description: string;
    currency: string;
    amountCents: number;
    incurredOn: string;
    billTo: "owner" | "tenant" | "manager";
  },
) {
  session = await guardEffectiveSession(session, "exp.add");
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0 || input.amountCents > MAX_EXPENSE_CENTS) {
    throw new FlowError("errors.expenseAmount");
  }
  const reportMonth = await expenseReportMonth(client, { orgId: session.orgId, propertyId: input.propertyId, currency: input.currency, day: input.incurredOn }, true, input.billTo === "owner");
  await setReason(client, "repair_vendor_confirm");
  const vendorId = input.vendorId ?? await vendorIdFor(client, session.orgId, input.vendorName);
  const description = input.description.trim().slice(0, 2000);
  const expense = await one<{ id: string }>(
    client,
    `INSERT INTO expenses (
       org_id, property_id, unit_id, ticket_id, vendor_contact_id,
       category, description, currency, amount_minor, incurred_on,
       paid_by, bill_to, status, approved_by, approved_at, created_by, report_month
     ) VALUES (
       $1,$2,$3,$4,$5,
       'repair', NULLIF($6, ''), $7, $8, $9::date,
       'manager_firm', $12::cost_bearer, 'posted', $10, now(), $10, $11::date
     ) RETURNING id::text`,
    [
      session.orgId,
      input.propertyId,
      input.unitId,
      input.ticketId,
      vendorId,
      description,
      input.currency.trim(),
      input.amountCents,
      input.incurredOn,
      session.userId,
      reportMonth,
      input.billTo,
    ],
  );
  if (input.billTo === "owner") await postLedger(client, session, {
    expenseId: expense.id,
    propertyId: input.propertyId,
    currency: input.currency.trim(),
    incurred: reportMonth ?? input.incurredOn,
    memo: description || "repair",
    amount: input.amountCents,
  });
  return { expenseId: expense.id, incurred: input.incurredOn };
}

/**
 * Move a repair draft (or a submitted/rejected row) to posted.
 * Owner-billed rows get a ledger entry so they match a new staff expense.
 * ticket_id is left as the repair recorded it.
 * `seenPayer` is who pays on the page. `ownerPart` is form text, read only for a split cost.
 */
export async function approveExpense(session: Session, expenseId: string, choice: { seenPayer: string; ownerPart?: string }) {
  session = await guardEffectiveSession(session, "exp.add");
  assertPerm(session, "exp.add");
  if (!UUID.test(expenseId)) throw new FlowError("errors.notFound");
  return tx(session.userId, async (client) => withEffectiveAuthority(client, session, "exp.add", async () => {
    await lockOwnerMonths(client, session.orgId);
    const repair = await lockRepair(client, session.orgId, expenseId);
    const current = await loadStored(client, session.orgId, expenseId);
    if (current.status === "void") throw new FlowError("errors.expenseVoid");
    if (!expenseCanBeApproved(current.status)) throw new FlowError("errors.expenseState");
    // Until approval the payer is the one now chosen on the repair, whoever changed it there.
    const payer = repair?.payer ?? current.bill_to, cost = Number(current.amount_minor);
    if (choice.seenPayer !== payer) throw new FlowError("errors.expensePayerChanged");
    if (payer === "undecided") throw new FlowError("errors.expensePayerApprove");
    // Compared whole, before the owner's part of a split cost is taken.
    if (repair && repair.cost !== null && Number(repair.cost) !== cost) throw new FlowError("errors.repairCostDiffers");
    const booking = repairCostBooking(payer, cost, choice.ownerPart ?? "");
    current.bill_to = booking.billTo;
    current.report_month = current.bill_to !== "owner" ? null : current.period_start ? current.report_month
      : await placeLateCost(client, { orgId: session.orgId, propertyId: current.property_id, currency: current.currency, day: current.incurred_on });
    const closed = await closedThrough(client, session.orgId);
    if (monthIsClosed(countsIn(current), closed)) throw new FlowError("errors.monthClosed");
    await setReason(client, "expense_approve");
    const updated = await client.query(
      `UPDATE expenses
          SET status = 'posted', bill_to = $5::cost_bearer, approved_by = $3, approved_at = now(), report_month = $6::date, amount_minor = $7
        WHERE id = $1 AND org_id = $2
          AND status = ANY($4::expense_status[])`,
      [expenseId, session.orgId, session.userId, APPROVABLE_EXPENSE_STATUSES, current.bill_to, current.report_month, booking.amount],
    );
    if (updated.rowCount !== 1) throw new FlowError("errors.expenseState");
    if (current.bill_to === "owner" && !current.ledger_transaction_id) {
      await postLedger(client, session, {
        expenseId,
        propertyId: current.property_id,
        currency: current.currency.trim(),
        incurred: countsIn(current),
        memo: current.description?.trim() || current.category,
        amount: booking.amount,
      });
    }
    if (repair && repair.cost === null) await setRepairCost(client, session, expenseId, repair, cost);
    return { expenseId, ticketId: current.ticket_id };
  }), requireOrgScope(session));
}

/** Statements shortcut: receipt required, category repair, date is the first open day. */
export async function addExpense(
  session: Session,
  input: { propertyId: string; description: string; amountText: string; receiptName: string; requestId?: string },
) {
  session = await guardEffectiveSession(session, "exp.add");
  assertPerm(session, "exp.add");
  const description = input.description.trim();
  const receiptName = input.receiptName.trim();
  const amountText = input.amountText.trim();
  if (!description || !receiptName || !amountText) throw new FlowError("errors.required");
  return createExpense(session, {
    propertyId: input.propertyId,
    category: "repair",
    description,
    amountText,
    receiptName,
    requestId: input.requestId,
  });
}
