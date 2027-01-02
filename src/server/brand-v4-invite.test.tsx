import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { inviteBrandV3 } from "./invite-brand";

(globalThis as { React?: typeof React }).React = React;
const TOKEN = "synthetic-token-for-brand-4", CO = "安居物業", alias = "line-" + "a".repeat(24), PHONE = "iPhone Mobile Safari";
const real = createRequire(import.meta.url);

function load(file: string, mocks: Record<string, unknown>, rest: (name: string) => unknown) {
  const code = ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => mocks[name] ?? rest(name), exports);
  return exports;
}

/** The real page over the real invitation reader; only the connection and the request are made up. */
async function invitation() {
  const row: Record<string, unknown> = { kind: "tenant", status: "pending", unexpired: true, expires_at: new Date(Date.now() + 60_000), email: "lin@example.test",
    contact_email: null, org_id: "org", environment: "live", role: null, firm: CO, inviter: "Inviter", brand_v2: true, brand_v3: true, brand_v4: undefined };
  const now = { row, locked: false, trip: 1, line: true, card: true, elsewhere: false, colleague: false, agent: PHONE, places: ["中山路 1 號 302 室"], signing: null as null | object,
    session: null as null | { userId: string; email: string }, sql: [] as string[] };
  const connection = { query: async (sql: string) => { now.sql.push(sql); return sql.includes("FROM invitations i") ? { rows: [{ ...row }], rowCount: 1 } : { rows: [], rowCount: 0 }; } };
  const auth = load("./auth.ts", { "./db": { withClient: async (work: (c: typeof connection) => Promise<unknown>) => work(connection) },
    "./portal-invite": { hashInviteToken: () => "h", tokenInviteLocked: async () => now.locked, inviteAttemptLocked: async () => false, purgePortalInviteSecrets: async () => {}, portalShownEmail: () => row.email },
    "./invite-brand": { inviteBrandV3 }, "./team-invites": { teamInvitesAllowedForOrg: () => true } }, () => ({}));
  const page = load("../app/accept/[token]/page.tsx", {
    "next/headers": { headers: async () => new Headers({ "user-agent": now.agent }), cookies: async () => ({ get: () => undefined }) },
    "next/navigation": { redirect: (path: string) => { throw Error(path); } },
    "@/server/line/phone-return": { ...await import("./line/phone-return"), openPhoneReturn: () => ({ token: TOKEN, created: 0, trip: now.trip }) },
    "@/server/auth": auth,
    "@/server/session": { readSession: async () => now.session, requestPrefs: async () => ({ locale: "zh-TW" }) },
    "@/server/invite-identity": { describeInviteIdentity: async () => ({ places: now.places }), ownerInviteProperties: async () => now.places },
    "@/server/signing-invite": { describeInviteSigning: async () => now.signing },
    "@/server/line/tenant-entry": { lineInviteEntry: async () => now.line ? { persona: row.kind, orgId: "org" } : null, signedInElsewhere: async () => now.elsewhere, signedInAsStaff: async () => now.colleague },
    "@/server/line/card-gate": { lineCardEnabled: async () => now.card },
    "@/server/line/invite-handoff": { handoffSecretReady: () => true },
    "@/server/auth-actions": { actionAccept: async () => {}, actionAcceptInviteV3: async () => {} },
  }, name => real(name.startsWith("@/") ? fileURLToPath(new URL("../" + name.slice(2), import.meta.url)) : name));
  const accept = page.default as (props: object) => Promise<React.ReactNode>;
  const show = async (query: Record<string, string> = {}, token = TOKEN) =>
    renderToStaticMarkup(await accept({ params: Promise.resolve({ token }), searchParams: Promise.resolve(query) })).replaceAll("<!-- -->", "");
  return { now, show, describe: auth.describeInviteForPage as typeof import("./auth").describeInviteForPage };
}

/** Everything a person can fill in, tick or press, in order, with what it sends. Looks are left out. */
const controls = (html: string) => [...html.matchAll(/<(form|input|button|a)\b([^>]*)>(?:([^<]*)<\/(?:button|a)>)?/g)]
  .map(([, tag, attributes, text]) => `${tag}${attributes.replace(/ class="[^"]*"/, "")}>${text ?? ""}`)
  // Approved 4.0 wording: the drawing drops the question mark of 「忘記密碼？」.
  .map(line => line.replace(">忘記密碼？", ">忘記密碼"));
/** Every message that a screen reader announces, in order. */
const messages = (html: string) => [...html.matchAll(/<(\w+)\b[^>]* role="(alert|status)"[^>]*>(.*?)<\/\1>/g)].map(([, , role, text]) => `${role}: ${text.replace(/<[^>]+>/g, "")}`);
const solid = (html: string) => [...html.matchAll(/ class="([^"]*)"/g)].filter(([, names]) => ["b4-btn", "pri"].every(name => names.split(" ").includes(name))).length;
const withPublic = async <T,>(value: string | undefined, work: () => Promise<T>) => {
  const before = process.env.BRAND_V4_PUBLIC;
  if (value === undefined) delete process.env.BRAND_V4_PUBLIC; else process.env.BRAND_V4_PUBLIC = value;
  try { return await work(); } finally { if (before === undefined) delete process.env.BRAND_V4_PUBLIC; else process.env.BRAND_V4_PUBLIC = before; }
};

test("4.0 changes how the invitation looks: every field, tick, button, link and value is the one 3.0 has", async () => {
  const { now, show } = await invitation();
  let compared = 0, redirected = 0, said = 0;
  const either = (query: Record<string, string>, token: string) => show(query, token).catch((error: Error) => { assert.match(error.message, /^\/accept\//); return error.message; });
  for (const kind of ["tenant", "owner"]) for (const line of [true, false]) for (const card of [true, false]) for (const email of ["lin@example.test", ""])
    for (const [query, token, trip] of [[{}, TOKEN, 1], [{ mode: "create" }, TOKEN, 1], [{ mode: "signin" }, TOKEN, 1], [{ error: "weak" }, TOKEN, 1], [{ mode: "signin", error: "auth" }, TOKEN, 1],
      [{ line: "again" }, alias, 1], [{ line: "incomplete" }, alias, 2], [{ line: "incomplete" }, alias, 0], [{ mode: "create", error: "mismatch" }, alias, 2]] as [Record<string, string>, string, number][]) {
      Object.assign(now, { line, card, trip }); Object.assign(now.row, { kind, email });
      now.row.brand_v4 = undefined; const before = await either(query, token);
      now.row.brand_v4 = true; const after = await either(query, token);
      const label = JSON.stringify({ kind, line, card, email, query });
      if (!before.startsWith("<")) { assert.equal(after, before, label); redirected += 1; continue; }
      assert.ok(before.includes('class="inv-v3"') && !before.includes("b4-"), label);
      assert.ok(after.includes('data-testid="invite-accept-v4"') && !after.includes("inv-v3"), label);
      assert.deepEqual(controls(after), controls(before), label);
      assert.ok(controls(after).length >= 2, label);
      assert.deepEqual(messages(after), messages(before), label); said += messages(after).length;
      assert.ok(solid(after) <= 1, label);
      assert.equal(after.match(/<h1/g)?.length, 1, label);
      compared += 1;
    }
  assert.equal(compared + redirected, 144);
  assert.ok(compared > 120 && said > 40, `${compared} pages, ${said} messages`);
});

test("only the exact boolean true on a 3.0 company turns 4.0 on, and it costs no extra read", async () => {
  const { now, show, describe } = await invitation();
  const off = await show(), reads = now.sql.length;
  for (const value of [undefined, null, false, "true", 1, {}]) { now.row.brand_v4 = value; assert.equal(await show(), off, String(value)); }
  now.sql.length = 0; now.row.brand_v4 = true;
  assert.notEqual(await show(), off);
  assert.equal(now.sql.length, reads);
  assert.equal(now.sql.filter(sql => sql.includes("AS brand_v4")).length, 1);
  assert.equal((await describe(TOKEN)).page?.brandV4, true);
  now.row.brand_v3 = null;
  await withPublic("true", async () => assert.doesNotMatch(await show(), /b4-|inv-v3/, "4.0 never without 3.0"));
});

test("the first screen says who invites and which home, as drawn", async () => {
  const { now, show } = await invitation();
  now.row.brand_v4 = true;
  const first = await show();
  // Spec-Change: PLT-81 — the logo stands where the word stood (hub brand-4.0/logo-1229); its name is the same word.
  assert.match(first, /<p class="wm"><img src="\/brand\/v2\/logo\/lockup_zh_color\.svg" alt="租多啦" width="89" height="28"[^>]*><\/p><div class="b4-form"><h1 class="b4-h1"[^>]*>安居物業邀請你加入租多啦<\/h1>/);
  assert.match(first, /<dt>身分<\/dt><dd>租客，中山路 1 號 302 室<\/dd>/);
  const email = await show({ mode: "create" });
  assert.match(email, /<h1 class="b4-h1"[^>]*>加入安居物業<\/h1>/);
  assert.match(email, /<small class="b4-help">至少 8 個字元，同時包含英文字母與數字。<\/small>/);
  assert.doesNotMatch(await show({ mode: "signin" }), /至少 8 個字元/);
  assert.match(await show({ mode: "create", error: "mismatch" }), /<div class="b4-err" role="alert" data-testid="invite-v3-error">[^<]+</);
  now.places = []; now.signing = { property: "信義路 2 樓", signBy: new Date("2027-01-05T04:00:00Z"), timezone: "Asia/Taipei" };
  const signing = await show();
  assert.match(signing, /<h1[^>]*>安居物業邀請你加入租多啦並簽署租約<\/h1>/);
  assert.match(signing, /<dt>簽署期限<\/dt><dd>[^<]*1[^<]*5[^<]*<\/dd>/);
  assert.match(signing, /加入後將直接進入簽署步驟。/);
});

test("signed in as somebody else: the same way out, and neither Email", async () => {
  const { now, show } = await invitation();
  now.session = { userId: "u", email: "other@example.test" };
  const before = await show();
  now.row.brand_v4 = true;
  const after = await show();
  assert.deepEqual(controls(after), controls(before));
  assert.match(after, /你目前登入的是另一個帳號。請先登出，再繼續加入安居物業。/);
  assert.doesNotMatch(after, /example\.test|<input/);
});

test("PLT-76-AC13 signed in as a colleague: another Email after signing out, or the company corrects the invitation", async () => {
  const { now, show } = await invitation();
  now.session = { userId: "u", email: "lin@example.test" }; now.colleague = true;
  for (const v4 of [undefined, true]) for (const [kind, name] of [["tenant", "租客"], ["owner", "屋主"]]) {
    Object.assign(now.row, { brand_v4: v4, kind, email: "lin@example.test" });
    const fixed = await show();
    assert.match(fixed, new RegExp(`<p data-testid="portal-other-account">你目前使用的是管理方帳號，暫時無法用同一個帳號加入為${name}。請聯絡安居物業更正邀請的 Email。更正後請使用新的邀請連結。</p>`));
    assert.doesNotMatch(fixed, /<form|<button|<input|example\.test/);
    now.row.email = "";
    const open = await show();
    assert.match(open, new RegExp(`你目前使用的是管理方帳號，暫時無法用同一個帳號加入為${name}。請改用其他 Email 加入，邀請仍然有效。</p><p[^>]*>將先登出目前的帳號。</p><form action="/api/auth/sign-out\\?next=[^"]*" method="post"><button[^>]*>改用其他 Email</button></form>`));
    assert.doesNotMatch(open, /<input|example\.test/);
    // After the right password on this page.
    now.colleague = false; now.session = null;
    const refused = await show({ mode: "signin", error: "staff_account" });
    assert.match(refused, new RegExp(`role="alert"[^>]*>你目前使用的是管理方帳號，暫時無法用同一個帳號加入為${name}。請改用其他 Email 加入，邀請仍然有效。</div><button[^>]*>改用其他 Email</button>`));
    now.row.email = "lin@example.test";
    assert.doesNotMatch(await show({ mode: "signin", error: "staff_account" }), /改用其他 Email/);
    now.colleague = true; now.session = { userId: "u", email: "lin@example.test" };
  }
});

test("a dead link and a lost window know no company, so they follow the site-wide switch and name nobody", async () => {
  const { now, show } = await invitation();
  const { phoneReturnFallback } = await import("./line/phone-return");
  const lost = () => show({}, phoneReturnFallback.slice("/accept/".length));
  now.row.brand_v4 = true;
  for (const status of ["revoked", "accepted"]) for (const kind of ["tenant", "owner"]) {
    Object.assign(now.row, { status, kind });
    for (const value of [undefined, "false", "1"]) await withPublic(value, async () => assert.doesNotMatch(await show() + await lost(), /b4-/));
    await withPublic("true", async () => {
      const html = await show();
      assert.match(html, /<h1 class="b4-h1">加入連結已失效<\/h1><p data-testid="invite-state">請向管理公司索取新的連結。<\/p>/);
      assert.match(html, /<a class="b4-lk" href="\/login">已有帳號？登入<\/a>/);
      assert.ok(![CO, "Inviter", "example.test", TOKEN].some(word => html.includes(word)) && solid(html) === 0);
    });
  }
  await withPublic("true", async () => {
    assert.match(await lost(), /<h1 class="b4-h1">登入尚未完成<\/h1><p>LINE 開啟了另一個視窗，無法在這裡繼續。<\/p><p>請重新打開原本的連結/);
    now.locked = true;
    const wait = await show();
    assert.match(wait, /嘗試次數過多，請 15 分鐘後再試/);
    assert.doesNotMatch(wait, /已失效|索取新的連結/, "a state that passes by itself isn't called dead");
  });
});
