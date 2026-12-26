import { mgt172RoomPlace } from "@/components/v3/m/properties/room-row-rules";
import type { Locale } from "@/i18n";
import { ownerPaymentPeriod } from "@/i18n/lanes/brand-v3-owner-payment";
import { periodKey, periodName } from "@/lib/bill-period";
import type { Client } from "pg";
import { many } from "./db";
import { addDays } from "./money";
import { paidPerLineBig } from "./owner-net-ledger-rules";
import { displaySampleName } from "./sandbox-data";
import type { StatementCalculation } from "./statement-calculation";
import { chargeName } from "./statement-groups";

/** 「已記錄的費用明細」 on the staff's preview of an owner report: which home each payment is for, and what was received of each charge. */

type Payment = Pick<StatementCalculation["payments"][number], "is_deposit" | "allocations" | "paid_on">;
type Line = Payment["allocations"][number]["lines"][number];
export type BillHomes = Record<string, { place: string; month: string }>;

/** Read beside the calculation, never inside it. By bill: a property has many homes, and the calculation knows only the property. */
export async function readBillHomes(client: Client, calc: Pick<StatementCalculation, "orgId" | "payments">): Promise<BillHomes> {
  const bills = [...new Set(calc.payments.flatMap(p => p.allocations.map(a => a.invoice_id)))];
  if (!bills.length) return {};
  const rows = await many<{ id: string; property: string; unit: string | null; room: string | null; month: string }>(client,
    `SELECT i.id::text,p.name AS property,u.label AS unit,r.label AS room,to_char(i.period_start,'YYYY-MM') AS month
       FROM invoices i JOIN leases l ON l.org_id=i.org_id AND l.id=i.lease_id JOIN properties p ON p.org_id=l.org_id AND p.id=l.property_id
       LEFT JOIN units u ON u.org_id=l.org_id AND u.id=l.unit_id LEFT JOIN rooms r ON r.org_id=l.org_id AND r.id=l.target_room_id
      WHERE i.org_id=$1 AND i.id=ANY($2::uuid[])`, [calc.orgId, bills]);
  return Object.fromEntries(rows.map(row => [row.id, { place: displaySampleName(mgt172RoomPlace(row.property, row.unit?.trim(), row.room?.trim())), month: row.month }]));
}

/** 「1 月租金」, 「12 月電費」. Electricity is named after the month it was used in, or its days, and without them it has no month: the bill's own is another one. */
function named(line: Line, bill: string | undefined, locale: Locale) {
  const name = chargeName(line, locale), used = line.service_period?.match(/^\[(\d{4}-\d{2})-\d{2},(\d{4}-\d{2}-\d{2})\)$/);
  if (line.charge_type !== "rent" && line.charge_type !== "utility") return name;
  // MGT-198-AC4c: electricity of any period but one calendar month goes by its days.
  const days = used && line.charge_type === "utility" ? { start: line.service_period!.slice(1, 11), end: addDays(used[2], -1) } : null;
  if (days && periodKey(days).includes("/")) return `${periodName(days, locale)} ${locale === "en" ? name.toLowerCase() : name}`;
  const months = used ? [used[1]] : line.charge_type === "rent" && bill ? [bill] : [];
  if (!months.length) return name;
  const month = ownerPaymentPeriod(months, locale);
  return locale === "en" ? `${month} ${name.toLowerCase()}` : `${month} 月${name}`;
}

const byName = new Intl.Collator("zh-TW", { numeric: true });
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/** One row per charge that received something. `bill` is what the charge asks, when this payment did not cover it.
 * By the day of the payment, then the home, its bills by month, the bill's lines and the id. Sorted here and nowhere earlier: the
 * calculation keeps its payments by id, and that order is part of its fingerprint. */
export function reportChargeRows(payments: readonly Payment[], homes: BillHomes | null | undefined, locale: Locale) {
  const zero = BigInt(0);
  const rows = payments.flatMap(payment => payment.allocations.flatMap(allocation => {
    const amounts = allocation.lines.map(line => BigInt(line.amount_minor)), home = homes?.[allocation.invoice_id];
    const allocated = BigInt(allocation.amount_minor), prior = BigInt(allocation.prior_minor);
    // A payment that covers the bill alone shows it as it was made, credits included.
    const whole = !allocation.paidByLine && !payment.is_deposit && prior === zero && allocated === amounts.reduce((sum, n) => sum + n, zero);
    const charges = allocation.lines.map((line, n) => ({ charge_type: line.charge_type, description: line.description,
      // A deposit's payment is for the deposit only, whatever else is on the bill.
      amount_minor: payment.is_deposit && line.charge_type !== "deposit" ? zero : amounts[n] }));
    const after = paidPerLineBig(charges, allocation.paidByLine ? zero : payment.is_deposit ? allocated : prior + allocated);
    const receivedByLine = allocation.paidByLine ?? paidPerLineBig(charges, payment.is_deposit ? zero : prior)
      .map((line, i) => after[i].paid - line.paid);
    return allocation.lines.flatMap((line, n) => {
      const received = whole ? amounts[n] : receivedByLine[n], text = named(line, home?.month, locale);
      return whole || received !== zero ? [{ at: { day: payment.paid_on, place: home?.place ?? "", month: home?.month ?? "", line: n, id: allocation.id }, row: {
        key: `${allocation.id}:${line.id}`, line, received, bill: whole || received === after[n].asked ? null : after[n].asked,
        name: home?.place ? `${home.place}${locale === "zh-TW" ? "・" : " · "}${text}` : text } }] : [];
    });
  }));
  return rows.sort(({ at: a }, { at: b }) => compare(a.day, b.day) || byName.compare(a.place, b.place) || compare(a.month, b.month)
    || a.line - b.line || compare(a.id, b.id)).map(({ row }) => row);
}
