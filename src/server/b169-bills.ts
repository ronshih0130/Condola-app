import { BILL_LEASE_LIMIT as CAP, heldLeases, type BillWarnings } from "./held-leases";
import { heldInMonth } from "./j32-full-bill-view";
import { randomUUID } from "node:crypto";
import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { DAILY_OPS_FLAG_SQL } from "./b057-daily-ops-flags";
import { brandV3EnabledForOrg } from "./brand-v3";
import { billingPreviewAuthorityOn } from "./billing-preview-authority";
import { svc, tx } from "./db";
import { FlowError, logServerError } from "./errors";
import type { IssuanceResult } from "./monthly-bill-types";
import { monthlyRentPreview } from "./monthly-rent-preview";
import type { MonthlyRentUnsupportedReason } from "./monthly-rent-operation-plan";
import { writeMonthlyRent } from "./monthly-rent-writer";
import { requireOrgScope } from "./org-guard";
import { can } from "./perms";
import { isUuid } from "./repair-rules";
import { validBillMonth } from "./b169-paths";
import type { Session } from "./types";
import { hasMonthlyFigure, type TodayMonthly } from "../lib/b3-today";

/**
 * MGT-169-AC5…AC8 (R35-TODAY-NOBILL, R35-BILL-RENT, R35-BILL-DONE, R35-BILL-PART; R1-BILL, MGT-12). The pilot's
 * rent-only 帳單預覽 page and its 「產生 {月} 月帳單」 command, behind brand_v3 and the existing J3 flags:
 *  - billing_previews (the preview, the 今天 sentence and its link);
 *  - monthly_rent_posting as well (the solid button and the command; app.b008 receipts make it idempotent).
 * Both are the existing strict predicates (organization override === true, platform_settings enabled === true and
 * allowed_org_ids containing the organization); a failed lookup is OFF. No new flag, migration or seed.
 * Every amount is the existing B-008 preview (monthlyRentPreview), so what is generated equals what was shown; each
 * lease goes through the unchanged per-lease writer writeMonthlyRent with the digest the viewer saw. Generating sends
 * nothing: no notification, delivery or message is written; tenants see their bills in the app only.
 */
export type BillFlag = "billing_previews" | "monthly_rent_posting";
type Lookup = (orgId: string, key: BillFlag) => Promise<unknown>;

/** The item predicate alone (no brand check). A failed read THROWS; callers below fail closed. */
export async function billFlagOn(orgId: string, key: BillFlag): Promise<boolean> {
  if (!isUuid(orgId) || (key !== "billing_previews" && key !== "monthly_rent_posting")) return false;
  return svc(null, async client => (await client.query<{ on: boolean }>(DAILY_OPS_FLAG_SQL, [orgId, key])).rows[0]?.on === true);
}

/** billing_previews for the organization. A missing org or a failed lookup is OFF. */
export async function billPreviewEnabledForOrg(orgId: string | null | undefined, lookup?: Lookup): Promise<boolean> {
  if (!orgId) return false;
  try {
    return (await (lookup ?? billFlagOn)(orgId, "billing_previews")) === true;
  } catch {
    return false;
  }
}

/** billing_previews AND monthly_rent_posting (the writer's own pair). Any failure is OFF. */
export async function billPostingEnabledForOrg(orgId: string | null | undefined, lookup?: Lookup): Promise<boolean> {
  if (!orgId) return false;
  try {
    return (await (lookup ?? billFlagOn)(orgId, "billing_previews")) === true
      && (await (lookup ?? billFlagOn)(orgId, "monthly_rent_posting")) === true;
  } catch {
    return false;
  }
}


/** The 帳單預覽 route gate (manager layout and page): brand_v3, then billing_previews. Never rejects. */
export async function billsRouteEnabledForOrg(orgId: string | null | undefined, deps: { v3?: (orgId: string) => Promise<boolean>; lookup?: Lookup } = {}): Promise<boolean> {
  if (!orgId) return false;
  try {
    return (await (deps.v3 ?? brandV3EnabledForOrg)(orgId)) === true && await billPreviewEnabledForOrg(orgId, deps.lookup);
  } catch {
    return false;
  }
}

export type BillLease = {
  leaseId: string; place: string; tenant: string | null; currency: string;
  /** generated: this month's rent bill exists; ready: the preview can generate it; unsupported: it cannot (reason). */
  state: "generated" | "ready" | "unsupported";
  amountMinor: string | null; digest: string | null; reason: MonthlyRentUnsupportedReason | null;
};
export type BillPreview = { state: "forbidden" | "unavailable" } | BillWarnings & { state: "ready"; month: string; rows: BillLease[] };

/** $1 org, $2 cap + 1. Active leases on non-archived properties (the writer bills only active
 * leases), named like the money month rows. */
export const BILL_LEASES_SQL = `SELECT l.id::text AS "leaseId", l.deposit_hold AS hold, pr.name || ' ' || u.label || coalesce(' ' || r.label, '') AS place, l.currency::text AS currency,
  (SELECT c.display_name FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id AND c.org_id = $1
    WHERE lp.org_id = $1 AND lp.lease_id = l.id AND lp.role = 'primary' ORDER BY lp.id LIMIT 1) AS tenant
  FROM leases l
  JOIN properties pr ON pr.id = l.property_id AND pr.org_id = $1 AND pr.archived_at IS NULL
  JOIN units u ON u.id = l.unit_id AND u.org_id = $1
  LEFT JOIN rooms r ON r.id = l.target_room_id AND r.org_id = $1
 WHERE l.org_id = $1 AND l.status = 'active'
 ORDER BY pr.name, u.label, r.label NULLS FIRST, l.id LIMIT $2`;

/** $1 org, $2 first day of the month, $3 lease ids: the amount of the rent line covering exactly this month on a bill
 * that still counts (the B-008 receipt's own line, or one issued before). */
export const BILL_EXISTING_SQL = `SELECT l.id::text AS "leaseId",
  (SELECT sum(il.amount_minor)::text FROM invoices i JOIN invoice_lines il ON il.org_id = i.org_id AND il.invoice_id = i.id
    WHERE i.org_id = $1 AND i.lease_id = l.id AND il.charge_type = 'rent' AND i.status NOT IN ('void','written_off')
      AND il.service_period = daterange($2::date, ($2::date + interval '1 month')::date, '[)')) AS existing
  FROM leases l WHERE l.org_id = $1 AND l.id = ANY($3::uuid[])`;

type PreviewDeps = { transaction?: typeof tx; preview?: typeof monthlyRentPreview };

/** A page may have stayed open since a successful preview. Fail before the first write. */
export async function billWarningsAvailable(input: Session, transaction = tx) {
  return (await readBillWarnings(input, transaction)) !== null;
}

export async function readBillWarnings(input: Session, transaction = tx): Promise<BillWarnings | null> {
  const session = await guardEffectiveSession(input, "stmt.generate");
  if (session.kind !== "staff" || session.needsSandbox || !can(session, "stmt.generate")) throw new FlowError("errors.forbidden");
  try {
    return await transaction(session.userId, (client, holds) => withEffectiveReadAuthority(client, session, "stmt.generate", async () => {
      if (!(await billingPreviewAuthorityOn(client, session))) return null;
      return holds ? heldLeases(client, session.orgId) : {};
    }), requireOrgScope(session), { isolation: "repeatable read", readOnly: true, depositHold: true });
  } catch (error) {
    logServerError("bill_warnings", error);
    return null;
  }
}

/** P-ADM and P-ACC (stmt.generate); everyone else is forbidden. Read only. */
export async function readBillPreview(input: Session, month: string | undefined, deps: PreviewDeps = {}): Promise<BillPreview> {
  try {
    const session = await guardEffectiveSession(input, "stmt.generate");
    if (session.kind !== "staff" || session.needsSandbox || !can(session, "stmt.generate")) return { state: "forbidden" };
    const base = await (deps.transaction ?? tx)(session.userId, (client, holds) => withEffectiveReadAuthority(client, session, "stmt.generate", async () => {
      await client.query("SET LOCAL statement_timeout = '3s'");
      if (!(await billingPreviewAuthorityOn(client, session))) return null;
      const selected = validBillMonth(month) ? month : (await client.query<{ month: string }>(
        "SELECT to_char((now() AT TIME ZONE timezone)::date, 'YYYY-MM') AS month FROM organizations WHERE id = $1", [session.orgId])).rows[0]?.month;
      if (!validBillMonth(selected)) return null;
      const rows = (await client.query<{ leaseId: string; hold: string | null; place: string; currency: string; tenant: string | null }>(
        BILL_LEASES_SQL, [session.orgId, CAP + 1])).rows;
      if (!holds) for (const row of rows) row.hold = null;
      return { month: selected, rows, ...(holds ? await heldLeases(client, session.orgId) : {}) };
    }), requireOrgScope(session), { isolation: "repeatable read", readOnly: true, depositHold: true });
    if (!base || base.rows.length > CAP) return { state: "unavailable" };
    const preview = deps.preview ?? monthlyRentPreview;
    const rows: BillLease[] = [];
    for (const row of base.rows) {
      const plan = await preview(session, row.leaseId, base.month);
      if (!plan || (plan.hold ?? null) !== (row.hold ?? null)) return { state: "unavailable" };
      const common = { leaseId: row.leaseId, place: row.place, tenant: row.tenant, currency: row.currency.trim() };
      if (plan.kind === "supported") rows.push({ ...common, currency: plan.operation.currency, state: "ready", amountMinor: plan.operation.amountMinor, digest: plan.operation.digest, reason: null });
      else if (plan.reason === "existing_rent") rows.push({ ...common, state: "generated", amountMinor: null, digest: null, reason: null });
      else rows.push({ ...common, state: "unsupported", amountMinor: null, digest: null, reason: plan.reason });
    }
    // Codex r1 #2: the generated amounts are read AFTER every classification, so a bill committed between the list
    // read and its lease's preview still shows its own amount. A generated bill whose amount cannot be read makes the
    // page a read failure: a missing amount is never shown as NT$0.
    const generated = rows.filter(row => row.state === "generated").map(row => row.leaseId);
    if (generated.length) {
      const amounts = await (deps.transaction ?? tx)(session.userId, client => withEffectiveReadAuthority(client, session, "stmt.generate", async () => {
        await client.query("SET LOCAL statement_timeout = '3s'");
        return new Map((await client.query<{ leaseId: string; existing: string | null }>(BILL_EXISTING_SQL, [session.orgId, `${base.month}-01`, generated])).rows
          .map(r => [r.leaseId, r.existing]));
      }), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
      for (const row of rows) if (row.state === "generated") row.amountMinor = amounts.get(row.leaseId) ?? null;
      if (rows.some(row => row.state === "generated" && (row.amountMinor === null || !/^[0-9]+$/.test(row.amountMinor)))) return { state: "unavailable" };
    }
    return { state: "ready", ...base, rows };
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") return { state: "forbidden" };
    logServerError("b169_bill_preview", error);
    return { state: "unavailable" };
  }
}

/**
 * empty: no active lease at all (the approved R1-BILL empty frame); nothing: leases exist but none can be billed and
 * none is billed (the frame's headline only, no count); preview / done / part as in R35-BILL-RENT / DONE / PART.
 * Ron 2026-11-30 (stories.md § MGT-169 build clarifications): a lease the pilot cannot bill (part-month, move-out or
 * any planner refusal) is a row with its B-008 reason and 「—」, left out of every count and total, before and after
 * generating; it is never 「未產生」, which Design hub #332 reserves for leases whose generate attempt failed in this visit.
 */
export type BillsMode = "empty" | "nothing" | "preview" | "done" | "part";
export type BillTotals = { count: number; amounts: { currency: string; amountMinor: string }[] };
export type BillsView = BillWarnings & { mode: BillsMode; month: string; rows: BillLease[]; generated: BillTotals; ready: BillTotals;
  /** Leases that can still be generated (ready), the k of 「{k} 份未產生」. */
  missing: number;
  /** "leaseId:digest" for each lease the solid button may generate (never a generated or unsupported one). */
  entries: string[];
  /** Leases whose last attempt answered rejected_conflict (「狀態已變更，請重新整理。」). */
  conflicts: string[];
  /** Ready leases whose generate attempt failed in this visit (including conflicts). */
  failures: string[] };

function totals(rows: BillLease[]): BillTotals {
  const sums = new Map<string, bigint>();
  for (const row of rows) if (row.amountMinor !== null) sums.set(row.currency, (sums.get(row.currency) ?? BigInt(0)) + BigInt(row.amountMinor));
  // A counted row without an amount makes the total unknown (shown as —), never a smaller or zero sum.
  if (rows.some(row => row.amountMinor === null)) return { count: rows.length, amounts: [] };
  return { count: rows.length, amounts: [...sums].sort(([a], [b]) => a.localeCompare(b)).map(([currency, sum]) => ({ currency, amountMinor: sum.toString() })) };
}

/** The authoritative readback, plus visit-local failures and their original submitted digests (Design hub #332). */
export function billsView(preview: Extract<BillPreview, { state: "ready" }>, tried: boolean, conflicts: readonly string[] = [], failedEntries: readonly string[] = []): BillsView {
  const generated = preview.rows.filter(row => row.state === "generated");
  const ready = preview.rows.filter(row => row.state === "ready");
  const mode: BillsMode = preview.rows.length === 0 ? "empty"
    : generated.length === 0 && ready.length === 0 ? "nothing"
    : tried || generated.length > 0 ? ready.length > 0 ? "part" : "done" : "preview";
  const failedByLease = new Map(failedEntries.map(entry => [entry.split(":")[0], entry]));
  const readyConflicts = ready.filter(row => conflicts.includes(row.leaseId)).map(row => row.leaseId);
  return { mode, ...heldInMonth(preview, preview.month), month: preview.month, rows: preview.rows, generated: totals(generated), ready: totals(ready), missing: ready.length,
    entries: ready.map(row => failedByLease.get(row.leaseId) ?? `${row.leaseId}:${row.digest}`), conflicts: readyConflicts,
    failures: ready.filter(row => failedByLease.has(row.leaseId) || readyConflicts.includes(row.leaseId)).map(row => row.leaseId) };
}

export type GenerateOutcome = { leaseId: string; status: IssuanceResult["status"] | "error" };

/**
 * 「產生 {月} 月帳單」／「再試一次」: one writeMonthlyRent call per submitted lease, each with a fresh request id and the
 * digest the viewer saw. The writer's per-lease occurrence receipt makes a repeat (double click, retry, a lost reply)
 * return already_issued, never a second bill; a changed preview is rejected_conflict and writes nothing.
 */
export async function generateBills(input: Session, form: { month: unknown; entries: unknown[] }, deps: { write?: typeof writeMonthlyRent } = {}) {
  const session = await guardEffectiveSession(input, "stmt.generate");
  if (session.kind !== "staff" || session.needsSandbox || !can(session, "stmt.generate")) throw new FlowError("errors.forbidden");
  if (!validBillMonth(form.month)) return { month: null, outcomes: [] as GenerateOutcome[] };
  const month = form.month;
  const seen = new Set<string>(), work: { leaseId: string; digest: string }[] = [];
  for (const entry of form.entries.slice(0, CAP)) {
    const match = typeof entry === "string" ? /^([0-9a-f-]{36}):([0-9a-f]{64})$/.exec(entry) : null;
    if (!match || !isUuid(match[1]) || seen.has(match[1])) continue;
    seen.add(match[1]); work.push({ leaseId: match[1], digest: match[2] });
  }
  const outcomes: GenerateOutcome[] = [];
  for (const item of work) {
    try {
      const result = await (deps.write ?? writeMonthlyRent)(session, { leaseId: item.leaseId, month, requestId: randomUUID(), expectedDigest: item.digest });
      outcomes.push({ leaseId: item.leaseId, status: result.status });
    } catch (error) {
      logServerError("b169_generate", error);
      outcomes.push({ leaseId: item.leaseId, status: "error" });
    }
  }
  return { month, outcomes };
}

export type TodayBillsNotice = { preview: boolean; leases?: number };
/** R35-TODAY-NOBILL: the current month has active leases on the rent roll but no bill yet. P-ADM / P-ACC
 * (stmt.generate) also get 「預覽帳單」.
 * MGT-233-AC1: once the month has a bill, how many leases still have none. Absent when billing_previews is OFF, so 今天 is unchanged. */
export async function todayBillsNotice(session: Session, monthly: TodayMonthly, lookup?: Lookup): Promise<TodayBillsNotice | undefined> {
  const rows: unknown[] = monthly.rows;
  const leases = hasMonthlyFigure(monthly) ? monthly.missing ?? 0 : undefined;
  if (leases === 0 || (leases === undefined && !rows.some(row => !!(row as { lease_id?: string | null }).lease_id))) return undefined;
  if (!(await billPreviewEnabledForOrg(session.orgId, lookup))) return undefined;
  return { preview: session.kind === "staff" && can(session, "stmt.generate"), ...(leases ? { leases } : {}) };
}
