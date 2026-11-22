/**
 * B-066 (VF-2) estimate view models: strict decoders for the three readers changed in place by
 * 20261121180000_b066_estimate_versions.sql, plus pure presentation helpers. Client-safe: no server imports.
 * Anything unexpected is a read failure (thrown), never a guessed state.
 */
import { formatEstimateAmount } from "./b066-estimate-money";

export const ESTIMATE_STATES = ["superseded", "approved", "rejected", "more_information", "pending_approval", "policy_qualified"] as const;
export type EstimateState = (typeof ESTIMATE_STATES)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AMOUNT = /^(0|[1-9][0-9]{0,18})$/;
const JOB_NO = /^[1-9][0-9]{0,18}$/;

function fail(): never {
  throw new Error("Malformed estimate read");
}
function record(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail();
  return raw as Record<string, unknown>;
}
function state(value: unknown): EstimateState {
  return (ESTIMATE_STATES as readonly unknown[]).includes(value) ? value as EstimateState : fail();
}
/**
 * Lengths count Unicode characters (code points) of the trimmed text, the writers' own rule (assertText,
 * cleanVendorName) and PostgreSQL's length(btrim(...)) checks, never UTF-16 units (Codex code r1).
 */
function text(value: unknown, max = 8000): string {
  if (typeof value !== "string") fail();
  const length = [...value.trim()].length;
  return length > 0 && length <= max ? value : fail();
}
function time(value: unknown): string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : fail();
}
function zone(value: unknown): string {
  if (typeof value !== "string" || !value) fail();
  try { new Intl.DateTimeFormat("en-US", { timeZone: value }); } catch { fail(); }
  return value;
}
function money(row: Record<string, unknown>) {
  const amountMinor = row.amountMinor, currency = row.currency, minorUnit = row.minorUnit;
  if (typeof amountMinor !== "string" || !AMOUNT.test(amountMinor) || typeof currency !== "string"
    || typeof minorUnit !== "number") fail();
  formatEstimateAmount(amountMinor, currency, minorUnit); // validates the bounds exactly
  return { amountMinor, currency: currency.trim(), minorUnit };
}
function jobNo(value: unknown): number {
  if (typeof value !== "string" || !JOB_NO.test(value)) fail();
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : fail();
}
function reason(value: unknown, current: boolean, s: EstimateState): string | null {
  if (value === null || value === undefined) return null;
  // The reader only ever sends the owner's reason on a returned head (VEN-19-AC11).
  if (!current || (s !== "rejected" && s !== "more_information")) fail();
  return text(value, 4000);
}

/** One of this vendor job's own versions (app.b026_vendor_estimate_context → versions[]). */
export type VendorEstimateVersion = {
  jobVersionNo: number; amountMinor: string; currency: string; minorUnit: number; workScope: string;
  submittedAt: string; isCurrent: boolean; state: EstimateState; returnReason: string | null;
};
export type VendorEstimateView = {
  headId: string | null; currency: string; minorUnit: number; photos: { id: string }[];
  timezone: string; versions: VendorEstimateVersion[];
};

export function parseVendorEstimateView(raw: unknown): VendorEstimateView {
  const row = record(raw);
  const headId = row.headId ?? null;
  if (headId !== null && (typeof headId !== "string" || !UUID.test(headId))) fail();
  if (typeof row.currency !== "string" || !/^[A-Z]{3}$/.test(row.currency.trim())) fail();
  if (typeof row.minorUnit !== "number" || !Number.isInteger(row.minorUnit) || row.minorUnit < 0 || row.minorUnit > 4) fail();
  if (!Array.isArray(row.photos) || !Array.isArray(row.versions)) fail();
  const photos = row.photos.map(item => {
    const photo = record(item);
    return typeof photo.id === "string" && UUID.test(photo.id) ? { id: photo.id } : fail();
  });
  const versions = row.versions.map((item): VendorEstimateVersion => {
    const v = record(item);
    if (typeof v.isCurrent !== "boolean") fail();
    const s = state(v.state);
    return { jobVersionNo: jobNo(v.jobVersionNo), ...money(v), workScope: text(v.workScope), submittedAt: time(v.submittedAt),
      isCurrent: v.isCurrent, state: s, returnReason: reason(v.returnReason, v.isCurrent, s) };
  });
  return { headId, currency: row.currency.trim(), minorUnit: row.minorUnit, photos, timezone: zone(row.timezone), versions };
}

/** This job's own latest version on an open case (app.b105_vendor_case → estimate). */
export type CaseEstimate = {
  jobVersionNo: number; isCurrent: boolean; state: EstimateState; amountMinor: string; currency: string;
  minorUnit: number; submittedAt: string; timezone: string; returnReason: string | null; workAllowed: boolean;
};

export function parseCaseEstimate(raw: unknown): CaseEstimate | null {
  if (raw === null) return null;
  const row = record(raw);
  if (typeof row.isCurrent !== "boolean" || typeof row.workAllowed !== "boolean") fail();
  const s = state(row.state);
  return { jobVersionNo: jobNo(row.jobVersionNo), isCurrent: row.isCurrent, state: s, ...money(row),
    submittedAt: time(row.submittedAt), timezone: zone(row.timezone), returnReason: reason(row.returnReason, row.isCurrent, s),
    workAllowed: row.workAllowed };
}

/** One row of app.b026_manager_estimates after B-066 (MGT-123-AC1, AC6). */
export type ManagerEstimateRow = {
  versionId: string; versionNo: number; jobVersionNo: number; vendorJobId: string; vendorName: string;
  amountMinor: string; currency: string; minorUnit: number; workScope: string; isCurrent: boolean; state: EstimateState;
  submittedAt: string; timezone: string;
};

export function parseManagerEstimateRows(raw: unknown): ManagerEstimateRow[] {
  if (!Array.isArray(raw)) fail();
  return raw.map((item): ManagerEstimateRow => {
    const row = record(item);
    if (typeof row.versionId !== "string" || !UUID.test(row.versionId) || typeof row.vendorJobId !== "string"
      || !UUID.test(row.vendorJobId) || typeof row.isCurrent !== "boolean") fail();
    return { versionId: row.versionId, versionNo: jobNo(row.versionNo), jobVersionNo: jobNo(row.jobVersionNo),
      vendorJobId: row.vendorJobId, vendorName: text(row.vendorName, 80), ...money(row), workScope: text(row.workScope),
      isCurrent: row.isCurrent, state: state(row.state), submittedAt: time(row.submittedAt), timezone: zone(row.timezone) };
  });
}

const RETURNED: readonly EstimateState[] = ["rejected", "more_information"];
export const isReturned = (s: EstimateState) => RETURNED.includes(s);
export const isApproved = (s: EstimateState) => s === "approved" || s === "policy_qualified";

/** 「11/19 15:05」 in the property's time zone (R10-MEST-RO). */
export function estimateTime(iso: string, timeZone: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, month: "numeric", day: "numeric",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(iso)).map(p => [p.type, p.value]));
  return `${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`;
}
/** 「11/19」 in the property's time zone (R10-EST-BACK-VEN version line). */
export function estimateDay(iso: string, timeZone: string): string {
  return estimateTime(iso, timeZone).split(" ")[0];
}
