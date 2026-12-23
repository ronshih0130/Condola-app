import { buildLiffUrl } from "../liff-url";
import { HELPER_SHEET_PATH, helperSheetLiffId } from "./sheet-done";
import type { HelperContext, LiffEntry } from "./store";

/** The pages behind the helper's buttons. Each one signs the person in and checks their rights itself. */
export const HELPER_PATHS = { explain: "/t/helper", repairs: "/t/repair?view=list" } as const;
/** PLT-78-AC4: this group and, from a card, this repair. Random ids of our own that open nothing by themselves. */
export const helperSheetPath = (setupId: string, draftId?: string | null) => `${HELPER_SHEET_PATH}?group=${setupId}${draftId ? `&card=${draftId}` : ""}`;
export type HelperLinks = Record<keyof typeof HELPER_PATHS | "form", string | null>;

/** Names the company and the page, never a person or a lease. Null when LIFF is not set up. The form opens as a sheet once that LIFF app has an id. */
export function helperLinks(entry: LiffEntry | null, found: Pick<HelperContext, "orgId" | "setupId"> | null, draftId?: string | null, sheet = helperSheetLiffId()): HelperLinks {
  const make = (next: string, liffId?: string | null) => {
    if (!entry || !found) return null;
    try { return buildLiffUrl({ liffId: liffId || entry.liffId, portal: "tenant", orgId: found.orgId, next, mode: entry.mode }); } catch { return null; }
  };
  return { explain: make(HELPER_PATHS.explain), repairs: make(HELPER_PATHS.repairs), form: found && make(helperSheetPath(found.setupId, draftId), entry?.mode === "unified" ? sheet : null) };
}
