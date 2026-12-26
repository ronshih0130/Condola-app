import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ElectricityFields } from "../components/v3/m/utilities/electricity-fields";
import { againCopy } from "../i18n/lanes/brand-v3-electricity-again";
import { ERRORS } from "../i18n/errors";

const copy = againCopy("zh-TW"), S = "s1";
type Props = React.ComponentProps<typeof ElectricityFields>;
const labels = { bill: "台電帳單金額", total: "總表度數", rooms: "2　各房度數", evenHelp: "平均", prev: "上期度數", curr: "本期度數" };
const last = { kwh: 1660, sums: false, source: "上次登記", filled: null, differs: "不同" };
const render = (over: Partial<Props> = {}) => renderToStaticMarkup(<ElectricityFields locale="zh-TW" copy={copy} labels={labels} kind="whole" spaces={[{ id: S, name: "1F", label: "1F", kwh: "120", last, rate: { href: "/m/units/whole/s1", unset: false, last: null, missing: false } }]} registered="2026 年 12 月已登記：租客應繳 NT$600，台電帳單 NT$1,000。"
  sums={null} one={false} again={null} refused={false} values={{ bill: "1000", total: "", [`prev:${S}`]: "1000", [`curr:${S}`]: "1120" }} typed={{}} head={<i>head</i>} {...over} />);
const text = (html: string) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
const value = (html: string, name: string) => html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`))?.[0].match(/ value="([^"]*)"/)?.[1];
const values = (html: string) => ["billTotal", "prevKwh", "currKwh", "kwh", "meters"].map(name => value(html, name));

test("MGT-220-AC1: what is registered and the question stand above the fields, with nothing selected; a refusal stands beside it and what was typed stays", () => {
  const html = render();
  assert.match(text(html), /^\|2026 年 12 月已登記：租客應繳 NT\$600，台電帳單 NT\$1,000。\|這次要做什麼？\|更正原本的登記\|加上另一個電表\|確認後，新的數字會取代原本的登記，不會相加。\|head\|/);
  assert.doesNotMatch(html, /checked|請選擇這次/);
  assert.equal(html.match(/<input[^>]*type="radio"[^>]*required/g)?.length, 2);
  const refused = render({ refused: true, typed: { bill: "600", [`curr:${S}`]: "1130" } });
  assert.match(refused, /role="alert"[^>]*>請選擇這次要更正，還是加上另一個電表。<\/p>/);
  assert.deepEqual(values(refused), ["600", "1000", "1130", "120", "1"]);
  assert.doesNotMatch(render({ registered: null }), /radio|這次要做什麼/, "nothing is asked for a month that isn't registered");
});

test("MGT-220-AC3/AC4: a correction starts from the whole registration, the other meter's sums start empty, with the one sentence that fits", () => {
  const correct = render({ again: "correct" });
  assert.deepEqual(values(correct), ["1000", "1000", "1120", "120", "1"]);
  assert.doesNotMatch(correct, /合計/);
  const second = render({ again: "second" });
  assert.deepEqual(values(second), ["", "", "", "", "2"]);
  assert.match(text(second), /請填兩個電表的合計：上期度數、本期度數和帳單金額都要相加。/);
  assert.doesNotMatch(second, /上次登記|不同/, "the last figure belongs to one meter");
  const rooms = render({ again: "second", kind: "rooms" });
  assert.deepEqual(values(rooms), ["", "1000", "1120", "120", "2"], "the rooms keep their own readings");
  assert.match(text(rooms), /房間的度數照各自的分表填。總表度數和帳單金額請填兩個電表的合計。/);
  assert.match(text(render({ again: "second", kind: "even" })), /帳單金額請填兩張帳單的合計。/);
  assert.deepEqual(values(render({ again: "second", typed: { bill: "1600", [`prev:${S}`]: "1500", [`curr:${S}`]: "1660" } })), ["1600", "1500", "1660", "", "2"], "after 試算");
  assert.equal(value(render({ again: "correct", typed: { bill: "" } }), "billTotal"), "", "an amount that was emptied stays empty, so the page can say what that voids");
});

test("MGT-220-AC6: after two meters the form says so where the sum stands, and offers one meter", () => {
  const later = render({ registered: null, sums: "合計提醒", values: { [`prev:${S}`]: "1660" }, spaces: [{ id: S, name: "1F", label: "1F", kwh: "", last: { ...last, sums: true }, rate: { href: "/m/units/whole/s1", unset: false, last: null, missing: false } }] });
  assert.deepEqual(values(later), ["", "1660", "", "", "2"]);
  assert.match(text(later), /各房度數\|合計提醒\|現在只有一個電表\|1F\|上次登記\|/, "beside 上期度數");
  assert.match(text(render({ registered: null, sums: "合計提醒", kind: "even" })), /head\|合計提醒\|現在只有一個電表\|台電帳單金額\|/, "beside the bill");
  const one = render({ registered: null, sums: "合計提醒", one: true, values: { [`prev:${S}`]: "1660" }, spaces: [{ id: S, name: "1F", label: "1F", kwh: "", last: { ...last, sums: true }, rate: { href: "/m/units/whole/s1", unset: false, last: null, missing: false } }] });
  assert.deepEqual(values(one), ["", "", "", "", "1"]);
  assert.doesNotMatch(one, /合計提醒|現在只有一個電表|不同/);
  assert.match(render({ again: "correct", sums: "合計提醒" }), /合計提醒/, "a correction of the month itself");
  assert.doesNotMatch(render({ again: "second", sums: "合計提醒" }), /合計提醒/);
});

test("MGT-220: a registration that changed after 試算 has a sentence of its own", () => {
  assert.equal(ERRORS["errors.utilityStale"], "i_pay_plan_changed");
});
