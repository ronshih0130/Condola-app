/**
 * B-088 TEN-VISIT (TEN-56-AC1…AC4, AC9): pure rules for the tenant visit choice, slots and the time question.
 * Nothing here reads or writes data; the SQL gateways (supabase/migrations/20261121150000_b088_ten_visit.sql) repeat
 * every rule that matters for safety.
 */

/** The three approved slot kinds 平日白天／平日晚上／週末, in canonical order. */
export const SLOT_KINDS = ["weekday_day", "weekday_evening", "weekend"] as const;
export type SlotKind = (typeof SLOT_KINDS)[number];
export type VisitChoice = "home" | "authorised_entry";
/** Tenant-side time state (app.b088_time_state). Agreement is the tenant's own 「可以」, or (B-095) a time recorded as agreed by phone. */
export type TimeState = "none" | "question" | "agreed" | "informed" | "waiting";
const STATES: readonly TimeState[] = ["none", "question", "agreed", "informed", "waiting"];

const isSlot = (value: unknown): value is SlotKind => typeof value === "string" && (SLOT_KINDS as readonly string[]).includes(value);

/** Distinct, canonical order; null when any value is not one of the three kinds. */
export function canonicalSlots(values: readonly unknown[]): SlotKind[] | null {
  if (!values.every(isSlot)) return null;
  return SLOT_KINDS.filter(kind => values.includes(kind));
}

export type VisitInput = { choice: VisitChoice; slots: SlotKind[] };
/**
 * TEN-56-AC1 form rule: a choice is required and 在家 needs at least one slot. 授權進入 is not offered to a tenant until
 * somebody can be named to open the door (MGT-205-AC9), so a posted one is refused.
 * "required" for a missing choice or slot, "invalid" for anything that is not offered.
 */
export function visitFormInput(choice: unknown, slots: readonly unknown[]): VisitInput | "required" | "invalid" {
  if (choice === null || choice === undefined || choice === "") return "required";
  if (choice !== "home") return "invalid";
  const kinds = canonicalSlots(slots);
  if (!kinds) return "invalid";
  if (kinds.length === 0) return "required";
  return { choice, slots: kinds };
}

/** The 「換個時間」 and 「取消授權進入？」 sheets: any non-empty set of the three kinds (AC9). */
export function sheetSlots(slots: readonly unknown[]): SlotKind[] | "required" | "invalid" {
  const kinds = canonicalSlots(slots);
  if (!kinds) return "invalid";
  return kinds.length ? kinds : "required";
}

export type TenantVisit = {
  ticketId: string;
  choice: VisitChoice | null;
  /** The latest visit row's slots (null without a visit row). */
  slots: SlotKind[] | null;
  chosenAt: string | null;
  /** The tenant's latest stated preference (visit rows and every 換個時間); pre-selects the sheets. */
  currentSlots: SlotKind[];
  state: TimeState;
  /** Only for question and agreed (the proposal the tenant may answer). */
  appointmentId: string | null;
  start: string | null;
  end: string | null;
  timezone: string;
  proposalReason?: string | null;
  phoneAgreed?: boolean;
  autoSlot?: SlotKind | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEYS = ["appointment_id", "chosen_at", "choice", "current_slots", "end", "slots", "start", "state", "ticket_id", "timezone"].sort();
const EXTENDED_KEYS = [...KEYS,"proposal_reason","phone_agreed","auto_slot"].sort();
const slotList = (value: unknown) => (Array.isArray(value) ? canonicalSlots(value) : null);
const timeOrNull = (value: unknown) => (value === null ? null : typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : undefined);

/** Strict parse of app.b088_tenant_visits; any unexpected key or value throws (G-ERR, never a guess). */
export function parseTenantVisits(value: unknown): TenantVisit[] {
  if (value === null) return [];
  if (!Array.isArray(value)) throw new Error("Invalid visit read");
  return value.map(row => {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Invalid visit read");
    const r = row as Record<string, unknown>;
    const extended=Object.keys(r).sort().join()===EXTENDED_KEYS.join();
    if (!extended&&Object.keys(r).sort().join() !== KEYS.join()) throw new Error("Invalid visit read");
    const state = r.state as TimeState;
    const choice = r.choice;
    const slots = r.slots === null ? null : slotList(r.slots);
    const currentSlots = slotList(r.current_slots);
    const chosenAt = timeOrNull(r.chosen_at), start = timeOrNull(r.start), end = timeOrNull(r.end);
    if (typeof r.ticket_id !== "string" || !UUID.test(r.ticket_id) || !STATES.includes(state)
      || (choice !== null && choice !== "home" && choice !== "authorised_entry")
      || (r.slots !== null && !slots) || !currentSlots || chosenAt === undefined || start === undefined || end === undefined
      || (r.appointment_id !== null && (typeof r.appointment_id !== "string" || !UUID.test(r.appointment_id)))
      || typeof r.timezone !== "string" || !r.timezone
      || ((state === "question" || state === "agreed") !== (r.appointment_id !== null))
      || ((state === "question" || state === "agreed" || state === "informed") !== (start !== null))) {
      throw new Error("Invalid visit read");
    }
    if(extended){
      if ((r.proposal_reason!==null&&(typeof r.proposal_reason!=="string"||state!=="question"||[...r.proposal_reason].length>500))
        || typeof r.phone_agreed!=="boolean" || (r.phone_agreed&&state!=="agreed")
        || (r.auto_slot!==null&&(!isSlot(r.auto_slot)||state!=="agreed"||r.phone_agreed))) throw new Error("Invalid visit read");
    }
    return {
      ticketId: r.ticket_id, choice: choice as VisitChoice | null, slots, chosenAt, currentSlots, state,
      appointmentId: r.appointment_id as string | null, start, end, timezone: r.timezone,
      ...(extended?{proposalReason:r.proposal_reason as string|null,phoneAgreed:r.phone_agreed as boolean,autoSlot:r.auto_slot as SlotKind|null}:{}),
    };
  });
}

/** {date} = M/D（週） and {time} = HH:mm in the property's timezone, from the proposal's start (as the frame). */
export function visitWhen(iso: string, timezone: string, locale: "zh-TW" | "en"): { date: string; time: string } {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) throw new Error("Invalid time");
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)?.value ?? "";
  const time = `${part("hour")}:${part("minute")}`;
  if (locale === "en") return { date: `${part("weekday")} ${part("month")}/${part("day")}`, time };
  const week: Record<string, string> = { Mon: "一", Tue: "二", Wed: "三", Thu: "四", Fri: "五", Sat: "六", Sun: "日" };
  return { date: `${part("month")}/${part("day")}（${week[part("weekday")]}）`, time };
}

/** Whether the time leads apply: only while the repair has not started (status open / triaged / assigned). */
export function timeLeadApplies(status: string): boolean {
  return status === "open" || status === "triaged" || status === "assigned";
}

/** GS-02 (TEN-56-AC1): what the tenant typed on 新增報修, kept across a failed save (never stored, never in a URL). */
export type RepairDraft = { repairCategory?: string; category: string; title: string; description: string; visit: string; slots: string[]; requestId: string };
/** The 3.0 create action's state: null until a save fails; then the error key and the draft to show again. */
/** `sent`: the repair exists and the form still has photos to send (only a form that said `photos=1`). `lost`: no answer came. */
export type RepairCreateState = null | { error: string; draft: RepairDraft; attempt: number; sent?: { id: string; href: string }; lost?: true };
/** PLT-60: the LINE group draft a form was opened from, as createTicket takes it; nothing for every other form. */
export function helperDraftInput(formData: FormData): { helperDraft?: string } {
  const value = formData.get("helperDraft");
  return typeof value === "string" ? { helperDraft: value } : {};
}
/** Where a repair form leads afterwards. One opened from the LINE group stays with the group's lease, also for a tenant with several. */
export const repairReturn = (formData: FormData, sent?: string) => {
  const helper = formData.get("from") === "helper";
  return sent ? `/t/repair?done=1&id=${sent}${helper ? "&new=helper" : ""}` : `/t/repair${helper ? "?new=helper" : ""}`;
};
const field = (value: FormDataEntryValue | null) => (typeof value === "string" ? value : "");
export function repairDraft(formData: FormData): RepairDraft {
  return {
    ...(formData.has("repairCategory") ? { repairCategory: field(formData.get("repairCategory")) } : {}),
    category: field(formData.get("category")), title: field(formData.get("title")), description: field(formData.get("description")),
    visit: field(formData.get("visit")), slots: formData.getAll("slots").filter((v): v is string => typeof v === "string"),
    requestId: field(formData.get("requestId")),
  };
}
