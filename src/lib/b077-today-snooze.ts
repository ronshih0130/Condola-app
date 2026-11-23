import type { TodayRow } from "./b3-today";

/**
 * B-077 / MGT-142 今天「稍後再說」 rules shared by the page, the server and the client control. Pure; no crypto, no
 * server import, so it is safe in client code. The database decides matches (app.b077_snooze_list).
 */
export const SNOOZE_CHOICES = ["tomorrow", "monday", "before_due"] as const;
export type SnoozeChoice = typeof SNOOZE_CHOICES[number];
export const SNOOZE_CANDIDATE_LIMIT = 200;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** Same allowlist as the app.b077_today_snoozes.row_key CHECK: payment:, reply and overdue: are never snoozable. */
export const SNOOZE_KEY = new RegExp(`^(repair:${UUID}|rental:(vacant|renewal_ask|early_vacancy):(unit|room):${UUID}|bank|month-close:[0-9]{4}-(0[1-9]|1[0-2]))$`);
/** MGT-142-AC5 (a report waiting for the company), AC8 (待你回覆) and 等別人 rows: refused before any DB call. */
export function snoozeRefusedKey(key: string): boolean {
  return key.startsWith("payment:") || key === "reply" || key.startsWith("overdue:");
}

/** MGT-142-AC1/AC5/AC8: only 輪到你 rows the viewer can act on, never a payment report or 待你回覆. */
export function snoozable(item: TodayRow): boolean {
  switch (item.type) {
    case "repair": return item.row.holder === "manager" && item.row.viewerCanAct;
    case "rental": case "bank": case "monthClose": return true;
    default: return false;
  }
}
/** MGT-142-AC6: the dated rows are renewal (lease end) and early vacancy (departure); 月結 has none (AC9 Q50). */
export function snoozeDueDate(item: TodayRow): string | null {
  if (item.type !== "rental" || (item.row.kind !== "renewal_ask" && item.row.kind !== "early_vacancy")) return null;
  return item.row.date && /^\d{4}-\d{2}-\d{2}$/.test(item.row.date) ? item.row.date : null;
}
/** The lease behind a lease-bound rental row (the source token reads its messages and payments). */
export function snoozeRef(item: TodayRow): string | null {
  return item.type === "rental" && (item.row.kind === "renewal_ask" || item.row.kind === "early_vacancy") ? item.row.leaseId : null;
}
/** MGT-142-AC8: the count that brings 待對帳 / 月結 back when it rises. */
export function snoozeCount(item: TodayRow): number | null {
  return item.type === "bank" ? item.row.count : item.type === "monthClose" ? item.row.owners : null;
}

/** ISO calendar date arithmetic (UTC midnight, no time zone involved). */
export function addDays(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
/** The next Monday strictly after `day` (as the save gateway: today + (8 − isodow)). */
export function nextMonday(day: string): string {
  const isodow = new Date(`${day}T00:00:00Z`).getUTCDay() || 7;
  return addDays(day, 8 - isodow);
}

/**
 * MGT-142-AC1/AC6/AC8, AC9 Q50/Q51: 明天 and 下週一 for every snoozable row; 到期前 7 天 only for a dated row whose due
 * date is 8 or more days after the org's today. Without a known today (list unavailable) never 到期前 7 天.
 */
export function snoozeChoices(item: TodayRow, today: string | null): SnoozeChoice[] {
  if (!snoozable(item)) return [];
  const due = snoozeDueDate(item);
  return due && today && due >= addDays(today, 8) ? ["tomorrow", "monday", "before_due"] : ["tomorrow", "monday"];
}

/** MGT-142-AC9 Q47: 「明天回來」, 「下週一回來」 or 「{M}/{D} 回來」. */
export type ReturnLabel = { kind: "tomorrow" } | { kind: "monday" } | { kind: "date"; month: number; day: number };
export function returnLabel(until: string, today: string | null): ReturnLabel {
  if (today && until === addDays(today, 1)) return { kind: "tomorrow" };
  if (today && until === nextMonday(today)) return { kind: "monday" };
  return { kind: "date", month: Number(until.slice(5, 7)), day: Number(until.slice(8, 10)) };
}

/**
 * MGT-142-AC3: the stable turn facts behind a row, as canonical JSON. Time-relative fields (dayNumber, wait labels)
 * and display-only fields (names, amounts, titles) are excluded; the server hashes this (SHA-256).
 */
export function snoozeFacts(item: TodayRow): string | null {
  switch (item.type) {
    case "repair": {
      const r = item.row;
      return JSON.stringify(["repair", r.ticketId, r.rule, r.holder, r.step, r.since, r.sinceExact, r.why]);
    }
    case "rental": {
      const r = item.row;
      return JSON.stringify(["rental", r.kind, r.targetKind, r.targetId, r.leaseId, r.date, r.reason]);
    }
    case "bank": return JSON.stringify(["bank"]);
    case "monthClose": return JSON.stringify(["monthClose", item.row.period]);
    default: return null;
  }
}
