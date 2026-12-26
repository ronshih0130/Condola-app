import { translate, type Locale } from "@/i18n";
import { brandV3TodayCopy } from "@/i18n/lanes/brand-v3";
import { repairsOpsCopy } from "@/i18n/lanes/brand-v3-repairs-ops";
import { ticketRelayCopy } from "@/i18n/lanes/brand-v3-ticket-relay";
import { brandV4TodayCopy } from "@/i18n/lanes/brand-v4-today";
import { vendorLinkCopy } from "@/i18n/lanes/vendor-link";
import type { TodayRepairRow, TodayRepairs } from "@/server/b3-today-repairs";
import type { RepairRow } from "@/server/b057-repairs";
import { displaySampleName } from "@/server/sandbox-data";
import { repairAction, repairChip, repairsHref } from "../v3/m/tickets/ops";

export type StaffRepairGroup = "mine" | "waiting" | "dispatch" | "progress" | "done" | "cancelled";
export type StaffRepairLine = { id: string; title: string; place: string; state: string; /** Two sentences of their own: they stand on a line of their own. */ note?: string; href: string; action?: { label: string; href: string } };
/** The 3.0 今天 words for each step. */
export function repairStepWords(locale: Locale): Record<TodayRepairRow["step"], string> {
  const old = brandV3TodayCopy(locale);
  return { confirm_cost: old.repairConfirm, dispatch: old.repairDispatch, re_estimate: old.repairReEstimate, in_progress: old.repairInProgress, approve_estimate: old.repairApprove, do_repair: old.repairDo, report_cost: old.repairReport, done: repairsOpsCopy(locale).done };
}
const ORDER: StaffRepairGroup[] = ["mine", "waiting", "dispatch", "progress", "done", "cancelled"];

/**
 * The staff list in 4.0 (wave3 `m-list`): what waits for you, then for others, then the rest. Whose turn it is comes from
 * the reader 今天 uses. Where that says nothing (維修人員, a failed read, a repair past its limit) the row keeps the
 * 3.0 list's own stage and stands under it.
 */
export function staffRepairGroups(rows: RepairRow[], turns: TodayRepairs | null, input: { canDispatch: boolean; filter?: string; locale: Locale }): { key: StaffRepairGroup; lines: StaffRepairLine[] }[] {
  const { canDispatch, filter, locale } = input, ops = repairsOpsCopy(locale), today = brandV4TodayCopy(locale), old = brandV3TodayCopy(locale), steps = repairStepWords(locale), comma = locale === "en" ? ", " : "，";
  const known = canDispatch && turns?.state === "ready" ? [...turns.mine, ...turns.others] : [], rank = new Map(known.map((turn, index) => [turn.ticketId, index]));
  const mine = (turn: TodayRepairRow) => turn.holder === "manager" && turn.viewerCanAct;
  const upper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1), say = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(comma);
  const groups = new Map<StaffRepairGroup, StaffRepairLine[]>();
  for (const row of [...rows].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity) || 0)) {
    // A cancelled repair is over, whatever an older turn says.
    const turn = row.bucket === "cancelled" ? undefined : known[rank.get(row.id) ?? -1], href = `/m/tickets/${row.id}`;
    const panel = (name: string) => repairsHref({ filter, panel: name, ticket: row.id });
    const line = { id: row.id, title: row.title, place: `#${row.number} ${say(displaySampleName(row.place), row.handler && displaySampleName(row.handler))}`, href };
    const put = (key: StaffRepairGroup, extra: Pick<StaffRepairLine, "state" | "note" | "action">) => { groups.set(key, [...groups.get(key) ?? [], { ...line, ...extra }]); };
    if (turn) {
      const step = steps[turn.step];
      const day = turn.dayNumber !== null && translate(old, "repairDay", { days: turn.dayNumber }).replace(/ /g, "\u00a0"), note = turn.why === "unshared" ? old.whyUnshared : undefined;
      if (mine(turn)) {
        const state = turn.why === "declined" ? today.declined : turn.why === "link" ? old.whyLink : { dispatch: row.bucket === "dispatch" ? ops.dispatch : repairChip(row, locale), in_progress: ops.progress, confirm_cost: today.checkCost, re_estimate: today.reEstimate }[turn.step as "dispatch"] ?? repairChip(row, locale);
        // 派工 opens the panel only where the panel can dispatch; everything else is decided on the repair's own page.
        // MGT-184-AC4: sent to a vendor who can't see the job yet: the button names that step and opens its form, it isn't 「派工」 again.
        const share = turn.why === "unshared" && turn.step === "dispatch" && row.bucket === "progress";
        const target = share ? `${href}?sheet=sharing` : turn.step === "dispatch" && row.bucket === "dispatch" ? panel("dispatch") : turn.step === "in_progress" && row.bucket === "progress" ? panel("progress") : href;
        put("mine", { state: say(state, day), note, action: { label: share ? vendorLinkCopy(locale).review : turn.why === "declined" && turn.step === "dispatch" ? today.again : turn.step === "in_progress" ? ops.actProgress : upper(step), href: target } });
      } else {
        const wait = translate(old, turn.holder === "owner" ? "waitOwner" : turn.holder === "vendor" ? "waitVendor" : "waitManager", { step });
        put("waiting", { state: say(turn.why === "link" && old.whyLink, wait, day), note });
      }
      continue;
    }
    const action = repairAction(row, canDispatch, locale), opens = row.bucket === "progress" || (row.bucket === "dispatch" && canDispatch);
    put(row.bucket === "dispatch" && canDispatch ? "mine" : row.bucket, {
      state: row.jobDeclined ? ticketRelayCopy(locale).why.blocked_declined : row.status === "assigned" ? ops.assigned : repairChip(row, locale),
      ...(opens ? { action: { label: row.jobDeclined ? today.again : action.label, href: panel(action.panel) } } : {}),
    });
  }
  return ORDER.filter(key => groups.has(key)).map(key => ({ key, lines: groups.get(key)! }));
}
