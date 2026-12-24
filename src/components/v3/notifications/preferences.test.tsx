import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { notificationSwitchCopy } from "../../../i18n/lanes/brand-v3-notification-switch";
import { PreferenceCard, savePreference, TokenNotificationSignIn, type Channels } from "./preferences";

const prefs = { handoffAction: false, handoffResult: true };
const channels: Channels = { email: "example@example.invalid", phone: "0912-***-678", company: "測試公司", line: "linked", friendId: "@synthetic", orgId: "synthetic" };

for (const persona of ["tenant", "owner", "vendor"] as const) {
  test(`PLT-55 AC8/9 ${persona}: both switches display saved values`, () => {
    const html = renderToStaticMarkup(<PreferenceCard locale="zh-TW" persona={persona} prefs={prefs} channels={channels} />);
    assert.equal((html.match(/role="switch"/g) ?? []).length, 2);
    assert.match(html, /aria-checked="false"/);
    assert.match(html, /aria-checked="true"/);
    // The sentences themselves are held word for word in src/i18n/copy-guard.test.ts.
    const copy = notificationSwitchCopy("zh-TW");
    assert.match(copy.tenantDescription, /繳費提醒/);
    assert.equal(html.includes(copy.tenantDescription), persona === "tenant");
    assert.equal(html.includes(copy.actionDescription), persona !== "tenant");
    assert.ok(html.includes(copy.resultDescription));
  });
}

test("PLT-55 AC10 all missing states use the same neutral tone", () => {
  for (const [line, label] of [["unlinked", "未綁定"], ["notFriend", "未加入好友"], ["notAgreed", "未同意"]] as const) {
    const html = renderToStaticMarkup(<PreferenceCard locale="zh-TW" persona="vendor" prefs={prefs}
      channels={{ ...channels, email: null, phone: null, line }} />);
    assert.match(html, /data-tone="mute">未設定/);
    assert.ok(html.includes(`data-tone="mute">${label}`));
    assert.doesNotMatch(html, /data-tone="danger"/);
  }
});

test("PLT-55 AC11 failed PATCH rolls back the displayed pair", async () => {
  const outcome = await savePreference(prefs, "handoffAction", async patch => {
    assert.deepEqual(patch, { handoffAction: true });
    throw new Error("synthetic");
  });
  assert.deepEqual(outcome, { prefs, failed: true });
  const html = renderToStaticMarkup(<PreferenceCard locale="zh-TW" persona="tenant" prefs={outcome.prefs} failed={outcome.failed} channels={channels} />);
  assert.match(html, /沒有存成功，請再試一次。/);
  assert.match(html, /aria-checked="false"/);
});

test("PLT-55 AC12 vendor consent sheet uses the approved company-specific copy", () => {
  const html = renderToStaticMarkup(<PreferenceCard locale="zh-TW" persona="vendor" prefs={prefs}
    channels={{ ...channels, line: "notAgreed" }} consentOpen />);
  const copy = notificationSwitchCopy("zh-TW");
  // Spec-Change: PLT-55-AC12 — verify the i18n lane and the company interpolation.
  for (const value of [copy.notAgreed, copy.agree, copy.consentTitle, copy.consentBody.replace("{company}", channels.company), copy.consentConfirm, copy.cancel])
    assert.ok(html.includes(value));
  assert.match(html, /<dialog/);
});

test("PLT-55 AC13 token content has only a sign-in link and no switches", () => {
  const html = renderToStaticMarkup(<TokenNotificationSignIn locale="zh-TW" />);
  assert.match(html, /登入後才能設定通知。/);
  assert.match(html, /href="\/login\?next=%2Fvendor-account%2Fnotifications"/);
  assert.equal((html.match(/<a /g) ?? []).length, 1);
  assert.doesNotMatch(html, /role="switch"/);
});

test("PLT-55 AC10 approved EN copy renders with locale parity", () => {
  assert.deepEqual(Object.keys(notificationSwitchCopy("zh-TW")).sort(), Object.keys(notificationSwitchCopy("en")).sort());
  const html = renderToStaticMarkup(<PreferenceCard locale="en" persona="tenant" prefs={prefs} channels={{ ...channels, line: "unlinked", email: null }} />);
  assert.match(html, /When it&#x27;s my turn/);
  assert.ok(html.includes(notificationSwitchCopy("en").tenantDescription));
  assert.match(html, /Not linked/);
  assert.match(html, /Not set/);
});

test("PLT-55 AC12 failed channel consent shows one error inside the sheet", () => {
  const html = renderToStaticMarkup(<PreferenceCard locale="zh-TW" persona="vendor" prefs={prefs}
    channels={{ ...channels, line: "notAgreed" }} consentOpen failed />);
  assert.equal(html.split("沒有存成功，請再試一次。").length - 1, 1);
  assert.match(html, /<dialog[^>]*>.*沒有存成功，請再試一次。.*<\/dialog>/);
});
