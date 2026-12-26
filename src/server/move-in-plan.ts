import type { Client } from "pg";
import { many, maybe, one } from "./db";
import { asService } from "./b109b-run-split";
import { FlowError } from "./errors";
import { firstInvoicePlan } from "./first-invoice-plan";

export type FirstPeriodLeaseSource = { first_period_basis: unknown; rent_amount_minor: string; currency: string; start_date: string; end_date: string | null; rent_frequency: string; prorate_first_period: boolean };
export function validateFirstPeriodSource(lease: FirstPeriodLeaseSource, checkEnd: boolean) {
  if (lease.first_period_basis === null) return;
  if (!lease.first_period_basis || typeof lease.first_period_basis !== "object" || Array.isArray(lease.first_period_basis)) throw new FlowError("errors.staleLease");
  const basis = lease.first_period_basis as Record<string, unknown>;
  if (basis.monthlyRentMinor !== Number(lease.rent_amount_minor) || basis.currency !== lease.currency.trim() ||
      basis.startDate !== lease.start_date || basis.rentFrequency !== lease.rent_frequency ||
      basis.prorateFirstPeriod !== lease.prorate_first_period || (checkEnd && basis.endDate !== lease.end_date)) throw new FlowError("errors.staleLease");
  try { firstInvoicePlan({ rentMinor: 0, depositMinor: 0, utility: null, basis }); }
  catch { throw new FlowError("errors.staleLease"); }
}


/** withUtility false: electricity waiting for a bill stays where it is, for the next one. */
export async function readMoveInSource(client: Client, leaseId: string, lockAllocations = false, withUtility = true) {
  const lease = await one<{
    property_id: string;
    org_id: string;
    currency: string;
    rent_amount_minor: string;
    deposit_amount_minor: string;
    start_date: string;
    end_date: string;
    rent_frequency: string;
    prorate_first_period: boolean;
    first_period_basis: unknown;
  }>(
    client,
    `SELECT property_id::text, org_id::text, currency, rent_amount_minor::text, deposit_amount_minor::text, start_date::text, end_date::text,
            rent_frequency::text, prorate_first_period, first_period_basis
       FROM leases WHERE id = $1`,
    [leaseId],
  );
  // Read the same lease-visible candidates before the internal service-only filter.
  // A previously billed or deposit-settled allocation cannot become a first-invoice charge.
  const candidates = !withUtility ? [] : await many<{ id: string }>(
    client,
    `SELECT l.id::text
       FROM utility_allocation_lines l
      WHERE l.org_id=$2 AND l.lease_id=$1 AND l.amount_minor>0
        AND l.posted_invoice_line_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM invoice_lines il WHERE il.org_id=l.org_id AND il.allocation_line_id=l.id)`,
    [leaseId, lease.org_id],
  );
  const chosen = candidates.length ? await asService(client, async () =>
    (await client.query<{ id: string | null }>(
      "SELECT app.j32_move_in_allocation($1::uuid,$2::uuid,$3::uuid[],$4::boolean)::text AS id",
      [lease.org_id, leaseId, candidates.map(c => c.id), lockAllocations],
    )).rows[0]?.id) : null;
  const allocation = chosen ? await maybe<{ id: string; amount_minor: string }>(client,
    "SELECT id::text,amount_minor::text FROM utility_allocation_lines WHERE org_id=$1 AND lease_id=$2 AND id=$3",
    [lease.org_id, leaseId, chosen]) : null;
  const deposit = await firstBillDeposit(client, lease.org_id, leaseId);
  return { lease, allocation, deposit };
}

export type FirstBillDeposit = { agreedMinor: number; paidMinor: number; dueMinor: number };
/** MGT-224: the agreed deposit, what is recorded as received, and what a first bill made now still asks for. The records are
 * private to the database, so it answers; the caller has admitted the lease. A writer holds the lease FOR UPDATE already, and this
 * is a statement of its own after that lock, so it sees a receipt the lock waited for. */
export async function firstBillDeposit(client: Client, orgId: string, leaseId: string): Promise<FirstBillDeposit> {
  const row = await asService(client, async () => (await client.query<{ agreed: string; paid: string; due: string }>(
    "SELECT agreed::text,paid::text,due::text FROM app.mgt224_first_bill_deposit($1::uuid,$2::uuid)", [orgId, leaseId])).rows[0]);
  return { agreedMinor: Number(row.agreed), paidMinor: Number(row.paid), dueMinor: Number(row.due) };
}

export function planMoveInSource({ lease, allocation, deposit }: Awaited<ReturnType<typeof readMoveInSource>>) {
  validateFirstPeriodSource(lease, false);
  const plan = firstInvoicePlan({ rentMinor: Number(lease.rent_amount_minor), depositMinor: deposit.dueMinor,
    utility: allocation ? { id: allocation.id, amountMinor: Number(allocation.amount_minor) } : null, basis: lease.first_period_basis });
  return plan;
}

export async function readMoveInPlan(client: Client, leaseId: string, withUtility = true) {
  const source = await readMoveInSource(client, leaseId, true, withUtility);
  return { ...source, plan: planMoveInSource(source) };
}
