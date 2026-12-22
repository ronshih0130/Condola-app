/** MGT-158 / MGT-172 / PLT-55 / MGT-159: what each screen says when today's test Emails are used up, and how held slots are spent. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { refusalSentence } from "../components/v3/m/leases/esign-model";
import * as enterKey from "../components/enter-key";
import { makeT } from "../i18n";
import { signupV3Copy } from "../i18n/lanes/brand-v3-signup";
import { EsignDenied } from "./esign/access";
import { signingFailure } from "./esign/failure-v3";
import { dispatchMail3, holdNotices3, MailDispatchError3, reserveNotices3 } from "./esign/mail-v3";
import { sendMail, useEmailBinding as setBinding } from "./mail";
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
const Plain = ({ children }: { children?: React.ReactNode }) => <>{children}</>;

test("signing form: a used-up day is named, by either form's refusal", () => {
  assert.equal(signingFailure(new EsignDenied("Daily mail limit")).reason, "mail_limit");
  assert.equal(refusalSentence("mail_limit"), LIMIT);
  assert.match(refusalSentence("mail_limit", "", "", 0, "en"), /^Today's limit for test emails has been reached\./);
});

test("reset page: the limit replaces the usual confirmation, in both languages", async () => {
  const page = async (value: string, locale: "zh-TW" | "en") => {
    const { default: Forgot } = compile("src/app/forgot/page.tsx", {
      "@/lib/cookie-names": { cookieName: (name: string) => name },
      "next/headers": { cookies: async () => ({ get: () => ({ value }) }) },
      "@/i18n": { makeT }, "@/components/brand": { AuthBrand: Plain }, "@/server/brand-v2": { brandV2Enabled: () => true },
      "@/components/clear-reset-flash": { ClearResetFlash: Plain }, "@/server/auth-actions": { actionForgot: "/forgot" },
      "@/server/reset-flash": resetFlash, "@/server/session": { requestPrefs: async () => ({ locale }) },
    });
    return renderToStaticMarkup(await Forgot());
  };
  const limited = await page(resetFlash.resetFlashCookie(false, true).value, "zh-TW");
  assert.ok(limited.includes(LIMIT));
  assert.ok(!limited.includes("forgot-sent"));
  assert.match(await page(resetFlash.resetFlashCookie(false, true).value, "en"), /forgot-limit.*limit for test emails has been reached/);
  assert.match(await page(resetFlash.resetFlashCookie().value, "zh-TW"), /forgot-sent/);
  // An address outside the list keeps its own answer.
  assert.match(await page(resetFlash.resetFlashCookie(true, true).value, "zh-TW"), /forgot-withheld/);
});

test("3.0 sign-up and change-Email forms name the limit and the address list", () => {
  const formEnter = compile("src/components/form-enter.tsx", { "./enter-key": enterKey });
  const shell = { SignupShell: Plain };
  const account = (error: string) => {
    const react = { ...React, useActionState: () => [error, () => {}, false] };
    const { AccountV3 } = compile("src/components/v3/signup/account.tsx", { react, "@/i18n/lanes/brand-v3-signup": { signupV3Copy },
      "@/components/form-enter": formEnter, "./signup-shell": shell, "@/components/consent-check": { LegalConsentCheckbox: Plain } });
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
  const taken: number[] = [], sent: string[] = [];
  process.env = { ...saved, CONDOLA_ENV: "staging", MAIL_PROVIDER: "cloudflare", ESIGN_V3_MAIL_ENABLED: "true", MAIL_ALLOWED_RECIPIENTS: `${one},${two}`,
    MAIL_ALLOWED_UNTIL: new Date(clock + 3 * 86_400_000).toISOString(), MAIL_DAILY_LIMIT: "9", HYPERDRIVE_ENABLED: "false", DATABASE_URL: "mock" };
  t.after(() => { process.env = saved; setBinding(undefined); });
  t.mock.method(Date, "now", () => clock);
  t.mock.method(console, "warn", () => {});
  for (const name of ["connect", "end"] as const) t.mock.method(Client.prototype, name, async () => {});
  t.mock.method(Client.prototype, "query", async (sql: string, values: unknown[]) => {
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
