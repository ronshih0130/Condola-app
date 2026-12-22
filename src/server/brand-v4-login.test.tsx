import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LoginV4 } from "../components/v4/login";

(globalThis as { React?: typeof React }).React = React;
const LINE = "https://liff.line.me/1234567890-Configured", act = async () => {};
const page = (extra: Partial<Parameters<typeof LoginV4>[0]> = {}) => renderToStaticMarkup(<LoginV4 locale="zh-TW" line={LINE} demoLine={false}
  next="/t" footer={{ text: "頁尾", demo: false }} params={{}} errorKey="" signIn={act} lineLogin={act} resend={act} {...extra} />).replaceAll("<!-- -->", "");
const open = (html: string) => html.includes('data-open="1"');
const count = (html: string, part: string) => html.split(part).length - 1;

test("/login in 4.0 keeps today's fields, wording and ways in, and drops the sales line", () => {
  const html = page();
  assert.match(html, /<h1 class="b4-h1">登入<\/h1>/);
  for (const parts of [['name="email"', 'type="email"', 'autoComplete="username"'], ['name="password"', 'type="password"', 'autoComplete="current-password"']]) {
    assert.ok(html.match(/<input[^>]*>/g)?.some(input => parts.every(part => input.includes(part))), parts[0]);
  }
  assert.match(html, /<input type="hidden" name="next" value="\/t"\/>/);
  assert.match(html, /<input type="checkbox" name="remember"\/> 記住我/);
  assert.match(html, /href="\/forgot">忘記密碼</);
  assert.match(html, /還沒有帳號？ <a[^>]*href="\/signup"[^>]*>免費註冊</);
  assert.match(html, /data-testid="login-footer">頁尾</);
  assert.doesNotMatch(html, /一個系統管好|租賃管理軟體|第一次使用|QR code|example\.com|class="(?:[^"]* )?(?:card|btn|inp|alert)[ "]/);
});

test("phone: LINE is the solid button and goes straight to the LINE address; Email waits in the document, and shows without scripts", () => {
  const html = page();
  assert.equal(open(html), false);
  assert.match(html, new RegExp(`<a class="b4-btn wide b4-login-phone pri" href="${LINE}" data-testid="login-line-entry">用 LINE 登入</a>`));
  assert.match(html, /<button type="button" class="b4-btn wide b4-login-phone" data-testid="login-email-open">使用 Email 登入<\/button>/);
  assert.match(html, /<noscript><style>[^<]*\.b4-login-mail\{display:block\}/);
  assert.equal(count(html, `href="${LINE}"`), 2, "one for the phone, one under 或 for the computer");
  assert.match(html, /<p class="b4-or">或<\/p>/);
});

test("without a live LINE link the Email fields show everywhere; the demo button appears only then", () => {
  const off = page({ line: null }), demo = page({ line: null, demoLine: true });
  for (const html of [off, demo]) { assert.equal(open(html), true); assert.doesNotMatch(html, /login-line-entry|login-email-open|b4-or|noscript/); }
  assert.doesNotMatch(off, /line-login/);
  assert.equal(count(demo, 'data-testid="line-login"'), 1);
  assert.doesNotMatch(page({ demoLine: true }), /data-testid="line-login"/);
});

test("coming back to the Email form opens it, with the message just above the fields and LINE no longer solid", () => {
  for (const [error, errorKey, text] of [["invalid", "i_auth_invalid", "Email 或密碼不正確"], ["locked", "i_auth_locked", "嘗試次數過多"], ["wait", "i_auth_invalid", "請 15 分鐘後再試<"], ["disabled", "i_auth_disabled", ""], ["unavailable", "i_auth_unavailable", ""]]) {
    const html = page({ params: { error }, errorKey });
    assert.equal(open(html), true, error);
    assert.equal(count(html, 'data-testid="login-error"'), 1);
    assert.ok(html.includes(text), error);
    assert.ok(html.indexOf("login-line-entry") < html.indexOf("login-error") && html.indexOf("login-error") < html.indexOf("login-email"));
    assert.equal(count(html, " pri"), 1, "one solid button");
  }
  assert.equal(open(page({ params: { reset: "1" } })), true);
});

test("a LINE problem keeps the phone page closed and says so under the title", () => {
  for (const [error, text] of [["line-incomplete", "LINE 登入沒有完成"], ["line-invite", "請打開管理公司傳給你的邀請連結"]]) {
    const html = page({ params: { error }, errorKey: "i_auth_invalid" });
    assert.equal(open(html), false);
    assert.ok(html.includes(text));
    assert.ok(html.indexOf("login-error") < html.indexOf("login-line-entry"));
  }
});

test("an unconfirmed sign-up keeps the resend box above the form, with its address", () => {
  const html = page({ params: { error: "unconfirmed", email: "a@example.test" } });
  assert.ok(html.indexOf("login-unconfirmed") < html.indexOf("<h1"));
  assert.match(html, /<input type="hidden" name="email" value="a@example\.test"\/>/);
  assert.equal(open(html), true);
  assert.doesNotMatch(html, /login-error/);
});

test("the page draws 4.0 only for the first step, after the session redirect", () => {
  const source = readFileSync("src/app/login/page.tsx", "utf8");
  assert.match(source, /if \(emailForm && await pageBrandV4\(session\?\.orgId\)\) \{/);
  assert.ok(source.indexOf("redirect(await roleHomeForSession") < source.indexOf("await pageBrandV4("));
});
