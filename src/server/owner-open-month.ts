import type { Client } from "pg";
import { FlowError } from "./errors";
import { one } from "./db";

/**
 * Taken by whoever places an item in an owner's month, issues a report or closes a month, so no item can fall between.
 * Lock order: the owner-transfer lock (only closing a month and transfers take it), then this one, then rows. Issuing a
 * report writes to invoices while it holds this one, so never take it after locking a payment, an invoice or an expense.
 * In a serializable or repeatable-read transaction a change since the snapshot fails with 40001; calculate again.
 * Waiting stops after 5 seconds with 55P03.
 */
export async function lockOwnerMonths(client: Client, orgId: string) {
  await client.query("SELECT app.lock_owner_months($1::uuid)", [orgId]);
}

/**
 * The one rule for a late payment, a late Taipower bill and a wrong expense (CoS 2026-12-22). `day` is the item's real
 * date and `ownerContactId` the owner of that date, or the owner who got the wrong report. Returns the month as
 * YYYY-MM. Store it beside the real date: it is worked out once and never moves.
 */
export async function firstOpenMonth(client: Client, item: OwnerMonthItem) {
  return askMonth(client, item, "first_open_month");
}

/** The same month for a note on a page, before anything is saved. Takes no lock and stores nothing, so it can still change. */
export async function previewOpenMonth(client: Client, item: OwnerMonthItem) {
  return askMonth(client, item, "preview_open_month");
}

export type OwnerMonthItem = { orgId: string; ownerContactId: string; currency: string; day: string };
async function askMonth(client: Client, item: OwnerMonthItem, name: "first_open_month" | "preview_open_month") {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(item.day)) throw new FlowError("errors.required");
  const row = await one<{ month: string }>(client, `SELECT to_char(app.${name}($1::uuid,$2::uuid,$3,$4::date),'YYYY-MM') AS month`,
    [item.orgId, item.ownerContactId, item.currency, item.day]);
  return row.month;
}
