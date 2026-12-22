import { buildLiffUrl } from "../liff-url";
import type { LiffEntry } from "./store";

/** The three pages the helper's buttons open. Each one signs the person in and checks their rights itself. */
export const HELPER_PATHS = { explain: "/t/helper", form: "/t/repair?new=helper", repairs: "/t/repair?view=list" } as const;
export type HelperLinks = Record<keyof typeof HELPER_PATHS, string | null>;

/** Names the company and the page, never a person, a lease or a draft. Null when LIFF is not set up. */
export function helperLinks(entry: LiffEntry | null, orgId: string): HelperLinks {
  const make = (next: string) => {
    if (!entry) return null;
    try { return buildLiffUrl({ liffId: entry.liffId, portal: "tenant", orgId, next, mode: entry.mode }); } catch { return null; }
  };
  return { explain: make(HELPER_PATHS.explain), form: make(HELPER_PATHS.form), repairs: make(HELPER_PATHS.repairs) };
}
