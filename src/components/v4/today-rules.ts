import { dictionary, translate, type Locale } from "@/i18n";
import { brandV3TodayCopy } from "@/i18n/lanes/brand-v3";
import { mgt172Copy } from "@/i18n/lanes/brand-v3-mgt172";
import { brandV4TodayCopy } from "@/i18n/lanes/brand-v4-today";
import { oldestFirst, rowKey, snoozeChoices, todayMineRows, todayOverview, todayRowHref, type SnoozeChoice, type TodayRow, type TodaySource, type TodayTurns } from "@/lib/b3-today";
import { formatDate, moneyLabel } from "@/server/format";
import { displaySampleName } from "@/server/sandbox-data";
import type { Session } from "@/server/types";

export type GroupKey = "money" | "repairs" | "messages" | "leasing";
export type TodayLine = {
  key: string; kind: string; title: string; detail: string; /** Set with `late`: what stands between the two. */ comma?: string; late?: string; href: string;
  /** A row about a room opens a panel with these; a summary row opens one only when it can be put away. */
  facts?: [string, string][]; action?: string; snooze?: SnoozeChoice[]; wait?: string;
};
export type TodayGroup = { key: GroupKey; count: number; rows: TodayLine[]; missing: TodaySource[]; all: { href: string; count: number }[] };

const GROUPS: GroupKey[] = ["money", "repairs", "messages", "leasing"];
const SOURCE_GROUP: Record<TodaySource, GroupKey> = { payments: "money", overdue: "money", bank: "money", monthClose: "money", repairs: "repairs", reply: "messages", rentals: "leasing", inviteFailures: "leasing" };
/** Approved order inside a group (BUILD-NOW.md): late bills first, and renewals, empty rooms, rooms about to empty. */
const RANK: Record<string, number> = { overdue: 0, payment: 1, bank: 2, monthClose: 3, renewal_ask: 0, vacant: 1, early_vacancy: 2, inviteFailure: 3 };
const groupOf = (item: TodayRow): GroupKey => item.type === "repair" ? "repairs" : item.type === "reply" ? "messages" : item.type === "rental" || item.type === "inviteFailure" ? "leasing" : "money";
const rank = (item: TodayRow) => RANK[item.type === "rental" ? item.row.kind : item.type] ?? 0;

/** One row in the 4.0 words. The same facts, order of steps and destinations as the 3.0 page; nothing extra is read. */
export function todayLine(item: TodayRow, { session, roomUnits, today, year, wait, remind }: {
  /** The calendar year now, so an older month close names its own. */ year: string;
  session: Session; roomUnits: Record<string, string>; today: string | null; wait: (since: string | null) => string; remind: boolean;
}): TodayLine {
  const locale = session.locale, copy = brandV4TodayCopy(locale), old = brandV3TodayCopy(locale), comma = locale === "en" ? ", " : "，";
  const say = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(comma);
  const base = { key: rowKey(item), href: todayRowHref(item, roomUnits), snooze: snoozeChoices(item, today) };
  const facts = (...list: [string, string][]) => list.filter(([, value]) => value);
  if (item.type === "reply") return { ...base, kind: "reply", title: old.replyTitle, detail: translate(old, "replyLine", { count: item.row.threads, wait: wait(item.row.oldest) }).replace("・", "，"), action: copy.answer };
  if (item.type === "bank") return { ...base, kind: "bank", title: old.bankTitle, detail: translate(old, "bankLine", { count: item.row.count }), action: copy.match };
  if (item.type === "monthClose") {
    const own = item.row.period.slice(0, 4), month = own === year ? item.row.month : locale === "en" ? item.row.period : `${own} 年 ${item.row.month}`;
    return { ...base, kind: "month-close", title: old.monthCloseTitle, detail: translate(old, item.row.owners > 0 ? "monthCloseLine" : "monthCloseOnlyLine", { month, count: item.row.owners }).replace("・", "，"), action: copy.close };
  }
  if (item.type === "inviteFailure") return { ...base, kind: "invite-send-failed", title: mgt172Copy(locale).todayFailure.replace("{name}", displaySampleName(item.row.name)), detail: "", action: copy.invite };
  const title = displaySampleName(item.row.place);
  if (item.type === "repair") {
    const row = item.row, mine = row.holder === "manager" && row.viewerCanAct;
    const step = ({ confirm_cost: old.repairConfirm, dispatch: old.repairDispatch, re_estimate: old.repairReEstimate, in_progress: old.repairInProgress,
      approve_estimate: old.repairApprove, do_repair: old.repairDo, report_cost: old.repairReport } as Record<string, string>)[row.step];
    if (!step) throw new Error("Unapproved repair step");
    const why = row.why === "declined" ? old.whyDeclined : row.why === "link" ? old.whyLink : row.why === "unshared" ? old.whyUnshared : "";
    const day = row.dayNumber !== null ? translate(old, "repairDay", { days: row.dayNumber }) : "";
    return { ...base, kind: `repair-${row.step}`, title, detail: say(row.title, why, mine && day),
      ...(mine ? { action: row.why === "declined" && row.step === "dispatch" ? copy.again : step, facts: facts([copy.room, title], [copy.issue, row.title], [copy.status, say(why, day)]) }
        : { wait: translate(old, row.holder === "owner" ? "waitOwner" : row.holder === "vendor" ? "waitVendor" : "waitManager", { step }) }) };
  }
  const name = item.row.tenantName ? displaySampleName(item.row.tenantName) : "", spaced = name && locale === "en" ? ` ${name}` : name;
  if (item.type === "payment") {
    const amount = moneyLabel(item.row.amountMinor, item.row.currency, locale), mine = item.row.holder === "manager";
    return { ...base, kind: item.row.rule, title, detail: say(name, mine ? `${old.reported.split("・")[0].split(" · ")[0]} ${amount}` : amount),
      ...(mine ? { action: copy.confirm, facts: facts([copy.room, title], [copy.tenant, name], [copy.amount, amount]) } : { wait: translate(old, "reReport", { name: spaced }) }) };
  }
  if (item.type === "overdue") {
    const amount = moneyLabel(item.row.amountMinor, item.row.currency, locale), late = translate(old, "overdue", { days: item.row.dayNumber }), lease = encodeURIComponent(item.row.leaseId);
    return { ...base, kind: "overdue", title, detail: say(name, amount), comma, late, href: remind ? `/m/rent/remind/${lease}` : `/m/leases/${lease}`,
      action: remind ? copy.remind : copy.lease, facts: facts([copy.room, title], [copy.tenant, name], [copy.amount, amount]) };
  }
  const row = item.row, date = row.date ? formatDate(row.date, locale, session.calendar, dictionary(locale)) : "";
  const detail = row.kind === "vacant" ? say(old.vacantBadge, row.dayNumber !== null && translate(old, "vacantDays", { days: row.dayNumber }))
    : row.kind === "renewal_ask" ? say(name, date && translate(old, "renewalDate", { date }))
      : say(row.reason === "declined" && name ? translate(old, "declined", { name }) : name, date && translate(old, "departureDate", { date }));
  return { ...base, kind: row.kind, title, detail, action: row.kind === "renewal_ask" ? copy.intent : row.kind === "vacant" ? copy.find : old.early,
    facts: facts([copy.room, title], [copy.tenant, name], [copy.status, detail.replace(`${name}${comma}`, "")]) };
}

/**
 * The 3.0 overview in four groups. One thing moves: an overdue bill is the manager's to chase, so it counts under
 * 「待你處理」 instead of 「等待他人」 (approved with today-a). Every total is the 3.0 one, moved the same way.
 */
export function todayGroups(turns: TodayTurns, input: Omit<Parameters<typeof todayLine>[1], "roomUnits" | "today">) {
  const overview = todayOverview(turns);
  if (overview.state !== "ready") return overview;
  const line = (item: TodayRow) => todayLine(item, { ...input, roomUnits: turns.roomUnits, today: overview.snoozeToday });
  const late = turns.overdue.state === "ready" ? turns.overdue.count : 0;
  const overdue = turns.overdue.state === "ready" ? oldestFirst(turns.overdue.others.map(row => ({ type: "overdue" as const, row }))) : [];
  const { counts } = overview, invites = turns.inviteFailures?.state === "ready" ? turns.inviteFailures.rows.length : 0;
  const leasing = counts.renewal + counts.early + counts.vacant + invites, money = counts.payments + counts.bank + counts.monthClose;
  const total: Record<GroupKey, number> = { money: money + late, repairs: overview.mineCount - money - counts.reply - leasing, messages: counts.reply, leasing };
  const hidden = new Set(overview.collapsed.map(entry => rowKey(entry.item)));
  const mine = [...todayMineRows(turns).filter(item => !hidden.has(rowKey(item))), ...overdue], links: Record<GroupKey, string[]> = { money: ["overdue", "payments"], repairs: ["repairs"], messages: [], leasing: ["renewal", "vacant", "early"] };
  const lists = [{ kind: "overdue", href: "/m/rent", count: late }, { kind: "payments", href: "/m/payments", count: counts.payments }, { kind: "repairs", href: "/m/tickets", count: total.repairs },
    { kind: "renewal", href: "/m/leases", count: counts.renewal }, { kind: "vacant", href: "/m/units", count: counts.vacant }, { kind: "early", href: "/m/units", count: counts.early }];
  const groups: TodayGroup[] = GROUPS.map(key => {
    const rows = oldestFirst(mine.filter(item => groupOf(item) === key)).sort((a, b) => rank(a) - rank(b)).map(line);
    return { key, count: total[key], rows, missing: overview.missing.filter(source => SOURCE_GROUP[source] === key),
      // The readers stop at a limit. When not every matter is here, the whole list is one link away.
      all: rows.length < total[key] ? lists.filter(entry => links[key].includes(entry.kind) && entry.count > 0).map(({ href, count }) => ({ href, count })) : [] };
  }).filter(group => group.count > 0 || group.missing.length > 0);
  const others = overview.others.filter(item => item.type !== "overdue").map(line);
  return { state: "ready" as const, groups, mineCount: overview.mineCount + late, others, othersCount: overview.othersCount - late, missing: overview.missing, collapsed: overview.collapsed, today: overview.snoozeToday };
}
