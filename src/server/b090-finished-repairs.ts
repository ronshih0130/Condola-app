import { makeT, type Locale } from "@/i18n";
import { brandV3TenantHomeCopy } from "@/i18n/lanes/brand-v3-tenant-home";
import { REPAIR_CAT_KEY } from "@/lib/repair-labels";
import type { SharedRepair } from "./mgt204-shared-repairs";

/** A repair that was finished in the last days. `id` only for the reader's own one: the repair of a roommate can't be opened. */
export type FinishedRepair = { id?: string; name: string };
export const FINISHED_DAYS = 7;
export const FINISHED_LIMIT = 3;
type OwnRepair = { id: string; title: string; status: string; completed_on?: string | null };
const day = (ymd: string) => Date.parse(`${ymd}T00:00:00Z`) / 86_400_000;

/**
 * Design 2026-12-24: 首頁 says for 7 days that a repair is finished, the day it was finished counted. `today` is the day in Taipei, as
 * `completed_on` is. A roommate's repair has its category, never the words of the person who reported it; 其他 alone would read as "the others".
 */
export function finishedRepairs(own: readonly OwnRepair[], shared: readonly SharedRepair[], today: string, locale: Locale): FinishedRepair[] {
  const t = makeT(locale), unnamed = brandV3TenantHomeCopy(locale).repairUnnamed;
  const recent = (status: string, on: string | null | undefined) => {
    if ((status !== "resolved" && status !== "closed") || !on) return false;
    // A vendor who finishes before the agreed day leaves that later day as the day it was finished: it is done all the same.
    return day(today) - day(on) < FINISHED_DAYS;
  };
  return [
    ...own.filter(r => recent(r.status, r.completed_on)).map(r => ({ on: r.completed_on!, repair: { id: r.id, name: r.title } as FinishedRepair })),
    ...shared.filter(r => recent(r.status, r.completedOn)).map(r => ({ on: r.completedOn!, repair: { name: r.repairCategory ?? (r.category !== "other" && REPAIR_CAT_KEY[r.category] ? t(REPAIR_CAT_KEY[r.category]) : unnamed) } })),
  ].sort((a, b) => b.on.localeCompare(a.on)).slice(0, FINISHED_LIMIT).map(({ repair }) => repair);
}
