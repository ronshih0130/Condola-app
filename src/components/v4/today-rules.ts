import { translate } from "@/i18n";
import { brandV3NavigationCopy, brandV3TodayCopy } from "@/i18n/lanes/brand-v3";
import { repairsOpsCopy } from "@/i18n/lanes/brand-v3-repairs-ops";
import { vendorLinkCopy } from "@/i18n/lanes/vendor-link";
import { mgt172Copy } from "@/i18n/lanes/brand-v3-mgt172";
import { remindersNotSentCopy, remindersNotSentLine } from "@/i18n/lanes/reminders-not-sent";
import { brandV4TodayCopy } from "@/i18n/lanes/brand-v4-today";
import { oldestFirst, rowKey, snoozeChoices, todayMineRows, todayOverview, todayRowHref, type SnoozeChoice, type TodayRow, type TodaySource, type TodayTurns } from "@/lib/b3-today";
import { dayV4 } from "./day";
import { moneyLabel } from "@/server/format";
import { displaySampleName } from "@/server/sandbox-data";
import { can } from "@/server/perms";
import type { Session } from "@/server/types";
import { leaseStepRow, signingRow } from "../v3/m/today/today";

export type GroupKey = "money" | "repairs" | "messages" | "leasing";
export type TodayLine = {
  key: string; kind: string; title: string; detail: string; /** Set with `late`: what stands between the two. */ comma?: string; late?: string; href: string;
  /** A row about a room opens a panel with these; a summary row opens one only when it can be put away. */
  facts?: [string, string][]; /** The panel's heading when it isn't the row's: a repair is named by its problem. */ heading?: string; action?: string; snooze?: SnoozeChoice[]; wait?: string;
};
export type TodayGroup = { key: GroupKey; count: number; rows: TodayLine[]; missing: TodaySource[]; all: { href: string; name: string; count: number }[] };

const GROUPS: GroupKey[] = ["money", "repairs", "messages", "leasing"];
const SOURCE_GROUP: Record<TodaySource, GroupKey> = { payments: "money", overdue: "money", bank: "money", monthClose: "money", repairs: "repairs", reply: "messages", rentals: "leasing", inviteFailures: "leasing", reminders: "money" };
/** Approved order inside a group (BUILD-NOW.md): tenants to contact about a reminder (MGT-229), then late bills; renewals, empty rooms, rooms about to empty, the steps to a signed
 * lease in MGT-191's order, failed invitation mails. The company's own signature stands first, as on the 3.0 page (MGT-210-AC1). */
const RANK: Record<string, number> = { reminders: -0.5, overdue: 0, payment: 1, bank: 2, monthClose: 3, signing: -1, renewal_ask: 0, vacant: 1, early_vacancy: 2, create: 3, invite: 4, sign: 5, inviteFailure: 6 };
const LEASING = ["rental", "inviteFailure", "signing", "leaseStep"];
const groupOf = (item: TodayRow): GroupKey => item.type === "repair" ? "repairs" : item.type === "reply" ? "messages" : LEASING.includes(item.type) ? "leasing" : "money";
const rank = (item: TodayRow) => RANK[item.type === "rental" || item.type === "leaseStep" ? item.row.kind : item.type] ?? 0;

/** One row in the 4.0 words. The same facts, order of steps and destinations as the 3.0 page; nothing extra is read. */
export function todayLine(item: TodayRow, { session, roomUnits, today, year, wait }: {
  /** The calendar year now, so an older month close names its own. */ year: string;
  session: Session; roomUnits: Record<string, string>; today: string | null; wait: (since: string | null) => string;
}): TodayLine {
  const locale = session.locale, copy = brandV4TodayCopy(locale), old = brandV3TodayCopy(locale), comma = locale === "en" ? ", " : "，";
  const say = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(comma);
  const base = { key: rowKey(item), href: todayRowHref(item, roomUnits, can(session, "pay.record")), snooze: snoozeChoices(item, today) };
  // The English steps are written for the middle of a sentence.
  const button = (step: string) => step.charAt(0).toUpperCase() + step.slice(1);
  const facts = (...list: [string, string][]) => list.filter(([, value]) => value);
  if (item.type === "reply") return { ...base, kind: "reply", title: old.replyTitle, detail: translate(old, "replyLine", { count: item.row.threads, wait: wait(item.row.oldest) }).replace("・", "，"), action: copy.answer };
  if (item.type === "bank") return { ...base, kind: "bank", title: old.bankTitle, detail: translate(old, "bankLine", { count: item.row.count }), action: copy.match };
  if (item.type === "monthClose") {
    const own = item.row.period.slice(0, 4), month = own === year ? item.row.month : locale === "en" ? item.row.period : `${own} 年 ${item.row.month}`;
    return { ...base, kind: "month-close", title: old.monthCloseTitle, detail: translate(old, item.row.owners > 0 ? "monthCloseLine" : "monthCloseOnlyLine", { month, count: item.row.owners }).replace("・", "，"), action: copy.close };
  }
  if (item.type === "inviteFailure") return { ...base, kind: "invite-send-failed", title: mgt172Copy(locale).todayFailure.replace("{name}", displaySampleName(item.row.name)), detail: "", action: copy.invite };
  if (item.type === "reminders") return { ...base, kind: "reminders", title: remindersNotSentLine(item.row, locale), detail: "", action: remindersNotSentCopy(locale).view };
  const title = displaySampleName(item.row.place);
  if (item.type === "repair") {
    const row = item.row, mine = row.holder === "manager" && row.viewerCanAct;
    const step = ({ confirm_cost: old.repairConfirm, dispatch: old.repairDispatch, re_estimate: old.repairReEstimate, in_progress: old.repairInProgress,
      approve_estimate: old.repairApprove, do_repair: old.repairDo, report_cost: old.repairReport } as Record<string, string>)[row.step];
    if (!step) throw new Error("Unapproved repair step");
    const why = row.why === "declined" ? copy.declined : row.why === "link" ? old.whyLink : row.why === "unshared" ? old.whyUnshared : "";
    const day = row.dayNumber !== null ? translate(old, "repairDay", { days: row.dayNumber }).replace(/ /g, "\u00a0") : ""; // never broken over two lines
    // 「尚未把連結傳給廠商。請先確認分享內容。」 is two sentences of its own: it stands last, never inside the list.
    const ops = repairsOpsCopy(locale), state = why ? !/[。.]$/.test(why) && why : ({ dispatch: ops.dispatch, in_progress: ops.progress, confirm_cost: copy.checkCost, re_estimate: copy.reEstimate } as Record<string, string>)[row.step];
    const full = /[。.]$/.test(why), end = (text: string) => full ? `${text}${text ? locale === "en" ? ". " : "。" : ""}${why}` : text;
    // The same word opens the same form as in 維修.
    const share = row.why === "unshared" && row.step === "dispatch";
    return { ...base, ...(mine && share ? { href: `${base.href}?sheet=sharing` } : {}), kind: `repair-${row.step}`, title, detail: end(say(row.title, mine ? state : !full && why, mine && day)),
      ...(mine ? { action: share ? vendorLinkCopy(locale).review : row.why === "declined" && row.step === "dispatch" ? copy.again : row.step === "in_progress" ? ops.actProgress : button(step), heading: row.title, facts: facts([copy.room, title], [copy.tenant, row.tenant ? displaySampleName(row.tenant) : ""], [copy.status, end(say(state, day))]) }
        : { wait: say(translate(old, row.holder === "owner" ? "waitOwner" : row.holder === "vendor" ? "waitVendor" : "waitManager", { step }), day) }) };
  }
  if (item.type === "signing" || item.type === "leaseStep") {
    const row = item.type === "signing" ? signingRow(item.row, old, locale) : { ...leaseStepRow(item.row, old, locale), date: "" }, detail = row.subline.replace(locale === "en" ? " · " : "・", comma);
    const step = item.type === "signing" ? old.signCompany : ({ create: old.stepCreate, invite: old.stepInvite, sign: old.stepSign, join: "" } as const)[item.row.kind];
    const tenant = displaySampleName((item.type === "signing" ? item.row.tenantName : item.row.name) ?? "");
    return { ...base, kind: row.kind, title, detail, ...(row.mine ? { action: button(step), facts: facts([copy.tenant, tenant],
      [copy.status, item.type === "signing" ? translate(old, "signBy", { date: row.date }) : detail]) } : { wait: row.turn }) };
  }
  const name = item.row.tenantName ? displaySampleName(item.row.tenantName) : "", spaced = name && locale === "en" ? ` ${name}` : name;
  if (item.type === "payment") {
    const amount = moneyLabel(item.row.amountMinor, item.row.currency, locale), mine = item.row.holder === "manager";
    return { ...base, kind: item.row.rule, title, detail: say(name, mine ? `${old.reported.split("・")[0].split(" · ")[0]} ${amount}` : amount),
      ...(mine ? { action: copy.confirm, facts: facts([copy.tenant, name], [copy.amount, amount]) } : { wait: translate(old, "reReport", { name: spaced }) }) };
  }
  if (item.type === "overdue") {
    const amount = moneyLabel(item.row.amountMinor, item.row.currency, locale), late = translate(old, "overdue", { days: item.row.dayNumber });
    // The reader knows the month only of a single bill; for several, or one with more than rent on it, the sum stands alone.
    // The drawing says 「提醒租客」. A reminder by hand is only recorded so far, never sent (/m/rent/remind), so the row opens the lease.
    const row = { ...base, kind: "overdue", title, detail: say(name, item.row.singleRentInvoice ? translate(copy, "bill", { month: item.row.oldestMonth, amount }) : amount), comma, late };
    // Who may not open leases keeps the 3.0 row: a plain link to the bill.
    if (!can(session, "props.view")) return row;
    return { ...row, href: `/m/leases/${encodeURIComponent(item.row.leaseId)}`, action: copy.lease, facts: facts([copy.tenant, name], [copy.amount, amount]) };
  }
  const row = item.row, date = row.date ? dayV4(row.date, locale, session.calendar) : "";
  const days = row.kind === "vacant" && row.dayNumber !== null ? translate(old, "vacantDays", { days: row.dayNumber }) : "";
  const declined = row.kind === "early_vacancy" && row.reason === "declined" && name ? translate(old, "declined", { name }) : "";
  // The English 「空了 n 天」 says 「待出租」 already.
  const status = row.kind === "vacant" ? say(!(locale === "en" && days) && old.vacantBadge, days) : date && translate(old, row.kind === "renewal_ask" ? "renewalDate" : "departureDate", { date });
  const detail = row.kind === "vacant" ? status : say(declined || name, status);
  return { ...base, kind: row.kind, title, detail, action: row.kind === "renewal_ask" ? copy.intent : row.kind === "vacant" ? copy.find : button(old.early),
    facts: facts([copy.tenant, name], [copy.status, status || declined]) };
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
  const { counts } = overview;
  const leasing = counts.renewal + counts.early + counts.vacant + counts.inviteResend + counts.companySign + counts.leaseCreate + counts.leaseInvite + counts.leaseSign, money = counts.payments + counts.bank + counts.monthClose + counts.reminders;
  const total: Record<GroupKey, number> = { money: money + late, repairs: overview.mineCount - money - counts.reply - leasing, messages: counts.reply, leasing };
  const hidden = new Set(overview.collapsed.map(entry => rowKey(entry.item)));
  const mine = [...todayMineRows(turns).filter(item => !hidden.has(rowKey(item))), ...overdue], links: Record<GroupKey, string[]> = { money: ["overdue", "payments"], repairs: ["repairs"], messages: [], leasing: ["renewal_ask", "vacant", "early_vacancy"] };
  // The names are the 3.0 page's own (T-MORE).
  const old = brandV3TodayCopy(input.session.locale), nav = brandV3NavigationCopy(input.session.locale);
  // What each linked list holds: every matter of its kind, put away or not (B-077).
  const rented = turns.rentals.state === "ready" ? turns.rentals.counts : { renewalAsk: 0, vacant: 0, earlyVacancy: 0 };
  const lists = [{ kind: "overdue", name: nav.money, href: "/m/rent", count: late }, { kind: "payments", name: old.confirm, href: "/m/payments", count: counts.payments }, { kind: "repairs", name: nav.maintenance, href: "/m/tickets", count: turns.repairs?.state === "ready" ? turns.repairs.yourTurn : 0 },
    { kind: "renewal_ask", name: old.renewal, href: "/m/leases", count: rented.renewalAsk }, { kind: "vacant", name: old.vacant, href: "/m/units", count: rented.vacant }, { kind: "early_vacancy", name: old.early, href: "/m/units", count: rented.earlyVacancy }];
  const listOf = (item: TodayRow) => item.type === "payment" ? "payments" : item.type === "repair" ? "repairs" : item.type === "rental" ? item.row.kind : item.type;
  const groups: TodayGroup[] = GROUPS.map(key => {
    // Each reader stops at its own limit; no second cut here, or one long list would push another out of the group.
    const items = oldestFirst(mine.filter(item => groupOf(item) === key), Infinity).sort((a, b) => rank(a) - rank(b)), rows = items.map(line);
    const shown = (kind: string) => items.filter(item => listOf(item) === kind).length + overview.collapsed.filter(entry => listOf(entry.item) === kind).length;
    return { key, count: total[key], rows, missing: overview.missing.filter(source => SOURCE_GROUP[source] === key),
      // When not every matter of a kind is here, its whole list is one link away.
      all: lists.filter(entry => links[key].includes(entry.kind) && entry.count > shown(entry.kind)).map(({ href, name, count }) => ({ href, name, count })) };
  }).filter(group => group.count > 0 || group.missing.length > 0);
  // 3.0 cuts this list at 50 with the late bills in it, which would push out the rows that stay: ask for it without them.
  const rest = todayOverview(late ? { ...turns, overdue: { state: "ready", count: 0, others: [] } } : turns), left = rest.state === "ready" ? rest : overview;
  const others = left.others.map(line), othersAll = left.othersMore.map(({ kind, href, count }) => ({ href, name: kind === "repairs" ? nav.maintenance : nav.money, count }));
  return { state: "ready" as const, groups, mineCount: overview.mineCount + late, others, othersAll, othersCount: overview.othersCount - late, missing: overview.missing, collapsed: overview.collapsed, today: overview.snoozeToday };
}
