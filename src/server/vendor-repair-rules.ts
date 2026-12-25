import { createHash, randomBytes } from "node:crypto";
import { parseAmountCents } from "./expense-amount";
import { FlowError } from "./errors";
import { normalizePhone } from "./lease-rules";
import { cleanVendorName } from "./repair-rules";

/** How long a vendor link works. The manager can turn it off sooner. */
export const VENDOR_LINK_DAYS = 14;

/** feature_flags key. False turns the flow off. Absent stays on for beta and the sample company. */
export const VENDOR_FLAG = "vendor_dispatch";

const TOKEN = /^[A-Za-z0-9_-]{43,}$/;

const DISPATCHABLE = new Set(["open", "triaged", "assigned", "in_progress", "on_hold"]);

export function vendorDispatchEnabled(input: { environment: string; planTier: string; featureFlags: unknown }) {
  const flags =
    input.featureFlags && typeof input.featureFlags === "object"
      ? (input.featureFlags as Record<string, unknown>)
      : {};
  if (flags[VENDOR_FLAG] === false || flags[VENDOR_FLAG] === "false") return false;
  return input.environment === "sandbox" || input.planTier === "beta";
}

export function newVendorToken() {
  return randomBytes(32).toString("base64url");
}

export function vendorTokenAcceptable(token: string) {
  const value = token.trim();
  if (!TOKEN.test(value)) return false;
  return Buffer.from(value, "base64url").length >= 32;
}

export function hashVendorToken(token: string) {
  return createHash("sha256").update(token.trim()).digest("hex");
}

export function vendorJobPath(token: string) {
  return `/v/${encodeURIComponent(token.trim())}`;
}

/** Same fail-closed rule as app.open_vendor_job. Expired, revoked, inactive, or flag off is closed. */
export function vendorLinkOpen(input: { active: boolean; revoked: boolean; expiresAt: Date; now: Date; enabled: boolean }) {
  if (!input.enabled || !input.active || input.revoked) return false;
  return input.expiresAt.getTime() > input.now.getTime();
}

export function dispatchableTicket(status: string) {
  return DISPATCHABLE.has(status);
}

export function reportableTicket(status: string) {
  return DISPATCHABLE.has(status) || status === "resolved";
}

/** The vendor's 回報完工 closes the repair before staff have checked the cost. */
export function confirmableTicket(status: string) {
  return reportableTicket(status) || status === "closed";
}

/** The repair `t` has an expense that counts. */
export const REPAIR_HAS_EXPENSE_SQL = "EXISTS (SELECT 1 FROM expenses x WHERE x.org_id = t.org_id AND x.ticket_id = t.id AND x.status <> 'void')";

const bookedFor = (org: string, ticket: string) => `EXISTS (SELECT 1 FROM expenses x
  WHERE x.org_id = ${org} AND x.ticket_id = ${ticket} AND x.status IN ('approved','posted'))`;
/** The cost of the repair `t` is booked, by the button or by a draft that was approved. Not while it is a draft, nor once voided. */
export const REPAIR_COST_BOOKED_SQL = bookedFor("t.org_id", "t.id");

/**
 * MGT-218-AC9: the company confirmed the cost that the vendor of job `j` reported, or booked it as an expense. That stays so when the
 * expense is voided: voiding cuts its link to the repair, so then the repair's own history names it. Not for a job given out afterwards.
 */
export const COST_CHECKED_SQL = `(j.confirmed_at IS NOT NULL OR ${bookedFor("j.org_id", "j.ticket_id")}
  OR EXISTS (SELECT 1 FROM audit_log a JOIN expenses x ON x.org_id = a.org_id AND x.id::text = a.new_row->>'expense_id'
  WHERE a.table_name = 'maintenance_tickets' AND a.row_id = j.ticket_id::text AND a.org_id = j.org_id AND x.approved_at >= j.created_at))`;

/** Where a cost that the vendor reported stands: 「核對費用」 still waits for staff, or not. */
export type ReportedCost = "check" | "done";

/**
 * MGT-218-AC4: it waits until it is booked, whoever pays, also on a closed repair. Done: the repair has an expense, a draft too, or it
 * is cancelled, or it is closed with 0 (nothing to book).
 */
export function reportedCostStands(repair: { status: string; cost: string | null; hasExpense: boolean }, reportedCost: string | null): ReportedCost {
  if (reportedCost === null || repair.hasExpense || !confirmableTicket(repair.status)) return "done";
  return repair.status === "closed" && repair.cost === "0" ? "done" : "check";
}
/** The same as "check" above, in SQL: the cost that the vendor of the current job `j` reported for the repair `t`. */
export const REPORTED_COST_WAITS_SQL = `(j.active AND j.revoked_at IS NULL AND j.reported_at IS NOT NULL AND j.reported_cost_minor IS NOT NULL
  AND t.status <> 'cancelled' AND NOT (t.status = 'closed' AND coalesce(t.final_cost_minor = 0, false)) AND NOT ${REPAIR_HAS_EXPENSE_SQL})`;

/**
 * Staff took the repair up again after the vendor's report: the report itself sets 已解決 (submitVendorReportOn), so an open
 * status on a reported repair can only come from staff, by 重開 or on the repair form.
 */
export function openAgainAfterReport(status: string) {
  return DISPATCHABLE.has(status);
}

export function vendorPhone(raw: string, callingCode: string) {
  const phone = normalizePhone(raw, callingCode);
  if (!phone) throw new FlowError("errors.phone");
  return phone;
}

/** Taiwan mobiles are shown as 09. Anything else stays E.164. */
export function displayVendorPhone(e164: string) {
  if (/^\+8869\d{8}$/.test(e164)) return `0${e164.slice(4)}`;
  return e164;
}

/** For staff, where they choose a vendor: two with the same name are told apart by the end of the phone, the whole phone if that is the same too. */
export function vendorListName(vendor: { id: string; name: string; phone: string | null }, all: readonly { id: string; name: string; phone: string | null }[]) {
  const phone = vendor.phone, others = all.filter(other => other.id !== vendor.id && other.name === vendor.name);
  if (!phone || !others.length) return vendor.name;
  return `${vendor.name} ${others.some(other => other.phone?.slice(-4) === phone.slice(-4)) ? displayVendorPhone(phone) : `…${phone.slice(-4)}`}`;
}

export function cleanContactWindow(raw: string) {
  const value = raw.trim().replace(/\s+/g, " ");
  if (!value || [...value].length > 160) throw new FlowError("errors.required");
  return value;
}

export function vendorCostMinor(raw: string) {
  const cents = parseAmountCents(raw);
  if (!Number.isInteger(cents)) throw new FlowError("errors.expenseAmount");
  return cents;
}

export function vendorName(raw: string) {
  const name = cleanVendorName(raw);
  if (!name) throw new FlowError("errors.required");
  return name;
}

/** M04b categories. Stored as codes; the labels are i18n. */
export const VENDOR_CATEGORIES = ["water", "climate", "lock", "leak", "other"] as const;

export const VENDOR_CATEGORY_KEY: Record<(typeof VENDOR_CATEGORIES)[number], string> = {
  water: "i_vendor_cat_water",
  climate: "i_vendor_cat_climate",
  lock: "i_vendor_cat_lock",
  leak: "i_vendor_cat_leak",
  other: "i_vendor_cat_other",
};

export function vendorCategory(raw: string) {
  const value = raw.trim();
  if (!VENDOR_CATEGORIES.includes(value as (typeof VENDOR_CATEGORIES)[number])) throw new FlowError("errors.required");
  return value;
}

/** Latest cooperation month from a YYYY-MM-DD repair date. No stored column. */
export function lastCooperationParts(iso: string | null | undefined) {
  const match = /^(\d{4})-(\d{2})-\d{2}/.exec(iso ?? "");
  if (!match) return null;
  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;
  return { year: match[1], month: String(month) };
}

/**
 * Dropdown label. A vendor with no repair date omits 上次合作 entirely.
 * `trade` is the already translated category.
 */
export function vendorMenuLabel(input: { name: string; trade: string; lastOn: string | null | undefined }) {
  const last = lastCooperationParts(input.lastOn);
  if (input.trade && last) {
    return { key: "i_vendor_option_past" as const, name: input.name, trade: input.trade, year: last.year, month: last.month };
  }
  if (input.trade) return { key: "i_vendor_option" as const, name: input.name, trade: input.trade };
  return { key: null, name: input.name };
}

/** Keep the schedule check happy when the visit date is still in the future. */
export function vendorCompletedOn(scheduled: string | null, today: string) {
  if (scheduled && scheduled > today) return scheduled;
  return today;
}
