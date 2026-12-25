import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TaipowerChange, TaipowerChoice } from "../components/v3/m/utilities/taipower-form";
import { TaipowerPanel } from "../components/v3/m/utilities/taipower-panel";
import { taipowerCopy } from "../i18n/lanes/brand-v3-taipower";
import { taipowerRecord, type TaipowerEffect } from "./taipower-bill";

const c = taipowerCopy("zh-TW");
const money = (minor: number) => `${minor < 0 ? "−" : ""}NT$${(Math.abs(minor) / 100).toLocaleString("en-US")}`;
const effect = (over: Partial<TaipowerEffect> = {}): TaipowerEffect => ({ payer: "company", billMinor: 600000, tenantsMinor: 450000, currency: "TWD", billMonth: "2026-12",
  countsIn: "2026-12", recorded: null, earlierExpense: null, ...over });
const panel = (over: Partial<TaipowerEffect> = {}, canPost = true) => renderToStaticMarkup(<TaipowerPanel locale="zh-TW" effect={effect(over)} money={money} canPost={canPost}
  unitId="u" runId="r" record={async () => {}} />);
const text = (html: string) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");

test("MGT-198-AC1: neither answer is selected in advance, each says what it does, and a refusal stands beside the question", () => {
  const html = renderToStaticMarkup(<TaipowerChoice copy={c} />);
  assert.equal(html.match(/type="radio"/g)?.length, 2);
  assert.doesNotMatch(html, /checked/);
  assert.match(text(html), /公司\|報表加上租客繳的電費，扣除整張台電帳單。\|屋主\|報表只加上租客繳的電費，不扣台電帳單。/);
  assert.doesNotMatch(html, /請選擇台電帳單由誰繳/);
  const refused = renderToStaticMarkup(<TaipowerChoice copy={c} refused />);
  assert.match(refused, /<fieldset[^>]*aria-describedby="taipower-missing"/);
  assert.match(refused, /<p id="taipower-missing" role="alert"[^>]*>請選擇台電帳單由誰繳。<\/p><\/fieldset>/);
});

test("MGT-198-AC2: the change dialog starts from today's answer and says what it doesn't touch", () => {
  const html = renderToStaticMarkup(<TaipowerChange copy={c} propertyId="p" value="owner" action={async () => {}} />);
  const chosen = html.match(/<input[^>]*type="radio"[^>]*>/g)?.filter(input => input.includes("checked"));
  assert.equal(chosen?.length, 1);
  assert.match(chosen![0], /value="owner"/);
  assert.match(html, /只影響之後登記的電費，已登記的不變。/);
});

test("MGT-198-AC3: the company pays: what tenants owe, the whole bill, and what is left for the owner", () => {
  const html = text(panel());
  assert.match(html, /屋主報表會怎麼變\|租客應繳的電費\|NT\$4,500\|扣除台電帳單\|−NT\$6,000\|全部收到後，屋主負擔\|NT\$1,500\|/);
  assert.match(html, /台電帳單扣在 12 月的報表。租客的電費由公司收到後，加在繳款的那個月。\|最多扣到/);
  assert.match(text(panel({ tenantsMinor: 700000 })), /全部收到後，屋主多收\|NT\$1,000\|/);
});

test("MGT-198-AC3: the owner pays: nothing is deducted and no month is named", () => {
  const html = text(panel({ payer: "owner", countsIn: null }));
  assert.match(html, /租客應繳的電費\|NT\$4,500\|台電帳單\|不扣，由屋主繳\|租客的電費由公司收到後，加在繳款的那個月。\|$/);
  assert.doesNotMatch(html, /扣除台電帳單|屋主負擔|記入台電帳單/);
});

test("MGT-198-AC4: when the month's report is out, the panel names the month that takes the bill", () => {
  assert.match(text(panel({ countsIn: "2027-01" })), /12 月的報表已產生，台電帳單會扣在 1 月的報表。/);
  assert.doesNotMatch(text(panel({ countsIn: null })), /的報表。租客|會扣在/);
});

test("MGT-198-AC4b: without a bill nothing is deducted; staff who may register can enter it; an entered one is shown", () => {
  const html = panel({ billMinor: null, countsIn: null });
  assert.match(text(html), /扣除台電帳單\|尚未記入\|尚未記入台電帳單，這次不會從屋主報表扣除。收到帳單後，請記入。\|記入台電帳單\|/);
  assert.match(html, /name="amount"[\s\S]*name="from"[\s\S]*name="to"/);
  assert.doesNotMatch(panel({ billMinor: null, countsIn: null }, false), /<form/);
  const done = panel({ billMinor: null, countsIn: null, recorded: { amountMinor: 900000, from: "2026-11-01", to: "2026-12-31", countsIn: "2027-01" } });
  assert.match(text(done), /台電帳單 NT\$9,000（2026-11-01 至 2026-12-31）\|12 月的報表已產生，台電帳單會扣在 1 月的報表。/);
  assert.doesNotMatch(done, /<form|這次不會從屋主報表扣除/);
});

test("MGT-198-AC7: an expense entered first is named, with a link to it", () => {
  const html = panel({ earlierExpense: { id: "e1", description: "台電 12 月", amountMinor: 600000, month: "2026-12" } });
  assert.match(text(html), /這個物件 12 月已有一筆支出「台電 12 月」NT\$6,000，可能是同一張台電帳單。請先到支出確認，避免重複扣款。/);
  assert.match(html, /href="\/m\/expenses\/e1"/);
});

test("MGT-198-AC2: a registration without a stored answer is an earlier one", () => {
  for (const inputs of [null, {}, { taipower: null }, { taipower: { payer: "tenant", billMinor: 1 } }]) assert.equal(taipowerRecord(inputs), null);
  assert.deepEqual(taipowerRecord({ taipower: { payer: "company", billMinor: 5 } }), { payer: "company", billMinor: 5 });
  assert.deepEqual(taipowerRecord({ taipower: { payer: "owner", billMinor: null } }), { payer: "owner", billMinor: null });
});
