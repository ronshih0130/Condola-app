import { parseOptionalDate, parseOptionalMoney } from "./repair-rules";

export const oneLine = (raw: string) => raw.trim().replace(/\s+/g, " ") || null;

/** The fields of 「修繕紀錄」 that somebody else may change while the page is open. */
export type RepairFields = {
  status: string; vendorName: string | null; estimated: number | null; finalCost: number | null;
  costBearer: string; scheduledOn: string | null; completedOn: string | null;
};
const REPAIR_FIELDS = ["status", "vendorName", "estimated", "finalCost", "costBearer", "scheduledOn", "completedOn"] as const;

/** What the page showed, out of its hidden fields; null for a form without them. A field the page didn't offer is missing. */
export function repairSeen(form: FormData): Partial<RepairFields> | null {
  if (!form.has("seenStatus")) return null;
  const read = <V>(name: string, value: (raw: string) => V) => { const raw = form.get(name); return raw === null ? undefined : value(String(raw)); };
  const seen = {
    status: read("seenStatus", raw => raw), vendorName: read("seenVendorName", oneLine), estimated: read("seenEstimated", parseOptionalMoney),
    finalCost: read("seenFinalCost", parseOptionalMoney), costBearer: read("seenCostBearer", raw => raw),
    scheduledOn: read("seenScheduledOn", parseOptionalDate), completedOn: read("seenCompletedOn", parseOptionalDate),
  };
  return Object.fromEntries(Object.entries(seen).filter(([, value]) => value !== undefined)) as Partial<RepairFields>;
}

/** 2026-12-24: a page left open must not undo what was saved meanwhile. A field that still says what the page showed keeps `now`.
 *  One that staff changed is stored, unless somebody else changed the same field to something else: that is a `clash`. */
export function keepNewerRepairFields(typed: RepairFields, seen: Partial<RepairFields>, now: RepairFields) {
  const fields = { ...now }, touched = new Set<keyof RepairFields>();
  const set = <K extends keyof RepairFields>(key: K) => { fields[key] = typed[key]; touched.add(key); };
  for (const key of REPAIR_FIELDS) if (key in seen && typed[key] !== seen[key]) set(key);
  const clash = [...touched].some(key => now[key] !== seen[key] && now[key] !== typed[key]);
  return { fields, touched, clash };
}
