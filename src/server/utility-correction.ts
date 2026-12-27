import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { BILL_DAYS, isDay, periodDays, periodFrom, type BillPeriod } from "../lib/bill-period";
import { asService } from "./b109b-run-split";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { brandV3ReadForOrg } from "./brand-v3";
import { many, maybe, one, tx } from "./db";
import { FlowError } from "./errors";
import { addDays, monthBounds } from "./money";
import { requireOrgScope } from "./org-guard";
import { lockOwnerMonths } from "./owner-open-month";
import { assertPerm } from "./perms";
import { isUuid } from "./repair-rules";
import { readTaipowerView, registeredBill, type TaipowerEffect } from "./taipower-bill";
import { assertStaff, type Session } from "./types";
import { REREGISTERED_REASON } from "./utility-expense";
import type { ReviewOrder } from "./utility-last-reading";
import { confirmUtilityRun, prepareUtilityRun, utilityRunDetail, type CorrectionTransaction, type UtilityRunDetail, type UtilityRunInput } from "./utility-posting";

/** MGT-220-AC1: correct the month's registration, or register the sums of the unit's two meters in its place. */
export type Again = "correct" | "second";
/** What the page showed after 試算. `voided`: the Taipower bill of the registration that this one leaves out (AC4). */
type Shown = { detail: UtilityRunDetail; effect: TaipowerEffect | null; voided: number | null; inputs: { order?: ReviewOrder } };
export type ElectricityReview = Shown & { id: string; again: Again; typed: UtilityRunInput };

/** The registration of exactly these days, of the unit's meter in use. A draft is none. */
async function registration(client: Client, orgId: string, unitId: string, { start, end }: BillPeriod) {
  return maybe<{ id: string }>(client, `SELECT r.id::text FROM utility_allocation_runs r JOIN meters m ON m.org_id = r.org_id AND m.id = r.meter_id
    WHERE r.org_id = $1 AND r.unit_id = $2 AND r.period_start = $3::date AND r.period_end = $4::date AND r.status IN ('posted', 'pending_repost') AND m.utility = 'electricity' AND m.room_id IS NULL AND m.archived_at IS NULL`, [orgId, unitId, start, end]);
}

/** The registration and its costs as they are: anything else by the time of 確認登記電費 means that the page showed something else. */
const stateOf = async (client: Client, orgId: string, runId: string) => (await one<{ state: string }>(client, `SELECT md5(concat_ws('|', r.status, r.computed_at, r.approved_at, r.inputs,
    (SELECT string_agg(concat_ws(':', e.id, e.amount_minor, e.status), ',' ORDER BY e.id) FROM expenses e WHERE e.org_id = r.org_id AND e.utility_run_id = r.id))) AS state
  FROM utility_allocation_runs r WHERE r.org_id = $1 AND r.id = $2`, [orgId, runId])).state;

/** The corrected month as it stands in this transaction. */
async function shownNow(within: CorrectionTransaction, session: Session, runId: string, bill: number | null): Promise<Shown> {
  const { client } = within;
  const detail = await utilityRunDetail(session, runId, within);
  if (!detail) throw new FlowError("errors.notFound");
  const { effect } = await readTaipowerView(client, session, detail.run.property_id, runId);
  const { inputs } = await one<{ inputs: Shown["inputs"] }>(client, "SELECT inputs FROM utility_allocation_runs WHERE org_id = $1 AND id = $2", [session.orgId, runId]);
  return { detail, effect, inputs, voided: bill !== null && effect?.payer === "company" && !effect.billMinor ? bill : null };
}

/** What a person decided on: who pays how much for what, and what the owner bears. */
const figures = ({ detail, effect }: Shown) => JSON.stringify([detail.run.total, detail.rateMajor, detail.adjustments.publicAmountMinor, detail.adjustments.publicUnpriced, detail.adjustments.billGapMinor, detail.adjustments.remainderMinor, effect?.payer, effect?.billMinor, effect?.countsIn,
  detail.lines.map(line => [line.room_id, line.lease_id, line.bearer, line.amount, line.usage, line.previousKwh, line.currentKwh, line.rateMajor].join("|")).sort()]);

/**
 * 試算 in 3.0. A month without a registration gets a draft, as before. For a registered one the whole correction is worked out, also up
 * to 確認登記電費, and taken back: what would be refused there is refused here (AC7), and nothing has changed (AC2). `review` is what
 * 確認登記電費 is pressed for: these figures, and no later 試算 of the month.
 */
export async function reviewElectricity(session: Session, input: UtilityRunInput, again?: string): Promise<{ runId: string; review: string }> {
  session = await guardEffectiveSession(session, "leases.edit");
  const v3 = await brandV3ReadForOrg(session.orgId);
  if (!v3) throw new FlowError("errors.notFound");
  if (!isUuid(input.unitId)) throw new FlowError("errors.notFound");
  // MGT-198-AC4c: the days are typed from the Taipower bill.
  const period = { start: input.periodStart, end: input.periodEnd };
  if (!isDay(period.start) || !isDay(period.end)) throw new FlowError("errors.date");
  if (period.end < period.start) throw new FlowError("errors.billDaysOrder");
  if (periodDays(period) > BILL_DAYS) throw new FlowError("errors.billDaysLong");
  const found = await tx(session.userId, client => withEffectiveAuthority(client, session, "leases.edit", () => registration(client, session.orgId, input.unitId, period)), requireOrgScope(session));
  if (!found) {
    const review = randomUUID();
    return { ...await prepareUtilityRun(session, input, { review }), review };
  }
  if (again !== "correct" && again !== "second") throw new FlowError("errors.utilityAgain");
  const typed = { ...input, sourceRunId: found.id, twoMeters: again === "second" || input.twoMeters === true };
  return tx(session.userId, client => withEffectiveAuthority(client, session, "leases.edit", async () => {
    await lockOwnerMonths(client, session.orgId); // first of all, as 確認登記電費 does
    const base = await stateOf(client, session.orgId, found.id), bill = await registeredBill(client, session.orgId, found.id);
    await client.query("SAVEPOINT utility_review");
    const within = { client, v3 };
    await prepareUtilityRun(session, typed, within);
    const { detail, ...rest } = await shownNow(within, session, found.id, bill?.amountMinor ?? null);
    try {
      await confirmUtilityRun(session, found.id, within);
    } catch (error) {
      // Somebody corrected the month while this 試算 waited for its turn: it was typed over the registration before that.
      const { code, message } = error as { code?: string; message?: string };
      if (code === "23514" && message === "reposted audit already recorded for this run") throw new FlowError("errors.utilityStale");
      // MGT-219: two months from one figure are refused at 確認登記電費, beside this review.
      if (!(error instanceof FlowError && error.key === "errors.utilityOrder")) throw error;
    }
    await client.query("ROLLBACK TO SAVEPOINT utility_review");
    // Names stay out of the table; the page reads them from the leases.
    const shown = { ...rest, detail: { ...detail, lines: detail.lines.map(line => ({ ...line, tenant: null })), correctionSpaces: [] } };
    const id = await asService(client, async () => {
      await client.query("DELETE FROM app.utility_reviews WHERE org_id = $1 AND run_id = $2 AND reviewed_at < now() - interval '7 days'", [session.orgId, found.id]);
      return (await one<{ id: string }>(client, "INSERT INTO app.utility_reviews(org_id, run_id, base, typed, shown, reviewed_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id::text",
        [session.orgId, found.id, base, JSON.stringify({ ...typed, again }), JSON.stringify(shown), session.userId])).id;
    });
    return { runId: found.id, review: id };
  }), requireOrgScope(session));
}

type Row = { base: string; typed: UtilityRunInput & { again: Again }; shown: Shown };
const reviewRow = (client: Client, orgId: string, runId: string, id: string) => asService(client, () => maybe<Row>(client, "SELECT base, typed, shown FROM app.utility_reviews WHERE org_id = $1 AND run_id = $2 AND id = $3", [orgId, runId, id]));

/** 確認登記電費 for the 試算 `id`. For a registered month: the correction and its confirmation, both or neither. */
export async function confirmElectricityReview(session: Session, runId: string, id: string) {
  session = await guardEffectiveSession(session, "leases.edit");
  const v3 = isUuid(runId) && isUuid(id) && await brandV3ReadForOrg(session.orgId);
  if (!v3) throw new FlowError("errors.notFound");
  const corrected = await tx(session.userId, client => withEffectiveAuthority(client, session, "leases.edit", async () => {
    await lockOwnerMonths(client, session.orgId);
    const row = await reviewRow(client, session.orgId, runId, id);
    if (!row) {
      // Pressed twice: this one is registered already.
      const done = await maybe(client, "SELECT 1 FROM utility_allocation_runs WHERE org_id = $1 AND id = $2 AND status = 'posted' AND inputs->>'review' = $3", [session.orgId, runId, id]);
      return done ? { runId, changed: 0 } : null;
    }
    if (row.base !== await stateOf(client, session.orgId, runId)) throw new FlowError("errors.utilityStale");
    const bill = await registeredBill(client, session.orgId, runId);
    const within = { client, v3 };
    await prepareUtilityRun(session, row.typed, { ...within, review: id, shown: { seen: row.shown.inputs.order?.seen ?? {}, sums: row.shown.inputs.order?.sums } });
    // A tenant who moved in or out, another payer, another month of the owner's report: not what was shown.
    if (figures(await shownNow(within, session, runId, bill?.amountMinor ?? null)) !== figures(row.shown)) throw new FlowError("errors.utilityStale");
    const { changed } = await confirmUtilityRun(session, runId, within);
    await asService(client, () => client.query("DELETE FROM app.utility_reviews WHERE org_id = $1 AND run_id = $2", [session.orgId, runId]));
    return { runId, changed };
  }), requireOrgScope(session));
  // No correction: the month's draft, as long as it is still the one of this 試算.
  return corrected ?? confirmUtilityRun(session, runId, { review: id });
}

/**
 * What 電費登記 opens for the unit and month. A month whose days are all registered shows the registration that has its first day, the same
 * as from the list. Otherwise a new form, from the first day that isn't registered yet to the end of the month or the day before the next
 * registration. `typed`: a new form was refused, so the days typed there stay, and only a registration of exactly those days counts.
 */
export async function openElectricity(session: Session, unitId: string, month: string, typed?: BillPeriod): Promise<{ id: string | null; period: BillPeriod }> {
  const whole = monthBounds(month), blank = { id: null, period: typed ?? whole };
  if (!isUuid(unitId) || !await brandV3ReadForOrg(session.orgId)) return { id: null, period: whole };
  if (typed && !(isDay(typed.start) && isDay(typed.end))) return blank;
  session = await guardEffectiveSession(session, "stmt.view");
  assertPerm(session, "stmt.view");
  return tx(session.userId, client => withEffectiveAuthority(client, session, "stmt.view", async () => {
    if (typed) return { ...blank, id: (await registration(client, session.orgId, unitId, typed))?.id ?? null };
    // Of any meter: one registration per unit and day.
    const taken = await many<BillPeriod & { id: string; now: boolean }>(client, `SELECT r.id::text, r.period_start::text AS start, r.period_end::text AS "end", m.archived_at IS NULL AND m.room_id IS NULL AND m.utility = 'electricity' AS now
      FROM utility_allocation_runs r JOIN meters m ON m.org_id = r.org_id AND m.id = r.meter_id
      WHERE r.org_id = $1 AND r.unit_id = $2 AND r.status IN ('approved', 'posted', 'pending_repost') AND r.period_start <= $4::date AND r.period_end >= $3::date
      ORDER BY r.period_start`, [session.orgId, unitId, whole.start, whole.end]);
    let from = whole.start;
    for (const run of taken) if (run.start <= from) from = addDays(run.end, 1);
    if (from > whole.end) return { id: taken.find(run => run.now)?.id ?? null, period: whole };
    const next = taken.find(run => run.start > from), rest = from === whole.start ? whole : periodFrom(from);
    // One day alone can't be registered. The person then chooses the days, and hears which ones are taken.
    return { id: null, period: { start: from, end: next && addDays(next.start, -1) > from ? addDays(next.start, -1) : rest.end } };
  }), requireOrgScope(session));
}

/**
 * The 試算 of these days that isn't registered, for the fields of its form only, with the days it was made for: the person presses 試算 again, so nothing that changed since (price,
 * split, rooms, tenants, who pays Taipower) is registered as it was. `priced` is false once a price or the rooms of the unit changed after it:
 * then today's prices count. A room that has left the unit is found by the run's own lines. As long as they didn't, each line has the price that was typed for this bill.
 */
export async function typedElectricity(session: Session, unitId: string, { start, end }: BillPeriod) {
  if (!isUuid(unitId) || !await brandV3ReadForOrg(session.orgId)) return null;
  session = await guardEffectiveSession(session, "leases.edit");
  assertStaff(session, ["admin", "manager"], "leases.edit");
  const draft = await tx(session.userId, client => withEffectiveAuthority(client, session, "leases.edit", () => asService(client, () => maybe<{ id: string; changed: boolean }>(client, `SELECT r.id::text, EXISTS (SELECT 1 FROM audit_log a
      WHERE a.org_id = r.org_id AND (a.table_name = 'units' AND a.row_id = r.unit_id::text OR a.table_name = 'rooms' AND a.row_id IN (SELECT id::text FROM rooms WHERE org_id = r.org_id AND unit_id = r.unit_id
          UNION SELECT l.room_id::text FROM utility_allocation_lines l WHERE l.run_id = r.id))
        AND a.occurred_at >= r.computed_at AND (a.action = 'insert' OR a.changed_cols && ARRAY['rate_per_kwh', 'unit_id', 'archived_at'])) AS changed
    FROM utility_allocation_runs r JOIN meters m ON m.org_id = r.org_id AND m.id = r.meter_id
    WHERE r.org_id = $1 AND r.unit_id = $2 AND r.period_start <= $4::date AND r.period_end >= $3::date AND r.status = 'draft' AND m.utility = 'electricity' AND m.room_id IS NULL AND m.archived_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM utility_allocation_runs o WHERE o.org_id = r.org_id AND o.unit_id = r.unit_id AND o.status IN ('approved', 'posted', 'pending_repost') AND o.period_start <= r.period_end AND o.period_end >= r.period_start)
    ORDER BY r.computed_at DESC LIMIT 1`, [session.orgId, unitId, start, end]))), requireOrgScope(session));
  const detail = draft && await utilityRunDetail(session, draft.id);
  return detail && { id: detail.run.id, period: { start: detail.run.period_start, end: detail.run.period_end }, priced: !draft.changed, typed: detail.typed,
    readings: new Map(detail.lines.map(line => [line.room_id ?? detail.run.unit_id, line])) };
}

/** A 試算 of a registered month, as long as the registration is the one it was made for. Null: it is confirmed or gone, or never was. */
export async function electricityReview(session: Session, runId: string, id: string | undefined): Promise<ElectricityReview | null> {
  if (!id || !isUuid(id) || !isUuid(runId) || !await brandV3ReadForOrg(session.orgId)) return null;
  session = await guardEffectiveSession(session, "leases.edit");
  assertStaff(session, ["admin", "manager"], "leases.edit");
  return tx(session.userId, client => withEffectiveAuthority(client, session, "leases.edit", async () => {
    const row = await reviewRow(client, session.orgId, runId, id);
    if (!row || row.base !== await stateOf(client, session.orgId, runId)) return null;
    const { again, ...typed } = row.typed, { detail } = row.shown;
    const names = new Map((await many<{ lease: string; name: string }>(client, `SELECT DISTINCT ON (lp.lease_id) lp.lease_id::text AS lease, c.display_name AS name FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id
      WHERE lp.org_id = $1 AND lp.lease_id = ANY($2::uuid[]) AND lp.role = 'primary'`, [session.orgId, detail.lines.flatMap(line => line.lease_id ?? [])])).map(row => [row.lease, row.name]));
    return { ...row.shown, id, again, typed, detail: { ...detail, lines: detail.lines.map(line => ({ ...line, tenant: line.lease_id ? names.get(line.lease_id) ?? null : null })) } };
  }), requireOrgScope(session));
}

/** AC5: what registering the electricity again changed on this cost, the newest first. `day` in Taipei. */
export async function costChanges(session: Session, expenseId: string): Promise<{ amountMinor: number; name: string; day: string }[]> {
  if (!isUuid(expenseId) || !await brandV3ReadForOrg(session.orgId)) return [];
  session = await guardEffectiveSession(session, "exp.add");
  return tx(session.userId, client => withEffectiveAuthority(client, session, "exp.add", async () => {
    if (!await maybe(client, "SELECT 1 FROM expenses WHERE org_id = $1 AND id = $2", [session.orgId, expenseId])) return [];
    return (await asService(client, () => many<{ amount: string; name: string | null; day: string }>(client, `SELECT a.old_row->>'amount_minor' AS amount, coalesce(nullif(btrim(p.display_name), ''), p.email::text) AS name, (a.occurred_at AT TIME ZONE 'Asia/Taipei')::date::text AS day
      FROM audit_log a LEFT JOIN profiles p ON p.id = a.actor_user_id
      WHERE a.org_id = $1 AND a.table_name = 'expenses' AND a.row_id = $2 AND a.action = 'update' AND a.reason = $3
        AND (a.old_row->>'amount_minor' IS DISTINCT FROM a.new_row->>'amount_minor' OR (a.new_row->>'status' = 'void' AND a.old_row->>'status' <> 'void'))
      ORDER BY a.occurred_at DESC, a.id DESC`, [session.orgId, expenseId, REREGISTERED_REASON]))).map(row => ({ amountMinor: Number(row.amount), name: row.name ?? "", day: row.day }));
  }), requireOrgScope(session));
}
