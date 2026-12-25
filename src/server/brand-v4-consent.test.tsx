import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConsentGateForm } from "../components/consent-check";
import { PartnerConsentScreen } from "../components/partner-consent-form";
import { GateV4 } from "../components/v4/gate";

(globalThis as { React?: typeof React }).React = React;
const form = (extra: object = {}) => renderToStaticMarkup(
  <ConsentGateForm shown="x" action={async () => {}} variant="service" next="/m" titleKey="i_reconsent_title" {...extra} />,
);
const bare = (html: string) => html.replace(/ class="[^"]*"/g, "");

test("/consent in 4.0 changes class names only: same tick, links, hidden fields, button state and wording", () => {
  const today = form(), v4 = form({ look: "v4" });
  assert.notEqual(v4, today);
  assert.equal(bare(v4), bare(today));
  assert.match(v4, /<button[^>]*disabled=""/, "the button still waits for the tick");
  assert.doesNotMatch(v4, /class="(?:[^"]* )?(?:card|pad|radio|btn|alert|hint)[ "]/);
  assert.doesNotMatch(today, /b4-/);
});

test("a refused submit shows the same sentence once, under the tick instead of above it", () => {
  const today = form({ error: "consent" }), v4 = form({ error: "consent", look: "v4" });
  const said = (html: string) => html.match(/data-testid="consent-error">([^<]*)</g) ?? [];
  assert.equal(said(today).length, 1);
  assert.deepEqual(said(v4), said(today));
  assert.ok(today.indexOf("consent-error") < today.indexOf("consent-label"));
  assert.ok(v4.indexOf("consent-error") > v4.indexOf("consent-label"));
});

test("the 4.0 frame holds one task with one solid button", () => {
  const html = renderToStaticMarkup(<GateV4><ConsentGateForm shown="x" action={async () => {}} variant="service" next="/m" titleKey="i_reconsent_title" look="v4" /></GateV4>);
  assert.match(html, /^<div class="b4"><div class="b4-region"><div class="b4-gate"><div><form class="b4-form"/);
  assert.equal(html.match(/b4-btn pri/g)?.length, 1);
});

test("tenants and owners: the same form too, with the invite marker still posted back", () => {
  const portal = { variant: "portal", titleKey: "i_portal_consent_title", marker: "3" };
  const today = form(portal), v4 = form({ ...portal, look: "v4" });
  assert.equal(bare(v4), bare(today));
  assert.match(v4, /name="v" value="3"/);
});

test("both pages keep every redirect ahead of the look, and the same action", () => {
  for (const [path, action] of [["src/app/consent/page.tsx", "actionAcceptReconsent"], ["src/app/consent/portal/page.tsx", "actionAcceptPortalConsent"]]) {
    const page = readFileSync(path, "utf8");
    assert.ok(page.lastIndexOf("redirect(") < page.indexOf("await pageBrandV4("), path);
    const forms = page.match(/<ConsentGateForm action=\{(\w+)\}/g) ?? [];
    assert.ok(forms.length >= 2 && forms.every(f => f.includes(action)), path);
  }
});

const partner = (extra: object = {}) => renderToStaticMarkup(<PartnerConsentScreen locale="zh-TW" admin name="陳安禾" action={async () => {}} logout={async () => {}}
  documents={[{ doc_type: "privacy", version: "1.0", effective_date: "2026-12-01", locale: "zh-TW", fallback: false, full_text_url: "/privacy", sha256: "abc" } as never]} {...extra} />);

test("the company's consent in 4.0: the same document, ticks, name field, hidden fields, buttons and wording", () => {
  for (const extra of [{}, { error: "name" }, { error: "consent" }, { error: "terms" }]) {
    const today = partner(extra), v4 = partner({ ...extra, look: "v4" });
    const fields = (html: string) => (bare(html).match(/<(?:input|button|a|label)\b[^>]*>/g) ?? []);
    assert.deepEqual(fields(v4), fields(today));
    for (const text of ["確認隱私權政策", "本服務可能委託第三方 AI 服務協助處理資料。", "1.0", "閱讀全文", "我已閱讀並代表公司同意《隱私權政策》", "本人有權代表公司同意", "同意並開始使用", "登出"])
      assert.ok(v4.includes(text) && today.includes(text), text);
    assert.equal(v4.match(/role="alert"/g)?.length, today.match(/role="alert"/g)?.length);
    assert.equal(v4.match(/b4-btn pri/g)?.length, 1);
    assert.doesNotMatch(v4, /class="(?:[^"]* )?(?:card|pad|row|col|inp|btn|alert|auth-wrap)[ "]/);
    assert.doesNotMatch(today, /b4-/);
  }
});

test("a colleague who came before the administrator, and a text that can't be shown: no form in either look", () => {
  for (const extra of [{ admin: false, documents: [] }, { documents: [] }]) {
    const today = partner(extra), v4 = partner({ ...extra, look: "v4" });
    assert.equal(bare(v4).replace(/<a href="\/partner-consent">再試一次<\/a>/, ""), bare(today).replace(/<\/?main>/g, ""));
    assert.doesNotMatch(v4, /partner-consent-submit/);
  }
});

test("/partner-consent reads the switch after every redirect", () => {
  const page = readFileSync("src/app/partner-consent/page.tsx", "utf8");
  assert.ok(page.lastIndexOf("redirect(") < page.indexOf("await pageBrandV4("));
});
