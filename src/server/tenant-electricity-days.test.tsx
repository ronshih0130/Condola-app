import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TenantBillDetails } from "../components/v3/tenant/home";
import { BillFacts } from "../components/v4/tenant-bill";
import type { TenantBillDetail } from "./b090-tenant-bill-detail";
import { namedByDays, withElectricityDays, type BilledElectricity } from "./tenant-electricity-days";
import type { Session } from "./types";

(globalThis as { React?: typeof React }).React = React;
const text = (node: React.ReactElement) => renderToStaticMarkup(node).replaceAll("<!-- -->", "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const JAN = "2027-01", OWN = "電費（平均分攤，12/20 至 12/31，共 12 天）";
const both: BilledElectricity = { month: JAN, amountMinor: 320_000, start: "2026-11-01", end: "2026-12-31" };
const december: BilledElectricity = { month: JAN, amountMinor: 90_000, start: "2026-12-01", end: "2026-12-31" };
const rent = { month: JAN, key: "rent" as const, amountMinor: 1_800_000 }, electricity = (amountMinor: number) => ({ month: JAN, key: "utility" as const, amountMinor });
const shown = (rows: TenantBillDetail["rows"]) => rows.map(row => [row.key, row.amountMinor, row.text]);

test("MGT-198-AC4c: electricity of two months names its days, one calendar month reads as before, and nothing is added", () => {
  assert.deepEqual(shown(namedByDays([rent, electricity(320_000)], [both], "zh-TW")), [["rent", 1_800_000, undefined], ["utility", 320_000, "2026/11/1 至 12/31 電費"]]);
  assert.deepEqual(shown(namedByDays([electricity(90_000)], [december], "zh-TW")), [["utility", 90_000, undefined]]);
  assert.deepEqual(shown(namedByDays([electricity(410_000)], [both, december], "zh-TW")), [["utility", 90_000, undefined], ["utility", 320_000, "2026/11/1 至 12/31 電費"]]);
  assert.deepEqual(shown(namedByDays([electricity(320_000)], [{ ...both, start: "2026-12-01", end: "2027-01-31" }], "zh-TW")), [["utility", 320_000, "2026/12/1 至 2027/1/31 電費"]]);
  assert.deepEqual(shown(namedByDays([{ ...electricity(60_000), text: OWN }], [both], "zh-TW")), [["utility", 60_000, OWN]], "the tenant's own days stay");
  assert.deepEqual(shown(namedByDays([{ ...electricity(320_000), month: "2027-02" }], [both], "zh-TW")), [["utility", 320_000, undefined]], "another month's bill");
  assert.deepEqual(shown(namedByDays([electricity(300_000)], [both], "zh-TW")), [["utility", 300_000, undefined]], "changed in between: the bill stands as it is");
});

test("MGT-198-AC4c: the days stand on the tenant's bill in both designs and languages, and a failed read leaves the bill", async () => {
  const detail: TenantBillDetail = { month: JAN, dueOn: "2027-01-05", overdueDays: 0, balanceMinor: 2_120_000, pendingMinor: 0, totalMinor: 2_120_000, rows: [rent, electricity(320_000)] };
  const as = (locale: "zh-TW" | "en") => ({ locale }) as Session;
  for (const [locale, line] of [["zh-TW", "2026/11/1 至 12/31 電費 NT$3,200"], ["en", "Nov 1 to Dec 31, 2026 electricity NT$3,200"]] as const) {
    const named = await withElectricityDays(detail, as(locale), "l", async () => [both]);
    assert.ok(named);
    for (const page of [text(<TenantBillDetails detail={named} currency="TWD" locale={locale} />), text(<BillFacts detail={named} currency="TWD" locale={locale} />)]) assert.ok(page.includes(line), page);
  }
  const error = console.error; console.error = () => {};
  try { assert.equal(await withElectricityDays(detail, as("zh-TW"), "l", async () => { throw new Error("read"); }), detail); } finally { console.error = error; }
  const asked: string[] = [], none = async (_: Session, id: string) => { asked.push(id); return []; };
  await withElectricityDays({ ...detail, rows: [rent] }, as("zh-TW"), "l", none);
  await withElectricityDays({ ...detail, rows: [rent, { ...electricity(1), text: OWN }] }, as("zh-TW"), "l", none);
  assert.deepEqual(asked, [], "nothing is read for a bill without such a line");
});
