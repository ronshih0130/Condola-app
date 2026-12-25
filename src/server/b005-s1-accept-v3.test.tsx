// B-005 S1 — R14-ACCEPT on Brand 3.0 (PLT-56-AC1, AC5, AC6, AC7; R10-JOIN-DEAD). Unit and source checks.
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { InviteAcceptV3 } from "../components/v3/invite/invite-accept";
import { InviteShellV3 } from "../components/v3/invite/invite-shell";
import { InviteOtherAccountV3 } from "../components/v3/invite/invite-states";
import { bootstrapLineInvite, createInviteHandoff, mintLineInvite, preparePhoneInvite, runLineInvite, startLineInvite, type HandoffAnchorState } from "../components/line-invite-entry";
import { acceptInviteV3Core, type InviteAcceptV3Deps } from "./invite-accept-v3";
import { ConsentGateForm } from "../components/consent-check";
import { inviteConsentNextOn } from "./line/login-link";
import { inviteAcceptCopy } from "../i18n/lanes/brand-v3-invite-accept";
import { inviteBrandV3 } from "./invite-brand";
import { makeT } from "../i18n";
import { inviteJoinPanel } from "./line/invite-join-panel";
import { inviteStateMessageKey } from "./team-invites";
import { Client } from "pg";
import { lineCardEnabled } from "./line/card-gate";
import type { EntryAdmission } from "./line/entry";
import ts from "typescript";

const TOKEN = "T".repeat(43);
const noop = async () => {};
const base = {
  shown: "x", locale: "zh-TW" as const, token: TOKEN, action: noop, lead: "安居物業邀請你加入租多啦", identity: "租客・信義路 2 樓",
  email: "tenant@example.com", collectEmail: false, initialMode: null, error: "", company: "安居物業",
};
// LegalConsentCheckbox and PendingSubmit rely on the automatic JSX runtime; tsx uses the classic one.
(globalThis as typeof globalThis & { React?: typeof React }).React = React;
const render = (props: Partial<Parameters<typeof InviteAcceptV3>[0]> = {}) =>
  renderToStaticMarkup(<InviteAcceptV3 {...base} line={{ orgId: "org-1", persona: "tenant" }} {...props} />);
const count = (html: string, needle: string) => html.split(needle).length - 1;

test("B005-S1 T-S1-7 inviteBrandV3 follows brandV3ReadForOrg exactly (env × org v2 × org v3)", () => {
  for (const env of [{ BRAND_V2: "true" }, {}, { BRAND_V2: "1" }]) {
    for (const v2 of [true, null, "true"] as unknown[]) {
      for (const v3 of [true, null, "true", false] as unknown[]) {
        const expected = (env.BRAND_V2 === "true" || v2 === true) && v3 === true;
        assert.equal(inviteBrandV3({ v2, v3 }, env), expected, JSON.stringify({ env, v2, v3 }));
      }
    }
  }
  assert.equal(inviteBrandV3({ v2: null, v3: true }, { BRAND_V2: "true" }), true);
});

test("PLT-56-AC1 T-S1-1 ready card: LINE solid, Email outline, multi-login line, sign-in text; no phone button", () => {
  const html = render();
  const copy = inviteAcceptCopy("zh-TW");
  assert.match(html, /class="inv-v3-btn pri"[^>]*data-testid="invite-v3-line"[^>]*>用 LINE 加入</);
  assert.match(html, /class="inv-v3-btn sec"[^>]*data-testid="invite-v3-email"[^>]*>用 Email 加入</);
  // Spec-Change: PLT-75 — there is no 「登入方式」 page yet, so the invitation no longer promises one.
  assert.ok(html.includes(copy.existing) && !html.includes("登入方式") && !html.includes("Sign-in methods"));
  assert.ok(html.includes("身分") && html.includes("租客・信義路 2 樓") && html.includes("安居物業邀請你加入租多啦"));
  assert.equal(html.includes("用手機加入"), false, "Ron PR-070 OQ-2: hidden until phone login");
  assert.equal(count(html, 'class="inv-v3-btn pri"'), 1, "one solid button");
});

test("PLT-56-AC5 no LINE entry: 「用 Email 加入」 is the solid button and nothing else changes", () => {
  const html = render({ line: null });
  assert.equal(html.includes("用 LINE 加入"), false);
  assert.match(html, /class="inv-v3-btn pri"[^>]*data-testid="invite-v3-email"/);
  assert.equal(count(html, 'class="inv-v3-btn pri"'), 1);
  assert.ok(html.includes(inviteAcceptCopy("zh-TW").existing));
});

// Spec-Change: PLT-81-AC2 — the button says what the press does: it sends a code. The steps are chosen by the form, not by a hidden field.
test("PLT-56-AC6 / PLT-81-AC2 create mode expands Email, 密碼 twice, consent and 「寄送驗證碼」 in the same card", () => {
  const html = render({ initialMode: "create" });
  assert.match(html, /data-testid="invite-v3-form-create"/);
  for (const id of ["invite-v3-email-input", "invite-v3-password", "invite-v3-confirm", "invite-v3-consent"]) assert.ok(html.includes(`data-testid="${id}"`), id);
  assert.match(html, /data-testid="invite-v3-submit"[^>]*>寄送驗證碼</);
  assert.equal(html.includes("建立帳號並加入"), false);
  assert.ok(html.includes("會寄 6 位數驗證碼到這個 Email，確認是你本人。"));
  assert.ok(html.includes("至少 8 個字元，同時包含英文字母與數字。"));
  assert.equal(html.includes("Condola 帳號"), false);
  assert.match(html, /data-testid="invite-v3-submit"[^>]*>|disabled=""[^>]*data-testid="invite-v3-submit"/);
  assert.match(html, /<button[^>]*disabled=""[^>]*data-testid="invite-v3-submit"/, "submit waits for consent");
  assert.equal(html.includes("/login?next"), false);
});

test("PLT-56-AC6 sign-in mode expands Email and 密碼 with 「登入並加入」; no confirm or consent", () => {
  const html = render({ initialMode: "signin" });
  assert.ok(html.includes("登入並加入"));
  assert.equal(html.includes('name="confirm"'), false);
  assert.equal(html.includes('name="consent"'), false);
  assert.match(html, /<input type="hidden" name="mode" value="signin"\/>/);
  assert.ok(html.includes('href="/forgot"'));
});

// Spec-Change: PLT-81-AC2 — the line under the Email says that a code goes there.
test("PLT-56-AC6 collect-email invites get an editable Email field with the hint; errors show in the card", () => {
  const html = render({ initialMode: "create", collectEmail: true, email: "", error: "兩次密碼不一致。請再輸入一次。" });
  assert.match(html, /<input class="inv-v3-inp" type="email" required="" autoComplete="email"[^>]*name="email" value=""\/>/);
  assert.equal(html.includes("readOnly"), false);
  assert.equal(html.includes("這不是我的 Email"), false, "their own address: they can change it");
  assert.ok(render({ initialMode: "create" }).includes("這不是我的 Email"));
  assert.match(html, /role="alert" data-testid="invite-v3-error">兩次密碼不一致/);
});

test("T-S1-5 the token appears only in the expanded form's hidden input, never in an href or a new URL", () => {
  assert.equal(render().includes(TOKEN), false, "collapsed card has no token");
  for (const mode of ["create", "signin"] as const) {
    const html = render({ initialMode: mode });
    assert.equal(count(html, TOKEN), 1, mode);
    assert.ok(html.includes(`<input type="hidden" name="token" value="${TOKEN}"/>`), mode);
    assert.doesNotMatch(html, new RegExp(`(href|action)="[^"]*${TOKEN}`));
  }
});

// Spec-Change: #490 — R10-JOIN-DEAD company sentence removed (CoS 12/07); dead links use the generic web line.
// The former PLT-56-AC1 R10-JOIN-DEAD component test is replaced by the #490 regression below.

// Spec-Change: 20-build/specs/B-033.md:34 — the page says the approved sentence and names no account at all: no Email field, no name.
test("PLT-56-AC7 / PLT-76-AC11 another signed-in account: the approved sentence, the sign-out button, and nobody's name or Email", () => {
  for (const [locale, sentence, button] of [
    ["zh-TW", "你目前登入的是另一個帳號。請先登出，再繼續加入安居物業。", "登出並繼續"],
    ["en", "You are signed in to a different account. Please sign out first, then continue joining 安居物業.", "Sign out and continue"],
  ] as const) {
    const html = renderToStaticMarkup(<InviteOtherAccountV3 locale={locale} company="安居物業" signOutAction="/api/auth/sign-out?next=%2Faccept%2Fx" />);
    assert.ok(html.includes(`data-testid="portal-other-account">${sentence}<`), locale);
    assert.ok(html.includes(`data-testid="portal-sign-out-continue">${button}<`), locale);
    assert.ok(html.includes('data-testid="portal-invite-title"') && html.includes('class="inv-v3"'));
    assert.doesNotMatch(html, /portal-email|<input|@/);
  }
});

test("Round 16 tone: S1's new strings use the approved formal versions and 你, never 您", () => {
  const zh = inviteAcceptCopy("zh-TW");
  // Spec-Change: #490 — R10-JOIN-DEAD company sentence removed (CoS 12/07); dead links use the generic web line.
  assert.equal(zh.existing, "已有帳號？登入後加入");
  assert.equal(Object.values(zh).some((value) => value.includes("您")), false);
  const shell = renderToStaticMarkup(<InviteShellV3 brand="租多啦" context="安居物業邀請你" title="加入安居物業"><p>x</p></InviteShellV3>);
  assert.ok(shell.includes('href="/brand/v3/invite-accept.css"'));
});

test("T-S1-10 startLineInvite: each failure point throws; success posts the token in the body and assigns the flow URL", async () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = { fetch: g.fetch, document: g.document, window: g.window };
  const calls: { url: string; body?: string }[] = [];
  let assigned = "";
  const run = async (opts: { bootstrapOk?: boolean; cookie?: string; flowsOk?: boolean; flow?: string }) => {
    calls.length = 0; assigned = "";
    g.document = { cookie: opts.cookie ?? "condola_line_csrf=abc" };
    g.window = { location: { assign: (url: string) => { assigned = url; } } };
    g.fetch = async (url: string, init?: { body?: string }) => {
      calls.push({ url, body: init?.body });
      if (url.startsWith("/t/liff") || url.startsWith("/o/liff")) return { ok: opts.bootstrapOk ?? true };
      return { ok: opts.flowsOk ?? true, json: async () => ({ flow: opts.flow ?? "F".repeat(43) }) };
    };
    return startLineInvite({ token: TOKEN, orgId: "org-1", persona: "tenant" });
  };
  try {
    await assert.rejects(run({ bootstrapOk: false }));
    await assert.rejects(run({ cookie: "" }));
    await assert.rejects(run({ flowsOk: false }));
    await assert.rejects(run({ flow: "bad" }));
    assert.equal(assigned, "");
    await run({});
    assert.equal(assigned, `/api/line/login/start?flow=${"F".repeat(43)}`);
    assert.equal(calls.some((c) => c.url.includes(TOKEN)), false, "token never in a URL");
    assert.ok(JSON.parse(calls[1].body ?? "{}").inviteToken === TOKEN);
  } finally {
    g.fetch = saved.fetch; g.document = saved.document; g.window = saved.window;
  }
});

test("T-OFF-1 the v2 accept page JSX is byte-identical to base and the 3.0 branch is gated on the org's brand_v3", () => {
  const page = readFileSync(new URL("../app/accept/[token]/page.tsx", import.meta.url), "utf8");
  const start = page.indexOf('  return (\n    <div className="auth-wrap">\n      <AuthBrand name={t("i_brand")} v2={brandV2Enabled()} />\n      {invite.state === "ready"');
  const end = page.indexOf("function needsTeamConsent");
  assert.ok(start > 0 && end > start);
  // Spec-Change: CoS staging E2E 12/09 (tenant privacy, Ron 12/08): the v2 wrong-account card masks the invitee's
  // email (maskInviteEmail) in its read-only field and sentence; nothing else in the v2 markup changed.
  // Spec-Change: PLT-75-AC3 — only sign-out and the hidden return address may differ on alias recovery.
  const legacy = page.slice(start, end).replace('/accept/${address}', '/accept/${token}')
    .replace('            {slot ? <input type="hidden" name="lineReturn" value={address} /> : null}\n', "");
  assert.equal(createHash("sha256").update(legacy).digest("hex"),
    "a157132980aa76e8957d185c17a7a3777d7526308bf3793d8d37c900cb9bb1f0", "v2 markup changed");
  const branch = page.slice(page.indexOf("if (invitePage?.brandV3 === true) {"), start);
  assert.ok(branch.length > 0);
  assert.match(branch, /describeInviteIdentity\(token, invite\.kind, inviteMeta\)/);
  assert.equal(page.slice(0, page.indexOf("if (invitePage?.brandV3 === true) {")).includes("describeInviteIdentity("), false,
    "identity is read only on the 3.0 path");
  const line = readFileSync(new URL("../components/line-invite-entry.tsx", import.meta.url), "utf8");
  assert.ok(line.includes('return <div><button className="btn block" type="button" disabled={busy} onClick={begin}>{copy.bind}</button>{failed ? <p role="status">{copy.unavailable}</p> : null}</div>;'));
});

test("T-OUT-1 the 3.0 accept files reach no sender", () => {
  for (const rel of ["../components/v3/invite/invite-accept.tsx", "../components/v3/invite/invite-shell.tsx", "../components/v3/invite/invite-states.tsx",
    "./invite-identity.ts", "./invite-brand.ts", "./invite-accept-v3.ts", "../i18n/lanes/brand-v3-invite-accept.ts"]) {
    const src = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.doesNotMatch(src, /sendMail|\/sms\/|twilio|TWILIO_|notification-delivery|line\/transport|pushMessage/i, rel);
  }
  const actions = readFileSync(new URL("./auth-actions.ts", import.meta.url), "utf8");
  const v3 = actions.slice(actions.indexOf("export async function actionAcceptInviteV3"), actions.indexOf("export async function actionDescribeTeamJoin"));
  assert.ok(v3.length > 0);
  assert.doesNotMatch(v3, /sendMail|sms|twilio|TWILIO_|produceNotificationEvent|transport/i);
});

// ---- Codex S1 review r1 follow-ups (S1-R01…R04) ----

function form(values: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}
function deps(page: { brandV3: boolean } | null | "throw", calls: string[], view: Record<string, unknown> = { state: "ready", kind: "tenant", email: "a@example.com", firm: "F", collectEmail: false }) {
  return {
    meta: async () => ({ ua: "t", ip: "203.0.113.1" }),
    currentEmail: async () => "",
    describe: (async () => {
      calls.push("describe");
      if (page === "throw") throw new Error("db");
      return { view, page: page ? { orgId: "o", firm: "F", ...page } : null };
    }) as unknown as InviteAcceptV3Deps["describe"],
    accept: (async (...args: unknown[]) => {
      calls.push(`accept:${JSON.stringify(args.slice(7))}`);
      return { ok: true, token: "session-token", role: null, kind: "tenant", destination: "/t" };
    }) as unknown as InviteAcceptV3Deps["accept"],
  } satisfies InviteAcceptV3Deps;
}

test("S1-R01 the 3.0 action accepts only when the invitation's org has brand_v3 ON (OFF and lookup failure fail closed)", async () => {
  const fields = { token: TOKEN, mode: "signin", password: "Fresh1234" };
  for (const page of [{ brandV3: false }, null, "throw"] as const) {
    const calls: string[] = [];
    const outcome = await acceptInviteV3Core(form(fields), deps(page, calls));
    assert.deepEqual(outcome, { kind: "redirect", to: `/accept/${TOKEN}` }, JSON.stringify(page));
    assert.equal(calls.some((call) => call.startsWith("accept")), false, "no acceptance with brand_v3 OFF");
  }
  const calls: string[] = [];
  const team = await acceptInviteV3Core(form(fields), deps({ brandV3: true }, calls, { state: "ready", kind: "team_member" }));
  assert.deepEqual(team, { kind: "team" });
  assert.equal(calls.includes("describe") && !calls.some((call) => call.startsWith("accept")), true);
});

// Spec-Change: PLT-81-AC1/AC4 — a new account takes the steps of join-by-code.ts (join-email-code.integration.test.ts).
test("PLT-81-AC1 a form without the code step is loaded anew before anything is read, and accepts nothing", async () => {
  const calls: string[] = [];
  assert.deepEqual(await acceptInviteV3Core(form({ token: TOKEN, mode: "create", password: "Fresh1234", confirm: "Fresh1234", consent: "on" }), deps({ brandV3: true }, calls)),
    { kind: "redirect", to: `/accept/${TOKEN}?mode=create&error=terms` });
  assert.deepEqual(calls, []);
});

test("PLT-56-AC6 / PLT-81-AC2 asking for a code needs consent, matching passwords, a good one and a name before anything is read", async (t) => {
  const { joinByCode } = await import("./join-by-code");
  // No database and no mail in this test: anything read or sent would throw.
  const context = { meta: { ua: null, ip: null }, sessionEmail: "", locale: "zh-TW" as const, held: null, mail: async () => assert.fail("no mail") };
  const good = { step: "send" as const, token: TOKEN, password: "Fresh1234", confirm: "Fresh1234", consent: true, shown: "", code: "" };
  for (const [change, error] of [[{ consent: false }, "consent"], [{ confirm: "Other1234" }, "mismatch"], [{ password: "short1", confirm: "short1" }, "weak"], [{ name: " " }, "required"]] as const) {
    const calls = t.mock.method(Client.prototype, "connect", async () => assert.fail("nothing is read"));
    assert.deepEqual(await joinByCode({ ...good, ...change }, context), { answer: { step: "form", error } });
    assert.equal(calls.mock.callCount(), 0);
    calls.mock.restore();
  }
});

test("S1-R03 「登入並加入」 passes sign-in only (never creates an account) and needs no confirm or consent", async () => {
  const calls: string[] = [];
  const outcome = await acceptInviteV3Core(form({ token: TOKEN, mode: "signin", password: "Fresh1234" }), deps({ brandV3: true }, calls));
  assert.equal(outcome.kind, "session");
  assert.deepEqual(calls, ["describe", "accept:[false,true]"], "sign-in only, no code");
});

test("S1-R04 T-S1-10 both LINE buttons share runLineInvite: busy while starting, failed and retryable on error", async () => {
  const log: string[] = [];
  const setBusy = (value: boolean) => log.push(`busy:${value}`);
  const setFailed = (value: boolean) => log.push(`failed:${value}`);
  await runLineInvite(async () => { throw new Error("x"); }, setBusy, setFailed);
  assert.deepEqual(log, ["busy:true", "failed:false", "failed:true", "busy:false"]);
  log.length = 0;
  await runLineInvite(async () => {}, setBusy, setFailed);
  assert.deepEqual(log, ["busy:true", "failed:false"], "success keeps the button busy while the page navigates");
  const v2 = readFileSync(new URL("../components/line-invite-entry.tsx", import.meta.url), "utf8");
  const v3 = readFileSync(new URL("../components/v3/invite/invite-accept.tsx", import.meta.url), "utf8");
  assert.match(v2, /await runLineInvite\(\(\) => startLineInvite\(\{ token, orgId, persona \}\), setBusy, setFailed\);/);
  assert.match(v3, /await runLineInvite\(\(\) => startLineInvite\(\{ token, orgId: line\.orgId, persona: line\.persona \}\), setBusy, setFailed\);/);
  assert.match(v3, /disabled=\{busy\} onClick=\{joinWithLine\}/);
});

test("S1-R02 PLT-56-AC7 /consent/portal shows the 3.0 card only behind the 3.0 marker; v2 markup unchanged", () => {
  const page = readFileSync(new URL("../app/consent/portal/page.tsx", import.meta.url), "utf8");
  const v2 = page.slice(page.indexOf('  return (\n    <div className="auth-wrap">'));
  assert.equal(createHash("sha256").update(v2).digest("hex"), "74f50b53f3d230fe81c8b4f4b8bfd5f899dd33bc3a74164daa9b042b4e227ffc");
  assert.match(page, /const v3 = params\.v === "3" \? await inviteConsentBrand\(session\.orgId\) : null;/);
  assert.ok(page.indexOf("consentCoversCurrent(await readConsent(session.userId))") < page.indexOf("inviteConsentBrand("), "consent still enforced first");
  const actions = readFileSync(new URL("./auth-actions.ts", import.meta.url), "utf8");
  assert.match(actions, /redirect\(`\/consent\/portal\?next=\$\{encodeURIComponent\(next\)\}&v=3`\);/);
  assert.match(page, /titleKey="i_portal_consent_title" marker="3" \/>/, "the 3.0 card posts the marker back");
  const consentActions = readFileSync(new URL("./consent-actions.ts", import.meta.url), "utf8");
  assert.match(consentActions, /&error=consent\$\{formData\.get\("v"\) === "3" \? "&v=3" : ""\}/, "a consent error keeps the marker");
});

// Spec-Change: PLT-81-AC1/AC4 — the consent belongs to the code and is saved with the account.
test("S1-R05 / PLT-81-AC1 actionAccept passes neither a code nor a consent record, and leaves a 3.0 company to its own form", () => {
  const actions = readFileSync(new URL("./auth-actions.ts", import.meta.url), "utf8");
  const legacy = actions.slice(actions.indexOf("export async function actionAccept("), actions.indexOf("function teamLinkFailure"));
  const call = legacy.slice(legacy.indexOf("acceptInvite("), legacy.indexOf(");", legacy.indexOf("acceptInvite(")));
  assert.equal(call.split("\n").filter((line) => line.trim().endsWith(",")).length, 8, "actionAccept passes exactly today's eight arguments");
  assert.ok(legacy.indexOf("if (company?.brandV3) redirect(") > 0 && legacy.indexOf("if (company?.brandV3) redirect(") < legacy.indexOf("acceptInvite("));
  const auth = readFileSync(new URL("./auth.ts", import.meta.url), "utf8");
  assert.match(auth, /if \(page\?\.brandV3 === true && !signInOnly && !proof\) return \{ ok: false as const, error: "code" as const, kind: view\.kind \};\n    return acceptPortalInvite\(/);
  assert.match(auth, /if \(proof\) await saveProvedJoinOn\(client, userId, proof, "portal"\);/);
});

test("S1-R02 ConsentGateForm markup is unchanged without the marker and adds one hidden field with it", () => {
  const without = renderToStaticMarkup(<ConsentGateForm shown="x" action={async () => {}} variant="portal" next="/t" titleKey="i_portal_consent_title" />);
  const withMarker = renderToStaticMarkup(<ConsentGateForm shown="x" action={async () => {}} variant="portal" next="/t" titleKey="i_portal_consent_title" marker="3" />);
  assert.equal(without.includes('name="v"'), false);
  assert.equal(withMarker.replace('<input type="hidden" name="v" value="3"/>', ""), without);
});

test("S1-R02 a LINE invite join that needs consent keeps the 3.0 marker only when the org has brand_v3", async () => {
  const flow = { persona: "tenant" as const, return_path: "/t", org_id: "11111111-1111-4111-8111-111111111111" };
  const client = (consent: unknown, flags: { v2: unknown; v3: unknown } | undefined, seen: string[]) => ({
    query: async (sql: string) => {
      seen.push(sql.includes("public.consents") ? "consents" : sql.includes("public.organizations") ? "flags" : "other");
      return { rows: sql.includes("public.consents") ? (consent ? [consent] : []) : flags ? [flags] : [] };
    },
  }) as unknown as import("pg").Client;
  const seen: string[] = [];
  assert.equal(await inviteConsentNextOn(client(null, { v2: true, v3: true }, seen), "u", flow), "/consent/portal?next=%2Ft&v=3");
  assert.equal(await inviteConsentNextOn(client(null, { v2: true, v3: false }, seen), "u", flow), "/consent/portal?next=%2Ft");
  assert.equal(await inviteConsentNextOn(client(null, undefined, seen), "u", flow), "/consent/portal?next=%2Ft");
  const current: string[] = [];
  const record = { accepted_at: "2099-01-01T00:00:00Z", terms_version: "x", privacy_version: "y", source: "portal" };
  const next = await inviteConsentNextOn(client(record, { v2: true, v3: true }, current), "u", flow);
  if (next === "/t") assert.deepEqual(current, ["consents"], "consent current: no flag read");
});

// Spec-Change: PLT-59 PR 3 round 2 — proof-only bootstrap and native form submit.
test("PLT-59 bootstrap on load establishes proof only; never calls mint or navigates", async () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = { fetch: g.fetch, document: g.document, window: g.window };
  const calls: string[] = [];
  try {
    const doc = { cookie: "" };
    g.document = doc;
    g.window = { location: { assign: () => assert.fail("bootstrap must not navigate") } };
    g.fetch = async (path: string, init?: { body?: string }) => {
      calls.push(path);
      if (path.startsWith("/t/liff")) return { ok: true, url: "https://example.test/liff?portal=tenant" };
      assert.equal(path, "/api/line/entry", "no mint request");
      assert.deepEqual(JSON.parse(init?.body ?? "{}"), { query: "portal=tenant&org=org-1", csrf: "" });
      doc.cookie = "condola_line_csrf=synthetic";
      return { ok: true };
    };
    assert.equal(await bootstrapLineInvite({ orgId: "org-1" }), "synthetic");
    assert.deepEqual(calls, ["/t/liff?org=org-1", "/api/line/entry"]);
    calls.length = 0;
    assert.equal(await bootstrapLineInvite({ orgId: "org-1" }), "synthetic");
    assert.deepEqual(calls, ["/t/liff?org=org-1"]);
  } finally {
    g.fetch = saved.fetch; g.document = saved.document; g.window = saved.window;
  }
});

// Spec-Change: docs/plt59/fix2-handoff.md, Round 6 B1.
test("PLT-59 pre-minted anchor has no href until validated; direct tap uses native navigation", async () => {
  const { HandoffAnchor } = await import("../components/v3/invite/invite-accept");
  const initial = render({ line: { orgId: "org-1", persona: "tenant", handoff: true } });
  const anchor = initial.match(/<a[^>]*data-testid="invite-v3-line"[^>]*>/)?.[0];
  assert.ok(anchor);
  assert.match(anchor, /aria-disabled="true"/);
  assert.doesNotMatch(anchor, /href=/);
  const url = "https://liff.line.me/1234567890-Shared?handoff=" + "A".repeat(43);
  let taps = 0;
  const element = HandoffAnchor({ href: url, label: "用 LINE 加入", onTap: () => { taps++; } });
  assert.equal(element.type, "a");
  assert.equal(element.props.href, url);
  assert.equal(element.props["aria-disabled"], undefined);
  element.props.onClick();
  assert.equal(taps, 1);
  const source = readFileSync("src/components/v3/invite/invite-accept.tsx", "utf8");
  const card = source.slice(source.indexOf("export function HandoffAnchor"), source.indexOf("export type InviteAcceptMode"));
  assert.doesNotMatch(card, /location\s*\.\s*(?:assign|href|replace)|window\s*\.\s*open|<form|onSubmit/);
  const controller = readFileSync("src/components/line-invite-entry.tsx", "utf8");
  const anchorPath = controller.slice(controller.indexOf("export function createInviteHandoff"), controller.indexOf("/** Legacy JSON callers"));
  assert.doesNotMatch(anchorPath, /location\s*\.\s*(?:assign|href|replace)|window\s*\.\s*open/);
});

test("PLT-59 JSON pre-mint bootstraps proof and rejects invalid URL or refusal", async () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = { fetch: g.fetch, document: g.document };
  const url = "https://liff.line.me/1234567890-Shared?handoff=" + "A".repeat(43);
  let destination: unknown = url, ok = true, calls = 0;
  try {
    g.document = { cookie: "condola_line_csrf=fixture" };
    g.fetch = async (path: string, init?: { body?: string }) => {
      if (path.startsWith("/t/liff")) return { ok: true };
      calls++;
      assert.equal(path, "/api/line/flows");
      assert.deepEqual(JSON.parse(init?.body ?? "{}"), { purpose: "invite", inviteToken: TOKEN, csrf: "fixture", handoff: "true" });
      return { ok, json: async () => ({ handoffUrl: destination }) };
    };
    assert.equal(await mintLineInvite({ token: TOKEN, orgId: "org-1" }), url);
    destination = "https://example.test/";
    await assert.rejects(mintLineInvite({ token: TOKEN, orgId: "org-1" }));
    destination = url + "\n";
    await assert.rejects(mintLineInvite({ token: TOKEN, orgId: "org-1" }));
    destination = url; ok = false;
    await assert.rejects(mintLineInvite({ token: TOKEN, orgId: "org-1" }));
    assert.equal(calls, 4);
  } finally { g.fetch = saved.fetch; g.document = saved.document; }
});

test("PLT-59 visibility refresh after 12 minutes only, single-flight, disabled during mint and failure", async () => {
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  let time = 0, calls = 0, state: HandoffAnchorState = { href: null, failed: false };
  const first = "https://liff.line.me/1234567890-Shared?handoff=" + "A".repeat(43);
  const second = "https://liff.line.me/1234567890-Shared?handoff=" + "B".repeat(43);
  let complete!: (href: string) => void;
  const controller = createInviteHandoff(() => { calls++; return new Promise(resolve => { complete = resolve; }); }, () => time);
  const publish = (next: HandoffAnchorState) => { state = next; };
  let disconnect = controller.connect(doc, publish);
  disconnect(); disconnect = controller.connect(doc, publish); // Strict Mode effect replay.
  assert.equal(calls, 1);
  assert.equal(state.href, null);
  complete(first); await Promise.resolve();
  assert.equal(state.href, first);
  const change = () => doc.dispatchEvent(new Event("visibilitychange"));
  time = 12 * 60 * 1000 - 1; change(); assert.equal(calls, 1);
  time++; doc.visibilityState = "hidden"; change(); assert.equal(calls, 1);
  doc.visibilityState = "visible"; change(); change(); assert.equal(calls, 2);
  assert.deepEqual(state, { href: null, failed: false });
  complete(second); await Promise.resolve();
  assert.equal(state.href, second);
  change(); assert.equal(calls, 2);
  time += 12 * 60 * 1000; change(); assert.equal(calls, 3);
  complete("https://example.test/"); await Promise.resolve();
  assert.deepEqual(state, { href: null, failed: true });
  change(); assert.equal(calls, 3);
  disconnect();
});

test("PLT-59 expired href is dropped on visible return; explicit refresh failure offers fallback", async () => {
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  let time = 0, calls = 0, state: HandoffAnchorState = { href: null, failed: false };
  let fail!: () => void;
  const first = "https://liff.line.me/1234567890-Shared?handoff=" + "A".repeat(43);
  const controller = createInviteHandoff(() => ++calls === 1 ? Promise.resolve(first) :
    new Promise((_resolve, reject) => { fail = () => reject(Error("network")); }), () => time);
  const disconnect = controller.connect(doc, value => { state = value; });
  await Promise.resolve();
  assert.equal(state.href, first);
  time = 15 * 60 * 1000;
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(calls, 1); // No automatic mint after expiry.
  assert.deepEqual(state, { href: null, failed: false, needsRefresh: true });
  assert.equal(controller.activate(null), false);
  assert.equal(calls, 2);
  fail(); await Promise.resolve();
  assert.deepEqual(state, { href: null, failed: true, needsRefresh: true });
  disconnect();
});

test("PLT-75 AC7 only the hourly LINE limit shows the paused sentence", async () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = { fetch: g.fetch, document: g.document };
  let error = "";
  try {
    g.document = { cookie: "condola_line_csrf=fixture" };
    g.fetch = async (path: string) => path.startsWith("/t/liff") ? { ok: true }
      : { ok: false, status: error === "line_unavailable" ? 503 : 429, json: async () => ({ error }) };
    for (const mint of [() => mintLineInvite({ token: TOKEN, orgId: "org-1" }), () => preparePhoneInvite(TOKEN, false)]) {
      for (error of ["line_paused", "rate_limited", "line_unavailable"]) {
        let state: HandoffAnchorState = { href: null, failed: false };
        const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
        const disconnect = createInviteHandoff(mint).connect(doc, value => { state = value; });
        await new Promise(resolve => setTimeout(resolve, 5));
        assert.deepEqual(state, { href: null, failed: true, ...(error === "line_paused" ? { paused: true } : {}) }, error);
        disconnect();
      }
    }
  } finally { g.fetch = saved.fetch; g.document = saved.document; }
});

test("PLT-75 AC7 the paused sentence stays past the old link's expiry and a returning person tries again", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const old = globalThis.document, oldFetch = globalThis.fetch;
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  const link = "https://liff.line.me/1234567890-Shared?handoff=" + "A".repeat(43);
  let calls = 0, open = false, state: HandoffAnchorState = { href: null, failed: false };
  const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  try {
    (globalThis as unknown as Record<string, unknown>).document = { cookie: "condola_line_csrf=fixture" };
    (globalThis as unknown as Record<string, unknown>).fetch = async (path: string) => {
      if (path.startsWith("/t/liff")) return { ok: true };
      calls++;
      return calls === 1 || open ? { ok: true, status: 201, json: async () => ({ handoffUrl: link }) }
        : { ok: false, status: 429, json: async () => ({ error: "line_paused" }) };
    };
    const disconnect = createInviteHandoff(() => mintLineInvite({ token: TOKEN, orgId: "org-1" })).connect(doc, value => { state = value; });
    await flush(); assert.equal(state.href, link);
    t.mock.timers.tick(12 * 60 * 1000); await flush();
    const paused = { href: null, failed: true, paused: true };
    assert.deepEqual(state, paused); assert.equal(calls, 2);
    t.mock.timers.tick(30 * 60 * 1000); await flush();
    assert.deepEqual(state, paused); assert.equal(calls, 2, "no attempt without a person");
    doc.dispatchEvent(new Event("visibilitychange")); await flush();
    assert.deepEqual(state, paused); assert.equal(calls, 3);
    open = true; doc.dispatchEvent(new Event("visibilitychange")); await flush();
    assert.equal(state.href, link);
    disconnect();
  } finally { globalThis.document = old; globalThis.fetch = oldFetch; }
});

test("PLT-59 foreground refresh at 12 minutes disables the old href before mint and schedules the next refresh", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  const first = "https://liff.line.me/1234567890-Shared?handoff=" + "A".repeat(43);
  const second = "https://liff.line.me/1234567890-Shared?handoff=" + "B".repeat(43);
  let calls = 0, state: HandoffAnchorState = { href: null, failed: false };
  let complete!: (href: string) => void;
  const controller = createInviteHandoff(() => {
    calls++;
    assert.deepEqual(state, { href: null, failed: false });
    return new Promise(resolve => { complete = resolve; });
  });
  const disconnect = controller.connect(doc, value => { state = value; });
  t.after(disconnect);
  complete(first); await Promise.resolve();
  t.mock.timers.tick(12 * 60 * 1000 - 1);
  assert.equal(calls, 1); assert.equal(state.href, first);
  t.mock.timers.tick(1);
  assert.equal(calls, 2); assert.deepEqual(state, { href: null, failed: false });
  doc.dispatchEvent(new Event("visibilitychange")); assert.equal(calls, 2);
  t.mock.timers.tick(3 * 60 * 1000);
  assert.deepEqual(state, { href: null, failed: false }); // Still pending at the old expiry.
  complete(second); await Promise.resolve();
  assert.equal(state.href, second);
  t.mock.timers.tick(9 * 60 * 1000 - 1); assert.equal(calls, 2);
  t.mock.timers.tick(1); assert.equal(calls, 3);
  assert.deepEqual(state, { href: null, failed: false });
});

test("PLT-59 foreground mint failure becomes refreshable at expiry without automatic retries", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  const first = "https://liff.line.me/1234567890-Shared?handoff=" + "A".repeat(43);
  let calls = 0, state: HandoffAnchorState = { href: null, failed: false };
  const controller = createInviteHandoff(() => ++calls === 1 ? Promise.resolve(first) : Promise.reject(Error("network")));
  const disconnect = controller.connect(doc, value => { state = value; });
  t.after(disconnect);
  await Promise.resolve();
  t.mock.timers.tick(12 * 60 * 1000); await Promise.resolve();
  assert.equal(calls, 2); assert.deepEqual(state, { href: null, failed: true });
  t.mock.timers.tick(3 * 60 * 1000);
  assert.deepEqual(state, { href: null, failed: true, needsRefresh: true });
  t.mock.timers.tick(12 * 60 * 1000); doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(calls, 2);
});

// Spec-Change: docs/plt59/fix2-handoff.md, Round 9 — two-tap fallback.
test("PLT-59 two taps after 15:01, in-flight stale taps are canceled and the next live tap is native", async t => {
  const { HandoffAnchor } = await import("../components/v3/invite/invite-accept");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  const first = "https://liff.line.me/1234567890-Shared?handoff=" + "A".repeat(43);
  const second = "https://liff.line.me/1234567890-Shared?handoff=" + "B".repeat(43);
  let calls = 0, taps = 0, state: HandoffAnchorState = { href: null, failed: false };
  let complete!: (href: string) => void, fail!: (error: Error) => void;
  const g = globalThis as unknown as Record<string, unknown>;
  const savedDocument = g.document;
  g.document = Object.assign(doc, { cookie: "condola_line_csrf=fixture" });
  t.after(() => { g.document = savedDocument; });
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path.startsWith("/t/liff")) return new Response();
    calls++;
    assert.equal(path, "/api/line/flows");
    assert.deepEqual(JSON.parse(String(init?.body)), { purpose: "invite", inviteToken: TOKEN, csrf: "fixture", handoff: "true" });
    return new Promise<Response>((resolve, reject) => {
      complete = href => resolve(new Response(JSON.stringify({ handoffUrl: href })));
      fail = reject;
    });
  });
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const controller = createInviteHandoff(() => mintLineInvite({ token: TOKEN, orgId: "org-1" }));
  const disconnect = controller.connect(doc, value => { state = value; });
  t.after(disconnect);
  const anchor = () => HandoffAnchor({ ...state, label: "用 LINE 加入", onActivate: controller.activate, onTap: () => { taps++; } });
  const click = (element: ReturnType<typeof HandoffAnchor>) => {
    let canceled = false;
    element.props.onClick?.({ preventDefault: () => { canceled = true; } });
    return canceled ? undefined : element.props.href;
  };
  await flush(); complete(first); await flush();
  const oldAnchor = anchor();
  t.mock.timers.tick(12 * 60 * 1000);
  await flush();
  assert.equal(calls, 2);
  assert.equal(click(oldAnchor), undefined, "even a stale React render cannot navigate during supersession");
  assert.equal(anchor().props.href, undefined);
  assert.equal(anchor().props["aria-disabled"], true);
  assert.equal(click(anchor()), undefined);
  assert.equal(taps, 0);
  doc.visibilityState = "hidden"; doc.dispatchEvent(new Event("visibilitychange"));
  t.mock.timers.tick(3 * 60 * 1000 + 1000);
  doc.visibilityState = "visible"; doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(click(anchor()), undefined);
  assert.equal(calls, 2, "pending at 15:01 remains single-flight");
  fail(Error("network")); await flush();
  const refresh = anchor();
  assert.equal(refresh.type, "a");
  assert.equal(refresh.props.href, undefined);
  assert.equal(refresh.props.role, "button");
  assert.equal(refresh.props.tabIndex, 0);
  assert.equal(refresh.props["aria-disabled"], undefined);
  assert.equal(click(refresh), undefined, "tap 1 only mints");
  assert.equal(click(refresh), undefined, "double tap cannot mint twice");
  await flush();
  assert.equal(calls, 3);
  assert.equal(anchor().props["aria-disabled"], true);
  assert.equal(taps, 0);
  complete(second); await flush();
  const live = anchor();
  assert.equal(live.props.role, undefined);
  assert.equal(live.props.href, second);
  assert.equal(click(oldAnchor), undefined, "old render cannot navigate even after replacement");
  assert.equal(click(live), second, "tap 2 uses native href without preventDefault");
  assert.equal(taps, 1, "only real link taps activate");
  assert.equal(calls, 3);
});

test("PLT-59 expired refresh control supports keyboard and a failed tap keeps Email available", async t => {
  const { HandoffAnchor } = await import("../components/v3/invite/invite-accept");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  let calls = 0, state: HandoffAnchorState = { href: null, failed: false };
  const first = "https://liff.line.me/1234567890-Shared?handoff=" + "A".repeat(43);
  const controller = createInviteHandoff(() => ++calls === 1 ? Promise.resolve(first) : Promise.reject(Error("network")));
  const disconnect = controller.connect(doc, value => { state = value; });
  t.after(disconnect);
  await Promise.resolve();
  doc.visibilityState = "hidden"; doc.dispatchEvent(new Event("visibilitychange"));
  t.mock.timers.tick(15 * 60 * 1000 + 1000);
  doc.visibilityState = "visible"; doc.dispatchEvent(new Event("visibilitychange"));
  const refresh = HandoffAnchor({ ...state, label: "用 LINE 加入", onActivate: controller.activate, onTap: () => assert.fail("must not navigate") });
  let prevented = 0;
  refresh.props.onKeyDown({ key: " ", preventDefault: () => { prevented++; } });
  refresh.props.onKeyDown({ key: "Enter", preventDefault: () => { prevented++; } });
  assert.equal(prevented, 2);
  assert.equal(calls, 2);
  await Promise.resolve();
  assert.deepEqual(state, { href: null, failed: true, needsRefresh: true });
  // Render the real card with the actual post-tap failure state.
  const html = renderFailedHandoff(state);
  assert.match(html, /data-testid="invite-v3-line-failed"/);
  assert.match(html, /請重新登入或開啟邀請。/);
  assert.doesNotMatch(html, /如果 LINE 沒有開啟/);
  assert.doesNotMatch(html, /複製連結/);
  assert.match(html, /用 Email 加入/);
  const control = html.match(/<a[^>]*data-testid="invite-v3-line"[^>]*>/)?.[0];
  assert.ok(control);
  assert.match(control, /role="button"/);
  assert.match(control, /tabindex="0"/i);
  assert.doesNotMatch(control, /href=|aria-disabled=/);
});

test("PLT-59 foreground scheduling pauses while hidden and disconnect cancels pending refresh timers", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const cancel = t.mock.method(globalThis, "clearTimeout");
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  const first = "https://liff.line.me/1234567890-Shared?handoff=" + "A".repeat(43);
  const second = "https://liff.line.me/1234567890-Shared?handoff=" + "B".repeat(43);
  let calls = 0, state: HandoffAnchorState = { href: null, failed: false };
  const controller = createInviteHandoff(() => Promise.resolve(++calls === 1 ? first : second));
  const publish = (value: HandoffAnchorState) => { state = value; };
  let disconnect = controller.connect(doc, publish);
  t.after(() => disconnect());
  await Promise.resolve();
  t.mock.timers.tick(6 * 60 * 1000);
  doc.visibilityState = "hidden"; doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(cancel.mock.callCount(), 1);
  t.mock.timers.tick(7 * 60 * 1000); assert.equal(calls, 1); // Return at 13 minutes, before expiry.
  doc.visibilityState = "visible"; doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(calls, 2); assert.equal(state.href, null);
  await Promise.resolve(); assert.equal(state.href, second);
  disconnect();
  assert.equal(cancel.mock.callCount(), 2);
  t.mock.timers.tick(6 * 60 * 1000); assert.equal(calls, 2);
  disconnect = controller.connect(doc, publish); assert.equal(calls, 2);
  t.mock.timers.tick(6 * 60 * 1000 - 1); assert.equal(calls, 2);
  t.mock.timers.tick(1); assert.equal(calls, 3);
  await Promise.resolve(); disconnect();
  t.mock.timers.tick(15 * 60 * 1000); assert.equal(calls, 3);
  disconnect = controller.connect(doc, value => {
    assert.equal(value.href, null); // Do not republish the expired href on reconnect.
    publish(value);
  });
  assert.equal(calls, 3);
  assert.deepEqual(state, { href: null, failed: false, needsRefresh: true });
  assert.equal(controller.activate(null), false);
  assert.equal(calls, 4);
  disconnect(); await Promise.resolve();
});

test("PLT-59 a mint response that arrives at its conservative expiry is never published", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  let state: HandoffAnchorState = { href: null, failed: false };
  let complete!: (href: string) => void;
  const controller = createInviteHandoff(() => new Promise(resolve => { complete = resolve; }));
  const disconnect = controller.connect(doc, value => { state = value; });
  t.after(disconnect);
  t.mock.timers.tick(15 * 60 * 1000);
  complete("https://liff.line.me/1234567890-Shared?handoff=" + "A".repeat(43)); await Promise.resolve();
  assert.deepEqual(state, { href: null, failed: true });
});

// Spec-Change: docs/plt59/fix2-handoff.md, Round 10 — independent elapsed clocks.
test("PLT-59 backward wall correction cannot extend the old href beyond expiry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  const first = "https://liff.line.me/1234567890-Shared?handoff=" + "A".repeat(43);
  const minute = 60 * 1000;
  let real = 0, offset = 0, calls = 0, state: HandoffAnchorState = { href: null, failed: false };
  const controller = createInviteHandoff(() => ++calls === 1 ? Promise.resolve(first) : new Promise<string>(() => {}),
    () => real + offset, () => real);
  t.after(controller.connect(doc, value => { state = value; }));
  await Promise.resolve();
  assert.equal(state.href, first);
  const advance = (ms: number) => { real += ms; t.mock.timers.tick(ms); };
  advance(minute); offset = -5 * minute;
  advance(11 * minute); // Foreground refresh deadline in elapsed time.
  advance(4 * minute);
  assert.equal(controller.activate(first), false, "an expired rendered href must not navigate");
  assert.equal(state.href, null);
  assert.equal(calls, 2);
});

test("PLT-59 backward wall correction cannot make an overdue mint response fresh", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  const minute = 60 * 1000;
  let wall = 0, real = 0, state: HandoffAnchorState = { href: null, failed: false };
  let complete!: (href: string) => void;
  const controller = createInviteHandoff(() => new Promise(resolve => { complete = resolve; }), () => wall, () => real);
  t.after(controller.connect(doc, value => { state = value; }));
  real = minute; wall = -4 * minute; t.mock.timers.tick(minute);
  real += 15 * minute; wall += 15 * minute; t.mock.timers.tick(15 * minute);
  complete("https://liff.line.me/1234567890-Shared?handoff=" + "A".repeat(43)); await Promise.resolve();
  assert.deepEqual(state, { href: null, failed: true });
});

test("PLT-59 a 30-day backward correction keeps timer delays bounded without immediate re-fires", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const schedule = globalThis.setTimeout;
  const delays: number[] = [];
  t.mock.method(globalThis, "setTimeout", (callback: () => void, delay: number) => {
    delays.push(delay);
    // Model the real timer's out-of-range clamp, which the fake timer need not implement.
    return schedule(callback, delay > 2 ** 31 - 1 || delay < 1 ? 1 : delay);
  });
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  const minute = 60 * 1000, refreshAge = 12 * minute;
  let real = 0, offset = 0, calls = 0;
  const first = "https://liff.line.me/1234567890-Shared?handoff=" + "A".repeat(43);
  const controller = createInviteHandoff(() => ++calls === 1 ? Promise.resolve(first) : new Promise<string>(() => {}),
    () => real + offset, () => real);
  t.after(controller.connect(doc, () => {}));
  await Promise.resolve();
  real = minute; t.mock.timers.tick(minute);
  offset = -30 * 24 * 60 * minute;
  doc.dispatchEvent(new Event("visibilitychange"));
  real++; t.mock.timers.tick(1);
  assert.equal(delays.length, 2, "no immediate re-fire after the clock correction");
  assert.ok(delays.every(delay => delay >= 0 && delay <= refreshAge), `unbounded delays: ${delays}`);
  real = refreshAge; t.mock.timers.tick(11 * minute - 1);
  assert.equal(calls, 2);
  assert.equal(delays.length, 2);
});

test("PLT-59 a failed tap after a drop stays retryable through a backward wall correction", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  const first = "https://liff.line.me/1234567890-Shared?handoff=" + "A".repeat(43);
  const minute = 60 * 1000;
  let wall = 0, real = 0, calls = 0, state: HandoffAnchorState = { href: null, failed: false };
  let fail!: (error: Error) => void;
  const controller = createInviteHandoff(() => ++calls === 1 ? Promise.resolve(first) :
    new Promise<string>((_resolve, reject) => { fail = reject; }), () => wall, () => real);
  t.after(controller.connect(doc, value => { state = value; }));
  await Promise.resolve();
  // Wall time can also run ahead of monotonic time (e.g. across sleep).
  wall = 15 * minute; real = 10 * minute;
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.deepEqual(state, { href: null, failed: false, needsRefresh: true });
  assert.equal(controller.activate(null), false);
  assert.equal(calls, 2);
  wall -= 5 * minute;
  fail(Error("network")); await Promise.resolve();
  assert.deepEqual(state, { href: null, failed: true, needsRefresh: true });
  assert.equal(controller.activate(null), false);
  assert.equal(calls, 3);
});

test("PLT-59 JSON mutation admits exact origin and matching CSRF only", async () => {
  const { csrfCheck } = await import("./line/login-routes");
  const origin = "https://example.test";
  const proof = { browser: "B".repeat(43), csrf: "C".repeat(43) };
  const request = (value: string) => new Request(origin + "/api/line/flows", { method: "POST", headers: { origin: value } });
  csrfCheck(request(origin), proof, proof.csrf);
  assert.throws(() => csrfCheck(request(origin), proof, undefined));
  assert.throws(() => csrfCheck(request(origin), proof, "D".repeat(43)));
  assert.throws(() => csrfCheck(request("null"), proof, proof.csrf));
  assert.throws(() => csrfCheck(request("https://foreign.test"), proof, proof.csrf));
});

test("PLT-59 native route, handler and explicit inventories are removed", () => {
  assert.equal(existsSync("src/app/api/line/handoff/start/route.ts"), false);
  assert.equal(existsSync("src/server/line/invite-handoff-start.ts"), false);
  for (const file of ["src/server/b017-non-feature-boundaries.json", "src/server/b073-flag-off-endpoints.test.tsx", "src/server/consent-entrypoints.test.ts", "e2e/plt59-warmup.ts"])
    assert.doesNotMatch(readFileSync(file, "utf8"), /handoff\/start|startHandoffHandler/);
});

test("PLT-59 OFF invite ready card retains identical markup without handoff preparation", () => {
  const old = render();
  const off = render({ line: { orgId: "org-1", persona: "tenant", handoff: false } });
  assert.equal(off, old);
  // Spec-Change: PLT-59 PR 3 — fixed #483 SSR ready card digest, independently derived from faec5ec1.
  // Spec-Change: PLT-75 — the only change since that digest is the removed 「登入方式」 sentence. Putting it back gives the same digest.
  const promise = '<p class="inv-v3-note" data-testid="invite-v3-multi">之後可在「登入方式」新增其他方式，皆為同一個帳號。</p>';
  const before = off.replace('<button class="inv-v3-btn txt"', promise + '<button class="inv-v3-btn txt"');
  assert.equal(createHash("sha256").update(before).digest("hex"), "bc537fc3c6bf186aab1f860ea94251960d1277f992d324cf4cd86e40e11e9b36");
  assert.doesNotMatch(off, /liff\.line\.me|如果 LINE 沒有開啟|已複製連結/);
});


test("PLT-59 /accept ignores obsolete native-start lineError in every lane", async () => {
  const source = readFileSync("src/app/accept/[token]/page.tsx", "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } }).outputText;
  const show = async (enabled: boolean, kind: "tenant" | "owner", hasLine: boolean, lineError?: string) => {
    const mocks: Record<string, unknown> = {
      "@/server/line/card-gate": { lineCardEnabled: async () => enabled },
      "@/server/shown-terms": { shownTerms: async () => "shown" },
      "@/server/line/invite-handoff": { handoffSecretReady: () => true },
      "@/server/line/tenant-entry": { lineInviteEntry: async () => hasLine ? { orgId: "org-1", persona: kind } : null },
      "next/headers": { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) },
      "@/server/join-by-code": { heldJoinOn: async () => null },
      "@/i18n": { makeT: () => (key: string) => key },
      "@/server/session": { readSession: async () => null, requestPrefs: async () => ({ locale: "zh-TW" }) },
      "@/server/auth": { describeInviteForPage: async () => ({ view: { kind, state: "ready", email: "tenant@example.com", collectEmail: false }, page: { brandV3: true, firm: "安居物業" } }) },
      "@/server/invite-identity": { describeInviteIdentity: async () => null },
      "@/server/team-invites": { inviteStateMessageKey: () => null },
      "@/server/auth-actions": { actionAcceptInviteV3: noop },
      "@/i18n/lanes/brand-v3-invite-accept": { inviteAcceptCopy },
      "@/components/v3/invite/invite-accept": { InviteAcceptV3 },
      "@/components/v3/invite/invite-shell": { InviteShellV3 },
    };
    const exports: { default?: (props: { params: Promise<object>; searchParams: Promise<object> }) => Promise<React.ReactNode> } = {};
    new Function("require", "exports", "React", code)((name: string) => mocks[name] ?? {}, exports, React);
    return renderToStaticMarkup(await exports.default!({ params: Promise.resolve({ token: TOKEN }), searchParams: Promise.resolve({ lineError }) }));
  };
  for (const [enabled, kind, hasLine] of [[false, "tenant", true], [true, "owner", true], [true, "tenant", false]] as const) {
    assert.equal(await show(enabled, kind, hasLine, "1"), await show(enabled, kind, hasLine));
  }
  assert.equal(await show(true, "tenant", true, "1"), await show(true, "tenant", true));
});

// Staging 12/09 (ESIGN_EMAIL_SECRET missing): the rendered page, not the source, must drop the LINE option when the
// PLT-59 card is on but no handoff can be minted; the start path also posts handoff=true and would 503 on tap.
test("PLT-59 accept page: card ON + secret missing renders no LINE button and a solid Email button", async () => {
  const source = readFileSync("src/app/accept/[token]/page.tsx", "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } }).outputText;
  const show = async (cardOn: boolean, secret: boolean) => {
    const mocks: Record<string, unknown> = {
      "@/server/line/card-gate": { lineCardEnabled: async () => cardOn },
      "@/server/shown-terms": { shownTerms: async () => "shown" },
      "@/server/line/invite-handoff": { handoffSecretReady: () => secret },
      "@/server/line/tenant-entry": { lineInviteEntry: async () => ({ orgId: "org-1", persona: "tenant" }) },
      "next/headers": { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) },
      "@/server/join-by-code": { heldJoinOn: async () => null },
      "@/i18n": { makeT: () => (key: string) => key },
      "@/server/session": { readSession: async () => null, requestPrefs: async () => ({ locale: "zh-TW" }) },
      "@/server/auth": { describeInviteForPage: async () => ({ view: { kind: "tenant", state: "ready", email: "tenant@example.com", collectEmail: false }, page: { brandV3: true, firm: "安居物業" } }) },
      "@/server/invite-identity": { describeInviteIdentity: async () => null },
      "@/server/team-invites": { inviteStateMessageKey: () => null },
      "@/server/auth-actions": { actionAcceptInviteV3: noop },
      "@/i18n/lanes/brand-v3-invite-accept": { inviteAcceptCopy },
      "@/components/v3/invite/invite-accept": { InviteAcceptV3 },
      "@/components/v3/invite/invite-shell": { InviteShellV3 },
    };
    const exports: { default?: (props: { params: Promise<object>; searchParams: Promise<object> }) => Promise<React.ReactNode> } = {};
    new Function("require", "exports", "React", code)((name: string) => mocks[name] ?? {}, exports, React);
    return renderToStaticMarkup(await exports.default!({ params: Promise.resolve({ token: TOKEN }), searchParams: Promise.resolve({}) }));
  };
  const emailClass = (html: string) => html.match(/<button class="inv-v3-btn (\w+)"[^>]*data-testid="invite-v3-email"/)?.[1];
  const missing = await show(true, false);
  assert.doesNotMatch(missing, /data-testid="invite-v3-line/, "no LINE anchor or start button that would 503");
  assert.equal(emailClass(missing), "pri");
  const ready = await show(true, true);
  assert.match(ready, /<a[^>]*data-testid="invite-v3-line"/, "handoff anchor when the secret is ready");
  assert.equal(emailClass(ready), "sec");
  const off = await show(false, false);
  assert.match(off, /<button[^>]*data-testid="invite-v3-line"/, "PLT-59 card OFF: the existing start button stays (no handoff is minted)");
  assert.equal(emailClass(off), "sec");
});

// CoS staging E2E 12/09: the wrong-account screen showed the invitee's full email to whoever was signed in, and
// used 您. Another person's address is masked (maskInviteEmail, as on the staff side) in both lanes; tone keeps 你.
// Spec-Change: 20-build/specs/B-033.md:34 — the 3.0 page now shows neither Email, not even masked; the older page is unchanged.
test("accept page, signed in as another account: neither person's email is on the page and the line uses 你", async () => {
  const source = readFileSync("src/app/accept/[token]/page.tsx", "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } }).outputText;
  const zh = JSON.parse(readFileSync("src/i18n/zh-TW.json", "utf8")) as Record<string, string>;
  const t = (key: string, vars?: Record<string, string>) => Object.entries(vars ?? {}).reduce((s, [k, v]) => s.replaceAll(`{${k}}`, v), zh[key] ?? key);
  const mocks: Record<string, unknown> = {
    "@/lib/invite-mask": await import("../lib/invite-mask"),
    "@/server/line/card-gate": { lineCardEnabled: async () => false },
    "@/server/line/tenant-entry": { lineInviteEntry: async () => null },
    "next/headers": { headers: async () => new Headers() },
    "@/i18n": { makeT: () => t },
    "@/server/session": { readSession: async () => ({ email: "someone.else@example.test" }), requestPrefs: async () => ({ locale: "zh-TW" }) },
    "@/server/auth": { describeInviteForPage: async () => ({ view: { kind: "tenant", state: "ready", email: "invitee-person@example.test", collectEmail: false }, page: { brandV3: true, firm: "安居物業" } }) },
    "@/server/invite-identity": { describeInviteIdentity: async () => null },
    "@/server/team-invites": { inviteStateMessageKey: () => null },
    "@/server/auth-actions": { actionAcceptInviteV3: noop },
    "@/i18n/lanes/brand-v3-invite-accept": { inviteAcceptCopy },
    "@/components/v3/invite/invite-accept": { InviteAcceptV3 },
    "@/components/v3/invite/invite-shell": { InviteShellV3 },
    "@/components/v3/invite/invite-states": { InviteOtherAccountV3 },
  };
  const exports: { default?: (props: { params: Promise<object>; searchParams: Promise<object> }) => Promise<React.ReactNode> } = {};
  new Function("require", "exports", "React", code)((name: string) => mocks[name] ?? {}, exports, React);
  const html = renderToStaticMarkup(await exports.default!({ params: Promise.resolve({ token: TOKEN }), searchParams: Promise.resolve({}) }));
  assert.match(html, /data-testid="portal-other-account"/);
  assert.doesNotMatch(html, /invitee-person|someone\.else|example\.test/, "no email, masked or not");
  assert.match(html, /你目前登入的是另一個帳號。請先登出，再繼續加入安居物業。/);
  assert.doesNotMatch(html, /您/);
  // The legacy (non-3.0) lane renders the same masked value in both places.
  const legacy = source.slice(source.indexOf('data-testid="portal-invite-title"'), source.indexOf("<AcceptForm"));
  assert.doesNotMatch(legacy, /value=\{invite\.email\}|invite: invite\.email/);
});

function renderFailedHandoff(handoff: HandoffAnchorState) {
  // SSR with the real component's failed mint state injected into its first local hook.
  const filename = resolve("src/components/v3/invite/invite-accept.tsx");
  const code = ts.transpileModule(readFileSync(filename, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } }).outputText;
  const localRequire = createRequire(filename);
  let hook = 0;
  const injectedReact = { ...React, default: React, useState: (initial: unknown) => React.useState(++hook === 6 ? handoff : initial) };
  const exports: { InviteAcceptV3?: typeof InviteAcceptV3 } = {};
  new Function("require", "exports", code)((name: string) => name === "react" ? injectedReact : localRequire(name), exports);
  const Component = exports.InviteAcceptV3!;
  const html = renderToStaticMarkup(<Component {...base} line={{ orgId: "org-1", persona: "tenant", handoff: true }} />);
  assert.ok(hook >= 6);
  return html;
}

// Spec-Change: PLT-56-AC1/AC5 (CoS staging E2E 12/09, Design confirmed): a failed first mint must not leave a
// permanently disabled 「用 LINE 加入」; it is hidden and the failure line and Email remain (Spec-Change: PLT-75 AC2).
test("PLT-75 failed mint hides LINE, keeps Email and removes copy fallback", () => {
  const html = renderFailedHandoff({ href: null, failed: true });
  assert.equal(count(html, 'data-testid="invite-v3-line-failed"'), 1);
  assert.match(html, /請重新登入或開啟邀請。/);
  assert.doesNotMatch(html, /如果 LINE 沒有開啟/);
  assert.doesNotMatch(html, /複製連結/);
  assert.match(html, /用 Email 加入/);
  assert.equal(count(html, 'data-testid="invite-v3-line"'), 0, "no permanently disabled LINE button");
  assert.doesNotMatch(html, /aria-disabled="true"/);
});

test("PLT-56-AC1 while the first mint is in flight the LINE anchor is busy, not a dead button", () => {
  const html = renderFailedHandoff({ href: null, failed: false });
  const anchor = html.match(/<a[^>]*data-testid="invite-v3-line"[^>]*>/)?.[0];
  assert.ok(anchor);
  assert.match(anchor, /aria-busy="true"/);
  assert.doesNotMatch(anchor, /href=/);
});

// Spec-Change: PLT-81 — the same condition, with a name: the sentences that name LINE ask it too.
test("PLT-56-AC5 when the LINE handoff is unavailable, 「用 Email 加入」 becomes the solid button (after effects)", async () => {
  const { lineHandoffUnavailable } = await import("../components/v3/invite/invite-accept");
  assert.equal(lineHandoffUnavailable({ href: null, failed: true }), true);
  assert.equal(lineHandoffUnavailable({ href: null, failed: true, needsRefresh: true }), false, "an expired code stays a tap-to-refresh control");
  assert.equal(lineHandoffUnavailable({ href: null, failed: false }), false, "loading is busy, not hidden");
  assert.equal(lineHandoffUnavailable({ href: "https://liff.line.me/1234567890-Shared?handoff=" + "A".repeat(43), failed: false }), false);
  const source = readFileSync("src/components/v3/invite/invite-accept.tsx", "utf8");
  assert.match(source, /const offersLine = !!line && !lineDown;[^]*className=\{`inv-v3-btn \$\{offersLine \? "sec" : "pri"\}`\}/);
  assert.match(source, /onUnavailable=\{setLineDown\}/);
});

test("PLT-59 /login and invite card: only an admitted tenant scope with both flags ON; failed lookup is OFF", async () => {
 const scopes: EntryAdmission["scopes"] = [{ org_id: "org", persona: "tenant" }];
 const channel = {} as EntryAdmission["channel"];
 for (const join of [true, false]) for (const brand of [true, false]) {
  assert.equal(await lineCardEnabled(undefined, {
   admit: async () => ({ scopes, channel }),
   tx: async fn => fn({} as Client),
   join: async () => join, brand: async () => brand,
  }), join && brand);
 }
 assert.equal(await lineCardEnabled({ orgId: "org", persona: "tenant" }, {
  admit: async () => null, tx: async () => assert.fail("OFF must not open another transaction"),
  join: async () => true, brand: async () => true,
 }), false);
 assert.equal(await lineCardEnabled(undefined, {
  admit: async () => ({ scopes, channel }), tx: async fn => fn({} as Client),
  join: async () => { throw Error("unavailable"); }, brand: async () => true,
 }), false);
});

test("PLT-59 login OFF byte pin: only the new gated outline link is added", () => {
 const source = readFileSync("src/app/login/page.tsx", "utf8");
 // Spec-Change: PLT-81-AC11 — the check moved to its own module, which 「忘記密碼」 asks too.
 assert.match(readFileSync("src/server/line/login-url.ts", "utf8"), /if \(!await lineCardEnabled\(\)\) return null;/);
 // Spec-Change: PLT-59 PR 3, CoS 12/07 A1 — strip only the live entry additions; demo markup stays pinned.
 const off = source.replace('import { loginLineUrl } from "@/server/line/login-url";\n', "")
  // PLT-56-AC6: pin the backup continuation separately and retain both original source checks.
  .replace('import { sameAppPath } from "@/server/public-origin";\n', "")
  .replace('href={sameAppPath(next) || "/auth/continue"}', 'href="/auth/continue"')
  .replace('import { lineTenantCopy } from "@/i18n/line-tenant";\n', "")
  .replace(`async function loginLineEntry(locale: Parameters<typeof lineTenantCopy>[0]) {
  const href = await loginLineUrl();
  return href ? <a className="btn block" href={href} data-testid="login-line-entry">{lineTenantCopy(locale).login}</a> : null;
}

`, "")
  .replace(`  // PLT-59 PR 3 (A1): the live LINE link replaces the demo-only LINE button, so one LINE entry shows at most.
  // Read only when the Email form renders (after the session redirect and the 2FA/backup steps).
  const emailForm = !(params.step === "backup" && backup?.clearCookie) && params.step !== "2fa" && params.step !== "enroll";
  const liveLine = emailForm ? await loginLineEntry(prefs.locale) : null;
`, "")
  .replace('            {liveLine}\n', "")
  // Spec-Change: PLT-77-AC5 (stories.md) — remove only the account whose join was cancelled, before both original pins.
  .replace('import { removedCompany } from "@/server/join-removed";\n', "")
  .replace('searchParams: Promise<{ other?: string; error?: string;', 'searchParams: Promise<{ error?: string;')
  .replace(`  // PLT-77-AC5: signed in, but the last access was a cancelled join. Any answer of a sign-in attempt still shows here.
  if (!session && !params.other && !params.error && !params.step && !params.email && !params.reset
    && await removedCompany().catch(() => null)) redirect("/no-access");
`, "")
  // Spec-Change: PLT-34 — remove only the second-step wait message before checking both original pins.
  .replace('params.error === "wait" ? t("i_portal_invite_locked") :\n              ', "")
  // Spec-Change: PLT-75-AC3 — remove only the missing-invitation message before checking both original pins.
  .replace('params.error === "line-invite" ? lineTenantCopy(prefs.locale).openInvite :\n              ', "")
  // Spec-Change: Brand 4.0 (CoS 2026-12-22) — remove only the 4.0 branch, which is off by default, before checking both original pins.
  .replace(`import { pageBrandV4 } from "@/server/brand-v4";
import { LoginV4 } from "@/components/v4/login";
`, "")
  .replace(`  if (emailForm && await pageBrandV4(session?.orgId)) {
    return <LoginV4 locale={prefs.locale} line={liveLine?.props.href ?? null} demoLine={demoLine && lineLoginEnabled()} next={next}
      footer={{ text: loginFooter, demo: footerHasProductLine(loginFooter) }} params={params} errorKey={errorKey}
      signIn={actionSignIn} lineLogin={actionLineLogin} resend={actionResendSignup} />;
  }
`, "")
  // Spec-Change: Design 2026-12-23 — remove only the sentence after a reset whose other devices may still be signed in, before checking both original pins.
  .replace('import { passwordOtherDevicesCopy } from "@/i18n/lanes/password-other-devices";\n', "")
  .replace('        {params.reset === "devices" ? <div className="alert warn" role="status">{passwordOtherDevicesCopy(prefs.locale).login}</div> : null}\n', "")
  .replace('import { LoginStepV4 } from "@/components/v4/login-step";\n', "")
  .replace(`  if (!emailForm && await pageBrandV4(session?.orgId)) {
    return <LoginStepV4 locale={prefs.locale} codes={params.step === "backup" ? backup?.codes ?? [] : null} after={sameAppPath(next) || "/auth/continue"}
      setup={params.step === "enroll" && challenge?.secret && challenge.otpauth ? { secret: challenge.secret, otpauth: challenge.otpauth } : null} next={next}
      enroll={params.step === "enroll"} wrong={Boolean(params.error)} demo={demoModeEnabled()} action={actionSecondFactor} />;
  }
`, "")
  .replace('            {!liveLine && demoLine && lineLoginEnabled() ? (\n', '            {demoLine && lineLoginEnabled() ? (\n');
 const digest = (text: string) => createHash("sha256").update(text).digest("hex");
 // Spec-Change: PLT-75 AC3. Pin the new source and prove all other bytes still match the old pin.
 assert.equal(digest(off), "1ef005522c6d81a57e8c39ffb012c527eb509c15d78d3bead58e0bff2fe7431d");
 assert.equal(digest(off.replace('{params.error === "line-incomplete" ? lineTenantCopy(prefs.locale).incomplete : t(errorKey)}', '{t(errorKey)}')), "585c5a3bf2fd892dd3aa8d785b7bae35b6d325d5c2e831bc1f9884eed12a135b");
});

test("PLT-59 /login renders approved LINE outline link only ON; email form unchanged", async () => {
  const source = readFileSync("src/app/login/page.tsx", "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } }).outputText;
  const { lineTenantCopy } = await import("../i18n/line-tenant");
  type Opts = { fail?: "gate" | "admission" | "shape"; params?: object; session?: boolean; reads?: string[]; backupCodes?: boolean; removed?: string | Error };
  const offOn = async (enabled: boolean, liffId: string | null = "1234567890-Configured", demo = false, demoLogin = true, opts: Opts = {}) => {
    const noop = () => null;
    const mocks: Record<string, unknown> = {
      "./card-gate": { lineCardEnabled: async () => {
        opts.reads?.push("gate");
        if (opts.fail === "gate") throw new Error("flag store unavailable");
        return enabled;
      } },
      "./entry": { unifiedEntryAdmission: async () => {
        opts.reads?.push("admission");
        assert.equal(enabled, true, "OFF must not read LIFF configuration");
        if (opts.fail === "admission") throw new Error("line_channels unavailable");
        if (opts.fail === "shape") return {};
        return liffId === null ? null : { channel: { liff_id: liffId } };
      } },
      "next/navigation": { redirect: (to: string) => { throw new Error(`REDIRECT ${to}`); } },
      "@/server/role-home-v3": { roleHomeForSession: async () => "/t" },
      "@/server/public-origin": await import("./public-origin"),
      "@/lib/cookie-names": await import("../lib/cookie-names"),
      "@/server/auth": { CHALLENGE_COOKIE: "c", peekChallenge: async () => null },
      "@/server/backup": { BACKUP_COOKIE: "b", backupDisplay: () => (opts.backupCodes ? { codes: ["1111-2222"], clearCookie: true } : null) },
      "@/components/backup-codes": { BackupCodes: () => React.createElement("ol", { "data-testid": "backup-codes" }) },
      "./liff-url": await import("./line/liff-url"),
      "@/i18n/line-tenant": { lineTenantCopy },
      "next/headers": { cookies: async () => ({ get: () => undefined }) },
      "@/i18n": { makeT: () => (key: string) => key },
      "@/components/auth-hash": { AuthHashForward: noop },
      "@/components/brand": { AuthBrand: noop },
      "@/server/brand-v2": { brandV2Enabled: () => false },
      "@/server/brand-v4": { pageBrandV4: async () => false },
      "@/line-copy": { appFooterText: (value: string) => value, footerHasProductLine: () => false },
      "@/server/demo": { showDemoLineCopy: () => demo, lineLoginEnabled: () => demoLogin, demoModeEnabled: () => demo },
      "@/server/session": { readSession: async () => (opts.session ? { userId: "u" } : null), requestPrefs: async () => ({ locale: "zh-TW" }) },
      "@/server/join-removed": { removedCompany: async () => { if (opts.removed instanceof Error) throw opts.removed; return opts.removed ?? null; } },
    };
    const entry = ts.transpileModule(readFileSync("src/server/line/login-url.ts", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const gate = {}; mocks["@/server/line/login-url"] = gate;
    new Function("require", "exports", entry)((name: string) => mocks[name] ?? {}, gate);
    const exports: { default?: (props: { searchParams: Promise<object> }) => Promise<React.ReactNode> } = {};
    new Function("require", "exports", "React", code)((name: string) => mocks[name] ?? {}, exports, React);
    return renderToStaticMarkup(await exports.default!({ searchParams: Promise.resolve(opts.params ?? {}) }));
  };
  const off = await offOn(false), on = await offOn(true);
  const link = '<a class="btn block" href="https://liff.line.me/1234567890-Configured" data-testid="login-line-entry">用 LINE 登入</a>';
  assert.ok(on.includes(link));
  assert.equal(on.replace(link, ""), off);
  assert.doesNotMatch(off, /login-line-entry/);
  assert.ok(on.indexOf("login-submit") < on.indexOf("login-line-entry"));
  assert.equal(count(on, 'data-testid="login-line-entry"'), 1);
  assert.doesNotMatch(on, /data-testid="line-login"/);
  // PLT-75 AC3: the only login-page delta is the recovery message, including when the LINE entry is down.
  for (const enabled of [false, true]) {
    const wait = await offOn(enabled, undefined, false, true, { params: { error: "wait" } });
    assert.match(wait, /data-testid="login-error">i_portal_invite_locked<\/div>/);
    assert.match(wait, /data-testid="login-submit"/);
    const returned = await offOn(enabled, undefined, false, true, { params: { error: "line-incomplete" } });
    const ordinary = await offOn(enabled, undefined, false, true, { params: { error: "wrong" } });
    assert.match(returned, /LINE 登入沒有完成，請再試一次，或用 Email 登入。/);
    assert.equal(returned.replace(lineTenantCopy("zh-TW").incomplete, "i_auth_invalid"), ordinary);
    const lost = await offOn(enabled, undefined, false, true, { params: { error: "line-invite" } });
    assert.equal(lost.replace("請打開管理公司傳給你的邀請連結。找不到時，請向管理公司索取。", "i_auth_invalid"), ordinary);
    assert.match(lost, /請打開管理公司傳給你的邀請連結。找不到時，請向管理公司索取。/);
  }
  await assert.rejects(offOn(true, undefined, false, true, { session: true, params: { error: "line-invite" } }), /REDIRECT \/t/);
  // PLT-77-AC5: only a bare /login sends the removed account on; "use another account" and every sign-in answer stay.
  await assert.rejects(offOn(true, undefined, false, true, { removed: "Fixture" }), /REDIRECT \/no-access/);
  await assert.rejects(offOn(true, undefined, false, true, { removed: "Fixture", session: true }), /REDIRECT \/t/);
  assert.equal(await offOn(true, undefined, false, true, { removed: "Fixture", params: { other: "1" } }), on);
  assert.equal(await offOn(true, undefined, false, true, { removed: new Error("unavailable") }), on);
  for (const params of [{ error: "wrong" }, { email: "a@example.com" }, { reset: "1" }])
    assert.equal(await offOn(true, undefined, false, true, { removed: "Fixture", params }), await offOn(true, undefined, false, true, { params }));
  assert.equal(await offOn(true, null), off);
  assert.equal(await offOn(true, ""), off);
  assert.equal(await offOn(true, "invalid-id"), off);
  assert.ok((await offOn(true, "1234567890-Second")).includes('href="https://liff.line.me/1234567890-Second"'));

  // Demo mode (staging): OFF keeps the demo-only button; ON shows the live link instead of it, never both.
  const demoOff = await offOn(false, undefined, true);
  assert.equal(count(demoOff, 'data-testid="line-login"'), 1);
  assert.doesNotMatch(demoOff, /login-line-entry/);
  const demoOn = await offOn(true, undefined, true);
  assert.equal(count(demoOn, 'data-testid="login-line-entry"'), 1);
  assert.doesNotMatch(demoOn, /data-testid="line-login"/);
  assert.equal(await offOn(true, null, true), demoOff);
  const demoStubOff = await offOn(false, undefined, true, false);
  assert.doesNotMatch(demoStubOff, /data-testid="(?:login-line-entry|line-login)"/);
  assert.equal(count(await offOn(true, undefined, true, false), 'data-testid="login-line-entry"'), 1);

  // Fails closed: a flag, DB or configuration error hides the link; Email login still renders (Gemini r4 finding 1).
  for (const fail of ["gate", "admission", "shape"] as const) {
    assert.equal(await offOn(true, undefined, false, true, { fail }), off, `fail=${fail}`);
    assert.equal(await offOn(true, undefined, true, true, { fail }), demoOff, `demo fail=${fail}`);
  }

  // Read only when the Email form renders: never before the session redirect or on the 2FA steps (Gemini r4 finding 2).
  const formReads: string[] = [];
  assert.ok((await offOn(true, undefined, false, true, { reads: formReads })).includes("login-line-entry"));
  assert.deepEqual(formReads, ["gate", "admission"], "positive control: the spy sees reads when the Email form renders");
  const reads: string[] = [];
  await assert.rejects(offOn(true, undefined, false, true, { session: true, reads }), /REDIRECT \/t/);
  assert.deepEqual(reads, []);
  for (const step of ["2fa", "enroll"]) {
    const stepReads: string[] = [];
    const page = await offOn(true, undefined, false, true, { params: { step }, reads: stepReads });
    assert.deepEqual(stepReads, [], `step=${step}`);
    assert.doesNotMatch(page, /login-line-entry|login-submit/);
    assert.match(page, /mfa-submit/);
  }
  const backupReads: string[] = [];
  const codes = await offOn(true, undefined, false, true, { params: { step: "backup" }, session: true, backupCodes: true, reads: backupReads });
  assert.deepEqual(backupReads, [], "backup codes screen");
  assert.match(codes, /backup-codes/);
  assert.doesNotMatch(codes, /login-line-entry|login-submit/);
  assert.match(codes, /href="\/auth\/continue"/);
  for (const next of ["/t", "/o/statements", "/signup/firm", "/consent/portal?next=%2Ft&v=3", "//other.invalid"]) {
    const html = await offOn(false, undefined, false, true, { params: { step: "backup", next }, session: true, backupCodes: true });
    assert.ok(html.includes(`href="${next.startsWith("//") ? "/auth/continue" : next.replace("&", "&amp;")}"`));
  }
  // step=backup without codes falls through to the Email form, so the link renders there.
  const noCodes = await offOn(true, undefined, false, true, { params: { step: "backup" } });
  assert.match(noCodes, /login-submit/);
  assert.equal(count(noCodes, 'data-testid="login-line-entry"'), 1);
});

// #319: exercise only the response projection with synthetic records and a recording connection.
// All imports are stubbed; this never uses a real database, token, provider, or identity.
function compileInviteReader(file: string, mocks: Record<string, unknown>, loadReal: (name: string) => unknown = () => ({})) {
  const code = ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => mocks[name] ?? loadReal(name), exports);
  return exports;
}

function syntheticInviteReader() {
  const row = {
    kind: "tenant", status: "pending", expires_at: new Date(Date.now()+60_000), unexpired: true,
    email: "fixture@example.invalid", contact_email: null, org_id: "fixture-org", environment: "live",
    role: null, firm: "Synthetic company", inviter: "Synthetic inviter", brand_v2: true, brand_v3: true,
  };
  const connection = { query: async (sql: string) => sql.includes("FROM invitations i")
    ? { rows: [{...row}], rowCount: 1 } : { rows: [], rowCount: 0 } };
  const portal = { hashInviteToken: () => "fixture", tokenInviteLocked: async () => false,
    inviteAttemptLocked: async () => false, purgePortalInviteSecrets: async () => {},
    portalShownEmail: () => row.email };
  const auth = compileInviteReader("./auth.ts", { "./db": { withClient: async (work: (c: typeof connection)=>Promise<unknown>) => work(connection) },
    "./portal-invite": portal, "./invite-brand": { inviteBrandV3 }, "./team-invites": { teamInvitesAllowedForOrg: () => true } });
  const describe = auth.describeInviteForPage as typeof import("./auth").describeInviteForPage;
  return { row, describe };
}

// Spec-Change: #490 — 1124b #319: no org name anywhere on a dead link (CoS 12/08).
test("#490 /accept dead HTML carries no organization name anywhere", async () => {
  const { row, describe } = syntheticInviteReader();
  const realRequire = createRequire(import.meta.url);
  const srcRoot = new URL("../", import.meta.url);
  let locale: "zh-TW" | "en" = "zh-TW";
  let session: { email: string } | null = null;
  let lineReads = 0;
  let identityReads = 0;
  const page = compileInviteReader("../app/accept/[token]/page.tsx", {
    "next/headers": { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) },
    "@/server/auth": { describeInviteForPage: describe },
    "@/server/session": { readSession: async () => session, requestPrefs: async () => ({ locale }) },
    "@/server/auth-actions": { actionAccept: noop, actionAcceptInviteV3: noop },
    "@/server/line/tenant-entry": { lineInviteEntry: async () => {
      lineReads++;
      return { orgId: row.firm, persona: "tenant" };
    } },
    "@/server/invite-identity": { describeInviteIdentity: async () => {
      identityReads++;
      return { role: row.kind, places: [row.firm] };
    } },
  }, (name) => realRequire(name.startsWith("@/") ? fileURLToPath(new URL(name.slice(2), srcRoot)) : name));
  const AcceptPage = page.default as typeof import("../app/accept/[token]/page").default;
  const renderPage = async () => renderToStaticMarkup(await AcceptPage({
    params: Promise.resolve({ token: TOKEN }), searchParams: Promise.resolve({}),
  }));
  const entities: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&nbsp;": " " };
  const decode = (html: string) => html.replace(/&(?:#x([0-9a-f]+)|#(\d+)|amp|lt|gt|quot|apos|nbsp);/gi,
    (entity, hex, dec) => hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(Number(dec)) : entities[entity.toLowerCase()]);
  const htmlText = (html: string) => decode(html.replace(/<[^>]*>/g, ""));

  for (const kind of ["owner", "tenant"]) {
    row.kind = kind;
    for (const [status, state] of [["pending", "expired"], ["revoked", "revoked"], ["accepted", "used"]]) {
      row.status = status;
      row.unexpired = state !== "expired";
      row.expires_at = new Date(Date.now() + (row.unexpired ? 60_000 : -60_000));
      for (const brandV3 of [true, false]) {
        row.brand_v3 = brandV3;
        for (const language of ["zh-TW", "en"] as const) {
          locale = language;
          for (const account of [null, { email: "other@example.invalid" }, { email: row.email }]) {
            session = account;
            const label = `${kind}/${state}/brand_v3=${brandV3}/${locale}/${session ? session.email : "signed-out"}`;
            const html = await renderPage();
            for (const [surface, value] of [["HTML", html], ["decoded HTML", decode(html)], ["text", htmlText(html)]]) {
              for (const name of [row.firm, row.inviter]) {
                assert.ok(!value.includes(name), `${label}: ${name} in ${surface}: ${value}`);
              }
            }
            assert.ok(htmlText(html).includes(makeT(locale)("i_portal_invite_invalid")), `${label}: missing generic invalid line`);
            assert.equal(lineReads, 0, `${label}: unexpected LINE entry read`);
            assert.equal(identityReads, 0, `${label}: unexpected identity read`);
          }
        }
      }
    }
  }

  row.kind = "tenant";
  row.status = "pending";
  row.expires_at = new Date(Date.now() + 60_000);
  row.unexpired = true;
  row.brand_v3 = true;
  session = null;
  const readyHtml = await renderPage();
  assert.ok(readyHtml.includes(row.firm), "ready Brand 3.0 invitation renders the company");
});

test("#319 unavailable invite response is state and kind only", async () => {
  const { row, describe } = syntheticInviteReader();
  for (const kind of ["owner", "tenant"]) {
    row.kind=kind;
    row.status="pending"; row.expires_at=new Date(Date.now()+60_000);
    const ready=await describe(TOKEN);
    assert.equal(ready.view.state,"ready");
    assert.deepEqual(ready.page,{orgId:"fixture-org",firm:"Synthetic company",brandV3:true});
    for (const [status,state] of [["accepted","used"],["revoked","revoked"],["pending","expired"]]) {
      row.status=status;
      row.expires_at=new Date(Date.now()+(state==="expired"?-60_000:60_000));
      assert.deepEqual(await describe(TOKEN),{view:{state,kind},page:null},"unavailable invite response is state and kind only");
    }
  }
});

test("#319 identity reader preserves tenant place and owner role-only", async () => {
  const statements: string[] = [];
  const identity = compileInviteReader("./invite-identity.ts", {
    "./db": { query: async (sql: string) => {statements.push(sql); return {rows:[{place:"Synthetic lease place"}]};} },
    "./portal-invite": { hashInviteToken: () => "fixture", tokenInviteLocked: async () => false, inviteAttemptLocked: async () => false },
  });
  const describe = identity.describeInviteIdentity as (token: string, kind: "tenant"|"owner")=>Promise<unknown>;
  assert.deepEqual(await describe(TOKEN,"tenant"),{role:"tenant",places:["Synthetic lease place"]});
  assert.match(statements[0],/i\.kind = 'tenant'/);
  assert.match(statements[0],/l\.id = i\.lease_id/);
  statements.length=0;
  assert.deepEqual(await describe(TOKEN,"owner"),{role:"owner",places:[]},"owner invitation identity is role-only");
  assert.equal(statements.length,0,"owner role display needs no property lookup");
  const page = readFileSync(new URL("../app/accept/[token]/page.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(page,/InviteDeadV3/,"the accept page must not use company-specific dead-link context");
});

test("#319 non-ready invitation does not reach the accept callback", async () => {
  for (const state of ["expired","revoked","used","invalid","locked","timeout"]) {
    const calls:string[]=[];
    const data=form({token:TOKEN,mode:"signin",password:"Fixture1234"});
    // Even if an upstream description regresses and supplies page context, state must be ready.
    const outcome=await acceptInviteV3Core(data,deps({brandV3:true},calls,{state,kind:"tenant"}));
    assert.deepEqual(outcome,{kind:"redirect",to:`/accept/${TOKEN}`});
    assert.deepEqual(calls,["describe"]);
  }
});

// Spec-Change: #490 — R10-JOIN-DEAD company sentence removed (CoS 12/07); dead links use the generic web line. (review r2: data-level check, invitesOpen both, tag-safe paragraphs)
test("#490 no dead-link state shows the organization name", async () => {
  const states = readFileSync(new URL("../components/v3/invite/invite-states.tsx", import.meta.url), "utf8");
  const company = `安居物業 & <測試> "'`;
  const entities: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&nbsp;": " " };
  const decodeAll = (html: string) => html.replace(/&(?:#x([0-9a-f]+)|#(\d+)|amp|lt|gt|quot|apos|nbsp);/gi, (entity, hex, dec) => hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(Number(dec)) : entities[entity.toLowerCase()]);
  const htmlText = (html: string) => decodeAll(html.replace(/<[^>]*>/g, ""));
  for (const locale of ["zh-TW", "en"] as const) {
    const copy = inviteAcceptCopy(locale);
    assert.equal("dead" in copy, false, locale);
    for (const [key, value] of Object.entries(copy)) {
      if (key.startsWith("dead")) assert.doesNotMatch(value, /\{company\}/, `${locale}: ${key}`);
    }
    // 1124b #319: no organization name anywhere on the dead panel, header and h1 included (CoS 12/08).
    const html = inviteJoinPanel({ lineJoin: true, joinDead: true, company }, locale) ?? "";
    assert.ok(htmlText(html).includes(makeT(locale)("i_portal_invite_invalid")), locale);
    for (const [surface, markup] of [["markup", html], ["decoded markup", decodeAll(html)]]) {
      assert.ok(!markup.includes(company), `${locale}: company in panel ${surface}`);
      assert.doesNotMatch(markup, /安居物業|測試|\{company\}/, `${locale}: company fragment in panel ${surface}`);
    }
    const text = htmlText(html);
    assert.ok(!text.includes(company), `${locale}: company in panel text`);
    assert.doesNotMatch(text, /安居物業|測試|\{company\}/, `${locale}: company fragment in panel text`);
  }
  assert.doesNotMatch(states, /InviteDead/);
  const { row, describe } = syntheticInviteReader();
  for (const kind of ["owner", "tenant"]) {
    row.kind = kind;
    row.status = "pending";
    row.expires_at = new Date(Date.now() + 60_000);
    const ready = await describe(TOKEN);
    assert.equal(ready.view.state, "ready", kind);
    assert.equal(ready.page?.firm, row.firm, kind);
    for (const [status, state] of [["pending", "expired"], ["revoked", "revoked"], ["accepted", "used"]]) {
      row.status = status;
      row.expires_at = new Date(Date.now() + (state === "expired" ? -60_000 : 60_000));
      const label = `${kind}/${state}`;
      const result = await describe(TOKEN);
      assert.equal(result.view.state, state, label);
      assert.equal(result.view.kind, kind, label);
      assert.equal(result.page, null, label);
      const json = JSON.stringify(result);
      assert.ok(!json.includes(row.firm), `${label}: firm in result`);
      assert.ok(!json.includes(row.inviter), `${label}: inviter in result`);
      for (const invitesOpen of [false, true]) {
        assert.equal(inviteStateMessageKey(kind, state, invitesOpen), "i_portal_invite_invalid", `${label}/invitesOpen=${invitesOpen}`);
      }
    }
  }
});

test("PLT-75 AC3 only a failed return shows the retry line and preserves Email joining on its private address", async () => {
  const lineReturn = "line-" + "a".repeat(24);
  // Spec-Change: PLT-75-AC3 — an alias alone is ordinary recovery.
  assert.doesNotMatch(render({ lineReturn }), /LINE 登入沒有完成/);
  const html = render({ lineReturn, lineIncomplete: true, line: { orgId: "org-1", persona: "tenant", handoff: true } });
  assert.match(html, /LINE 登入沒有完成，請再試一次，或用 Email 登入。/);
  assert.match(html, /用 Email 加入/);
  const email = render({ lineReturn, initialMode: "create" });
  assert.ok(email.includes('name="lineReturn" value="' + lineReturn + '"'));
  const fields = { token: TOKEN, mode: "create", lineReturn };
  const rejected = await acceptInviteV3Core(form(fields), deps({ brandV3: true }, []));
  assert.deepEqual(rejected, { kind: "redirect", to: "/accept/" + lineReturn + "?mode=create&error=terms" });
  const accepted = await acceptInviteV3Core(form({ ...fields, mode: "signin" }), deps({ brandV3: true }, []));
  assert.equal(accepted.kind, "session");
});

test("PLT-75 AC3 a recovered invitation shows the same used, revoked or expired page as the original", async () => {
  const { row, describe } = syntheticInviteReader();
  const real = createRequire(import.meta.url);
  let opened: string | null = TOKEN;
  const page = compileInviteReader("../app/accept/[token]/page.tsx", {
    "next/headers": { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) },
    "next/navigation": { redirect: (path: string) => { throw Error(path); } },
    "@/server/line/phone-return": { ...await import("./line/phone-return"), openPhoneReturn: () => opened && { token: opened } },
    "@/server/auth": { describeInviteForPage: describe },
    "@/server/session": { readSession: async () => null, requestPrefs: async () => ({ locale: "zh-TW" }) },
    "@/server/auth-actions": { actionAccept: noop },
  }, name => real(name.startsWith("@/") ? fileURLToPath(new URL("../" + name.slice(2), import.meta.url)) : name));
  const accept = page.default as typeof import("../app/accept/[token]/page").default;
  const show = async (token: string) => renderToStaticMarkup(await accept({ params: Promise.resolve({ token }), searchParams: Promise.resolve({}) }));
  const alias = "line-" + "a".repeat(24);
  for (const status of ["accepted", "revoked", "pending"]) {
    row.status = status;
    row.unexpired = status !== "pending";
    row.expires_at = new Date(Date.now() + (row.unexpired ? 60000 : -60000));
    assert.equal(await show(alias), await show(TOKEN));
  }
  opened = null;
  // Spec-Change: PLT-75-AC3 — missing recovery needs invitation guidance.
  await assert.rejects(show(alias), /login\?error=line-invite$/);
});

test("PLT-75 AC3 only a validated alias carries a failure reason, including after a brand change", async () => {
  const real = createRequire(import.meta.url);
  const alias = "line-" + "a".repeat(24);
  let brandV3 = true, other = false;
  const page = compileInviteReader("../app/accept/[token]/page.tsx", {
    "next/headers": { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) },
    "@/server/line/phone-return": { ...await import("./line/phone-return"), openPhoneReturn: () => ({ token: TOKEN }) },
    "@/server/auth": { describeInviteForPage: async () => ({ view: { state: "ready", kind: "tenant", email: "fixture" }, page: { brandV3, firm: "" } }) },
    "@/server/session": { readSession: async () => other ? { email: "other" } : null, requestPrefs: async () => ({ locale: "zh-TW" }) },
    "@/server/invite-identity": { describeInviteIdentity: async () => null },
    "@/server/line/tenant-entry": { lineInviteEntry: async () => null },
    "@/server/auth-actions": { actionAccept: noop, actionAcceptInviteV3: noop },
  }, name => real(name.startsWith("@/") ? fileURLToPath(new URL("../" + name.slice(2), import.meta.url)) : name));
  const accept = page.default as typeof import("../app/accept/[token]/page").default;
  const show = async (token: string, line?: string) => renderToStaticMarkup(await accept({ params: Promise.resolve({ token }), searchParams: Promise.resolve({ line }) }));
  assert.match(await show(alias, "incomplete"), /LINE 登入沒有完成/);
  assert.doesNotMatch(await show(alias, "other"), /LINE 登入沒有完成/);
  assert.doesNotMatch(await show(TOKEN, "incomplete"), /LINE 登入沒有完成/);
  brandV3 = false;
  assert.ok((await show(alias)).includes('name="lineReturn" value="' + alias + '"'));
  other = true;
  const html = await show(alias);
  assert.ok(html.includes(encodeURIComponent("/accept/" + alias)) && !html.includes(TOKEN));
});

test("PLT-75 AC3 legacy refused submit keeps the private address for field and invitation errors", async () => {
  let error = "auth", v3 = false;
  const actions = compileInviteReader("./auth-actions.ts", {
    "next/headers": { headers: async () => new Headers() },
    "next/navigation": { redirect: (path: string) => { throw Error(path); } },
    "./line/phone-return": await import("./line/phone-return"), "../lib/shown-terms": await import("../lib/shown-terms"),
    "./session": { readSession: async () => null },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async () => null },
    "./auth": { describeInviteForPage: async () => ({ view: { kind: "tenant" }, page: { brandV3: v3 } }), acceptInvite: async (token: string) => {
      assert.ok(token === TOKEN);
      return { ok: false, kind: "tenant", error };
    } },
  });
  const submit = actions.actionAccept as typeof import("./auth-actions").actionAccept;
  const lineReturn = "line-" + "a".repeat(24);
  await assert.rejects(submit(form({ token: TOKEN, lineReturn })), { message: "/accept/" + lineReturn + "?error=auth" });
  error = "expired";
  await assert.rejects(submit(form({ token: TOKEN, lineReturn })), { message: "/accept/" + lineReturn });
  // PLT-81-AC1: a 3.0 company never takes this form.
  v3 = true;
  await assert.rejects(submit(form({ token: TOKEN, lineReturn })), { message: "/accept/" + lineReturn + "?mode=create&error=terms" });
});

test("PLT-75 AC3 Email validation error renews only a matching unexpired private return", async t => {
  const phone = await import("./line/phone-return");
  const old = process.env.ESIGN_EMAIL_SECRET;
  t.after(() => { if (old === undefined) delete process.env.ESIGN_EMAIL_SECRET; else process.env.ESIGN_EMAIL_SECRET = old; });
  process.env.ESIGN_EMAIL_SECRET = (await import("./line/login-link")).randomProof();
  const slot = "a".repeat(24), name = phone.phoneCookieNames(slot).recovery, lineReturn = "line-" + slot;
  let now = Date.now(), writes = 0;
  t.mock.method(Date, "now", () => now);
  let value = phone.sealPhoneReturn(slot, TOKEN);
  const jar = {
    get: (key: string) => key === name ? { value } : undefined,
    set: (key: string, updated: string, options: unknown) => {
      assert.equal(key, name);
      assert.deepEqual(options, { secure: true, httpOnly: true, sameSite: "lax", path: "/", maxAge: phone.phoneReturnSeconds });
      value = updated; writes++;
    },
  };
  const actions = compileInviteReader("./auth-actions.ts", {
    "next/headers": { cookies: async () => jar, headers: async () => new Headers() },
    "next/navigation": { redirect: (path: string) => { throw Error(path); } },
    "./invite-accept-v3": { acceptInviteV3Core }, "./line/phone-return": phone, "./shown-terms": await import("./shown-terms"),
    "./join-code": await import("./join-code"), "./join-by-code": { joinByCode: async () => ({ answer: { step: "form", error: "weak" } }) },
    "./session": { readSession: async () => null, requestPrefs: async () => ({ locale: "zh-TW" }) }, "@/server/b017-custom-role-governance": { guardEffectiveSession: async () => null },
  });
  const submit = actions.actionAcceptInviteV3 as typeof import("./auth-actions").actionAcceptInviteV3;
  // Spec-Change: PLT-81-AC2 — the form answers in place, without a redirect.
  const fail = async (token: string) => assert.deepEqual(await submit(form({ token, lineReturn, step: "send" })), { step: "form", error: "weak" });
  now += 1700000;
  await fail("X".repeat(43));
  assert.equal(writes, 0);
  await fail(TOKEN);
  assert.equal(writes, 1);
  now += 110000;
  // Spec-Change: PLT-75-AC3 — renewal preserves mint order for cleanup.
  const renewed = phone.openPhoneReturn(slot, value);
  assert.ok(renewed?.token === TOKEN && renewed.created === now - 1810000);
  now += 1800000;
  await fail(TOKEN);
  assert.equal(writes, 1);
});

test("PLT-75 AC7 localized invitation, other account guard and neutral fallback with no credentials", async () => {
  const real = createRequire(import.meta.url);
  const alias = "line-" + "a".repeat(24);
  let other = false, reads = 0, recovery = true;
  let locale = "zh-TW";
  const page = compileInviteReader("../app/accept/[token]/page.tsx", {
    "next/headers": { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) },
    "next/navigation": { redirect: (path: string) => { throw Error(path); } },
    "@/server/line/phone-return": { ...await import("./line/phone-return"), openPhoneReturn: () => recovery && { token: TOKEN } },
    "@/server/auth": { describeInviteForPage: async () => {
      reads++;
      return { view: { state: "ready", kind: "tenant", email: "fixture" }, page: { brandV3: true, firm: "Example" } };
    } },
    "@/server/session": { readSession: async () => other ? { email: "other" } : null, requestPrefs: async () => ({ locale }) },
    "@/server/invite-identity": { describeInviteIdentity: async () => null },
    "@/server/line/tenant-entry": { lineInviteEntry: async () => ({ persona: "tenant", orgId: "fixture" }) },
    "@/server/line/card-gate": { lineCardEnabled: async () => true },
    "@/server/line/invite-handoff": { handoffSecretReady: () => true },
    "@/server/auth-actions": { actionAcceptInviteV3: noop },
  }, name => real(name.startsWith("@/") ? fileURLToPath(new URL("../" + name.slice(2), import.meta.url)) : name));
  const accept = page.default as typeof import("../app/accept/[token]/page").default;
  const show = async (token: string) => renderToStaticMarkup(await accept({ params: Promise.resolve({ token }), searchParams: Promise.resolve({ line: "again" }) }));
  for (const [lang, again, title, detail, guidance] of [
    ["zh-TW", "LINE 打開了另一個瀏覽器視窗。請在這裡再按一次「用 LINE 加入」，就會繼續。", "登入尚未完成", "LINE 開啟了另一個視窗，無法在這裡繼續。", "請重新打開原本的連結，或再掃描一次 QR Code。"],
    ["en", 'LINE opened a different browser window. Tap "Join with LINE" again here to continue.', "Sign-in isn't finished yet", "LINE opened a different window, and you can't continue here.", "Open the original link again, or scan the QR code again."],
  ]) {
    locale = lang;
    const normalize = (html: string) => html.replaceAll("&quot;", '"').replaceAll("&#x27;", "'");
    for (let i = 0; i < 2; i++) {
      const html = normalize(await show(alias));
      assert.ok(html.includes('class="inv-v3-next" role="status">' + again) && html.indexOf(again) < html.indexOf("invite-v3-line"));
      assert.ok(html.includes("invite-v3-email") && (locale === "en" || html.includes("用 Email 加入")));
    }
    assert.ok(!normalize(await show(TOKEN)).includes(again));
    other = true;
    const blocked = await show(alias);
    assert.ok(blocked.includes("/api/auth/sign-out") && !blocked.includes("invite-v3-line") && !blocked.includes(TOKEN));
    other = false;
    const before = reads;
    const fallback = normalize(await show("line-return"));
    assert.ok([title, detail, guidance].every(line => fallback.includes(line)));
    assert.doesNotMatch(fallback, /<input|<form|<button|<a\b|Example|Email/);
    assert.equal(reads, before);
    recovery = false;
    await assert.rejects(show(alias), /\/accept\/line-return$/);
    recovery = true;
  }
});

test("PLT-76 AC11 the window LINE moved to shows one card; a second trip never brings it back by itself", async () => {
  const real = createRequire(import.meta.url);
  const alias = "line-" + "a".repeat(24), phone = "iPhone Mobile Safari";
  let trip = 1, session: { userId: string; email: string } | null = null, elsewhere = false, agent = phone, email = "fixture", offered = true;
  const page = compileInviteReader("../app/accept/[token]/page.tsx", {
    "next/headers": { headers: async () => new Headers({ "user-agent": agent }), cookies: async () => ({ get: () => undefined }) },
    "next/navigation": { redirect: (path: string) => { throw Error(path); } },
    "@/server/line/phone-return": { ...await import("./line/phone-return"), openPhoneReturn: () => ({ token: TOKEN, created: 0, trip }) },
    "@/server/auth": { describeInviteForPage: async () => ({ view: { state: "ready", kind: "tenant", email, collectEmail: !email }, page: { brandV3: true, firm: "Example" } }) },
    "@/server/session": { readSession: async () => session, requestPrefs: async () => ({ locale: "zh-TW" }) },
    "@/server/invite-identity": { describeInviteIdentity: async () => ({ places: ["Room 1"] }) },
    "@/server/line/tenant-entry": { lineInviteEntry: async () => offered ? { persona: "tenant", orgId: "fixture" } : null, signedInElsewhere: async () => elsewhere, signedInAsStaff: async () => false },
    "@/server/line/card-gate": { lineCardEnabled: async () => true },
    "@/server/line/invite-handoff": { handoffSecretReady: () => true },
    "@/server/auth-actions": { actionAcceptInviteV3: noop },
  }, name => real(name.startsWith("@/") ? fileURLToPath(new URL("../" + name.slice(2), import.meta.url)) : name));
  const accept = page.default as typeof import("../app/accept/[token]/page").default;
  const show = async (query: Record<string, string>, token = alias) => renderToStaticMarkup(await accept({ params: Promise.resolve({ token }), searchParams: Promise.resolve(query) }));
  const inOrder = ["Example邀請你加入租多啦", "租客・Room 1", "LINE 換了一個瀏覽器視窗，請在這裡完成加入。按「同意並加入」後，會再短暫開啟 LINE 一次。",
    "我同意將 LINE 帳號綁定至此公司的聯絡人並接收通知。", 'data-testid="invite-v3-consent"', ">同意並加入<", ">用 Email 加入<"];
  const isCard = (html: string) => {
    const at = inOrder.map(part => html.indexOf(part));
    assert.ok(at.every((n, i) => n >= 0 && (!i || n > at[i - 1])), at.join());
    assert.equal(html.match(/type="checkbox"/g)?.length, 2);
    assert.doesNotMatch(html, /checked=""|已確認|其他 LINE|用 LINE 加入|已有帳號|href="https/);
  };
  isCard(await show({ line: "again" }));
  // The first page is unchanged.
  const first = await show({}, TOKEN);
  assert.ok(first.includes("用 LINE 加入") && !first.includes("checkbox") && !first.includes("同意並加入"));
  // Inside LINE or on a computer there is no such trip: today's page.
  agent = "iPhone Mobile Line/14.0";
  assert.ok((await show({ line: "again" })).includes("請在這裡再按一次「用 LINE 加入」"));
  // Loaded again when the company's LINE join is off: the way by Email, and no word about a button that isn't there.
  offered = false;
  const byEmail = await show({ line: "again" });
  assert.ok(byEmail.includes(">用 Email 加入<") && !byEmail.includes("LINE"), byEmail);
  offered = true;
  agent = phone;
  trip = 2;
  isCard(await show({ line: "incomplete" }));
  for (const query of [{}, { line: "again" }] as Record<string, string>[]) await assert.rejects(show(query), /\/accept\/line-return$/);
  assert.ok((await show({ mode: "create", error: "weak" })).includes("invite-v3-form-create"), "the Email form keeps its errors");
  // Signed in as someone else: said before anybody ticks, and signing out returns to the same card.
  session = { userId: "other", email: "other@example.test" }; elsewhere = true; email = "";
  for (const [n, line] of [[1, "again"], [2, "incomplete"]] as const) {
    trip = n;
    const html = await show({ line });
    assert.ok(html.includes(encodeURIComponent("/accept/" + alias + "?line=" + line)) && !html.includes("checkbox") && !html.includes("portal-email"));
    assert.ok(html.includes("你目前登入的是另一個帳號。請先登出，再繼續加入Example。"), "said also when the invitation has no Email");
  }
  // The same after LINE came back to the window that started, where there is no card.
  trip = 0;
  const same = await show({ line: "incomplete" });
  assert.ok(same.includes("你目前登入的是另一個帳號。請先登出，再繼續加入Example。") && same.includes(encodeURIComponent("/accept/" + alias)) && !same.includes("other@example.test"));
  trip = 2;
  elsewhere = false; email = session.email;
  isCard(await show({ line: "incomplete" }));
});
