import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { ElectricityFields } from "../components/v3/m/utilities/electricity-fields";
import { ReadingOverlap, ReadingRefusal, readingRefusal } from "../components/v3/m/utilities/reading-refusal";
import { makeT } from "../i18n";
import * as again from "../i18n/lanes/brand-v3-electricity-again";
import * as days from "../i18n/lanes/brand-v3-bill-days";
import * as copy from "../i18n/lanes/brand-v3-reading";
import * as billPeriod from "../lib/bill-period";
import { typedReading, typedReadingParams } from "../lib/typed-readings";
import { FlowError } from "./errors";
import * as format from "./format";
import * as money from "./money";
import type { ReadingView } from "./utility-last-reading";
import * as utilityPost from "./utility-post";

const UNIT = "00000000-0000-4000-8000-000000000001", ROOM = "00000000-0000-4000-8000-0000000000a1", RUN = "00000000-0000-4000-8000-0000000000b1";
const text = (html: string) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
const requireHere = createRequire(import.meta.url);

/** 電費登記 itself, with its data given here. */
async function page(reading: ReadingView | null, params: Record<string, string> = {}, run: { status: string; previousKwh: number; /** It can be corrected on the page. */ open?: true; /** The shares of 分攤結果. */ lines?: object[]; twoMeters?: boolean; /** The 試算 that its figures are from. */ review?: string ; /** Its Taipower bill, once registered. */ bill?: string; /** What was typed for it. */ typed?: { billMajor: string | null; totalKwh: number | null } } | null = null, others = 0, review: object | null = null) {
  const noop = () => null;
  const space = { unit_id: UNIT, property_id: UNIT, property_name: "Synthetic", unit_label: "1F", currency: "TWD", space_id: ROOM, space_label: "A", method: "by_reading", rate: "4", lease_id: null, tenant: null };
  // The list has 48 units a page; this one is the last of them, and is listed as well when it is asked for.
  const spaces = (asked?: string) => [...Array.from({ length: others }, (_, n) => ({ ...space, unit_id: `other-${n}`, unit_label: `other ${n}`, rate: "3" })), space].filter((row, n) => n < 48 || row.unit_id === asked).flatMap(row => row === space && savedPrices ? savedPrices.map(room => ({ ...space, ...room })) : [row]);
  const detail = run && { run: { id: RUN, unit_id: UNIT, property_id: UNIT, property_name: "Synthetic", unit_label: "1F", currency: "TWD", status: run.status, period_start: "2026-12-01", period_end: "2026-12-31" }, rateMajor: 4, twoMeters: run.twoMeters === true, ...(run.review && { review: run.review }), ...(run.typed && { typed: run.typed }),
    correctionSpaces: run.open ? (savedPrices ?? [{}]).map(room => ({ ...space, ...room, ...(savedPrices && { rate: null }) })) : [], correctionAvailable: !!run.open, correctionBillMajor: run.bill ?? null, adjustments: { publicKwhMilli: 0, billGapWarn: false, publicAmountMinor: 0, billGapMinor: 0, remainderMinor: 0 },
    lines: run.lines ?? [1, 2].map(n => ({ id: `line${n}`, room_id: ROOM, space_label: "A", bearer: "tenant", tenant: "Synthetic", description: "電費", amount: "100", usage: "1", previousKwh: run.previousKwh, currentKwh: 1170 })) };
  const mocks: Record<string, unknown> = {
    "next/server": { connection: async () => {} }, "@/components/link": { default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> },
    "@/components/management-empty-state": { ManagementEmptyState: ({ page }: { page: string }) => <i>empty {page}</i> }, "@/server/consent-gate": { requireCurrentConsent: async () => null },
    "@/i18n/lanes/brand-v3-j32": { j32Copy: () => ({ reasons: {} }) }, "@/i18n": { makeT }, "@/i18n/record-archive": { archiveCopy: () => ({}) },
    "@/components/ui": { ErrorBanner: ({ error }: { error?: string }) => error ? <b>banner {error}</b> : null, PageHeader: noop }, "@/server/actions": {}, "@/server/brand-v2": { brandV2EnabledForOrg: async () => true },
    "@/components/utility-confirm": { PendingSubmit: noop, UtilityConfirmForm: ({ review }: { review?: string }) => <i>{["confirm", review].filter(Boolean).join(" ")}</i> }, "@/components/utility-unit-select": { UtilityUnitSelect: noop }, "@/server/format": format, "@/server/money": money, "@/server/utility-post": utilityPost,
    "@/server/perms": { can: (_: unknown, key: string) => key !== "pay.record" || opensSettlements }, "@/server/session": { getSession: async () => ({ orgId: UNIT, locale: "zh-TW" }) },
    "@/components/v3/m/utilities/taipower-form": { TaipowerChoice: noop }, "@/components/v3/m/utilities/taipower-panel": { TaipowerPanel: noop }, "@/i18n/lanes/brand-v3-taipower": { taipowerCopy: () => ({}) }, "@/i18n/lanes/brand-v3-expense-correct-staff": { expenseCorrectStaffCopy: () => ({}) }, "@/server/statement-corrections": {}, "@/server/expense-correction-view": {},
    "@/server/taipower-bill": { taipowerView: async () => null }, "@/server/taipower-action": {},
    "@/server/utility-posting": { listUtilityBoard: async (...args: unknown[]) => ({ spaces: spaces(args[7] as string | undefined), runs: [], page: 1, runPage: 1, hasMore: false, runHasMore: false }), utilityRunDetail: async () => detail },
    "@/components/v3/m/utilities/electricity-fields": { ElectricityFields }, "@/i18n/lanes/brand-v3-electricity-again": again, "@/server/utility-correction": { openElectricity: async (_: unknown, _unit: string, month: string, typed?: BillPeriod) => ({ id: null, period: typed ?? billDays.open ?? money.monthBounds(month) }), typedElectricity: async () => null, electricityReview: async (_: unknown, runId: string, id?: string) => review && runId === RUN && id === "review" ? { ...review, detail: { ...detail, run: { ...detail!.run, status: "pending_repost" } } } : null },
    "@/components/v3/m/utilities/reading-refusal": { ReadingOverlap, ReadingRefusal, readingRefusal }, "@/i18n/lanes/brand-v3-reading": copy, "@/server/brand-v3": { brandV3ReadForOrg: async () => !!reading }, "@/server/brand-v4": { pageBrandV4: async () => false }, "@/components/v4/utilities": {},
    "@/server/utility-taken-days": { takenDays: async () => billDays.taken }, "@/i18n/lanes/brand-v3-bill-days": days, "@/lib/bill-period": billPeriod,
    "@/server/utility-last-reading": { readingView: async (_: unknown, request: { typed?: string; rate?: string; error?: string }) => { asked.push(request); return reading && { ...reading, rate: reading.rate ?? (request.error ? request.rate ?? null : null) }; } },
  };
  const { outputText } = ts.transpileModule(readFileSync("src/app/m/rent/utilities/page.tsx", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } });
  const exports: { default?: (props: unknown) => Promise<React.ReactElement> } = {};
  new Function("require", "exports", outputText)((name: string) => name.startsWith("react") ? requireHere(name) : mocks[name] ?? assert.fail(name), exports);
  return renderToStaticMarkup(await exports.default!({ searchParams: Promise.resolve({ month: "2026-12", ...params, ...(run ? { run: RUN } : {}) }) }));
}
type BillPeriod = billPeriod.BillPeriod;
/** What the unit has registered: the days that a new form starts with, and those that are in the way after a refusal. */
const billDays: { open: BillPeriod | null; taken: { registered: (days.TakenDays & { rest: "meter" | "rest" | "owner" }) | null; bill: days.TakenDays | null } | null } = { open: null, taken: null };
/** The rooms of the unit with their saved prices, instead of its one space. */
let savedPrices: { space_id: string; space_label: string; method: string; rate: string | null }[] | null = null;
const asked: { typed?: string; rate?: string }[] = [];
/** Whether the person may open a 退租結算. */
let opensSettlements = true;
const view = (over: Partial<ReadingView> = {}): ReadingView => ({ last: { [ROOM]: { kwh: 1100, month: "2026-11", sameTenant: true } }, billed: null, typed: {}, rate: null, ...over });
const field = (html: string, testId: string) => html.match(new RegExp(`<input[^>]*data-testid="${testId}"[^>]*>`))?.[0].match(/ value="([^"]*)"/)?.[1] ?? null;

test("a new month starts from the last registered reading, with its month and what to do with it", async () => {
  const html = await page(view());
  assert.equal(field(html, "kwh-prev-A"), "1100");
  assert.match(text(html), /上次登記：2026 年 11 月，1100 度\|已帶入上次登記的本期度數。即使上次填錯，也請勿修改，差額會在本期補正。\|/);
  const other = await page(view({ last: { [ROOM]: { kwh: 1100, month: "2026-11", sameTenant: false } } }));
  assert.match(text(other), /租客已不同，請確認是否為本期開始時的度數。/);
  assert.doesNotMatch(other, /請勿修改/);
  assert.equal(field(await page(view({ last: {} })), "kwh-prev-A"), "", "nothing registered yet");
});

test("another 上期度數 stays allowed and says that the bill doesn't continue, in the field and before 確認登記電費", async () => {
  const html = await page(view({ typed: { [ROOM]: { prev: "1080", curr: "1170" } } }));
  assert.equal(field(html, "kwh-prev-A"), "1080");
  assert.equal(field(html, "kwh-curr-A"), "1170");
  assert.match(text(html), /1100 度\|上期度數與上次登記不同，這期帳單不會接續上次的度數。\|/);
  const review = await page(view(), {}, { status: "draft", previousKwh: 1080 });
  assert.equal(review.match(/data-testid="reading-differs"/g)?.length, 1, "once per room, not per tenant");
  assert.ok(review.indexOf("reading-differs") < review.indexOf("confirm"));
  assert.doesNotMatch(await page(view(), {}, { status: "draft", previousKwh: 1100 }), /reading-differs/);
  assert.doesNotMatch(await page(view(), {}, { status: "posted", previousKwh: 1080 }), /reading-differs/);
});

test("a later month that was only reviewed: the field stays blank, the last figure and the warning stay", async () => {
  const last = { [ROOM]: { kwh: 1100, month: "2026-11", sameTenant: true, blank: true as const } };
  const html = await page(view({ last }));
  assert.equal(field(html, "kwh-prev-A"), "");
  assert.match(text(html), /上次登記：2026 年 11 月，1100 度/);
  assert.doesNotMatch(html, /已帶入|上期度數與上次登記不同/);
  assert.match(text(await page(view({ last, typed: { [ROOM]: { prev: "1080", curr: "1170" } } }))), /上期度數與上次登記不同/);
  assert.match(await page(view({ last }), {}, { status: "draft", previousKwh: 1080 }), /reading-differs/);
});

test("a billed registration: next month where that is true, support where it isn't, never 已經作廢", async () => {
  const next = await page(view({ billed: { kind: "next", month: "2027-01", runId: null }, rate: "5" }), { error: "errors.utilityBilled" });
  assert.match(text(next), /此筆電費已列入帳單，不能再修改。請在下個月的電費登記更正：上期度數沿用本次登記的本期度數，多收或少收的電費會在下期帳單補正。\|前往下個月的電費登記\|/);
  assert.ok(next.includes(`href="/m/rent/utilities?unit=${UNIT}&amp;month=2027-01"`));
  assert.doesNotMatch(next, /banner|作廢，不能/);
  assert.equal(field(next, "utility-rate"), "5");
  assert.match(renderToStaticMarkup(<ReadingRefusal locale="zh-TW" error="errors.utilityBilled" billed={{ kind: "next", month: "2027-01", runId: RUN }} unit={{ id: UNIT, label: "1F" }} />), new RegExp(`run=${RUN}`));
  for (const billed of [{ kind: "contact" }, null] as const) {
    const html = await page(view({ billed }), { error: "errors.utilityBilled" });
    assert.match(text(html), /此筆電費已列入帳單，不能再修改。如需更正，請聯絡租多啦。\|聯絡租多啦\|/);
    assert.match(html, /href="mailto:service@condola\.app"/);
    assert.doesNotMatch(html, /下個月的電費登記/);
  }
});

/** The address that 「試算」 leads to when the server answers with `error`. */
async function refusedTo(error: FlowError) {
  const { outputText } = ts.transpileModule(readFileSync("src/server/actions.ts", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const exports: Record<string, (form: FormData) => Promise<void>> = {};
  let to = "";
  const mocks: Record<string, unknown> = {
    "./errors": { FlowError }, "./session": { getSession: async () => ({ orgId: UNIT }) }, "./consent-gate": { requireCurrentConsent: async () => {} }, "./brand-v3": { brandV3ReadForOrg: async () => true },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (session: unknown) => session }, "../lib/typed-readings": { typedReadingParams }, "./utility-correction": { reviewElectricity: async () => { throw error; } },
    "next/navigation": { redirect: (href: string) => { to = href; throw Object.assign(new Error("redirect"), { digest: "NEXT_REDIRECT" }); } },
  };
  new Function("require", "exports", outputText)((name: string) => mocks[name] ?? {}, exports);
  const form = new FormData(); form.set("unitId", UNIT); form.set("periodStart", "2026-12-01"); form.set("sourceRunId", RUN);
  await assert.rejects(exports.actionPrepareUtility(form), { message: "redirect" });
  return Object.fromEntries(new URL(to, "http://localhost").searchParams);
}

test("MGT-208: 更正 refused because a part was taken from a deposit: the sentence with the way on, and a link for each settlement in the way, only for who may open it", async () => {
  const LEASES = ["c1", "c2", "c3"].map(end => `00000000-0000-4000-8000-0000000000${end}`);
  const part = (n: number, room: string, deductedFromDeposit: boolean) => ({ id: `part${n}`, lease_id: LEASES[n - 1], room_id: ROOM, space_label: room, bearer: "tenant", tenant: "Synthetic", description: "電費", amount: "100", usage: "1", previousKwh: 1080, currentKwh: 1170, deductedFromDeposit });
  const lines = [part(1, "A", true), part(2, "B", true), part(3, "C", false)];
  const notice = async (held: string | null, opens = true) => {
    opensSettlements = opens;
    try {
      const { error, held: named } = await refusedTo(new FlowError("errors.utilityBilled", held === null ? undefined : { held }));
      const html = await page(view({ billed: { kind: "contact" } }), { error, ...(named !== undefined && { held: named }) }, { status: "posted", previousKwh: 1080, open: true, lines });
      assert.doesNotMatch(html, /banner/);
      const found = html.match(/<div[^>]*data-testid="reading-(?:deducted|billed|billed-contact)">[\s\S]*?<\/div>/)?.[0];
      return found && [...found.matchAll(/<p>(.*?)<\/p>/g)].map(([, p]) => p.replace(/<a [^>]*href="([^"]*)"[^>]*>/g, "[$1] ").replace(/<[^>]+>/g, ""));
    } finally { opensSettlements = true; }
  };
  const says = "此筆電費已從租客的押金扣抵，目前無法更正。請先在該租客的退租結算按「更正」，移除此筆電費扣款並重新送出。接著更正電費登記，最後再次更正結算，加入更正後的金額並送出。全部完成前，請勿退還押金。";
  const link = (n: number, room: string) => `[/m/settlement-r3mo/${LEASES[n - 1]}] 前往${room}的退租結算`;
  assert.deepEqual(await notice("part1"), ["Synthetic · 1F", says, link(1, "A")], "not the other room's settlement, which isn't in the way");
  assert.deepEqual(await notice("part1,part2"), ["Synthetic · 1F", says, link(1, "A"), link(2, "B")]);
  assert.deepEqual(await notice("part1,part2", false), ["Synthetic · 1F", says], "nobody gets a link to a page they can't open");
  assert.equal(await notice("part3"), undefined, "sent again without the deduction: nothing stands in the way any more");
  // On a bill, or both: the server names no part, and the sentence about the bill stands alone.
  assert.deepEqual(await notice(null), ["Synthetic · 1F", "此筆電費已列入帳單，不能再修改。如需更正，請聯絡租多啦。", "[mailto:service@condola.app] 聯絡租多啦"]);
  const en = text(renderToStaticMarkup(<ReadingRefusal locale="en" error="errors.utilityBilled" billed={{ kind: "contact" }} deposits={[{ leaseId: LEASES[0], room: "A" }]} opensSettlements unit={null} />)).replaceAll("&#x27;", "'");
  assert.equal(en, "|Part of this electricity was deducted from a tenant's security deposit, so it can't be corrected yet. First choose “Correct” in that tenant's move-out settlement, remove the electricity deduction and send it again. Then correct the registration. Finally, correct the settlement again, add the corrected amount and send it. Don't refund the security deposit until all of this is done.|Go to the move-out settlement for A|");
});

test("MGT-219: the same electricity a second time: both months by name, only the way out that fits, and nothing once it is put right", async () => {
  const base = { month: "2026-12", other: "2027-01", runId: RUN, spaces: [ROOM] }, draft = { status: "draft", previousKwh: 1080 };
  const notice = async (order: ReadingView["order"]) => (await page(view({ order }), { error: "errors.utilityOrder" }, draft)).match(/<div[^>]*data-testid="reading-order">[\s\S]*?<\/div>/)?.[0] ?? "";
  /** Its paragraphs, in order. */
  const says = async (order: ReadingView["order"]) => [...(await notice(order)).matchAll(/<p>(.*?)<\/p>/g)].map(([, p]) => p.replace(/<[^>]+>/g, ""));
  const later = { ...base, kind: "later" as const };
  assert.deepEqual(await says(later), ["Synthetic · 1F · A", "2027 年 1 月的電費已從相同的上期度數登記，再確認會重複收費。",
    "請先到2027 年 1 月的電費登記，將上期度數改為2026 年 12 月的本期度數，重新試算並確認登記電費，再回來確認2026 年 12 月。", "前往2027 年 1 月的電費登記"], "AC1");
  assert.ok((await notice(later)).includes(`href="/m/rent/utilities?unit=${UNIT}&amp;month=2027-01&amp;run=${RUN}"`));
  const reason = "2027 年 1 月的帳單已從相同的上期度數計算電費，再確認會重複收費。";
  const zero = "如果這兩個月是同一位租客，請將2026 年 12 月的本期度數改為與上期度數相同，讓2026 年 12 月的電費為 0，再重新試算並確認登記電費。", support = "如果租客不同，請勿修改，請聯絡租多啦。 聯絡租多啦";
  for (const [tenant, ways] of [["same", [zero]], ["other", [support]], [null, [zero, support]]] as const) {
    assert.deepEqual(await says({ ...base, kind: "billed", tenant }), ["Synthetic · 1F · A", reason, ...ways], `AC2 ${tenant}`);
    const html = await notice({ ...base, kind: "billed", tenant });
    assert.equal(html.includes("mailto:service@condola.app"), tenant !== "same");
    assert.doesNotMatch(html, /month=2027-01/);
  }
  const earlier = { ...base, other: "2026-11", kind: "earlier" as const };
  assert.deepEqual(await says(earlier), ["Synthetic · 1F · A", "2026 年 12 月試算後，2026 年 11 月的電費已登記，兩個月的度數重疊，再確認會重複收費。",
    "請將2026 年 12 月的上期度數改為2026 年 11 月的本期度數，再重新試算並確認登記電費。"], "AC3");
  assert.doesNotMatch(await notice(earlier), /<a /);
  const html = await page(view({ order: later }), { error: "errors.utilityOrder" }, draft);
  assert.doesNotMatch(html, /banner/);
  assert.match(html, /<i>confirm<\/i>/, "the review stays, to confirm it afterwards");
  assert.doesNotMatch(await page(view({ order: null }), { error: "errors.utilityOrder" }, draft), /reading-order|banner/);
  const en = (order: ReadingView["order"]) => text(renderToStaticMarkup(<ReadingRefusal locale="en" error="errors.utilityOrder" billed={null} order={order} rooms={["A"]} unit={{ id: UNIT, label: "1F" }} />)).replaceAll("&#x27;", "'");
  assert.equal(en(later), "|1F · A|January 2027 is already registered from the same previous reading. Confirming would charge the same electricity twice.|First open the January 2027 registration, change its previous reading to December 2026's current reading, review it and confirm it. Then come back and confirm December 2026.|Go to the January 2027 registration|");
  assert.equal(en({ ...base, kind: "billed", tenant: null }), "|1F · A|The January 2027 bill already charges electricity from the same previous reading. Confirming would charge it twice.|If both months have the same tenant, change December 2026's current reading to the same number as its previous reading, so December 2026's electricity is 0. Then review and confirm again.|If the tenants are different, don't change anything and contact Condola support. |Contact Condola support|");
  assert.equal(en(earlier), "|1F · A|After December 2026 was reviewed, November 2026 was registered. The readings of the two months overlap, so confirming would charge the same electricity twice.|Change December 2026's previous reading to November 2026's current reading. Then review and confirm again.|");
});

test("MGT-219-AC4: the later month ends below the earlier one: both ways, support where nobody can change it, never the figure of the other month", async () => {
  const base = { month: "2026-12", other: "2027-01", runId: RUN, spaces: [ROOM], restart: true as const };
  const later = "2027 年 1 月的電費已從相同的上期度數登記，本期度數卻低於2026 年 12 月。", check = "如果沒有更換電表，請核對兩個月的度數。";
  for (const [order, says] of [
    [{ ...base, kind: "later" }, [later, "如果更換過電表，且兩個月的度數都正確，請勿修改，請聯絡租多啦。 ", "聯絡租多啦", check]],
    [{ ...base, kind: "later", billed: true }, [later, "2027 年 1 月的電費已列入帳單，請勿修改，請聯絡租多啦。 ", "聯絡租多啦"]],
    [{ ...base, kind: "earlier", other: "2026-11" }, ["2026 年 12 月試算後，2026 年 11 月的電費已登記，2026 年 12 月的本期度數卻低於2026 年 11 月。", "如果更換過電表，且兩個月的度數都正確，請重新試算並確認登記電費。", check]],
  ] as [ReadingView["order"], string[]][]) {
    const html = await page(view({ order }), { error: "errors.utilityOrder" }, { status: "draft", previousKwh: 0 });
    const notice = text(html.match(/<div[^>]*data-testid="reading-order">[\s\S]*?<\/div>/)![0]);
    assert.equal(notice, `|Synthetic · 1F · A|${says.join("|")}|`);
    assert.doesNotMatch(notice, /作廢/, "no page can void a registered month yet");
  }
});

test("out of order, the review warns when the month starts below the last registered figure, without filling that in", async () => {
  const html = await page(view({ last: {}, below: [ROOM] }), {}, { status: "draft", previousKwh: 1070 });
  assert.equal(html.match(/data-testid="reading-differs"/g)?.length, 1);
  assert.equal(field(html, "kwh-prev-A"), "1070");
});

test("MGT-219-AC5: readings that overlap a registered month say which one, once a room, beside the sentence about the start only when that differs too", async () => {
  const zh = "|A：度數與2026 年 10 月的電費有部分重疊。|如果更換過電表，且度數正確，即可繼續。如果沒有更換，請核對兩個月的度數；如果都正確，請先聯絡租多啦，以免重複收費。 |聯絡租多啦|";
  const shown = (html: string) => [html.match(/data-testid="reading-differs"/g)?.length ?? 0, ...[...html.matchAll(/<div[^>]*data-testid="reading-overlaps">[\s\S]*?<\/div>/g)].map(one => text(one[0]))];
  const last = { [ROOM]: { kwh: 1080, month: "2026-11", sameTenant: true, blank: true as const } }, overlaps = { [ROOM]: ["2026-10"] };
  const only = await page(view({ last, overlaps }), {}, { status: "draft", previousKwh: 1080 });
  assert.deepEqual(shown(only), [0, zh]);
  assert.match(only, /<i>confirm/, "nobody is stopped");
  assert.deepEqual(shown(await page(view({ last, overlaps }), {}, { status: "draft", previousKwh: 1070 })), [1, zh]);
  assert.deepEqual(shown(await page(view({ last }), {}, { status: "draft", previousKwh: 1070 })), [1]);
  assert.deepEqual(shown(await page(view({ last, overlaps }), {}, { status: "posted", previousKwh: 1070 })), [0], "registered already");
  assert.deepEqual(shown(await page(view({ last: {}, overlaps: { [ROOM]: ["2026-10", "2027-01"] } }), {}, { status: "draft", previousKwh: 1080 })),
    [0, zh.replace("重疊。|", "重疊。|A：度數與2027 年 1 月的電費有部分重疊。|")], "an earlier and a later month, once the way on");
  assert.equal(text(renderToStaticMarkup(<ReadingOverlap locale="en" label="A" months={["2026-10"]} />)), "|A：These readings partially overlap those registered for October 2026.|If the meter was replaced and the readings are correct, you can continue. If it wasn&#x27;t, check the readings of both months. If both are correct, contact Condola support first, so that nothing is charged twice. |Contact Condola support|");
});

test("a later month registered since the review overlaps it: what happened, and to review again; no figure of that month to continue from", async () => {
  const html = await page(view({ order: { kind: "since", month: "2026-12", other: "2027-01", runId: RUN, spaces: [ROOM] } }), { error: "errors.utilityOrder" }, { status: "draft", previousKwh: 1080 });
  const notice = html.match(/<div[^>]*data-testid="reading-order">[\s\S]*?<\/div>/)![0];
  assert.equal(text(notice), "|Synthetic · 1F · A|2026 年 12 月試算後，2027 年 1 月的電費已登記，兩個月的度數重疊，再確認會重複收費。|如果更換過電表，且兩個月的度數都正確，請重新試算並確認登記電費。|如果沒有更換電表，請核對兩個月的度數。|");
});

test("MGT-220: a room's last figure stays its own beside two main meters: filled in, compared and warned about", async () => {
  const last = { [ROOM]: { kwh: 1100, month: "2026-11", sameTenant: true } }, reading = view({ last, sums: "2026-11" });
  const html = await page(reading);
  assert.equal(field(html, "kwh-prev-A"), "1100");
  assert.match(text(html), /上次登記：2026 年 11 月，1100 度/);
  for (const twoMeters of [true, false]) assert.match(await page(reading, {}, { status: "draft", previousKwh: 1080, twoMeters }), /reading-differs/);
});

test("a reading below the billed one, and the price check, say how to go on", async () => {
  const lower = text(await page(view(), { error: "errors.utilityLower" }));
  assert.match(lower, /請在本期度數填入與上期相同的度數，本期電費為 0；等電表超過該度數後，再依實際度數登記。如已更換電表，請將上期度數改為新電表的起始度數。/);
  assert.doesNotMatch(lower, /banner/);
  assert.match(text(await page(view(), { error: "errors.capReason" })), /banner errors\.capReason\|如果本期度數包含上期的補正，請先將台電帳單金額留空。/);
  assert.match(renderToStaticMarkup(<ReadingRefusal locale="en" error="errors.utilityLower" billed={null} unit={null} />), /so this month&#x27;s electricity is 0\./);
});

test("an empty field is named, never 「請輸入金額」", async () => {
  const asks = async (row: { prev: string; curr: string } | null, rate: string) => text((await page(view({ typed: row ? { [ROOM]: row } : {} }), { error: "errors.amount", unit: UNIT, rate })).match(/data-testid="utility-incomplete".*?<\/div>|<p role="alert"[^>]*data-testid="utility-empty">.*?<\/p>|<b>banner [^<]*<\/b>/)![0]);
  assert.match(await asks({ prev: "", curr: "1170" }, "4"), /請填寫上期度數。/);
  assert.match(await asks({ prev: "1100", curr: "" }, "4"), /請填寫本期度數。/);
  assert.match(await asks({ prev: "", curr: "" }, "4"), /請填寫上期度數。/);
  assert.match(await asks({ prev: "1100", curr: "1170" }, ""), /每度電價未完成/);
  assert.match(await asks({ prev: "1100", curr: "1170" }, "4"), /banner errors.amount/, "nothing is empty: what is wrong isn't known here");
  const html = await page(view({ typed: { [ROOM]: { prev: "", curr: "1170" } } }), { error: "errors.amount", unit: UNIT, rate: "4" });
  assert.ok(html.indexOf('data-testid="kwh-prev-A"') < html.indexOf('data-testid="utility-empty"') && html.indexOf('data-testid="utility-empty"') < html.indexOf('data-testid="kwh-curr-A"'), "right below the field that is empty");
});

test("outside 3.0 the page is as before", async () => {
  const html = await page(null, { error: "errors.utilityState", rate: "9" });
  assert.match(html, /banner errors\.utilityState/);
  assert.equal(field(html, "kwh-prev-A"), "");
  assert.equal(field(html, "utility-rate"), "4");
  assert.doesNotMatch(html, /reading-/);
});

test("typed readings survive a refusal, each in its own room, and nothing else is read from the address", () => {
  const rows = [{ space: ROOM, prev: " 1000 ", curr: "1080.5" }, { space: UNIT, prev: "", curr: "7" }], params = typedReadingParams(rows);
  assert.deepEqual(typedReading(params, ROOM), { prev: "1000", curr: "1080.5" });
  assert.deepEqual(typedReading(params[1], UNIT), { prev: "", curr: "7" });
  assert.equal(typedReading(params[0], UNIT), null);
  for (const raw of [undefined, "", "x", `${ROOM.slice(-12)}_1`, `${ROOM.slice(-12)}_1_2_3`]) assert.equal(typedReading(raw, ROOM), null);
  assert.equal(typedReading(`${ROOM.slice(-12)}_${"9".repeat(99)}_1`, ROOM)?.prev.length, 16);
});

test("the 49th unit: its own form, named in the refusal, or no form at all; never another unit's", async () => {
  const form = (html: string) => html.match(/name="unitId" value="([^"]*)"/)?.[1] ?? null;
  const typed = { month: "2026-12", rate: "9", bill: "777", kwh: "55", typed: "x_1_2", error: "errors.utilityLower" };
  const link = await page(view(), { unit: UNIT }, null, 48);
  assert.equal(form(link), UNIT);
  assert.equal(field(link, "kwh-prev-A"), "1100");
  const refusal = await page(view(), { ...typed, unit: UNIT }, null, 48);
  assert.equal(form(refusal), UNIT);
  assert.match(text(refusal), /^\|Synthetic · 1F\|本期度數低於上期度數。/);
  assert.deepEqual(["utility-rate", "utility-bill", "utility-total-kwh"].map(id => field(refusal, id)), ["9", "777", "55"]);
  assert.equal(asked.at(-1)!.typed, "x_1_2");

  const gone = await page(view(), { ...typed, unit: "00000000-0000-4000-8000-0000000000ff" }, null, 48);
  assert.equal(form(gone), null);
  assert.match(gone, /data-testid="reading-lower"/);
  assert.doesNotMatch(gone, /utility-form|other 0\|/);
  assert.equal(form(await page(view(), {}, null, 48)), "other-0", "nothing asked for: the first one, as before");
});

test("typed values go back only into the form of the same unit and month", async () => {
  const typed = { rate: "9", bill: "777", kwh: "55", typed: "x_1_2", error: "errors.utilityLower" };
  for (const params of [{ month: "2026-12" }, { unit: UNIT, month: "2026-11", run: RUN }] as Record<string, string>[]) {
    const html = await page(view(), { ...typed, ...params }, params.run ? { status: "draft", previousKwh: 1100 } : null);
    assert.deepEqual(["utility-rate", "utility-bill", "utility-total-kwh"].map(id => field(html, id)), ["4", "", ""]);
    assert.deepEqual([asked.at(-1)!.typed, asked.at(-1)!.rate], [undefined, undefined]);
  }
});

test("MGT-220-AC1: 確認登記電費 of a new month is for the figures on this page, whichever 試算 the address names", async () => {
  const draft = { status: "draft", previousKwh: 1070, review: "theirs" };
  assert.match(await page(view(), { review: "mine" }, draft), /<i>confirm theirs<\/i>/);
  assert.match(await page(view(), {}, { ...draft, review: undefined }), /<i>confirm<\/i>/, "a draft from before this change");
  assert.match(await page(null, {}, draft), /<i>confirm<\/i>/, "outside 3.0 nothing is sent");
});

test("MGT-220: a correction that isn't confirmed is shown as one: which bill it voids, 確認登記電費 for this review, and no 作廢", async () => {
  const review = { id: "review", again: "correct", effect: null, voided: 100000, inputs: {}, typed: { billTotalMajor: null, totalKwh: null, readings: [] } }, posted = { status: "posted", previousKwh: 1000 };
  const html = await page(view({ last: {} }), { review: "review" }, posted, 0, review);
  assert.match(html, /data-testid="utility-status">待確認</);
  assert.match(text(html), /這次沒有填台電帳單金額，原本的 NT\$1,000會作廢，不再向屋主收取。/);
  assert.match(html, /<i>confirm review<\/i>/);
  assert.doesNotMatch(html, /這期電費已登記|這個月的電費已登記過|utility-void/);
  // Left, or already confirmed: the registration as it is.
  const left = await page(view({ last: {} }), {}, posted, 0, review);
  assert.match(left, /data-testid="utility-status">電費已登記</);
  assert.doesNotMatch(left, /會作廢|<i>confirm/);
  // A month that no correction here puts right isn't a dead end; a month that isn't registered doesn't need it.
  assert.match((await page(view({ last: {} }), {}, { ...posted, open: true })).match(/data-testid="electricity-again">[\s\S]*?<\/fieldset>/)![0], /<a href="mailto:service@condola\.app">聯絡租多啦<\/a>/);
  assert.doesNotMatch(await page(view({ last: {} })), /mailto:/);
});

test("after 試算 the bill and the total stand in the fields as they were typed; a blank one stays blank, and what a refusal kept goes first", async () => {
  const draft = { status: "draft", previousKwh: 1100 }, both = (html: string) => ["utility-bill", "utility-total-kwh"].map(id => field(html, id));
  assert.deepEqual(both(await page(view(), {}, { ...draft, typed: { billMajor: "6000", totalKwh: 1050 } })), ["6000", "1050"]);
  assert.deepEqual(both(await page(view(), {}, { ...draft, typed: { billMajor: null, totalKwh: null } })), ["", ""]);
  assert.deepEqual(both(await page(view(), {}, { ...draft, typed: { billMajor: "0", totalKwh: 0 } })), ["0", "0"]);
  assert.deepEqual(both(await page(view(), {}, draft)), ["", ""], "a draft from before MGT-198");
  assert.deepEqual(both(await page(view(), { unit: UNIT, bill: "", kwh: "1060", error: "errors.amount" }, { ...draft, typed: { billMajor: "6000", totalKwh: 1050 } })), ["", "1060"]);
});

test("「尚未設定電費」 stands only where no unit has a split, not where nothing is registered yet", async () => {
  assert.doesNotMatch(await page(view()), /empty UTIL|最近的分攤/, "a unit with a split, and no registration");
});

test("the address fills the form only after a refusal, for a new 試算 and for a correction", async () => {
  const sent = { unit: UNIT, bill: "999", kwh: "888", rate: "9", meters: "2", again: "second" }, shown = (html: string) => ["utility-bill", "utility-total-kwh"].map(id => field(html, id));
  const second = (html: string) => /<input[^>]*value="second"[^>]*checked|<input[^>]*checked[^>]*value="second"/.test(html);
  const draft = { status: "draft", previousKwh: 1100, typed: { billMajor: "6000", totalKwh: 1050 } }, registered = { status: "posted", previousKwh: 1100, open: true as const, bill: "7000" };
  for (const [run, stands] of [[null, ["", ""]], [draft, ["6000", "1050"]], [registered, ["7000", ""]]] as const) {
    const alone = await page(view(), sent, run);
    assert.deepEqual([shown(alone), second(alone), asked.at(-1)!.rate], [stands, false, undefined], "a link on its own");
    assert.deepEqual(shown(await page(view(), { unit: UNIT, bill: "", kwh: "" }, run)), stands, "nor does it empty a field");
    const refused = await page(view(), { ...sent, error: "errors.utilityLower" }, run);
    assert.deepEqual([shown(refused), second(refused), asked.at(-1)!.rate], [["999", "888"], run === registered, "9"], "after a refusal");
  }
  assert.deepEqual(shown(await page(null, sent)), ["", ""], "outside 3.0 too");
  assert.deepEqual(shown(await page(null, { ...sent, error: "errors.utilityState" })), ["999", "888"]);
});

test("MGT-198-AC4c: a new registration has the bill's first and last day, from the month that was chosen, and a correction keeps its own", async () => {
  const both = (html: string) => ["bill-from", "bill-to"].map(id => field(html, id)), hidden = (html: string) => [...html.matchAll(/<input type="hidden" name="(period\w+)" value="([^"]*)"/g)].map(([, name, value]) => [name, value]);
  const fresh = await page(view());
  assert.deepEqual([both(fresh), hidden(fresh)], [["2026-12-01", "2026-12-31"], []]);
  assert.match(text(fresh), /請依台電帳單填寫。兩個月的帳單，請填寫完整的起訖日。/);
  billDays.open = { start: "2026-12-16", end: "2026-12-31" };
  try { assert.deepEqual(both(await page(view())), ["2026-12-16", "2026-12-31"], "the days that aren't registered yet"); } finally { billDays.open = null; }
  const correction = await page(view(), {}, { status: "posted", previousKwh: 1100, open: true });
  assert.deepEqual([both(correction), hidden(correction)], [[null, null], [["periodStart", "2026-12-01"], ["periodEnd", "2026-12-31"]]]);
  const old = await page(null);
  assert.deepEqual([both(old), hidden(old)], [[null, null], [["periodStart", "2026-12-01"], ["periodEnd", "2026-12-31"]]], "outside 3.0 as before");
});

test("MGT-198-AC4c: days that were refused stay, with the reason beside them and not in the general banner", async () => {
  const typed = { unit: UNIT, from: "2026-11-01", to: "2026-12-31" };
  const says = (html: string) => html.match(/data-testid="bill-days-wrong">([^<]*)</)?.[1] ?? null;
  const refused = async (error: string, over: Record<string, string> = {}) => {
    const html = await page(view(), { ...typed, ...over, error });
    assert.deepEqual([field(html, "bill-from"), field(html, "bill-to")], [over.from ?? typed.from, over.to ?? typed.to]);
    assert.equal(html.includes("banner"), says(html) === null, error);
    return says(html);
  };
  assert.equal(await refused("errors.billDaysOrder", { to: "2026-10-31" }), "帳單訖日不能早於帳單起日，請重新選擇。");
  assert.equal(await refused("errors.billDaysLong", { from: "2025-12-01" }), "帳單期間最長為 366 天，請確認起訖日。");
  const november = { start: "2026-11-01", end: "2026-11-30" };
  billDays.taken = { registered: { kind: "first", days: november, rest: "meter" }, bill: null };
  try {
    assert.equal(await refused("errors.utilityOverlap"), "2026/11/1 至 11/30 的電費已登記。請將帳單起日改為 2026/12/1，帳單金額留空。登記後，請用「記入台電帳單」記入整張帳單。");
    billDays.taken = { registered: { kind: "all", days: november, rest: "meter" }, bill: null };
    assert.equal(await refused("errors.utilityOverlap"), "此期間的電費已登記。如需修改，請更正原登記。");
    billDays.taken = { registered: null, bill: { kind: "first", days: november } };
    const bill = await page(view(), { unit: UNIT, billFrom: "2026-11-01", billTo: "2026-12-31", error: "errors.taipowerBillExists" });
    assert.match(text(bill), /這個單位 2026\/11\/1 至 11\/30 的台電帳單已記入。請將帳單起日改為 2026\/12\/1，並只填寫尚未記入的金額。/);
    assert.doesNotMatch(bill, /banner/);
  } finally { billDays.taken = null; }
  assert.equal(await refused("errors.utilityOverlap"), null, "nothing is in the way any more: the general sentence");
  const other = await page(view(), { ...typed, unit: "other-1", error: "errors.utilityOverlap" });
  assert.notEqual(field(other, "bill-from"), "2026-11-01", "another unit's form doesn't get them");
});

test("MGT-208-AC3: 分攤結果 of a room split by days names each part's days, and one tenant for the whole bill reads as before", async () => {
  const line = (id: string, over: object) => ({ id, room_id: ROOM, space_label: "A", method: "even", bearer: "tenant", tenant: "Synthetic", description: "電費（平均分攤）", amount: "150000", usage: "0", previousKwh: null, currentKwh: null, ...over });
  const rows = async (...lines: object[]) => [...(await page(view(), {}, { status: "draft", previousKwh: 1100, lines })).matchAll(/<tr data-testid="utility-share(?:-empty)?">([\s\S]*?)<\/tr>/g)].map(([, row]) => text(row).split("|").filter(Boolean));
  assert.deepEqual(await rows(
    line("1", { tenant: "Synthetic One", part: { from: "2026-12-01", to: "2026-12-10", days: 10 } }), line("2", { tenant: "Synthetic Two", part: { from: "2026-12-20", to: "2026-12-31", days: 12 } }),
    line("3", { bearer: "owner", tenant: null, empty: [{ from: "2026-12-11", to: "2026-12-19", days: 9, amountMinor: 90000 }] })).then((all) => all.map(([first]) => first)),
  ["Synthetic One　12/1 至 12/10，共 10 天", "Synthetic Two　12/20 至 12/31，共 12 天", "空房　12/11 至 12/19，共 9 天"]);
  // MGT-208-AC8, S12: a room with its own meter, before confirming; the sentence stands under the part it is about.
  const s12 = (part: object, amount: string, next: string, more = {}) => rows(line("1", { method: "submeter", tenant: "Synthetic One", part, amount, ...more }), line("2", { method: "submeter", tenant: "Synthetic Two", part: { from: "2026-12-21", to: "2026-12-30", days: 10 }, amount: next }));
  const open = await s12({ from: "2026-12-01", to: "2026-12-20", days: 20 }, "80000", "40000", { noMoveOut: true }), dated = await s12({ from: "2026-12-01", to: "2026-12-15", days: 15 }, "72000", "48000");
  assert.deepEqual(open.map((row) => [row[0], row.at(-1)]), [["Synthetic One　12/1 至 12/20，共 20 天", "NT$800"], ["Synthetic Two　12/21 至 12/30，共 10 天", "NT$400"]]);
  assert.deepEqual(open.map((row) => row.includes("尚未登記搬離日，電費計至 12/20。")), [true, false]);
  assert.deepEqual(dated.map((row) => [row[0], row.at(-1)]), [["Synthetic One　12/1 至 12/15，共 15 天", "NT$720"], ["Synthetic Two　12/21 至 12/30，共 10 天", "NT$480"]]);
  assert.ok(!dated.flat().some((cell) => cell.includes("尚未登記搬離日")));
  assert.equal(makeT("en")("i_utility_no_move_out", { day: "12/20" }), "No move-out date recorded. Electricity is counted through 12/20.");
  assert.equal((await rows(line("1", {})))[0][0], "Synthetic");
  assert.equal((await rows(line("1", { bearer: "owner", tenant: null })))[0][0], makeT("zh-TW")("i_utility_owner_vacant"));
});

test("MGT-239: rooms with different saved prices: named beside the price and again before 確認登記電費, in a correction too; nothing where all rooms have one price", async () => {
  const room = (label: string, rate: string | null, method = "submeter") => ({ space_id: `00000000-0000-4000-8000-0000000000a${label.charCodeAt(0) - 64}`, space_label: label, method, rate });
  const note = (html: string, id: string) => html.match(new RegExp(`data-testid="${id}"[^>]*>(.*?)</p>`))?.[1].replace(/<[^>]+>/g, "") ?? null;
  const draft = { status: "draft", previousKwh: 1100 };
  try {
    savedPrices = [room("A", "4.0000"), room("B", "6.0000"), room("C", null)];
    const form = await page(view());
    assert.equal(note(form, "utility-prices"), "此戶別各房間的每度電價設定不同：A（NT$4）、B（NT$6）、C（尚未設定）。登記時，所有依度數計費的房間都以上方的電價計算。");
    assert.match(form, /<input[^>]*data-testid="utility-rate"[^>]*aria-describedby="utility-prices"/);
    assert.equal(field(form, "utility-rate"), "4.0000", "the price itself stays what it was");
    assert.equal(note(form, "utility-prices-confirm"), null, "nothing to confirm yet");
    const review = await page(view(), {}, draft);
    assert.equal(note(review, "utility-prices-confirm"), "所有依度數計費的房間都以每度 NT$4 計算。以下房間的設定不同：B（NT$6）、C（尚未設定）。如果和租客約定的電價不同，請先不要登記，並聯絡租多啦。");
    assert.ok(review.indexOf("utility-prices-confirm") < review.indexOf("<i>confirm"));
    assert.match(review, /請先不要登記，並<a href="mailto:service@condola\.app">聯絡租多啦<\/a>。/);
    assert.equal(copy.roomPricesNote("en", savedPrices), "The rooms in this unit have different rates per kWh: A (NT$4), B (NT$6), C (not set). This registration charges every metered room at the rate above.");
    assert.equal(copy.roomPricesNote("en", savedPrices, 4), "Every metered room is charged at NT$4 per kWh. These rooms are set differently: B (NT$6), C (not set). If you agreed on different rates with your tenants, don't register yet. Please ");
    // 「修改」 sets the way of each room, so 依分表度數 and 依電表度數 can stand in one 戶別. Both are charged the one price.
    assert.match(copy.roomPricesNote("zh-TW", [room("A", "4"), room("B", "6", "by_reading")]) ?? "", /A（NT\$4）、B（NT\$6）/);
    // A registered month: its own readings have no saved price, the rooms do.
    const registered = await page(view(), {}, { ...draft, status: "posted", open: true });
    assert.match(note(registered, "utility-prices") ?? "", /A（NT\$4）、B（NT\$6）、C（尚未設定）/);
    assert.equal(note(registered, "utility-prices-confirm"), null);
    const correction = await page(view(), { review: "review" }, { ...draft, status: "posted", open: true }, 0,
      { id: "review", again: "correct", effect: null, voided: null, inputs: {}, typed: { billTotalMajor: null, totalKwh: null, readings: [] } });
    assert.match(note(correction, "utility-prices-confirm") ?? "", /以每度 NT\$4 計算。以下房間的設定不同：B（NT\$6）、C（尚未設定）。/);
    for (const same of [[room("A", "4.0000"), room("B", "4")], [room("A", null), room("B", null)], [room("A", "4", "even"), room("B", "6", "even")]]) {
      savedPrices = same;
      for (const html of [await page(view()), await page(view(), {}, draft)]) assert.doesNotMatch(html, /utility-prices/);
    }
    savedPrices = [room("A", "4"), room("B", "6")];
    assert.doesNotMatch(await page(null, {}, draft), /utility-prices/, "2.0 stays as it is");
  } finally { savedPrices = null; }
  assert.doesNotMatch(await page(view(), {}, draft), /utility-prices/, "a unit let as a whole has one price");
});
