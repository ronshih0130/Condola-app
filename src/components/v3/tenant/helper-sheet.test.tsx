import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { helperSheetCopy } from "@/i18n/lanes/line-helper";
import { handoffReturnPath } from "@/server/line/handoff-return";
import { helperLinks, helperSheetPath } from "@/server/line/helper/links";
import { helperSheetLiffId, inLine, sheetDonePage } from "@/server/line/helper/sheet-done";
import { HelperSheet, type HelperSheetProps } from "./helper-sheet";

const messages = { required: "r", failed: "f", changed: "c", retry: "t", size: "s", type: "y", heic: "h", storage: "g", limit: "l", uploading: "u" };
const base: HelperSheetProps = { locale: "zh-TW", group: "G", card: "D", text: "冷氣不冷，昨天", slots: ["weekend"], company: "安居物業", requestId: "R", back: null, messages,
  action: async () => ({ error: "errors.generic" }) };
const env = { CONDOLA_ENV: "staging", HELPER_GROUP_TEST_UNTIL: "2026-12-29T00:00:00Z", HELPER_SHEET_LIFF_ID: "1234567890-sheet" }, now = new Date("2026-12-23T00:00:00Z");

test("PLT-78-AC4 the sheet: the card's words and times filled in, one button, and no choice that somebody may enter", () => {
  const html = renderToStaticMarkup(<HelperSheet {...base} />), copy = helperSheetCopy["zh-TW"];
  for (const text of [copy.title, copy.what, copy.arranged, copy.example, copy.times, ...Object.values(copy.slots), "如到訪時無人在家，請聯絡安居物業安排。", copy.photos, copy.send]) assert.ok(html.includes(text), text);
  assert.match(html, />冷氣不冷，昨天<\/textarea>/); assert.match(html, /name="card" value="D"/); assert.match(html, /name="group" value="G"/); assert.match(html, /name="requestId" value="R"/);
  assert.equal(html.match(/checked=""/g)?.length, 1); assert.equal(html.match(/type="submit"/g)?.length, 1);
  assert.match(html, /type="submit" disabled=""/, "not before the page can send for itself");
  assert.doesNotMatch(html, new RegExp(["授權", "\u623f\u6771", 'name="visit"', "lease"].join("|"), "i"));
});
test("PLT-78-AC5 an empty sheet names no card and marks nothing as the helper's", () => {
  const html = renderToStaticMarkup(<HelperSheet {...base} card={null} text="" slots={[]} locale="en" />);
  assert.doesNotMatch(html, /name="card"|checked=""|Arranged by the helper/); assert.match(html, /Submit maintenance request/);
});
test("PLT-78-AC4 「回到群組」: only inside the chat app, only during the test, and its page names nobody", async () => {
  assert.equal(inLine("Mozilla/5.0 (iPhone) Safari Line/15.2.0"), true); assert.equal(inLine("Mozilla/5.0 Safari/605"), false); assert.equal(inLine(null), false);
  assert.equal(helperSheetLiffId(env, now), "1234567890-sheet");
  for (const over of [{ HELPER_SHEET_LIFF_ID: undefined }, { HELPER_SHEET_LIFF_ID: '1"><script>' }, { CONDOLA_ENV: "production" }, { HELPER_GROUP_TEST_UNTIL: "2026-12-22T00:00:00Z" }]) {
    assert.equal(helperSheetLiffId({ ...env, ...over }, now), null); assert.equal(sheetDonePage({ ...env, ...over }, now).status, 404);
  }
  const page = sheetDonePage(env, now), html = await page.text();
  assert.equal(page.status, 200); assert.match(html, /報修已送出/); assert.match(html, /data-liff="1234567890-sheet"/); assert.match(page.headers.get("cache-control")!, /no-store/);
  assert.match(readFileSync("public/helper-sheet-done.js", "utf8"), /isInClient\(\)\) liff\.closeWindow\(\)/);
});
test("PLT-78-AC4 the link names one group and one card, for tenants only; the sheet's own LIFF app opens it once that has an id", () => {
  const one = "11111111-1111-4111-8111-111111111111", two = "22222222-2222-4222-8222-222222222222", found = { orgId: one, setupId: two };
  for (const path of [helperSheetPath(two), helperSheetPath(two, one)]) {
    assert.equal(handoffReturnPath("tenant", path), path); for (const persona of ["owner", "vendor"] as const) assert.equal(handoffReturnPath(persona, path), null);
  }
  for (const bad of ["/t/repair/new", "/t/repair/new?card=" + one, "/t/repair/new?group=1", `/t/repair/new?group=${two}&card=`, `/t/repair/new?group=${two}&card=1`, `/t/repair/new?group=${two}&card=${one}&x=1`,
    `/t/repair/new?group=${two}&group=${one}`, `/t/repair/new?group=${two}&lease=${one}`, `/t/repair/new/?group=${two}`, `/t/repair/newer?group=${two}`, `/t/repair/new?group=${two}0`, `/t/repair/new?group=%20${two}`])
    assert.equal(handoffReturnPath("tenant", bad), null, bad);
  const entry = { mode: "unified" as const, liffId: "1234567890-main" }, form = (...rest: [string | null, string | null]) => new URL(helperLinks(entry, found, ...rest).form!);
  assert.equal(form(one, null).pathname, "/1234567890-main"); assert.equal(form(one, "1234567890-sheet").pathname, "/1234567890-sheet");
  assert.equal(form(one, null).searchParams.get("next"), `/t/repair/new?group=${two}&card=${one}`); assert.equal(form(null, null).searchParams.get("next"), `/t/repair/new?group=${two}`);
  const all = helperLinks(entry, found, one, "1234567890-sheet"); for (const url of [all.explain, all.repairs]) assert.equal(new URL(url!).pathname, "/1234567890-main", "only the form is a sheet");
  assert.equal(new URL(helperLinks({ mode: "legacy", liffId: "1234567890-main" }, found, one, "1234567890-sheet").form!).pathname, "/1234567890-main");
});
