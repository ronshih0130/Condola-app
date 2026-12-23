import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { VendorCaseView, type VendorCaseViewProps } from "./vendor-case";
import type { VendorVisit } from "../../../server/b095-vendor-visit";

const dispatch = { address: "Test site 2F B", contactWindow: "Weekdays 9–17", status: "已指派" };
const visit: VendorVisit = { choice: "home", slots: ["weekday_day"], state: "agreed",
  start: "2026-12-21T16:30:00Z", timezone: "Asia/Taipei", phoneAgreed: true, blocker: null };
function card(overrides: Partial<VendorCaseViewProps> = {}) {
  const props = { locale: "zh-TW", token: "synthetic", heading: "Site", company: "Test",
    stage: "accept", presetDate: null, scheduledOn: "2026-12-30", ownerWaitVersion: null,
    estimates: false, dispatch, ...overrides } as const;
  return renderToStaticMarkup(createElement(VendorCaseView, props));
}

test("VEN-01 / VEN-15-AC1: the admitted case keeps the job rows before acceptance", () => {
  const html = card({ sharedDescription: "Test work" });
  assert.ok(html.includes("<dt>地址</dt><dd>Test site 2F B</dd>"), "V-TOKEN missing case address");
  assert.match(html, /<dt>狀態<.*待接單.*<dt>地址<.*<dt>約定到場<\/dt><dd>—<\/dd>.*<dt>聯絡時段<\/dt><dd>Weekdays 9–17<\/dd>.*工作說明.*Test work.*接受工單/);
  assert.equal(html.split(dispatch.address).length, 2);
  assert.match(card({ stage: "open" }), /<dt>狀態<\/dt><dd>已指派<\/dd>/);
  assert.match(card({ stage: "owner_wait", locale: "en" }), /Address.*Test site 2F B.*Agreed arrival.*Contact hours/);
});

test("VEN-27-AC9: only the current agreement supplies a property-local arrival", () => {
  const agreed = card({ stage: "open", visit });
  assert.ok(agreed.includes("<dt>約定到場</dt><dd>2026-12-22 00:30</dd>"), "V-TOKEN missing agreed arrival");
  assert.match(agreed, /時間已確認/);
  assert.equal(agreed.split("<dt>約定到場</dt>").length, 2);
  for (const pending of [
    { visit: null }, { visitUnavailable: true }, { visit: { ...visit, state: "question" as const } },
    { visit: { ...visit, state: "waiting" as const, start: null, priorStart: visit.start } },
    { visit: { ...visit, blocker: "no_version" as const } }, { reopened: { date: "12/21", reason: "Test" } },
  ]) {
    assert.match(card({ stage: "open", visit, ...pending }), /<dt>約定到場<\/dt><dd>—<\/dd>/);
  }
});

test("VEN-15-AC5: no dispatch rows on inactive or unavailable cases", () => {
  for (const stage of ["unavailable", "closed", "declined"] as const) {
    assert.doesNotMatch(card({ stage, visit }), /Test site|Weekdays|00:30|約定到場/);
  }
});

test("J5.3 review LOW: an agreed arrival stays shown in owner_wait and while an estimate is filled or returned", () => {
  for (const overrides of [{ stage: "owner_wait" as const }, { stage: "open" as const, estimate: { kind: "fill" } },
    { stage: "open" as const, estimate: { kind: "returned" } }, { stage: "open" as const, relay: "dispatch" }]) {
    const html = card({ visit, ...overrides } as Partial<VendorCaseViewProps>);
    assert.ok(html.includes("<dt>約定到場</dt><dd>2026-12-22 00:30</dd>"), "arrival hidden: " + JSON.stringify(overrides));
  }
  assert.match(card({ stage: "owner_wait", visit, visitUnavailable: true }), /<dt>約定到場<\/dt><dd>—<\/dd>/);
  assert.match(card({ stage: "owner_wait", visit: { ...visit, blocker: "no_version" as const } }), /<dt>約定到場<\/dt><dd>—<\/dd>/);
});

test("VEN-27-AC3: the tenant's request for another time shows although the estimate is not filled in yet", () => {
  const asked = { ...visit, slots: ["weekday_evening" as const], state: "waiting" as const, start: null, priorStart: visit.start, phoneAgreed: false };
  const html = card({ stage: "open", visit: asked, estimates: true, estimate: { kind: "fill" } } as Partial<VendorCaseViewProps>);
  assert.ok(html.includes("租客希望更換時間，方便的時段為 平日晚上，請重新挑選。"));
  assert.match(html, /<s>[^<]+<\/s>.*href="\/v\/synthetic\/time" data-testid="b095-case-visit"/);
  assert.match(html, /data-testid="vendor-case-fill"/, "the estimate is still asked for");
  assert.equal((html.match(/v-token-primary/g) ?? []).length, 1, "one main button: the new time");
  // Without a request the page is as before: the estimate is the main button and there is no visit.
  for (const state of ["none", "question", "agreed"] as const) {
    const before = card({ stage: "open", visit: { ...visit, state, start: state === "none" ? null : visit.start }, estimates: true, estimate: { kind: "fill" } } as Partial<VendorCaseViewProps>);
    assert.doesNotMatch(before, /b095-case-visit|租客希望更換時間/, state);
    assert.match(before, /class="v-token-primary v-case-block" href="\/v\/synthetic\/estimate\?compose=1"/, state);
  }
});
