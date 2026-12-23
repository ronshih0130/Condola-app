/** MGT-158 / MGT-172 / PLT-55 / MGT-159: what each screen says when today's test Emails are used up, and how held slots are spent. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { createRefusalSentence, refusalSentence } from "../components/v3/m/leases/esign-model";
import * as enterKey from "../components/enter-key";
import { makeT } from "../i18n";
import { ForgotV4 } from "../components/v4/forgot";
import { signupV3Copy } from "../i18n/lanes/brand-v3-signup";
import { EsignDenied, EsignUnavailable } from "./esign/access";
import { signingFailure } from "./esign/failure-v3";
import { dispatchMail3, holdNotices3, MailDispatchError3, reserveNotices3 } from "./esign/mail-v3";
import { releaseMail, sendMail, useEmailBinding as setBinding, type MailHold } from "./mail";
import * as resetFlash from "./reset-flash";

const LIMIT = "今天的測試信已達上限，這次沒有寄出。請明天再試。";
const LISTED = "測試環境只能寄信到指定的信箱";

function compile(path: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true } }).outputText;
  const exports: Record<string, (...args: any[]) => any> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  new Function("require", "exports", "React", code)((name: string) => mocks[name] ?? {}, exports, React);
  return exports;
}
(globalThis as { React?: typeof React }).React = React; // The 4.0 page is imported, not compiled here.
const Plain = ({ children }: { children?: React.ReactNode }) => <>{children}</>;

test("signing form: a used-up day is named, by either form's refusal", () => {
  assert.equal(signingFailure(new EsignDenied("Daily mail limit")).reason, "mail_limit");
  assert.equal(refusalSentence("mail_limit"), LIMIT);
  assert.match(refusalSentence("mail_limit", "", "", 0, "en"), /^Today's limit for test emails has been reached\./);
});

test("new-lease form: a mail refusal first says that no lease was made, in both languages", () => {
  const TOO_MANY = "簽署人數超過測試環境每天可寄的 Email 數量，請減少簽署人。";
  assert.equal(signingFailure(new EsignDenied("Signers over daily mail limit")).reason, "mail_signers");
  assert.equal(refusalSentence("mail_signers"), TOO_MANY);
  assert.equal(createRefusalSentence("mail_limit"), "租約尚未建立。" + LIMIT);
  assert.equal(createRefusalSentence("mail_signers"), "租約尚未建立。" + TOO_MANY);
  assert.equal(createRefusalSentence("mail_limit", "", "", "en"),
    "The lease was not created. Today's limit for test emails has been reached. Nothing was sent this time. Please try again tomorrow.");
  assert.equal(createRefusalSentence("mail_signers", "", "", "en"),
    "The lease was not created. There are more signers than test Emails allowed per day. Use fewer signers.");
  assert.equal(createRefusalSentence("owner"), refusalSentence("owner"), "other refusals keep their sentence");
});

test("the signer's code action passes the used-up day on", async () => {
  const session = {}, mocks = (error: unknown) => ({
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async () => session }, "../session": { getSession: async () => session },
    "../brand-v3": { brandV3ReadForOrg: async () => true }, "../consent-gate": { requireCurrentConsent: async () => {} },
    "./access": { EsignUnavailable, esignEnabled: () => true, esignAvailableFor: async () => true }, "./mail-v3": { MailDispatchError3 },
    "./failure-v3": { signingFailure }, "./send-form-input": { signingFormText: () => "" },
    "./v3": { esignFlowV3: { emailAvailable: async () => true, step: async () => { throw error; } } },
  });
  const ask = (error: unknown) => compile("src/server/esign/actions-v3.ts", mocks(error)).actionEsignEmail3(new FormData());
  assert.deepEqual(await ask(new MailDispatchError3("rejected", false, "day")), { ok: false, error: "errors.generic", emailOutcome: "rejected", reason: "mail_limit" });
  assert.deepEqual(await ask(new MailDispatchError3("rejected")), { ok: false, error: "errors.generic", emailOutcome: "rejected" });
});

test("reset action: the page is told of the limit only when the request was limited", async () => {
  const cookie = async (asked: unknown) => {
    const set: unknown[][] = [];
    const { actionForgot } = compile("src/server/auth-actions.ts", {
      "next/headers": { cookies: async () => ({ set: (...args: unknown[]) => set.push(args) }), headers: async () => new Headers() },
      "next/navigation": { redirect: (to: string) => { throw new Error(to); } }, "./auth": { requestPasswordReset: async () => asked },
      "./mail": { testMailWithheld: () => false }, "./reset-flash": resetFlash,
    });
    await assert.rejects(actionForgot(new FormData()), { message: "/forgot" });
    return set.map(args => args[1]);
  };
  assert.deepEqual(await cookie({ token: null, limited: true }), ["limit"]);
  assert.deepEqual(await cookie({ token: null }), ["1"]);
});

test("reset page: the limit replaces the usual confirmation, in both languages", async () => {
  const page = async (value: string, locale: "zh-TW" | "en", line: string | null = "https://liff.line.me/1234567890-Synthetic", v4 = false, v2 = true) => {
    const { default: Forgot } = compile("src/app/forgot/page.tsx", {
      "@/lib/cookie-names": { cookieName: (name: string) => name },
      "next/headers": { cookies: async () => ({ get: () => ({ value }) }) },
      "@/i18n": { makeT }, "@/components/brand": { AuthBrand: Plain }, "@/server/brand-v2": { brandV2Enabled: () => v2 },
      "@/components/clear-reset-flash": { ClearResetFlash: Plain }, "@/server/auth-actions": { actionForgot: "/forgot" },
      "@/server/reset-flash": resetFlash, "@/server/session": { requestPrefs: async () => ({ locale }), readSession: async () => null },
      "@/server/brand-v4": { pageBrandV4: async () => v4 }, "@/components/v4/forgot": { ForgotV4 },
      "@/server/line/login-url": { loginLineUrl: async () => line },
    });
    return renderToStaticMarkup(await Forgot());
  };
  const limited = await page(resetFlash.resetFlashCookie(false, true).value, "zh-TW");
  assert.ok(limited.includes(LIMIT));
  assert.ok(!limited.includes("forgot-sent"));
  assert.match(await page(resetFlash.resetFlashCookie(false, true).value, "en"), /forgot-limit.*limit for test emails has been reached/);
  assert.match(await page(resetFlash.resetFlashCookie().value, "zh-TW"), /forgot-sent/);
  // PLT-81-AC11: one line for everybody, before and after sending, and only while the sign-in page offers LINE.
  for (const value of ["", resetFlash.resetFlashCookie().value]) {
    for (const [v4, v2] of [[false, false], [false, true], [true, true]]) {
      assert.match(await page(value, "zh-TW", undefined, v4, v2), /data-testid="forgot-line">如果你是用 LINE 加入的，請用 LINE 登入。</);
      const without = await page(value, "zh-TW", null, v4, v2);
      assert.doesNotMatch(without, /LINE|forgot-line/);
      assert.match(without, value ? /forgot-sent/ : /name="email"/, "the page goes on without the line");
    }
    assert.match(await page(value, "zh-TW"), /data-testid="forgot-line">如果你是用 LINE 加入的，請用 LINE 登入。</);
    assert.match(await page(value, "en"), /data-testid="forgot-line">If you joined with LINE, please sign in with LINE\.</);
  }
  assert.match(await page("", "zh-TW"), /data-testid="forgot-email"/);
  // An address outside the list keeps its own answer.
  assert.match(await page(resetFlash.resetFlashCookie(true, true).value, "zh-TW"), /forgot-withheld/);
});

test("3.0 sign-up and change-Email forms name the limit and the address list", () => {
  const formEnter = compile("src/components/form-enter.tsx", { "./enter-key": enterKey });
  const shell = { SignupShell: Plain };
  const account = (error: string) => {
    const react = { ...React, useActionState: () => [error, () => {}, false] };
    const { AccountV3 } = compile("src/components/v3/signup/account.tsx", { react, "@/i18n/lanes/brand-v3-signup": { signupV3Copy },
      "@/components/form-enter": formEnter, "./signup-shell": shell, "@/components/consent-check": { LegalConsentCheckbox: Plain },
      "@/components/shown-terms": { useShownTerms: () => ({ refusal: null }) } });
    return renderToStaticMarkup(<AccountV3 />);
  };
  assert.ok(account("mail_limit").includes(LIMIT));
  assert.ok(!account("mail_limit").includes(signupV3Copy.saveFailed));
  assert.ok(account("required").includes(signupV3Copy.saveFailed));
  const verify = (failure: string) => {
    let action = 0, state = 0;
    const react = { ...React, useState: () => [state++ === 0 ? "" : true, () => {}], useActionState: () => [action++ === 0 ? "" : failure, () => {}, false] };
    const { VerifyV3 } = compile("src/components/v3/signup/verify.tsx", { react, "@/i18n/lanes/brand-v3-signup": { signupV3Copy },
      "@/components/form-enter": formEnter, "./signup-shell": shell });
    return renderToStaticMarkup(<VerifyV3 email="u@example.test" />);
  };
  assert.ok(verify("mail_limit").includes(LIMIT));
  assert.ok(verify("recipient").includes(LISTED));
});

test("3.0 change-Email action passes on only the two mail refusals", async () => {
  const change = (result: unknown) => compile("src/server/signup-v3.ts", {
    "./signup-admission": { brandV3SignupEnabled: async () => true }, "next/headers": { headers: async () => new Headers() },
    "./signup": { changeSignupEmail: async () => result },
  }).changeSignupEmailV3("", new FormData());
  assert.equal(await change({ ok: false, error: "mail_limit" }), "mail_limit");
  assert.equal(await change({ ok: false, error: "recipient" }), "recipient");
  assert.equal(await change({ ok: false, error: "duplicate" }), "save");
});

test("held slots: all or none, one Email each, only their own address, only today, and none in production", async t => {
  const saved = process.env;
  const one = "one@example.test", two = "two@example.test";
  let clock = Date.parse("2028-02-20T12:00:00Z"), free = 0;
  const taken: number[] = [], sent: string[] = [], returned: unknown[][] = [];
  process.env = { ...saved, CONDOLA_ENV: "staging", MAIL_PROVIDER: "cloudflare", ESIGN_V3_MAIL_ENABLED: "true", MAIL_ALLOWED_RECIPIENTS: `${one},${two}`,
    MAIL_ALLOWED_UNTIL: new Date(clock + 3 * 86_400_000).toISOString(), MAIL_DAILY_LIMIT: "9", HYPERDRIVE_ENABLED: "false", DATABASE_URL: "mock" };
  t.after(() => { process.env = saved; setBinding(undefined); });
  t.mock.method(Date, "now", () => clock);
  t.mock.method(console, "warn", () => {});
  for (const name of ["connect", "end"] as const) t.mock.method(Client.prototype, name, async () => {});
  t.mock.method(Client.prototype, "query", async (sql: string, values: unknown[]) => {
    if (sql.includes("UPDATE app.b033_line_limits")) { free += Number(values[2]); returned.push([values[1], values[2]]); }
    if (!sql.includes("INSERT INTO app.b033_line_limits")) return { rows: [] };
    const count = Number(values[4]);
    if (count > free) return { rows: [] };
    free -= count; taken.push(count);
    return { rows: [{ attempts: count }] };
  });
  setBinding({ async send({ to }) { sent.push(to); return { messageId: "capture" }; } });
  const session = { environment: "live", orgId: "org", liveOrgId: "org" } as Parameters<typeof dispatchMail3>[0];
  const mail = (to: string) => ({ to, subject: "Test", html: "", text: "Test" });

  free = 1;
  await assert.rejects(holdNotices3(session, [one, two]), e => e instanceof MailDispatchError3 && e.limit && !e.recipient);
  assert.deepEqual([free, taken], [1, []]);
  await assert.rejects(holdNotices3(session, [one, "other@example.test"]), e => e instanceof MailDispatchError3 && e.recipient && !e.limit);

  free = 5;
  let held = await holdNotices3(session, [one, two]);
  held = await holdNotices3(session, [two, one], { held });
  assert.deepEqual(taken.splice(0), [2], "what is held is not taken again");
  const notices = [mail(one), mail(two), mail(two)];
  await reserveNotices3(session, notices, { held });
  assert.deepEqual(taken.splice(0), [1], "only the Email without a slot takes one");
  for (const notice of notices) await dispatchMail3(session, "signing", notice, { held });
  assert.deepEqual([sent.splice(0), taken], [[one, two, two], []]);

  held = await holdNotices3(session, [one]);
  assert.deepEqual(taken.splice(0), [1]);
  clock += 86_400_000;
  await dispatchMail3(session, "signing", mail(one), { held });
  assert.deepEqual(taken.splice(0), [1], "yesterday's slot does not pay for today");

  // What never reached the provider is given back once; an Email that comes later has no slot any more.
  free = 9;
  held = await holdNotices3(session, [one, two, two]) as MailHold;
  const [first, late] = [mail(one), mail(two)];
  await reserveNotices3(session, [first, late], { held });
  await dispatchMail3(session, "signing", first, { held });
  await releaseMail(held, held, undefined);
  await releaseMail(held);
  assert.deepEqual([returned.splice(0), free, sent.splice(0)], [[["2028-02-21", 2]], 8, [one, one]]);
  assert.equal((await sendMail(late, "signing_notice")).ok, false);
  assert.deepEqual([sent, free], [[], 8]);
  taken.length = 0;

  // The signer's code names a used-up day too, and a code that is refused before the provider costs nothing.
  const code = { secret: "k".repeat(64) };
  free = 0;
  await assert.rejects(dispatchMail3(session, "code", mail(one), code), e => e instanceof MailDispatchError3 && e.limit === "day");
  free = 1;
  await dispatchMail3(session, "code", mail(one), code);
  assert.deepEqual([sent.splice(0), taken.splice(0), returned, free], [[one], [1], [], 0]);
  process.env.MAIL_DAILY_LIMIT = "1";
  await assert.rejects(holdNotices3(session, [one, two]), e => e instanceof MailDispatchError3 && e.limit === "people");

  // A counter that cannot answer is not called a used-up day.
  process.env.MAIL_DAILY_LIMIT = "invalid";
  await assert.rejects(holdNotices3(session, [one]), e => e instanceof MailDispatchError3 && !e.limit && !e.recipient);

  process.env.CONDOLA_ENV = "production";
  sent.length = 0;
  assert.equal(await holdNotices3(session, [one, "other@example.test"]), undefined);
  await reserveNotices3(session, [mail(one)]);
  assert.equal((await sendMail(mail("other@example.test"), "signing_notice")).ok, true);
  assert.deepEqual([sent, taken], [["other@example.test"], []]);
});
