import type { Locale } from "../i18n";
import { notificationAgo } from "./notification-ago";

/**
 * B-064 / PLT-43-AC8: the context every notification redirect carries (`via=n`, `nk` kind, `nt` instant, `nz` the
 * organization's time zone). Display-only: it selects one of the seven fixed row sentences and a time; it carries no
 * data and authorizes nothing. Anything malformed reads as "no context", so the page renders without the line.
 */
export const CENTER_KINDS = ["rent_due", "rent_overdue", "rent_manual", "payment_confirmed", "payment_rejected", "payment_reversed", "vendor_job_assigned"] as const;
export type NotificationKind = (typeof CENTER_KINDS)[number];
export type NotificationContext = { kind: NotificationKind; at: string; zone: string | null };
type Params = Record<string, string | string[] | undefined> | undefined;

const one = (params: Params, key: string) => { const v = params?.[key]; return typeof v === "string" ? v : undefined; };
function validZone(zone: string | undefined) {
  if (!zone || zone.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(zone)) return null;
  try { new Intl.DateTimeFormat("en", { timeZone: zone }); return zone; } catch { return null; }
}

export function readNotificationContext(params: Params): NotificationContext | null {
  if (one(params, "via") !== "n") return null;
  const kind = one(params, "nk"), at = one(params, "nt");
  if (!kind || !(CENTER_KINDS as readonly string[]).includes(kind)) return null;
  if (!at || at.length > 40 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/.test(at) || !Number.isFinite(Date.parse(at))) return null;
  return { kind: kind as NotificationKind, at, zone: validZone(one(params, "nz")) };
}
/** Whether the request came from a notification at all (`via=n`), even with a malformed line. */
export const fromNotification = (params: Params) => one(params, "via") === "n";

/** Postgres timestamptz text (or ISO) → the canonical ISO the context carries. */
export function contextInstant(value: string): string | null {
  const iso = value.includes("T") ? value : value.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00");
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
export function contextParams(kind: string, occurredAt: string, zone: string | null): URLSearchParams {
  const params = new URLSearchParams({ via: "n", nk: kind });
  const at = contextInstant(occurredAt);
  if (at) params.set("nt", at);
  if (zone) params.set("nz", zone);
  return params;
}
export function contextTime(context: NotificationContext, now: Date, locale: Locale) {
  return notificationAgo(context.at, now, context.zone, locale);
}

/** The context keys of a landing URL, to carry on to the parent page (`via`, `nk`, `nt`, `nz`). */
export function notificationQuery(params: Params): string {
  const query = new URLSearchParams();
  for (const key of ["via", "nk", "nt", "nz"]) { const v = one(params, key); if (v) query.set(key, v); }
  return query.toString();
}
