// Brand 4.0, one home of an owner (hub wave6 `ow-unit*`): the same facts as 3.0's page, this month's status first. Synthetic names only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as three from "../components/v3/owner/unit";
import * as four from "../components/v4/owner-unit";
import type { OwnerUnitDetail } from "./b092-owner-unit";
import type { NextLease } from "./own39-next-lease";
Object.assign(globalThis, { React });

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const unit: OwnerUnitDetail = { property: "信義路", space: "2 樓", vacant: false, tenant: "陳怡君", phone: "+886900000003", startDate: "2026-03-15", endDate: "2027-03-14", rentMinor: "1850000", currency: "TWD",
  months: [{ month: "2026-12", status: "overdue", remainingMinor: null }, { month: "2026-11", status: "partial", remainingMinor: "350000" }, { month: "2026-10", status: "paid", remainingMinor: null },
    { month: "2026-09", status: "settled", remainingMinor: null }, { month: "2026-08", status: "none", remainingMinor: null }],
  repairs: [{ id: id(1), title: "熱水器不熱", status: "assigned" }] };
const next: NextLease = { current: false, waitingFor: { who: "tenant", name: null }, tenant: "何宇軒", startDate: "2027-04-01", endDate: "2028-03-31", rentMinor: "1900000", currency: "TWD" } as NextLease;
const empty = { ...unit, vacant: true, tenant: null, phone: null, startDate: null, endDate: null, rentMinor: null, currency: null, months: [], repairs: [] };
const draw = (over: Partial<OwnerUnitDetail> = {}, look: { locale?: "zh-TW" | "en"; calendar?: "gregorian" | "roc" } = {}) =>
  renderToStaticMarkup(<four.OwnerUnitView unit={{ ...unit, ...over }} locale={look.locale ?? "zh-TW"} calendar={look.calendar ?? "gregorian"} />);
const words = (html: string) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");

test("this month first, then the facts, repairs and payments; nothing to press but the way back", () => {
  const html = draw(), text = words(html);
  assert.match(text, /^\|我的物件\|2 樓\|信義路\|12 月逾期未繳\|租客\|陳怡君\|電話\|0900-000-003\|租期\|2026\/3\/15～2027\/3\/14\|月租\|NT\$18,500\|進行中的報修\|熱水器不熱\|已派工\|最近的繳款\|12 月\|逾期未繳\|11 月\|部分已繳，還差 NT\$3,500\|10 月\|已確認繳款\|9 月\|已用押金扣抵\|8 月\|$/);
  assert.match(html, /class="b4-st danger" data-testid="owner-unit-now"/);
  assert.equal((html.match(/<a /g) ?? []).length, 1); assert.doesNotMatch(html, /<button|<form|tel:/);
});

test("a hidden name reads 租客; no phone, no bill, no repair: no row for it", () => {
  const text = words(draw({ tenant: null, phone: null, months: [], repairs: [], endDate: null }));
  assert.equal(text, "|我的物件|2 樓|信義路|租客|租客|租期|2026/3/15～|月租|NT$18,500|");
  assert.doesNotMatch(draw({ months: [{ month: "2026-12", status: "none", remainingMinor: null }] }), /owner-unit-now/, "a month without a status says nothing on top");
  assert.match(words(draw({}, { calendar: "roc" })), /租期\|[^|]*115/, "a company that counts in ROC years keeps them");
});

test("the line on top never passes over a month that is still open", () => {
  const at = (...months: [string, OwnerUnitDetail["months"][number]["status"]][]) => words(draw({ repairs: [], months: months.map(([month, status]) => ({ month, status, remainingMinor: status === "partial" ? "350000" : null })) })).split("|租客|")[0].split("信義路").at(-1);
  assert.equal(at(["2026-12", "paid"], ["2026-11", "overdue"]), "|11 月逾期未繳");
  assert.equal(at(["2026-12", "none"], ["2026-11", "overdue"]), "|11 月逾期未繳", "December isn't due yet");
  assert.equal(at(["2026-12", "paid"], ["2026-11", "partial"], ["2026-10", "overdue"]), "|10 月逾期未繳", "late comes before partly paid");
  assert.equal(at(["2026-12", "none"], ["2026-11", "partial"]), "|11 月部分已繳，還差 NT$3,500");
  assert.equal(at(["2026-12", "paid"], ["2026-11", "settled"]), "|12 月已確認繳款");
  assert.equal(at(["2026-12", "none"], ["2026-11", "paid"]), "|11 月已確認繳款", "December has no state yet");
  assert.equal(at(["2026-12", "none"]), "");
});

test("OWN-39-AC2: the next lease, on an empty home, beside a running lease and while the home's own lease is being signed", () => {
  const files = [{ href: "/file/1", name: "a.pdf" }, { href: "/file/2", name: "b.pdf" }] as NextLease["files"];
  const alone = draw({ ...empty, next: { ...next, files } });
  assert.equal(words(alone), "|我的物件|2 樓|信義路|你已簽署，等待租客簽署|下一份租約|租客|何宇軒|租期|2027/4/1～2028/3/31|月租|NT$19,000|下載已簽署的租約| |a.pdf|下載已簽署的租約| |b.pdf|");
  assert.doesNotMatch(alone, /電話|最近的繳款/);
  const beside = words(draw({ next }));
  assert.ok(beside.indexOf("陳怡君") < beside.indexOf("下一份租約") && beside.indexOf("下一份租約") < beside.indexOf("等待租客簽署"));
  assert.equal(beside.match(/電話/g)?.length, 1, "the phone of the tenant who lives there, not of the next one");
  const signed = { ...next, waitingFor: null } as NextLease;
  assert.match(words(draw({ next: signed })), /下一份租約\|已簽約，2027\/4\/1 起租\|租客\|何宇軒/);
  assert.match(words(draw({ next: signed }, { calendar: "roc" })), /已簽約，[^|]*116[^|]*起租/, "ROC years keep their own form");
  assert.match(draw({ next: signed }), /<p data-testid="owner-unit-next-state">/, "beside a running lease it is no second heading");
  assert.match(words(draw({ next: { ...next, waitingFor: { who: "tenant", name: "瑪麗亞・桑托斯" } } as NextLease })), /等待瑪麗亞・桑托斯簽署/, "a name keeps its dot");
  const own = words(draw({ months: [], next: { ...next, current: true } }));
  assert.match(own, /信義路\|你已簽署，等待租客簽署\|租客\|陳怡君/); assert.doesNotMatch(own, /下一份租約/);
});

test("the same facts as 3.0's page, whatever the home is", () => {
  for (const over of [{}, { tenant: null, phone: null }, { ...empty, next }, { next }, { next: { ...next, current: true } }, { months: [], repairs: [] }] as Partial<OwnerUnitDetail>[]) {
    const old = renderToStaticMarkup(<three.OwnerUnitView unit={{ ...unit, ...over }} locale="zh-TW" calendar="gregorian" />), now = draw(over);
    const facts = (html: string) => [...html.matchAll(/<dt>([^<]+)<\/dt><dd[^>]*>([^<]*)/g)].map(m => [m[1], m[2].replace(/(\d+)年(\d+)月(\d+)日/g, "$1/$2/$3").replace(/^\+886(\d{3})(\d{3})(\d{3})$/, "0$1-$2-$3")]);
    assert.deepEqual(facts(now), facts(old));
    for (const part of ["owner-unit-payments", "owner-unit-repairs", "owner-unit-next-state"]) assert.equal(now.includes(part), old.includes(part), part);
  }
});

test("租約與合約 is a row with its state; a failed read offers the same page again; no permission names no home", () => {
  assert.equal(words(renderToStaticMarkup(<four.OwnerContractsRow href="/o/units/x/contracts" title="租約與合約" status="已完成簽署・線上" />)), "|租約與合約|已完成簽署，線上|");
  assert.doesNotMatch(renderToStaticMarkup(<four.OwnerContractsRow href="/x" title="租約與合約" status="" />), /b4-m/);
  assert.match(renderToStaticMarkup(<four.OwnerUnitError locale="zh-TW" retryHref="/o/units/u?room=r" />), /role="alert".*href="\/o\/units\/u\?room=r">再試一次/);
  assert.match(words(renderToStaticMarkup(<four.OwnerUnitNoPerm locale="zh-TW" />)), /你目前的角色無法查看此頁.*回到首頁/);
});

const requireHere = createRequire(import.meta.url);
function compile(path: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText, exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => name in mocks ? mocks[name] : name.startsWith("react") ? requireHere(name) : assert.fail(`Unmocked dependency: ${name}`), exports);
  return exports;
}

test("the page asks for the company's look only once it may answer, and draws the same answer in either", async () => {
  for (const v4 of [true, false]) for (const state of ["ready", "forbidden", "unavailable", "off"]) {
    const calls: string[] = [];
    const page = compile("src/app/o/units/[unitId]/page.tsx", {
      "next/navigation": { notFound: () => { throw new Error("NOT_FOUND"); }, redirect: () => assert.fail("no redirect") },
      "@/components/v3/paper-contract/owner-entry": { OwnerPaperEntry: () => <i>contracts</i> }, "@/components/v3/owner/unit": three, "@/components/v4/owner-unit": four,
      "@/components/v3/notifications/owner-landing": {}, "@/server/auth": {}, "@/server/b017-custom-role-governance": {}, "@/server/own39-next-lease-files": {},
      "@/components/v3/owner/units": { ownerUnitHref: () => "/o/units/again" }, "@/server/brand-v3": {}, "@/server/brand-v4": { pageBrandV4: async () => { calls.push("look"); return v4; } },
      "@/server/b092-owner-unit": { ownerUnit: async () => { calls.push("read"); return state === "ready" ? { state, unit } : { state }; } },
      "@/server/page-flag-gate": { withPageFlagGate: (_gate: unknown, handler: unknown) => handler },
    }).default as (p: unknown, s: unknown) => Promise<React.ReactElement>;
    const run = page({ params: Promise.resolve({ unitId: "u" }), searchParams: Promise.resolve({}) }, { orgId: "o", locale: "zh-TW", calendar: "gregorian" });
    if (state === "off") { await assert.rejects(run, /NOT_FOUND/); assert.deepEqual(calls, ["read"]); continue; }
    const html = renderToStaticMarkup(await run);
    assert.deepEqual(calls, ["read", "look"]); assert.equal(html.includes('class="b4"'), v4, state);
    assert.match(html, { ready: /data-testid="owner-unit".*contracts/, forbidden: /owner-unit-noperm/, unavailable: /owner-unit-error.*\/o\/units\/again/ }[state]!);
    if (state !== "ready") assert.doesNotMatch(html, /陳怡君|信義路/);
  }
});
