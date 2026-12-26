import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { R3MO_COPY as c } from "@/i18n/lanes/brand-v3-r3mo";
import { SettlementEditor } from "@/components/v3/settlement-r3mo/editor";
import { SettlementV4 } from "@/components/v4/settlement";
import type { R3moRead } from "@/lib/r3mo-ui";
import { LEASE, line, photo, settled, topups, uuid, type Settled } from "@/server/brand-v4-settlement-fixtures";

// Brand 4.0 退租結算 for staff (wave6 x-settle*). What it saves is compared with 3.0 in brand-v4-settlement-mounted.test.tsx.
(globalThis as { React?: typeof React }).React = React;
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
const draw = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>);
const props = { leaseId: LEASE, address: "中和景平路套房 406", tenant: "謝詩涵", owner: "吳國華" };
const v3 = (initial: R3moRead) => draw(<SettlementEditor {...props} initial={initial} />);
const v4 = (initial: R3moRead, more: Partial<React.ComponentProps<typeof SettlementV4>> = {}) => draw(<SettlementV4 {...props} initial={initial} {...more} />);
const ready = (o: Settled = {}): R3moRead => ({ state: "ready", view: settled(o) }) as R3moRead;
const text = (html: string) => html.replace(/<dialog[\s\S]*?<\/dialog>/g, "").replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
const head = (html: string) => { const m = /data-testid="settlement-head"><p[^>]*>([^<]*)<\/p><p[^>]*>([^<]*)<\/p>/.exec(html); return m ? `${m[1]} ${m[2]}` : null; };
/** 3.0's last figure row before its hint or buttons: label and amount. */
const row3 = (html: string) => { const all = [...html.slice(html.indexOf(`<h2>${c.settlement}</h2>`), html.indexOf("<aside")).matchAll(/class="r3mo-kv"><span>([^<]*)<\/span><b>([^<]*)<\/b>/g)].map(m => `${m[1]} ${m[2]}`); return all.at(-1) ?? null; };

test("while a draft is open, the large amount is 3.0's figure for every mix, or the whole sum owed once money went back", () => {
  let seen = 0;
  for (const deposit of [0, 1000, 19000]) for (const taken of [0, 1000, 20000]) for (const refunded of [0, 500, 18000]) for (const paid of [0, 1000]) {
    const lines = taken ? [line(1, "清潔", taken)] : [], view = ready({ deposit, lines, refunded, paid, sent: [lines], draft: true });
    // Once money went back, the whole sum that is owed counts, as on the tenant's page.
    const owed = refunded - deposit + taken, a = refunded && owed > paid ? `租客應補 NT$${owed.toLocaleString("en-US")}` : row3(v3(view)), html = v4(view), b = head(html); assert.equal(b, a, JSON.stringify({ deposit, taken, refunded, paid })); if (a) seen++;
    if (a) assert.equal(text(html).includes(`，已退 NT$${refunded.toLocaleString("en-US")}`), refunded > 0, "what went back is said, also while correcting");
  }
  assert.ok(seen > 40);
});

test("sent: what is still to do stands first, and only the button that fits it", () => {
  const CLEAN = line(2, "清潔", 1500, { evidence: [photo(53)] }), DOOR = line(4, "房門更換", 20000);
  const back = v4(ready({ sent: [[CLEAN]] })); assert.equal(head(back), "應退給租客 NT$17,500"); assert.match(text(back), /應退 NT\$17,500，已退 NT\$0/); assert.match(text(back), /\|記錄已退\|/);
  const part = v4(ready({ sent: [[CLEAN]], refunded: 7500 })); assert.equal(head(part), "應退給租客 NT$17,500"); assert.match(text(part), /已退 NT\$7,500/); assert.match(text(part), /\|記錄已退\|/);
  const all = v4(ready({ sent: [[CLEAN]], refunded: 17500 })); assert.equal(head(all), "已退 NT$17,500"); assert.doesNotMatch(text(all), /\|記錄已退\|/);
  const owes = settled({ deposit: 17000, sent: [[DOOR]], paid: 1000 }), html = v4({ state: "ready", view: owes } as R3moRead, { topup: topups(owes, [{}]) });
  assert.equal(head(html), "租客應補 NT$3,000"); assert.match(text(html), /應補 NT\$3,000，已補 NT\$1,000/); assert.match(text(html), /\|記錄已收\|/); assert.doesNotMatch(text(html), /\|記錄已退\|/);
  const paid = settled({ deposit: 17000, sent: [[DOOR]], paid: 3000 }), done = v4({ state: "ready", view: paid } as R3moRead, { topup: topups(paid, [{}]) });
  assert.equal(head(done), "租客已補 NT$3,000"); assert.doesNotMatch(text(done), /\|記錄已收\|/); assert.match(text(done), /收到的補款/);
  assert.match(v4({ state: "ready", view: owes } as R3moRead, { topup: null }), new RegExp(`data-testid="r3mo-record-topup" href="/m/leases/${LEASE}/settlement"`), "without what the panel needs, the page of 3.0 is one press away");
  assert.doesNotMatch(v4({ state: "ready", view: paid } as R3moRead, { topup: topups(paid, [{}], { canVoid: false }) }), /data-testid="topup-void"/);
});

test("the whole deposit went back, then deductions above it: the tenant owes all of it", () => {
  const over = settled({ deposit: 10000, sent: [[], [line(31, "房門更換", 12000)]], refunded: 10000 }), html = v4({ state: "ready", view: over } as R3moRead, { topup: topups(over) });
  assert.equal(head(html), "租客應補 NT$12,000"); assert.match(text(html), /應補 NT\$12,000，已補 NT\$0/); assert.match(text(html), /\|記錄已收\|/);
  assert.match(html, /data-testid="topup-sheet"[\s\S]*?應補 NT\$12,000，已補 NT\$0/, "the panel counts against the same sum");
});

test("sent and the tenant owes: 記錄已收 is there in every position, also after money went back", () => {
  let owing = 0;
  for (const deposit of [0, 1000, 19000]) for (const taken of [0, 1500, 4500, 20000]) for (const refunded of [0, 500, 17500]) for (const paid of [0, 1000]) {
    const view = settled({ deposit, sent: [taken ? [line(1, "清潔", taken)] : []], refunded, paid }), more = topups(view), owes = view.totals.remainingTopupMinor !== "0", at = JSON.stringify({ deposit, taken, refunded, paid });
    const html = v4({ state: "ready", view } as R3moRead, { topup: more }), link = v4({ state: "ready", view } as R3moRead, { topup: null }), back = view.totals.remainingRefundMinor !== "0"; if (owes) owing++;
    assert.equal(/data-testid="topup-record"/.test(html), owes, at); assert.equal(/data-testid="r3mo-record-topup"/.test(link), owes, at); assert.equal(text(html).includes("|記錄已退|"), back, at); assert.equal(/^租客應補/.test(head(html) ?? ""), owes, at);
  }
  assert.ok(owing > 20);
});

test("who pays the deposit back is said only when it is known, and 「送出後另外記」 only before sending", () => {
  const lines = [line(1, "清潔", 1500)], ask = { hasOwner: true, keeper: null, ask: "different", answer: null, openBill: false, openRent: false, counts: [], open: [] };
  assert.ok(text(v4(ready({ lines }))).includes(c.refundHintCompany)); const asked = text(v4(ready({ lines, ownerReport: ask }))); assert.ok(asked.includes(`|${c.refundHintUnknown}|`)); assert.ok(!asked.includes("押金由公司保管"));
  const sent = text(v4(ready({ sent: [lines] }))); assert.ok(sent.includes("|押金由公司保管，退款由公司匯給租客。|")); assert.ok(!sent.includes("送出後另外記"));
});

test("every kind of line has its place", () => {
  const power = (more: object) => ({ registrationId: uuid(70), periodStart: "2026-12-01", periodEnd: "2026-12-20", amountMinor: "70000", currency: "TWD", kwh: "140", rateMinor: "500", shared: false, state: "unbilled", ...more });
  const bill = (n: number, state: string) => ({ invoiceId: uuid(n), month: "2026-12", charge: "rent", amountMinor: "900000", owed: true, state });
  const states: Settled[] = [{ lines: [], unpaidBills: [bill(60, "open"), bill(61, "added"), bill(62, "settled")] }, { sent: [[line(1, "清潔", 1)]], unpaidBills: [bill(60, "sent_locked")] },
    { postLeaseElectricity: [power({}), power({ registrationId: uuid(71), state: "added" }), power({ registrationId: uuid(72), state: "deducted", deductedMinor: "50000" })] },
    { postLeaseElectricity: [power({ byHand: true, shared: true, daysChanged: true, nextLease: "signed", runId: uuid(80) })] }, { postLeaseElectricity: [power({ byHand: true, unsignedNext: { space: "4F", start: "2027-01-01", end: "2027-12-31" } })] },
    { sent: [[line(1, "清潔", 1)]], postLeaseElectricity: [power({ state: "sent_locked" })] }, { lines: [line(1, "清潔", 1)], canEditTerms: false }, { deposit: 0, agreedDepositMinor: "2300000" }, { deposit: 0 },
    { lines: [line(1, "清潔", 1)], ownerReport: { hasOwner: true, keeper: null, ask: "different", answer: null, openBill: true, openRent: true, counts: [{ lineId: uuid(1), months: ["2026-12"], direct: false, waitingMinor: "0" }], open: [] } }];
  for (const state of states) {
    const both = [v3(ready(state)), v4(ready(state))].map(html => new Set(html.replace(/<[^>]+>/g, "|").replace(/・/g, "，").split("|").map(s => s.trim()).filter(s => s.length > 5 && !/NT\$|›|，謝詩涵$|^屋主：/.test(s))));
    // The panel says it for a new deduction; the page says it only while there is none.
    for (const said of both[0]) if (said !== c.guidance && !c.refundHintCompany.includes(said)) assert.ok(both[1].has(said), `missing in 4.0: ${said}`);
  }
});

test("before the first settlement, without the right, and when it can't be read", () => {
  const start = v4({ state: "none", canEditTerms: true, start: { canStart: true, recordNotice: true } } as R3moRead);
  assert.match(text(start), new RegExp(`${c.noNotice.replace(".", "\\.")}.*${c.start}.*${c.recordNotice}`)); assert.match(start, new RegExp(`href="/m/handover/${LEASE}"`));
  assert.match(text(v4({ state: "unavailable" } as R3moRead)), new RegExp(`${c.readFailed}\\|${c.retry}`));
});

test("the tab draws 4.0 only for a company with brand_v4, and reads the top-ups only when 3.0 links to them", () => {
  const page = readFileSync("src/components/v3/m/leases/mgt180-page.tsx", "utf8"), at = page.indexOf("async function Settlement("), body = page.slice(at, page.indexOf("\n}", at));
  assert.match(body, /if \(v4\) return <>[^\n]*<SettlementV4 \{\.\.\.page\} topup=\{await settlementTopups\(viewer, id, initial\)\} \/><\/>;/);
  assert.match(body, /return <><link rel="stylesheet" href="\/brand\/v3\/settlement-r3mo\.css" \/><link rel="stylesheet" href="\/brand\/v3\/taipower\.css" \/><link rel="stylesheet" href="\/brand\/v3\/esign\.css" \/><SettlementEditor \{\.\.\.page\} \/><\/>;/);
  assert.match(page, /if \(!sent \|\| \(sent\.remainingTopupMinor === "0" && sent\.toppedUpMinor === "0"\)\) return undefined;/); assert.equal(page.split("settlementTopups(").length, 3);
});
