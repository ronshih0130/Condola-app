import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import React, { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { makeT } from "../i18n";
import { brandV3AcctCopy } from "../i18n/lanes/brand-v3-r5-acct";
import type { AccountRead } from "./b073-account";
import type { AccountParams } from "../components/v3/m/settings/account-page";
import type { StaffLine } from "./line/staff-connect";
import type { Session } from "./types";

type Ready = Extract<AccountRead, { state: "ready" }>;
const session: Session = { kind: "staff", role: "manager", orgId: "org", liveOrgId: "org", userId: "staff", sessionId: "current",
  name: "Example Staff", email: "example@example.invalid", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
const chrome = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/129.0.0.0 Safari/537.36";
const ready: Ready = { state: "ready", phone: "0912-•••-001", line: null, mfa: { enabled: false, required: false },
  profile: { state: "ready", name: session.name, version: "v1" }, challenge: null,
  devices: [{ id: "current", userAgent: chrome, ip: "203.0.113.1" }, { id: "other", userAgent: null, ip: null }] };
const actions = Object.fromEntries(["BeginMfa", "ChangePassword", "ConfirmMfa", "DisableMfa", "RevokeOthers", "RevokeSession"]
  .map(name => [`action${name}`, `action${name}`]));

function load<T>(file: string, mocks: Record<string, unknown> = {}): T {
  const fromFile = createRequire(resolve(file)), exports = {};
  const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  new Function("require", "exports", code)((name: string) => name in mocks ? mocks[name] : fromFile(name), exports);
  return exports as T;
}

const ui = load<typeof import("../components/ui")>("src/components/ui.tsx");
const v4Dir = "src/components/v4";
const backupView = load<typeof import("../components/v4/backup-codes")>(`${v4Dir}/backup-codes.tsx`, {
  "@/server/auth-actions": { actionClearBackup: () => {} },
});
const v4 = load<typeof import("../components/v4/account")>(`${v4Dir}/account.tsx`, {
  "./backup-codes": backupView,
  "./sheet": { SheetV4: ({ title, children }: { title: string; children: ReactNode }) => <dialog open aria-label={title}>{children}</dialog> },
});

function pageMock(read: AccountRead = ready, cookie?: string, line: StaffLine | null = null) {
  const events: string[] = [];
  const page = load<typeof import("../components/v3/m/settings/account-page")>("src/components/v3/m/settings/account-page.tsx", {
    "../../../ui": ui,
    "next/headers": { cookies: async () => ({ get: () => cookie ? { value: cookie } : undefined }) },
    "../../../../server/auth": { CHALLENGE_COOKIE: "challenge" },
    "../../../../server/auth-actions": actions,
    "../../../../server/staff-profile-actions": { actionSaveStaffDisplayName: "actionSaveStaffDisplayName" },
    "../../../../server/b073-account": { accountRead: async () => { events.push("accountRead"); return read; } },
    "../../../v4/account": v4,
    "../../../../server/line/staff-connect": { staffLine: async () => line },
    "../../../../server/line/staff-connect-actions": { actionConnectStaffLine: "actionConnectStaffLine", actionDisconnectStaffLine: "actionDisconnectStaffLine" },
    "../../../backup-codes": load<typeof import("../components/backup-codes")>("src/components/backup-codes.tsx", {
      "@/server/auth-actions": { actionClearBackup: () => {} },
    }),
  });
  return { page, events };
}

function render(node: ReactNode) { return renderToStaticMarkup(node); }

function forms(html: string) {
  return [...html.matchAll(/<form[^>]+action="([^"]+)"[^>]*>([\s\S]*?)<\/form>/g)].map(([, action, body]) => [
    action, [...body.matchAll(/<input[^>]*>/g)].map(([tag]) => [
      tag.match(/\bname="([^"]+)"/)?.[1], tag.match(/\btype="([^"]+)"/)?.[1],
      tag.includes('type="hidden"') ? tag.match(/\bvalue="([^"]*)"/)?.[1] : undefined,
    ]),
  ]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

test("MGT-137 gates 4.0 after consent, session and 3.0, and uses the original tree with 4.0 off", async () => {
  const { page } = pageMock();
  const events: string[] = [];
  let brandV3 = true, brandV4 = false;
  const route = load<typeof import("../app/m/account/page")>("src/app/m/account/page.tsx", {
    "@/components/v3/m/settings/account-page": page,
    "@/components/ui": ui,
    "@/components/backup-codes": {},
    "@/server/consent-gate": { requireCurrentConsent: async () => { events.push("consent"); } },
    "@/server/session": { getSession: async () => { events.push("session"); return session; } },
    "@/server/brand-v3": { brandV3EnabledForOrg: async (org: string) => { events.push(`3:${org}`); return brandV3; } },
    "@/server/brand-v4": { pageBrandV4: async (org: string) => { events.push(`4:${org}`); return brandV4; } },
    "@/server/auth": { listSessions: async () => [], mfaStatus: async () => ({ enabled: false, required: false }) },
    "@/server/auth-actions": actions,
    "@/server/mail-settings": { memberEmailPrefs: async () => null },
    "@/server/staff-profile": { staffProfileView: async () => ({ state: "unavailable" }) },
    "@/server/staff-profile-actions": {},
    "next/headers": { cookies: async () => ({ get: () => undefined }) },
  });
  const params = { saved: "1" }, run = () => route.default({ searchParams: Promise.resolve(params) });
  const off = await run();
  assert.deepEqual(events.splice(0), ["consent", "session", "3:org", "4:org"]);
  assert.equal(off.type, page.AccountV3Page);
  assert.deepEqual(off.props, { session, params });
  const original = page.AccountV3Page({ session, params });
  const old = render((original.props as { children: ReactNode[] }).children.slice(0, -1));
  assert.match(old, /class="ph"[\s\S]*class="alert ok"/);
  assert.doesNotMatch(old, /class="b4/);
  brandV4 = true;
  assert.equal((await run()).type, page.AccountV4Page);
  assert.deepEqual(events.splice(0), ["consent", "session", "3:org", "4:org"]);
  brandV3 = false;
  assert.doesNotMatch(render(await run()), /class="b4/);
  assert.deepEqual(events, ["consent", "session", "3:org"]);
});

test("MGT-137 / PLT-61 the 4.0 sheets use 3.0 actions and fields, including both hidden values", async () => {
  for (const state of ["normal", "on", "locked", "enroll", "backup", "sandbox", "no-reminders", "failed"]) {
    const challenge = { secret: "S".repeat(8), otpauth: "otpauth://test.invalid" };
    const read: AccountRead = state === "failed" ? { state: "unavailable" } : { ...ready,
      mfa: { enabled: ["on", "locked", "backup"].includes(state), required: state === "locked" },
      challenge: state === "enroll" ? challenge : null,
      line: state === "sandbox" ? false : null,
      profile: state === "sandbox" ? { state: "unavailable" } : ready.profile };
    const staff: Session = { ...session, environment: state === "sandbox" ? "sandbox" : "live", role: state === "no-reminders" ? "accountant" : "manager" };
    const params: AccountParams = state === "enroll" ? { enroll: "1" } : state === "backup" ? { backup: "1" } : {};
    const cookie = state === "backup" ? "X".repeat(9) : undefined;
    const { page, events } = pageMock(read, cookie);
    const draw = async (query: AccountParams, on: boolean) => {
      events.length = 0;
      const html = render(await page.AccountSection({ session: staff, params: query, v4: on ? v4 : undefined }));
      assert.deepEqual(events, ["accountRead"]);
      return html;
    };
    const old = await draw(params, false), home = await draw(params, true);
    assert.doesNotMatch(old, /class="b4/);
    assert.ok(home.includes('class="b4-account"'));
    if (state === "failed") {
      assert.deepEqual(forms(home), forms(old));
      assert.match(home, /role="alert">目前無法載入，請再試一次。<\/p>[\s\S]*>再試一次<\/a>/);
      assert.equal(home.includes(session.email), false);
      continue;
    }
    const name = await draw({ panel: "name" }, true), pw = await draw({ panel: "password" }, true);
    const mfa = state === "enroll" ? home : await draw({ panel: "mfa" }, true);
    const devices = await draw({ panel: "devices" }, true);
    assert.deepEqual(forms(name + pw + mfa + devices), forms(old), state);
    assert.equal(home.includes('data-testid="notify-moved"'), state !== "no-reminders", state);
    assert.equal(home.includes('data-testid="account-line"'), state === "sandbox", state);
    assert.equal(home.includes('/api/env?set=live'), state === "sandbox", state);
    if (state === "locked") assert.ok(mfa.includes('data-testid="mfa-locked"'));
    if (state === "enroll") {
      assert.equal(home.includes(challenge.otpauth), false);
      assert.ok(home.includes('data-testid="enroll-key"'));
      assert.equal((await draw({}, true)).includes('data-testid="enroll-key"'), false);
    }
    if (state === "backup") {
      assert.ok(home.includes('data-testid="backup-codes"'));
      assert.equal(cookie !== undefined && home.includes(cookie), true);
      assert.equal(cookie !== undefined && (await draw({}, true)).includes(cookie), false);
    }
    assert.match(devices, /Chrome，macOS[\s\S]*203\.0\.113\.1[\s\S]*這台裝置/);
  }
});

test("MGT-137 returns use the relevant sheet, field and existing status copy", async () => {
  const { page } = pageMock();
  const t = makeT("zh-TW"), draw = async (params: AccountParams) => render(await page.AccountSection({ session, params, v4 }));
  assert.match(await draw({ profile: "invalid" }), /<dialog[^>]*>[\s\S]*<input(?=[^>]*name="name")(?=[^>]*aria-invalid="true")[^>]*>[\s\S]*role="alert"/);
  assert.match(await draw({ profile: "stale" }), /<dialog[^>]*>[\s\S]*名稱已變更，請重新檢查後再儲存。/);
  assert.match(await draw({ error: "errors.mismatch" }), /<dialog[^>]*>[\s\S]*<input(?=[^>]*name="confirm")(?=[^>]*aria-invalid="true")[^>]*>[\s\S]*role="alert"/);
  assert.match(await draw({ error: "errors.weakPassword" }), /<dialog[^>]*>[\s\S]*<input(?=[^>]*name="password")(?=[^>]*aria-invalid="true")[^>]*>[\s\S]*role="alert"/);
  assert.match(await draw({ error: "errors.authInvalid" }), /<dialog[^>]*>[\s\S]*<input(?=[^>]*name="current")(?=[^>]*aria-invalid="true")[^>]*>[\s\S]*role="alert"/);
  assert.match(await draw({ error: "errors.authInvalid" }), /name="current"[^>]*>[^<]*<p class="b4-err" role="alert"[^>]*>密碼不正確。請再試一次。<\/p>/);
  assert.match(await draw({ error: "errors.generic" }), /class="b4-err" role="alert"/);
  assert.doesNotMatch(await draw({ error: "errors.generic" }), /<dialog/);
  assert.ok((await draw({ saved: "1" })).includes(t("i_saved")));
  assert.match(await draw({ saved: "devices" }), /role="status">密碼已更新[\s\S]*action="actionRevokeOthers"/);
  assert.doesNotMatch(await draw({ saved: "devices" }), /type="password"/);
  const loading = render(<v4.AccountLoadingV4 locale="zh-TW" />);
  assert.match(loading, /aria-busy="true"/);
  assert.doesNotMatch(loading, /<form|type="password"/);
});

test("PLT-61 a set-up whose time is over says so beside 「設定」; a wrong code in time keeps its field and sentence", async () => {
  const params: AccountParams = { enroll: "1", error: "errors.authInvalid" }, sentence = brandV3AcctCopy("zh-TW").setUpOver;
  const draw = async (read: AccountRead) => render(await pageMock(read).page.AccountSection({ session, params, v4 }));
  const over = await draw({ ...ready, setUpOver: true });
  assert.equal(over.split(sentence).length, 2); assert.match(over, /<dialog[^>]*>[\s\S]*role="alert"[^>]*>設定時間已過/);
  assert.match(over, /action="actionBeginMfa"/); assert.doesNotMatch(over, /驗證碼不正確|name="code"/);
  const wrong = await draw({ ...ready, challenge: { secret: "S".repeat(8), otpauth: "otpauth://test.invalid" } });
  assert.match(wrong, /name="code"/); assert.match(wrong, /驗證碼不正確，請再試一次。/); assert.ok(!wrong.includes(sentence));
});

test("MGT-137 devices use the existing browser families and fall back to the original text", () => {
  const unknown = makeT("zh-TW")("i_unknown_device");
  assert.equal(v4.accountDeviceLabel(chrome, unknown), "Chrome，macOS");
  assert.equal(v4.accountDeviceLabel("Mozilla/5.0 (iPhone) Version/18.0 Safari/604.1", unknown), "Safari，iPhone");
  assert.equal(v4.accountDeviceLabel("Custom/1.0", unknown), "Custom/1.0");
  assert.equal(v4.accountDeviceLabel("", unknown), unknown);
  assert.equal(v4.accountDeviceLabel(null, unknown), unknown);
});

test("MGT-137 in 4.0 the sentence about the name stands only beside its field, and the new password is called so", async () => {
  const { page } = pageMock();
  const draw = async (params: AccountParams, look: typeof v4 | undefined = v4) => render(await page.AccountSection({ session, params, v4: look }));
  const scope = "此名稱適用於你的整個帳號，Email 不會變更。";
  assert.equal((await draw({})).includes(scope), false);
  assert.equal((await draw({ panel: "name" })).split(scope).length, 2);
  const password = await draw({ panel: "password" });
  assert.match(password, /目前密碼[\s\S]*>新密碼<input/);
  const old = render(await page.AccountSection({ session, params: {} }));
  assert.equal(old.split(scope).length, 2);
  assert.doesNotMatch(old, /新密碼/);
});
