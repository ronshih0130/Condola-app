import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LocaleProvider } from "../components/locale";
import { ForgotV4, ResetV4 } from "../components/v4/forgot";
import { LoginV4 } from "../components/v4/login";
import { LoginStepV4 } from "../components/v4/login-step";
import { backupCode } from "../components/v4/two-step";
import { otpauthUrl } from "./totp";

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
  assert.match(html, /尚未有帳號？ <a[^>]*href="\/signup"[^>]*>免費註冊</);
  assert.match(html, /data-testid="login-footer">頁尾</);
  assert.doesNotMatch(html, /一個系統管好|租賃管理軟體|第一次使用|QR code|example\.com|class="(?:[^"]* )?(?:card|btn|inp|alert)[ "]/);
});

test("phone: LINE is the solid button and goes straight to the LINE address; Email waits in the document, and shows without scripts", () => {
  const html = page();
  assert.equal(open(html), false);
  assert.match(html, new RegExp(`<a class="b4-btn wide b4-login-phone pri" href="${LINE}" data-testid="login-line-entry">用 LINE 登入</a>`));
  assert.match(html, /<button type="button" class="b4-btn wide b4-login-phone" data-testid="login-email-open">用 Email 登入<\/button>/);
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

test("after a reset whose other devices are still signed in, the form is open with that sentence", () => {
  const html = page({ params: { reset: "devices" } });
  assert.equal(open(html), true);
  assert.ok(html.includes('<p class="b4-note warn" role="status">密碼已更新，請用新密碼登入。其他裝置可能仍在登入狀態；登入後按「登出」，所有裝置都會一起登出。</p>'));
  assert.ok(!page({ params: { reset: "1" } }).includes("其他裝置"));
  assert.match(readFileSync("src/app/login/page.tsx", "utf8"), /params\.reset === "devices"[^\n]*passwordOtherDevicesCopy\(prefs\.locale\)\.login/);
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

test("the page draws 4.0 for every step, after the session redirect, and keeps the 3.0 markup for the rest", () => {
  const source = readFileSync("src/app/login/page.tsx", "utf8");
  assert.match(source, /if \(emailForm && await pageBrandV4\(session\?\.orgId\)\) \{/);
  assert.match(source, /if \(!emailForm && await pageBrandV4\(session\?\.orgId\)\) \{/);
  assert.ok(source.indexOf("redirect(await roleHomeForSession") < source.indexOf("await pageBrandV4("));
  for (const path of ["src/app/forgot/page.tsx", "src/app/reset/page.tsx", "src/app/reset/[token]/page.tsx"]) {
    const page = readFileSync(path, "utf8");
    assert.ok(page.indexOf("if (await pageBrandV4((await readSession())?.orgId)) return <") > 0 && page.includes('<div className="auth-wrap">'), path);
  }
});

const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP", address = (email: string) => otpauthUrl(SECRET, email);
const step = (extra: Partial<Parameters<typeof LoginStepV4>[0]> = {}) => renderToStaticMarkup(<LoginStepV4 locale="zh-TW" codes={null} after="/auth/continue"
  setup={null} enroll={false} next="/t" wrong={false} demo={false} action={act} {...extra} />).replaceAll("<!-- -->", "");

test("two-step: one field named as today, one solid button, the other ways as links; a wrong code is said at the field", () => {
  const html = step();
  for (const text of ["兩步驟驗證", "請輸入驗證器上的 6 位數。", "改用備用碼", "用其他帳號登入"]) assert.ok(html.includes(text), text);
  assert.match(html, /<input type="hidden" name="step" value="2fa"\/><input type="hidden" name="next" value="\/t"\/>/);
  assert.equal(count(html, 'name="code"'), 1);
  assert.equal(count(html, " pri "), 1);
  assert.doesNotMatch(html, /login-error|enroll-key|123456/);
  assert.match(step({ wrong: true }), /aria-invalid="true".*role="alert"[^>]*>驗證碼不正確，請再試一次。</);
  assert.match(step({ demo: true }), /123456/);
});

test("first set-up: the key in groups, the phone button, and a QR code only when the address fits", () => {
  const html = step({ enroll: true, setup: { secret: SECRET, otpauth: address("a@example.test") } });
  assert.match(html, /name="step" value="enroll"/);
  assert.match(html, /JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP/);
  assert.match(html, /href="otpauth:\/\/totp\/[^"]*"[^>]*>在這支手機打開驗證器</);
  assert.equal(count(html, "<svg"), 1);
  assert.doesNotMatch(html, /改用備用碼/, "no backup codes exist yet");
  const long = step({ enroll: true, setup: { secret: SECRET, otpauth: address("a-very-long-address-for-a-person@long-company-name.example.test") } });
  assert.equal(count(long, "<svg"), 0);
  assert.match(long, /JBSW Y3DP/);
  assert.doesNotMatch(long, /掃描/, "no words about a code that is not there");
});

test("a set-up that has run out still posts the set-up step, as today, and offers no backup code", () => {
  const html = step({ enroll: true });
  assert.match(html, /name="step" value="enroll"/);
  assert.doesNotMatch(html, /改用備用碼|enroll-key/);
});

test("backup codes: all of them, copy before continue, and on to the same place as today", () => {
  const html = step({ codes: ["7KQM-R2XA", "W4HT-9BNC"], after: "/m" });
  assert.ok(html.indexOf("7KQM-R2XA") < html.indexOf("複製全部") && html.indexOf("複製全部") < html.indexOf("我已存好，繼續"));
  assert.match(html, /<a class="b4-btn pri wide" href="\/m">我已存好，繼續</);
  const again = step({ codes: [] });
  assert.match(again, /我已存好，繼續/);
  assert.doesNotMatch(again, /請收好|複製全部/, "a reload after they were shown");
});

test("the tab remembers only which field was used, never what was typed", () => {
  const source = readFileSync("src/components/v4/two-step.tsx", "utf8");
  assert.deepEqual(source.match(/(?:session|local)Storage\.\w+\([^)]*\)/g), ["sessionStorage.getItem(WAY)", "sessionStorage.setItem(WAY, way)"]);
  assert.match(source, /way = backup \? "backup" : "app"/);
});

test("the typed Email is kept only in the page's memory and only after a failed try; a code on its way is not called wrong", () => {
  const entry = readFileSync("src/components/v4/login-entry.tsx", "utf8"), two = readFileSync("src/components/v4/two-step.tsx", "utf8");
  assert.match(entry, /useState\(\(\) => keep \? typed : ""\)/);
  assert.match(entry, /if \(!keep\) typed = "";/);
  assert.doesNotMatch(entry, /Storage|cookie/);
  assert.match(readFileSync("src/components/v4/login.tsx", "utf8"), /<EmailFieldV4 keep=\{Boolean\(params\.error\)\} \/>/);
  assert.doesNotMatch(two.slice(two.indexOf("onSubmit="), two.indexOf("<h1")), /setFailed/);
});

test("a backup code works with or without the dash, in either case", () => {
  for (const text of ["7KQM-R2XA", "7kqmr2xa", " 7kqm r2xa ", "7KQM–R2XA"]) assert.equal(backupCode(text), "7KQM-R2XA", text);
  assert.equal(backupCode(" 123456 "), "123456", "anything else is sent as typed");
});

test("forgot: the answer never says whether the Email has an account; the limits keep their own", () => {
  const forgot = (flash: Parameters<typeof ForgotV4>[0]["flash"], showLine = true) => renderToStaticMarkup(<ForgotV4 locale="zh-TW" flash={flash} showLine={showLine} action={act} />);
  assert.match(forgot({ sent: false }), /請輸入你的 Email，我們會寄送重設密碼的連結。.*name="email".*寄送重設連結.*回到登入/);
  assert.match(forgot({ sent: true }), /請到信箱收信.*data-testid="forgot-sent">如果這個 Email 有租多啦帳號.*重新寄送重設信/);
  // PLT-81-AC11: one line for everybody, before and after sending, and none while the sign-in page has no LINE button.
  for (const flash of [{ sent: false }, { sent: true }, { sent: true, limited: true }]) {
    assert.doesNotMatch(forgot(flash, false), /LINE|forgot-line/);
    assert.equal(forgot(flash).split('data-testid="forgot-line">如果你是用 LINE 加入的，請用 LINE 登入。<').length, 2);
  }
  for (const [flash, id] of [[{ sent: true, withheld: true }, "forgot-withheld"], [{ sent: true, limited: true }, "forgot-limit"]] as const) {
    assert.ok(forgot(flash).includes(id));
    assert.doesNotMatch(forgot(flash), /請到信箱收信|forgot-sent/);
  }
});

test("reset: the hidden values of each address, one sentence for the rules, and a way out of a dead link", () => {
  const reset = (extra: Partial<Parameters<typeof ResetV4>[0]> = {}) => renderToStaticMarkup(<LocaleProvider locale="zh-TW"><ResetV4 locale="zh-TW" dead={false} error="" fields={{ token_hash: "h", type: "recovery" }} action={act} {...extra} /></LocaleProvider>);
  const html = reset();
  assert.match(html, /name="token_hash" value="h"\/><input type="hidden" name="type" value="recovery"/);
  assert.match(html, /新密碼<input[^>]*name="password".*至少 8 個字元，同時包含英文字母與數字。.*name="confirm".*儲存新密碼/);
  assert.match(reset({ error: "兩次密碼不一致。" }), /role="alert">兩次密碼不一致。</);
  const dead = reset({ dead: true });
  assert.match(dead, /這個連結已失效或已使用.*href="\/forgot"[^>]*>重新申請</);
  assert.doesNotMatch(dead, /<form|name="password"/);
});
