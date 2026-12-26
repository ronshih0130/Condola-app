import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React, { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import ts from "typescript";
import * as four from "../components/v4/sent-settlement";
import * as entry from "../components/v3/topup/entry";
import * as sent from "../components/v3/topup/sent";
import { settlementPosition } from "../lib/deposit-settlement";
import { leaseOpenHref } from "../lib/lease-open";
import { sentSettlementOf, type SentSettlement } from "./sent-settlement";

// Brand 4.0 退租結算 for the tenant and the owner (hub wave6 x-tset*, x-oset*): it says exactly what 3.0's page says.
(globalThis as { React?: typeof React }).React = React;
const LEASE = "10000000-0000-4000-8000-0000000000a1", ID = "10000000-0000-4000-8000-0000000000b1", FILE = "10000000-0000-4000-8000-0000000000f1", FIRM = "範例物業", PLACE = "信義路 2 樓";
const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
const render = (node: ReactElement) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>);
const words = (html: string) => html.replace(/<[^>]+>/g, "|").replace(/&#x27;/g, "'").split("|").map(word => word.trim()).filter(Boolean);
const amounts = (html: string) => [...new Set(words(html).join(" ").match(/NT\$\d+(?:,\d{3})*(?:\.\d+)?/g) ?? [])].sort();
const line = (lineId: string, category: string, amountMinor: number, more: object = {}) => ({ lineId, category, amountMinor: String(amountMinor), note: null, copiedFromLineId: null, evidence: [], ...more });
const file = { evidenceId: FILE, assetId: FILE };

type Case = { deposit: number; total: number; refunds?: number[]; paid?: number[]; voided?: boolean; before?: { deposit: number; total: number } };
/** The answer of the database for one settlement: the position is the server's own sum. */
function viewOf({ deposit, total, refunds = [], paid = [], voided = false, before }: Case, place: string | null): SentSettlement {
  const sum = (list: number[]) => String(list.reduce((a, b) => a + b, 0)), minors = { depositMinor: String(deposit), totalMinor: String(total) };
  const version = (versionNo: number, d: number, t: number, copied: boolean) => ({ versionNo, sentAt: `2026-12-2${versionNo}T08:40:00Z`, depositMinor: String(d), totalMinor: String(t), removed: [], lines: !t ? []
    : [line(`${versionNo}a`, "清潔", t - 50000, { note: "浴室清潔。", evidence: [file], copiedFromLineId: copied ? "1a" : null }), line(`${versionNo}b`, "電費", 50000, { copiedFromLineId: copied ? "1b" : null })] });
  const versions = before ? [version(1, before.deposit, before.total, false), version(2, deposit, total, before.total > 0)] : [version(1, deposit, total, false)];
  if (before?.total && !total) Object.assign(versions[1], { removed: [{ copiedFromLineId: "1a" }, { copiedFromLineId: "1b" }] });
  return sentSettlementOf({ settlementId: ID, leaseId: LEASE, currency: "TWD", minorUnit: 2, versions, refunds: refunds.map((minor, i) => ({ amountMinor: String(minor), paidOn: `2026-12-${22 + i}` })),
    topups: [...paid.map((minor, i) => ({ amountMinor: String(minor), receivedOn: `2026-12-${24 + i}` })), ...(voided ? [{ amountMinor: "7770000", receivedOn: "2026-12-26", voided: true }] : [])],
    position: { versionNo: versions.length, ...minors, refundDueMinor: String(Math.max(0, deposit - total)), topupDueMinor: String(Math.max(0, total - deposit)), refundedMinor: sum(refunds), toppedUpMinor: sum(paid), ...settlementPosition(minors, sum(refunds), sum(paid)) } } as never, FIRM, place);
}
const CASES: Record<string, Case> = {
  back: { deposit: 1900000, total: 220000 }, "back, part refunded": { deposit: 1900000, total: 220000, refunds: [1000000, 200000] }, refunded: { deposit: 1900000, total: 220000, refunds: [1680000] }, "refunded twice": { deposit: 1900000, total: 220000, refunds: [1000000, 680000] },
  owed: { deposit: 1000000, total: 1300000 }, "owed, part paid": { deposit: 1000000, total: 1300000, paid: [100000] }, paid: { deposit: 1000000, total: 1300000, paid: [100000, 200000] }, "owed, an entry voided": { deposit: 1000000, total: 1300000, voided: true },
  even: { deposit: 1000000, total: 1000000 }, all: { deposit: 1900000, total: 0 }, "all, refunded": { deposit: 1900000, total: 0, refunds: [1900000] }, nothing: { deposit: 0, total: 0 },
  "paid too much": { deposit: 1000000, total: 1300000, paid: [350000] }, "corrected down after paying": { deposit: 1000000, total: 800000, paid: [300000], before: { deposit: 1000000, total: 1300000 } },
  "all of that given back": { deposit: 1000000, total: 800000, paid: [300000], refunds: [500000], before: { deposit: 1000000, total: 1300000 } },
  "corrected up after the refund": { deposit: 1000000, total: 300000, refunds: [1000000] }, "that partly paid": { deposit: 1000000, total: 300000, refunds: [1000000], paid: [100000] }, "that paid": { deposit: 1000000, total: 300000, refunds: [1000000], paid: [300000] },
  "above the deposit after the refund, nothing paid": { deposit: 1000000, total: 1200000, refunds: [1000000] }, "above the deposit after the refund": { deposit: 1000000, total: 1200000, refunds: [1000000], paid: [100000] }, "that nearly paid": { deposit: 1000000, total: 1200000, refunds: [1000000], paid: [1100000] },
  "another deposit": { deposit: 900000, total: 250000, before: { deposit: 1000000, total: 350000 } }, "nothing deducted any more": { deposit: 1000000, total: 0, before: { deposit: 1000000, total: 350000 } },
  "no deposit, paid, nothing deducted any more": { deposit: 0, total: 0, paid: [300000], before: { deposit: 0, total: 300000 } }, "partly given back": { deposit: 0, total: 0, paid: [1000000], refunds: [300000], before: { deposit: 0, total: 1000000 } },
  "paid on top, nothing deducted any more": { deposit: 1000000, total: 0, paid: [300000], before: { deposit: 1000000, total: 1300000 } },
};
const WAYS = [["tenant", "/t/messages"], ["tenant", undefined], ["owner", undefined]] as const;
const way = (kind: "tenant" | "owner", locale: "zh-TW" | "en", messagesHref?: string): four.SettlementWay => ({ kind, locale, leaseId: LEASE, messagesHref, leaseHref: messagesHref && "/t/lease" });
const both = (one: Case, kind: "tenant" | "owner", messagesHref?: string, locale: "zh-TW" | "en" = "zh-TW") => { const view = viewOf(one, PLACE);
  return [render(<sent.SentSettlementView view={view} kind={kind} locale={locale} messagesHref={messagesHref} />), render(<four.SentSettlementV4 view={view} way={way(kind, locale, messagesHref)} />)]; };
/** The one row of 3.0 that 4.0 leaves out: deductions less deposit, once a refund was made. What the tenant owes is more than that. */
const step = ({ deposit, total, refunds = [], paid = [] }: Case) => { const sum = (list: number[]) => list.reduce((a, b) => a + b, 0), back = deposit - total + sum(paid);
  return total > deposit && sum(refunds) > 0 && !(sum(paid) > 0 && back > 0) ? `NT$${((total - deposit) / 100).toLocaleString("en-US")}` : null; };
/** Every amount of 3.0's page, without that row. */
const kept = (old: string, one: Case) => amounts(step(one) ? old.replace(/<p[^>]*data-testid="sent-owed">.*?<\/p>/, "") : old);
const head = (html: string) => { const at = html.indexOf('data-testid="sent-head"'); return at < 0 ? [] : words(html.slice(at, html.indexOf("</div>", at))).slice(1); };

test("every name, date, sentence and amount of 3.0's page is on the 4.0 page, and no other amount", () => {
  let compared = 0;
  for (const [name, one] of Object.entries(CASES)) for (const locale of ["zh-TW", "en"] as const) for (const [kind, messagesHref] of WAYS) {
    const [old, now] = both(one, kind, messagesHref, locale), said = words(now), all = said.join("|"), refunded = head(now)[0] === (locale === "en" ? "Refunded" : "已退");
    for (const word of words(old)) {
      // The place has its own line; a refund's day and amount are a row; and nothing "will be" refunded once it was.
      if (word.includes(PLACE)) { assert.ok(said.includes(PLACE)); continue; }
      if (word === step(one)) continue;
      if (refunded && ["押金會全額退還", "The security deposit is refunded in full"].includes(word)) continue;
      for (const part of word.split(/\s?[・·]\s?/)) assert.ok(all.includes(part), `${name}, ${kind}, ${locale}: ${word} | ${all}`);
    }
    assert.deepEqual(amounts(now), kept(old, one), `${name}, ${kind}, ${locale}`);
    // The same files, the same way to the messages, and nothing to press or fill in.
    const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map(([, href]) => href).filter(href => !/^\/(o|t\/lease|t\/history\/.*)$/.test(href));
    assert.deepEqual(hrefs(now), hrefs(old)); assert.doesNotMatch(now, /<button|<form|<input/); compared++;
  }
  assert.equal(compared, Object.keys(CASES).length * 6);
  // The row that is left out: never without a refund; after a refund and a correction, also once a part is paid.
  assert.deepEqual(["owed", "owed, part paid", "above the deposit after the refund, nothing paid", "above the deposit after the refund"].map(name => step(CASES[name])), [null, null, "NT$2,000", "NT$2,000"]);
});

test("no position loses an amount, or puts 押金會全額退還 over another one", () => {
  let seen = 0;
  for (const deposit of [0, 1000000, 1900000]) for (const total of [0, 300000, 1000000, 1300000, 2200000]) for (const refund of [0, 300000, 1000000, 1900000]) for (const topup of [0, 100000, 300000, 1000000]) {
    const one: Case = { deposit, total, refunds: refund ? [refund] : [], paid: topup ? [topup] : [] }, at = JSON.stringify(one), [old, now] = both(one, "owner"), [label, sum] = head(now);
    assert.deepEqual(amounts(now), kept(old, one), at);
    // What the tenant owes stands there with one amount.
    if (label === "租客應補") { const p = viewOf(one, null).position; assert.equal(sum, `NT$${((Number(p.remainingTopupMinor) + topup) / 100).toLocaleString("en-US")}`, `${at}: what the server says is open, with what was paid of it`); }
    if (label === "租客應補") assert.ok(!words(now.slice(now.indexOf("<dl"))).includes("租客應補"), at);
    if (label === "押金會全額退還") assert.equal(sum, `NT$${(deposit / 100).toLocaleString("en-US")}`, at);
    if (words(old).includes("押金會全額退還")) assert.ok(label === "已退" || words(now).includes("押金會全額退還"), at);
    if (topup || refund) assert.ok(label, `${at}: money moved, so there is a large amount`);
    seen++;
  }
  assert.equal(seen, 240);
});

test("the large amount is what still has to happen, and afterwards what did", () => {
  const said = (name: string) => head(both(CASES[name], "owner")[1]).slice(0, 2).join(" ");
  assert.equal(said("back"), "應退給租客 NT$16,800"); assert.equal(said("back, part refunded"), "應退給租客 NT$16,800"); assert.equal(said("refunded"), "已退 NT$16,800");
  assert.equal(said("owed"), "租客應補 NT$3,000"); assert.equal(said("owed, part paid"), "租客應補 NT$3,000"); assert.equal(said("paid"), "租客已補 NT$3,000"); assert.equal(said("owed, an entry voided"), "租客應補 NT$3,000");
  assert.equal(said("all"), "押金會全額退還 NT$19,000"); assert.equal(said("all, refunded"), "已退 NT$19,000"); assert.equal(said("nothing"), ""); assert.equal(said("even"), "應退給租客 NT$0");
  assert.equal(said("corrected down after paying"), "應退給租客 NT$5,000"); assert.equal(said("all of that given back"), "已退 NT$5,000");
  // A deduction added after the refund: the tenant owes, whatever the settlement alone would give back.
  assert.equal(said("corrected up after the refund"), "租客應補 NT$3,000"); assert.equal(said("that paid"), "已退 NT$10,000"); assert.equal(said("above the deposit after the refund"), "租客應補 NT$12,000");
  assert.ok(both(CASES["corrected up after the refund"], "tenant")[1].includes("已退 NT$10,000，12/22")); assert.ok(both(CASES["owed, part paid"], "tenant")[1].includes("應補 NT$3,000，已補 NT$1,000"));
  // No deposit and no deductions any more: what the tenant had paid goes back.
  assert.equal(said("no deposit, paid, nothing deducted any more"), "應退給租客 NT$3,000"); assert.equal(said("partly given back"), "應退給租客 NT$10,000"); assert.ok(both(CASES["partly given back"], "owner")[1].includes("已退 NT$3,000，12/22"));
  assert.equal(said("paid on top, nothing deducted any more"), "應退給租客 NT$13,000"); assert.match(words(both(CASES["paid on top, nothing deducted any more"], "owner")[1]).join("|"), /\|押金會全額退還\|[^|]*NT\$10,000/);
});

test("a refund, then deductions above the deposit: every figure follows what the tenant owes in all", () => {
  const at = (paid: number[]) => { const html = both({ deposit: 1000000, total: 1200000, refunds: [1000000], paid }, "tenant")[1]; return { html, head: head(html).join(" "), rows: words(html.slice(html.indexOf("<dl"), html.indexOf("</dl>"))).join(" ") }; };
  const open = at([]);
  assert.equal(open.head, "租客應補 NT$12,000 應補 NT$12,000，已補 NT$0 已退 NT$10,000，12/22"); assert.equal(open.rows, "實收押金 NT$10,000 扣款合計 −NT$12,000"); assert.doesNotMatch(open.html, /NT\$2,000/);
  const part = at([100000]);
  assert.equal(part.head, "租客應補 NT$12,000 應補 NT$12,000，已補 NT$1,000 已退 NT$10,000，12/22"); assert.equal(part.rows, "實收押金 NT$10,000 扣款合計 −NT$12,000 租客已補，12/24 NT$1,000"); assert.doesNotMatch(part.html, /NT\$2,000/);
  const all = at([100000, 1100000]);
  assert.equal(all.head, "租客已補 NT$12,000 已退 NT$10,000，12/22"); assert.doesNotMatch(all.html, /NT\$2,000/);
});

test("what the tenant paid counts once in the rows, which add up to what goes back", () => {
  const rows = (one: Case) => { const html = both(one, "tenant")[1]; return [...html.slice(html.indexOf("<dl"), html.indexOf("</dl>")).matchAll(/<dt>(.*?)<\/dt><dd[^>]*>(.*?)<\/dd>/g)].map(([, label, value]) => `${words(label).join(" ")}: ${words(value).join(" ")}`); };
  const one = { deposit: 1000000, total: 0, before: { deposit: 1000000, total: 1300000 } };
  assert.deepEqual(rows({ ...one, paid: [300000] }), ["實收押金: NT$10,000", "扣款合計: NT$0", "租客已補，12/24: NT$3,000"]);
  assert.deepEqual(rows({ ...one, paid: [100000, 200000] }), ["實收押金: NT$10,000", "扣款合計: NT$0", "租客已補 12/24，NT$1,000 12/25，NT$2,000: NT$3,000"]);
  assert.deepEqual(rows({ ...one, paid: [300000], voided: true })[2], "租客已補 12/24，NT$3,000 12/26， NT$77,700 已作廢: NT$3,000");
  // A payment stands above 應退給租客, which includes it, whether it is one or several.
  assert.deepEqual(rows({ deposit: 1000000, total: 300000, refunds: [1000000], paid: [300000] }), ["實收押金: NT$10,000", "扣款合計: −NT$3,000", "租客已補，12/24: NT$3,000", "應退給租客: NT$10,000", "已退，12/22: NT$10,000"]);
  assert.deepEqual(rows({ deposit: 1000000, total: 300000, refunds: [1000000], paid: [100000, 200000] }).slice(2), ["租客已補 12/24，NT$1,000 12/25，NT$2,000: NT$3,000", "應退給租客: NT$10,000", "已退，12/22: NT$10,000"]);
  // While the tenant still owes, the line under the large amount has the sum, and each payment its own row.
  assert.deepEqual(rows({ deposit: 1000000, total: 1300000, paid: [100000, 100000] }).slice(2), ["租客已補，12/24: NT$1,000", "租客已補，12/25: NT$1,000"]);
});

test("tenant and owner read the same version under the same home; the way back and the last sentence are their own", () => {
  const body = (html: string) => html.slice(html.indexOf('data-testid="sent-head"'), html.indexOf('<div class="b4-sent-ask"'));
  for (const one of [CASES.back, CASES.paid, CASES.all]) assert.equal(body(both(one, "tenant", "/t/messages")[1]), body(both(one, "owner")[1]));
  const [ended, owner] = [both(CASES.back, "tenant")[1], both(CASES.back, "owner")[1]];
  assert.ok(ended.includes(`href="/t/history/${LEASE}"`)); assert.ok(both(CASES.back, "tenant", "/t/messages")[1].includes('href="/t/lease"')); assert.match(owner, /class="b4-back"[^>]*href="\/o"|href="\/o"[^>]*class="b4-back"/); assert.match(owner, /<\/svg>首頁<\/a>/);
  assert.ok(owner.includes("此份結算僅供查看。")); assert.ok(ended.includes("如有疑問，請聯絡範例物業。")); assert.ok(ended.includes(PLACE)); assert.ok(owner.includes(PLACE));
});

/** The page itself, with its answers replaced. */
async function page(kind: "tenant" | "owner" | "staff", state: object, v4: boolean, { leaseId = LEASE as string | null, messagesHref }: { leaseId?: string | null; messagesHref?: string } = {}) {
  const req = createRequire(import.meta.url), asked: string[] = [];
  const code = ts.transpileModule(readFileSync("src/components/v3/topup/page.tsx", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true } }).outputText;
  const mocks: Record<string, unknown> = { react: React, "next/navigation": { notFound: () => { throw new Error("404"); }, redirect: (to: string) => { throw new Error(to); } }, "../../../lib/lease-open": { leaseOpenHref },
    "../../../server/brand-v4": { pageBrandV4: async () => { asked.push("v4"); return v4; } }, "../../../server/mf3-deposit-topup": { depositTopupView: async () => ({ state: "forbidden" }) }, "../../../server/sent-settlement": { sentSettlement: async () => state },
    "../../v4/sent-settlement": four, "./sent": sent, "./topup": { TopupError: () => <i>3.0 error</i>, TopupStaffView: () => <i>staff</i> } };
  const exports: { TopupPage?: (props: object) => Promise<ReactElement> } = {};
  new Function("require", "exports", code)((name: string) => mocks[name] ?? req(name), exports);
  try { return { html: render(await exports.TopupPage!({ session: { kind, orgId: ID, leaseId, locale: "zh-TW" }, leaseId: LEASE, retryHref: "/again", messagesHref })), asked }; } catch (error) { return { html: (error as Error).message, asked }; }
}

test("who may not read it gets 3.0's answer before 4.0 is asked for; with brand_v4 off every answer is 3.0's", async () => {
  const ready = { state: "ready", view: viewOf(CASES.back, PLACE) };
  for (const [kind, state, want] of [["tenant", { state: "none", firm: FIRM }, "404"], ["tenant", { state: "off" }, "404"], ["owner", { state: "forbidden" }, "404"], ["staff", ready, "/m/noperm?need=pay.record"]] as const) assert.deepEqual(await page(kind, state, true), { html: want, asked: [] });
  assert.equal((await page("owner", ready, false)).html, render(<sent.SentSettlementView view={ready.view} kind="owner" locale="zh-TW" />));
  assert.equal((await page("owner", { state: "none", firm: FIRM }, false)).html, render(<sent.SentSettlementNone firm={FIRM} locale="zh-TW" />)); assert.equal((await page("tenant", { state: "unavailable" }, false)).html, "<i>3.0 error</i>");
  assert.match((await page("owner", ready, true)).html, /class="b4-sent"[^>]*data-testid="sent-settlement-owner"|data-testid="sent-settlement-owner"[^>]*class="b4-sent"/);
  assert.deepEqual(words((await page("owner", { state: "none", firm: FIRM }, true)).html), ["首頁", "退租結算", "尚無退租結算。範例物業送出結算後，會顯示在此處。"]);
  const failed = (await page("tenant", { state: "unavailable" }, true)).html; assert.deepEqual(amounts(failed), []); assert.ok(failed.includes('href="/again"'));
  // Another running lease of this tenant is chosen: 我的租約 opens this one.
  assert.ok((await page("tenant", ready, true, { messagesHref: "/x" })).html.includes('href="/t/lease"'));
  assert.ok((await page("tenant", ready, true, { leaseId: ID, messagesHref: "/x" })).html.includes(leaseOpenHref(LEASE, "/t/lease").replace("&", "&amp;")));
  // Whichever lease is chosen at the top, the heading names the home of this settlement, in both designs.
  for (const leaseId of [LEASE, ID, null]) {
    assert.ok(words((await page("tenant", ready, true, { leaseId, messagesHref: "/x" })).html).includes(PLACE));
    assert.ok(words((await page("tenant", ready, false, { leaseId, messagesHref: "/x" })).html).includes(`退租結算・${PLACE}`));
  }
});

test("the owner's way in: the same homes, days and addresses as 3.0's card, the older ones folded, and none without one", () => {
  const rows = Array.from({ length: 7 }, (_, i) => ({ leaseId: `${LEASE.slice(0, -1)}${i}`, place: `信義路 ${i} 樓`, leftOn: `2026-12-0${i + 1}` }));
  const old = render(<entry.OwnerSettlementList rows={rows} session={{ locale: "zh-TW", calendar: "gregorian" }} />), now = render(<four.OwnerSettlementsV4 rows={rows} locale="zh-TW" calendar="gregorian" />);
  const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map(([, href]) => href);
  assert.deepEqual(hrefs(now), hrefs(old)); assert.equal(now.split("<details")[0].split("<li").length - 2, 5);
  assert.deepEqual(words(now).slice(0, 3), ["退租結算", "信義路 0 樓", "2026/12/1 搬離"]); assert.ok(now.includes("看全部"));
  // The company's own calendar and English keep their own way to write a day.
  for (const [locale, calendar] of [["zh-TW", "roc"], ["en", "gregorian"]] as const) { const day = words(render(<entry.OwnerSettlementList rows={rows.slice(0, 1)} session={{ locale, calendar }} />))[2]; assert.equal(words(render(<four.OwnerSettlementsV4 rows={rows.slice(0, 1)} locale={locale} calendar={calendar} />))[2], day); }
  assert.equal(render(<four.OwnerSettlementsV4 rows={[]} locale="zh-TW" calendar="gregorian" />), "");
});

// 總覽 shows the same card and is still 3.0's page, without 4.0's styles.
test("首頁 follows brand_v4; 總覽 keeps 3.0's card", async () => {
  const req = createRequire(import.meta.url), rows = [{ leaseId: LEASE, place: PLACE, leftOn: "2026-12-01" }], session = { locale: "zh-TW", calendar: "gregorian", orgId: ID };
  const code = ts.transpileModule(readFileSync("src/components/v3/topup/entry.tsx", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true } }).outputText;
  const read = async (only3: boolean, v4: boolean) => {
    const exports: { OwnerSettlementRead?: (props: object) => Promise<ReactElement> } = {};
    const mocks: Record<string, unknown> = { react: React, "../../../server/sent-settlement": { ownerSentSettlements: async () => rows }, "../../../server/brand-v4": { pageBrandV4: async () => v4 }, "../../v4/sent-settlement": four };
    new Function("require", "exports", code)((name: string) => mocks[name] ?? req(name.replace("@/", "../").replace("../../../", "../")), exports);
    return render(await exports.OwnerSettlementRead!({ session, only3 }));
  };
  const three = render(<entry.OwnerSettlementList rows={rows} session={{ locale: "zh-TW", calendar: "gregorian" }} />);
  assert.equal(await read(false, false), three); assert.equal(await read(true, true), three); assert.match(await read(false, true), /class="b4-lease"/);
  assert.match(readFileSync("src/components/v3/o/overview/page.tsx", "utf8"), /<OwnerSettlementCard session=\{session\} only3 \/>/);
});
