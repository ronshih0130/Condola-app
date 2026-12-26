// Brand 4.0, an owner's 帳務設定 (hub wave6 b-*): the words, fields and rights of 3.0's two cards, and one solid button.
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { OwnerBillingV4, solidPart } from "../components/v4/owner-billing";
import { OwnerFeeCard } from "../components/v3/m/owner-fee/card";
import { OwnerCustodianCard } from "../components/v3/m/custodian/owner-custodian";
import type { OwnerCustodianView } from "./b135b-custodian";
import type { OwnerFeeView } from "./owner-fee";

(globalThis as { React?: typeof React }).React = React;
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
const draw = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>);
const fee: OwnerFeeView = { name: "陳美玲", canEdit: true, currency: "TWD", setting: null, startsLater: null, months: null };
const held: OwnerCustodianView = { status: "ok", name: "陳美玲", canEdit: true, custodian: null, effectiveAt: null };
const ten = { kind: "percent" as const, percent: "10", amount: "", label: "" };
const show = (f: Partial<OwnerFeeView> | "failed" = {}, c: Partial<OwnerCustodianView> | "failed" | null = {}, report?: string, locale: "zh-TW" | "en" = "zh-TW") =>
  draw(<OwnerBillingV4 locale={locale} ownerId="o" fee={f === "failed" ? f : { ...fee, ...f }} custody={c === null || c === "failed" ? c : { ...held, ...c }} report={report} />);
const solid = (page: string) => [...page.matchAll(/<button [^>]*class="b4-btn pri"[^>]*>([^<]*)/g)].length;
/** Every sentence and every field, whatever they are wrapped in. */
const words = (page: string) => page.replace(/<link[^>]*>/g, "").replace(/<[^>]+>/g, "|").split("|").map(s => s.trim()).filter(Boolean);
const fields = (page: string) => [...page.matchAll(/<(?:input|select|option|button)\b[^>]*>/g)].map(([tag]) => [/^<\w+/.exec(tag)![0], /type="\w+"/.exec(tag)?.[0], /value="[^"]*"/.exec(tag)?.[0], / (checked|selected|disabled)=/g.exec(tag)?.[1], /name="(percent|amount|month)"/.exec(tag)?.[1]].join(" "));

test("the same sentences and fields as 3.0's two cards, in both languages", () => {
  const months = ["2026-08", "2026-12", "2027-01"], fees: Partial<OwnerFeeView>[] = [{}, { setting: ten }, { setting: { kind: "fixed", percent: "", amount: "3,000", label: "" } }, { setting: { kind: "none", percent: "", amount: "", label: "" } },
    { setting: { kind: null, percent: "", amount: "", label: "舊規則" } }, { setting: ten, months }, { setting: ten, months, startsLater: "2026-12" }, { setting: ten, months, startsLater: "2027-01", lastMonth: { "2026-08": "2026-10" } },
    { canEdit: false }, { canEdit: false, setting: ten, startsLater: "2027-01" }, { canEdit: false, setting: { kind: "fixed", percent: "", amount: "3,000", label: "" } }];
  const holders: Partial<OwnerCustodianView>[] = [{}, { custodian: "company" }, { custodian: "owner" }, { canEdit: false }, { canEdit: false, custodian: "company" }];
  for (const locale of ["zh-TW", "en"] as const) for (const f of fees) for (const c of holders) for (const report of [undefined, "2026-08"]) {
    const old = draw(<><OwnerFeeCard locale={locale} ownerId="o" view={{ ...fee, ...f }} report={report} save={async () => ({ ok: true })} /><OwnerCustodianCard locale={locale} ownerId="o" view={{ ...held, ...c }} /></>);
    const now = show(f, c, report, locale), body = now.slice(now.indexOf("</header>"));
    assert.deepEqual(words(body), words(old), JSON.stringify([locale, f, c, report])); assert.deepEqual(fields(body), fields(old));
  }
});

test("the owner's name, the way back, and one solid button", () => {
  const first = show(); assert.match(first, /<h1 class="b4-h1">帳務設定<\/h1><p class="b4-m">陳美玲<\/p>/); assert.match(first, /class="b4-back"[^>]*href="\/m\/owners\/o"|href="\/m\/owners\/o"[^>]*class="b4-back"/);
  assert.equal(solid(first), 1); assert.ok(first.indexOf("b4-btn pri") < first.indexOf("owner-custodian"), "管理費 first");
  assert.equal(solid(show({ setting: ten }, { custodian: "company" })), 0, "nothing changed, nothing solid");
  assert.equal(solid(show({ setting: ten })), 0, "押金由誰保管 can't be saved before something is chosen");
  const off = show({}, null); assert.equal(solid(off), 0); assert.doesNotMatch(off, /押金由誰保管/);
  assert.equal(solid(show({ canEdit: false }, { canEdit: false })), 0);
  const is = (stored: boolean, dirty: boolean) => ({ stored, dirty });
  for (const [want, f, c, both] of [["fee", is(false, false), is(false, true), true], ["custody", is(true, false), is(false, true), true], [null, is(true, false), is(false, false), true], ["fee", is(true, true), is(false, false), true],
    ["custody", is(true, true), is(false, true), true], ["custody", is(true, false), is(true, true), true], ["fee", is(true, true), is(true, true), true], [null, is(false, false), null, false], ["fee", is(false, true), null, false],
    ["custody", null, is(false, true), true], ["custody", null, is(true, true), true], ["fee", is(false, false), null, true]] as const) assert.equal(solidPart(f, c, both), want, JSON.stringify([f, c, both]));
});

test("a part that can't be read says so and leaves the other one; without both the page says it once", () => {
  const noFee = show("failed"); assert.match(noFee, /billing-failed-fee"[^>]*><h2[^>]*>管理費<\/h2><p role="alert">目前無法載入，請再試一次。<\/p><a class="b4-btn" href="\/m\/owners\/o\/billing">再試一次/); assert.match(noFee, /owner-custodian/); assert.match(noFee, /陳美玲/);
  const noHolder = show({}, "failed", "2026-12"); assert.match(noHolder, /billing-failed-custody/); assert.match(noHolder, /data-testid="owner-fee"/); assert.match(noHolder, /href="\/m\/owners\/o\/billing\?report=2026-12"/);
  for (const c of ["failed", null] as const) { const none = show("failed", c); assert.equal(none.match(/目前無法載入，請再試一次。/g)?.length, 1); assert.doesNotMatch(none, /<h2|尚未設定/); assert.match(none, /屋主<\/a>/); }
});
