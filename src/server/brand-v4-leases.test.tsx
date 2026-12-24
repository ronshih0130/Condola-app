import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LeasePanelDrawer } from "../components/v3/m/leases/lease-panel";
import { Mgt175List } from "../components/v3/m/lists/list";
import { readLeaseTurns, type LeaseTurnsV4 } from "../components/v4/lease-turns";
import { leaseRows, LeasesListV4 } from "../components/v4/leases-list";
import type { LeaseStepRow } from "../lib/b3-today";
import type { OpenSigning3 } from "./esign/signer-ui";
import { leaseFactsSql, type ListData, type ListRow, type Options } from "./mgt175-lists";
import type { Session } from "./types";

(globalThis as { React?: typeof React }).React = React;
type Ready = Extract<ListData, { state: "ready" }>;
const row = (id: string, extra: Partial<ListRow> = {}): ListRow => ({ id, name: `租客${id}`, place: `示範公寓 ${id}`, turn: "rest", status: "active", endDate: "2027-03-14", rent: "950000", debt: "0", currency: "TWD", ...extra });
const ready = (rows: ListRow[], extra: Partial<Ready> = {}): Ready => ({ state: "ready", rows, accountant: false, phone: false, money: true, manage: true, clickable: true, month: "2026-12", canConfirm: true, ...extra });
const signing = (leaseId: string, extra: Partial<OpenSigning3> = {}): OpenSigning3 => ({ leaseId, versionId: "v", place: "示範公寓", tenantName: "租客", signBy: "2026-12-31T15:59:59.000Z", timezone: "Asia/Taipei", mine: false, companySigner: null, missing: [{ role: "tenant", name: "簡志豪" }], ...extra });
const html = (data: Exclude<ListData, { state: "off" }>, params = {}, extra: { turns?: LeaseTurnsV4; canCreate?: boolean } = {}) =>
  renderToStaticMarkup(<LeasesListV4 data={data} turns={extra.turns} locale="zh-TW" params={params} canCreate={extra.canCreate ?? true} />).replaceAll("<!-- -->", "");
const cards = (out: string) => out.split('data-testid="mgt175-card-row"').slice(1);

test("three parts by whose turn it is, yours first; tabs and the sentence count the same rows", () => {
  const out = html(ready([row("1"), row("2", { turn: "waiting", status: "overdue", debt: "950000" }), row("3", { turn: "mine", status: "gap" })]));
  assert.match(out, /有 3 份租約，1 份待你處理。/);
  const phone = out.slice(out.indexOf("v3-narrow-only"));
  assert.deepEqual([...phone.matchAll(/<h2 class="b4-h2">([^<]+)</g)].map(m => m[1]), ["待你處理", "等待他人", "其他租約"]);
  assert.deepEqual(cards(phone).map(card => /租客(\d)/.exec(card)![1]), ["3", "2", "1"]);
  assert.match(out, /待你處理 <span class="num">1<\/span>/);
  assert.equal(cards(html(ready([row("1"), row("3", { turn: "mine", status: "gap" })]), { tab: "mine" })).length, 1);
});

test("逾期未繳 is only what is past its due date, and is not written when there is none", () => {
  const late = html(ready([row("2", { turn: "waiting", status: "overdue", debt: "950000" })]));
  assert.match(late, /逾期未繳<\/span> <span class="b4-st danger num">NT\$9,500</);
  assert.match(late, /，等租客繳款/);
  const fine = cards(html(ready([row("1")])))[0];
  assert.doesNotMatch(fine, /danger|逾期未繳 /);
  // A renewal or missing details stand before the overdue rent in 3.0's order; the money is still said, with its name.
  const both = html(ready([row("3", { turn: "mine", status: "renewal", debt: "950000" })]));
  assert.match(cards(both)[0], /b4-st danger num">逾期未繳 NT\$9,500</); assert.match(both, /<td class="r num b4-st danger">NT\$9,500</);
  const hidden = html(ready([row("2", { turn: "waiting", status: "overdue", rent: undefined, debt: undefined, currency: undefined })], { money: false }));
  assert.doesNotMatch(hidden, /NT\$|月租|<th[^>]*>逾期未繳/, "no money for a role that may not see it");
});

test("an unsigned lease: who is missing and until when; yours when you have to sign, invite or send it again", () => {
  const ids = ["1", "2", "3", "4", "5", "6"], rows = ids.map(id => row(id, { turn: id === "6" ? "rest" : "waiting", status: id === "6" ? "draft" : "pending_signature" }));
  const step = (leaseId: string, kind: LeaseStepRow["kind"], extra: Partial<LeaseStepRow> = {}): LeaseStepRow => ({ kind, leaseId, targetId: null, contactId: "c", name: "方怡君", place: "", room: null, lapsed: false, since: null, signingOpen: false, ...extra });
  const out = html(ready(rows), {}, { turns: { signings: [signing("1"), signing("2", { mine: true, missing: [] })],
    steps: [step("1", "join", { signingOpen: true }), step("3", "sign", { signingOpen: true }), step("4", "sign"), step("5", "join"), step("6", "invite", { lapsed: true })] } });
  assert.match(out, /有 6 份租約，3 份待你處理。/);
  const by = new Map(cards(out).map(card => [/租客(\d)/.exec(card)![1], card]));
  assert.deepEqual([...by.keys()], ["2", "4", "6", "1", "3", "5"]);
  assert.match(by.get("2")!, /代表公司簽署・簽署期限 (?:2026[年/])?12[月/]31/);
  assert.match(by.get("4")!, /待簽署<[\s\S]*方怡君已加入・尚未簽約/, "expired, refused or never sent: yours");
  assert.match(by.get("6")!, /方怡君的邀請已失效/);
  assert.match(by.get("1")!, /等待簡志豪簽署・簽署期限 (?:2026[年/])?12[月/]31/);
  assert.match(by.get("5")!, /待方怡君加入/);
  assert.match(by.get("3")!, /b4-st[^>]*>待簽署</, "a signing that could not be read keeps the status only");
  assert.doesNotMatch(by.get("3")!, /尚未簽約/);
  assert.equal(leaseRows([row("9")], { signings: [signing("9", { mine: true })], steps: [step("9", "sign")] }, "zh-TW")[0].turn, "rest", "a signed lease keeps its own turn");
});

test("the panel opens from the row and keeps search, tab and page; 確認已繳款 only where today's list has it", () => {
  const reported = row("a", { turn: "mine", status: "reported", reportId: "r1", reportMonth: "2026-11" });
  const out = html(ready([reported]), { q: "租客", tab: "mine" });
  assert.match(out, /href="\/m\/leases\?q=[^"]+&amp;tab=mine&amp;lease=a"/);
  assert.match(out, /href="\/m\/payments\?month=2026-11[^"]*confirm=r1"/);
  assert.doesNotMatch(html(ready([reported], { canConfirm: false })), /confirm=r1/);
  // What is past its due date is said beside a reported payment too: the report may be about another month, or only a part.
  assert.match(html(ready([{ ...reported, debt: "700000" }])), /NT\$7,000/);
});

test("50 a page after sorting by turn: what waits for you is on page 1", () => {
  const rows = [...Array.from({ length: 55 }, (_, i) => row(`r${i}`)), row("late", { turn: "mine", status: "gap" })];
  const first = html(ready(rows));
  assert.equal(cards(first).length, 50); assert.match(cards(first)[0], /租客late/); assert.match(first, /page=2/);
  assert.equal(cards(html(ready(rows), { page: "9" })).length, 6);
});

test("nothing yet, nothing found, an empty tab, read failure, no permission", () => {
  const none = html(ready([]));
  assert.match(none, /尚無租約/); assert.match(none, /b4-btn pri[^>]*href="\/m\/leases\/new"|href="\/m\/leases\/new"[^>]*b4-btn pri/);
  assert.doesNotMatch(html(ready([]), {}, { canCreate: false }), /leases\/new/);
  assert.match(html(ready([row("1")]), { q: "zzz" }), /找不到符合的結果/);
  assert.match(html(ready([row("1")]), { tab: "mine" }), /此分頁目前沒有項目。/);
  const failed = html({ state: "unavailable" }, { q: "x", tab: "mine" });
  assert.match(failed, /role="alert"/); assert.match(failed, /q=x&amp;tab=mine/, "retry keeps the search");
  assert.doesNotMatch(html({ state: "forbidden" }), /<form|b4-btn/);
});

test("the two reads run only when a lease is unsigned, and a failed one costs only its lines", async () => {
  const session = {} as Session; let reads = 0;
  const signings = async () => { reads++; return { state: "ready" as const, rows: [signing("1")] }; }, steps = async () => ({ state: "off" as const });
  assert.deepEqual(await readLeaseTurns(session, ready([row("1")]), { signings, steps }), { signings: [], steps: [] }); assert.equal(reads, 0);
  const waits = ready([row("1", { status: "pending_signature" })]);
  const log = console.error; console.error = () => {};
  try {
    assert.equal((await readLeaseTurns(session, waits, { signings, steps: async () => { throw new Error("read"); } })).signings.length, 1);
  } finally { console.error = log; }
});

test("late money is counted by the property's own day; without the money permission nothing is read", () => {
  const options: Options = { manage: true, phone: false, money: true, invites: false, delivery: false, renew: false, leaseEnd: false, directory: false, accountant: false, reports: true, financial: false, legacyInvites: false };
  assert.match(leaseFactsSql(options), /i\.due_date<\(\$3::timestamptz AT TIME ZONE p\.timezone\)::date/, "the one rule, shared with the 3.0 list");
  assert.doesNotMatch(leaseFactsSql({ ...options, money: false }), /due_date</);
});

test("the side panel: 2027/3/14 in 4.0, unchanged in 3.0; the page keeps 3.0 behind the switch", () => {
  const panel = { state: "ready" as const, id: "l", tenant: "林家豪", place: "3A", startDate: "2026-03-15", endDate: "2027-03-14", parties: [{ contactId: "c", name: "林家豪" }], gaps: [], canFill: false } as unknown as Parameters<typeof LeasePanelDrawer>[0]["panel"];
  const draw = (v4?: boolean) => renderToStaticMarkup(<LeasePanelDrawer panel={panel} locale="zh-TW" closeHref="/m/leases" retryHref="/m/leases" v4={v4} />);
  assert.match(draw(true), /2026\/3\/15 – 2027\/3\/14/);
  assert.match(draw(), /2026-03-15～2027-03-14/);
  const source = readFileSync("src/components/v3/m/leases/page.tsx", "utf8");
  assert.match(source, /if \(v4 && data\.state !== "off"\) return <LeasesListV4/);
  assert.ok(source.indexOf("<LeasesListV4 data") < source.indexOf('<LeasesView data={{state:"mgt175"'));
});

test("MGT-175-AC1: the 3.0 list puts an unsigned lease under whoever has to act, by the same rule, and says why", () => {
  const rows = ["1", "2", "3", "4"].map(id => row(id, { turn: "waiting", status: "pending_signature" }));
  const step = (leaseId: string, kind: LeaseStepRow["kind"]): LeaseStepRow => ({ kind, leaseId, targetId: null, contactId: "c", name: "方怡君", place: "", room: null, lapsed: false, since: null, signingOpen: false });
  const list = ready(leaseRows(rows, { signings: [signing("1"), signing("2", { mine: true, missing: [] })], steps: [step("3", "sign"), step("4", "join")] }, "zh-TW"));
  const draw = (tab: string) => renderToStaticMarkup(<Mgt175List kind="leases" data={list} locale="zh-TW" params={{ tab }} />).replaceAll("<!-- -->", "");
  const shown = (tab: string) => cards(draw(tab)).map(card => /租客(\d)/.exec(card)![1]);
  assert.deepEqual(shown("mine"), ["2", "3"], "the company signs, and an expired or refused signing has to be sent again");
  assert.deepEqual(shown("waiting"), ["1", "4"]);
  assert.match(draw("mine"), /待你處理 <span class="num">2<\/span>/);
  assert.match(cards(draw("mine"))[1], /待簽署<\/span><\/div><small class="mgt175-line" data-testid="mgt175-line">方怡君已加入・尚未簽約<\/small>/);
  assert.match(cards(draw("waiting"))[1], /待方怡君加入/);
  assert.doesNotMatch(renderToStaticMarkup(<Mgt175List kind="leases" data={ready([row("9")])} locale="zh-TW" params={{}} />), /mgt175-line/);
  const page = readFileSync("src/components/v3/m/leases/page.tsx", "utf8");
  assert.match(page, /rows:leaseRows\(data\.rows,turns,session\.locale\)/, "the 3.0 page asks the same rule");
});
