// B-005 S1 — R14-ACCEPT on Brand 3.0 (PLT-56-AC1, AC5, AC6, AC7; R10-JOIN-DEAD). Unit and source checks.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { InviteAcceptV3 } from "../components/v3/invite/invite-accept";
import { InviteShellV3 } from "../components/v3/invite/invite-shell";
import { InviteDeadV3, InviteOtherAccountV3 } from "../components/v3/invite/invite-states";
import { bootstrapLineInvite, runLineInvite, startLineInvite } from "../components/line-invite-entry";
import { acceptInviteV3Core, type InviteAcceptV3Deps } from "./invite-accept-v3";
import { ConsentGateForm } from "../components/consent-check";
import { inviteConsentNextOn } from "./line/login-link";
import { inviteAcceptCopy } from "../i18n/lanes/brand-v3-invite-accept";
import { inviteBrandV3 } from "./invite-brand";
import type { Client } from "pg";
import { lineCardEnabled } from "./line/card-gate";
import type { EntryAdmission } from "./line/entry";
import ts from "typescript";

const TOKEN = "T".repeat(43);
const noop = async () => {};
const base = {
  locale: "zh-TW" as const, token: TOKEN, action: noop, lead: "安居物業邀請你加入租多啦", identity: "租客・信義路 2 樓",
  email: "tenant@example.com", collectEmail: false, initialMode: null, error: "",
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
  assert.ok(html.includes(copy.multi) && html.includes(copy.existing));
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

test("PLT-56-AC6 create mode expands Email, 密碼 twice, consent and 「建立帳號並加入」 in the same card", () => {
  const html = render({ initialMode: "create" });
  assert.match(html, /data-testid="invite-v3-form-create"/);
  for (const id of ["invite-v3-email-input", "invite-v3-password", "invite-v3-confirm", "invite-v3-consent"]) assert.ok(html.includes(`data-testid="${id}"`), id);
  assert.ok(html.includes("建立帳號並加入"));
  assert.match(html, /<input type="hidden" name="mode" value="create"\/>/);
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

test("PLT-56-AC6 collect-email invites get an editable Email field with today's hint; errors show in the card", () => {
  const html = render({ initialMode: "create", collectEmail: true, email: "", error: "兩次密碼不一致。請再輸入一次。" });
  assert.match(html, /<input class="inv-v3-inp" type="email" autoComplete="email" required=""[^>]*name="email" value=""\/>/);
  assert.equal(html.includes("readOnly"), false);
  assert.ok(html.includes("請填寫你的 Email。"));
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

test("PLT-56-AC1 R10-JOIN-DEAD uses the Round 16 string, one sentence and no button", () => {
  const html = renderToStaticMarkup(<InviteDeadV3 locale="zh-TW" company="安居物業" />);
  assert.ok(html.includes("此加入連結已失效，請向安居物業的管理員索取新的連結。"));
  assert.ok(html.includes("<h1>加入連結已失效</h1>"));
  assert.equal(/<button|<form|<a /.test(html), false);
});

test("PLT-56-AC7 another signed-in account shows today's content inside the 3.0 card", () => {
  const html = renderToStaticMarkup(<InviteOtherAccountV3 locale="zh-TW" company="安居物業" inviteEmail="a@example.com"
    currentEmail="b@example.com" signOutAction="/api/auth/sign-out?next=%2Faccept%2Fx" />);
  for (const id of ["portal-invite-title", "portal-email", "portal-other-account", "portal-sign-out-continue"]) assert.ok(html.includes(`data-testid="${id}"`), id);
  assert.ok(html.includes('class="inv-v3"'));
});

test("Round 16 tone: S1's new strings use the approved formal versions and 你, never 您", () => {
  const zh = inviteAcceptCopy("zh-TW");
  assert.equal(zh.dead, "此加入連結已失效，請向{company}的管理員索取新的連結。");
  assert.equal(zh.multi, "之後可在「登入方式」新增其他方式，皆為同一個帳號。");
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
  assert.equal(createHash("sha256").update(page.slice(start, end)).digest("hex"),
    "61c521dda30123ce301dfa76b1821a962d8fa4d4b0a970992671434adf817fc9", "v2 markup changed");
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
  const fields = { token: TOKEN, mode: "create", password: "Fresh1234", confirm: "Fresh1234", consent: "on" };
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

test("PLT-56-AC6 create mode needs consent and matching passwords before anything is read; then records consent", async () => {
  for (const [fields, error] of [
    [{ token: TOKEN, mode: "create", password: "Fresh1234", confirm: "Fresh1234" }, "consent"],
    [{ token: TOKEN, mode: "create", password: "Fresh1234", confirm: "Other1234", consent: "on" }, "mismatch"],
  ] as const) {
    const calls: string[] = [];
    assert.deepEqual(await acceptInviteV3Core(form(fields), deps({ brandV3: true }, calls)), { kind: "redirect", to: `/accept/${TOKEN}?mode=create&error=${error}` });
    assert.deepEqual(calls, [], "no read before validation");
  }
  const calls: string[] = [];
  const ok = await acceptInviteV3Core(form({ token: TOKEN, mode: "create", password: "Fresh1234", confirm: "Fresh1234", consent: "on" }), deps({ brandV3: true }, calls));
  assert.deepEqual(ok, { kind: "session", token: "session-token", destination: "/t" });
  assert.deepEqual(calls, ["describe", "accept:[true,false,true]"], "consent true, not sign-in only, record the 3.0 consent");
});

test("S1-R03 「登入並加入」 passes sign-in only (never creates an account) and needs no confirm or consent", async () => {
  const calls: string[] = [];
  const outcome = await acceptInviteV3Core(form({ token: TOKEN, mode: "signin", password: "Fresh1234" }), deps({ brandV3: true }, calls));
  assert.equal(outcome.kind, "session");
  assert.deepEqual(calls, ["describe", "accept:[false,true,false]"], "sign-in only, no consent record");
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
  assert.equal(createHash("sha256").update(v2).digest("hex"), "238c1e4544e28f1daa66d41b7a6f1845488860db2be73ab055865bf29104af50");
  assert.match(page, /const v3 = params\.v === "3" \? await inviteConsentBrand\(session\.orgId\) : null;/);
  assert.ok(page.indexOf("consentCoversCurrent(await readConsent(session.userId))") < page.indexOf("inviteConsentBrand("), "consent still enforced first");
  const actions = readFileSync(new URL("./auth-actions.ts", import.meta.url), "utf8");
  assert.match(actions, /redirect\(`\/consent\/portal\?next=\$\{encodeURIComponent\(next\)\}&v=3`\);/);
  assert.match(page, /titleKey="i_portal_consent_title" marker="3" \/>/, "the 3.0 card posts the marker back");
  const consentActions = readFileSync(new URL("./consent-actions.ts", import.meta.url), "utf8");
  assert.match(consentActions, /&error=consent\$\{formData\.get\("v"\) === "3" \? "&v=3" : ""\}/, "a consent error keeps the marker");
});

test("S1-R05 only the 3.0 path sets the separate record-consent argument; actionAccept cannot reach it", () => {
  const actions = readFileSync(new URL("./auth-actions.ts", import.meta.url), "utf8");
  const legacy = actions.slice(actions.indexOf("export async function actionAccept("), actions.indexOf("function teamLinkFailure"));
  const call = legacy.slice(legacy.indexOf("acceptInvite("), legacy.indexOf(");", legacy.indexOf("acceptInvite(")));
  assert.equal(call.split("\n").filter((line) => line.trim().endsWith(",")).length, 8, "actionAccept passes exactly today's eight arguments");
  const auth = readFileSync(new URL("./auth.ts", import.meta.url), "utf8");
  assert.match(auth, /return acceptPortalInvite\(token, password, meta, view\.kind, emailRaw, sessionEmail, recordPortalConsent, signInOnly\);/);
  assert.match(auth, /if \(recordPortalConsent\) \{\n    try \{\n      await writeConsent\(saved\.userId, "portal"\);/);
});

test("S1-R02 ConsentGateForm markup is unchanged without the marker and adds one hidden field with it", () => {
  const without = renderToStaticMarkup(<ConsentGateForm action={async () => {}} variant="portal" next="/t" titleKey="i_portal_consent_title" />);
  const withMarker = renderToStaticMarkup(<ConsentGateForm action={async () => {}} variant="portal" next="/t" titleKey="i_portal_consent_title" marker="3" />);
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

test("PLT-59 native POST form waits for bootstrap proof then enables one submit", async () => {
  const { HandoffStartForm } = await import("../components/v3/invite/invite-accept");
  const initial = render({ line: { orgId: "org-1", persona: "tenant", handoff: true } });
  assert.ok(/<form(?=[^>]*method="post")(?=[^>]*action="\/api\/line\/handoff\/start")/.test(initial));
  assert.match(initial, /<button[^>]*type="submit"[^>]*disabled=""[^>]*data-testid="invite-v3-line"/);
  assert.match(initial, /name="inviteToken"[^>]*value="/);
  assert.match(initial, /name="csrf"[^>]*value=""/);
  const ready = renderToStaticMarkup(<HandoffStartForm token={TOKEN} csrf="synthetic" label="用 LINE 加入" />);
  assert.match(ready, /name="csrf"[^>]*value="synthetic"/);
  assert.doesNotMatch(ready, /disabled|href=|handoff=/);
  const source = readFileSync("src/components/v3/invite/invite-accept.tsx", "utf8");
  assert.match(source, /useEffect\(\(\) => \{[\s\S]*?bootstrapLineInvite\(\{ orgId \}\)[\s\S]*?setCsrf\(value\)/);
  // Spec-Change: PLT-59 PR 3 — lineError applies only to the handoff card.
  assert.match(render({ line: { orgId: "org-1", persona: "tenant", handoff: true }, lineFailed: true }), /請重新登入或開啟邀請。/);
});

test("PLT-59 native no-referrer POST keeps proof and same-origin document admission; JSON unchanged", async () => {
  const { csrfCheck } = await import("./line/login-routes");
  const origin = "https://example.test";
  const proof = { browser: "B".repeat(43), csrf: "C".repeat(43) };
  const metadata = { origin: "null", host: "example.test", "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  const request = (headers: Record<string, string>) => new Request(origin + "/api/line/handoff/start", { method: "POST", headers });
  csrfCheck(request(metadata), proof, proof.csrf, true);
  assert.throws(() => csrfCheck(request(metadata), proof, proof.csrf));
  assert.throws(() => csrfCheck(request(metadata), proof, undefined, true));
  for (const headers of [{ origin: "null", host: "example.test" }, { ...metadata, "sec-fetch-site": "cross-site" }, { ...metadata, "sec-fetch-mode": "cors" }, { ...metadata, "sec-fetch-dest": "iframe" }])
    assert.throws(() => csrfCheck(request(headers), proof, proof.csrf, true));
  csrfCheck(request({ origin }), proof, proof.csrf);
});

test("PLT-59 submit fallback waits 1500ms, cancels on pagehide or beforeunload; copy is invite page only", async () => {
  const { scheduleHandoffFallback, copyInvitePage, invitePageUrl } = await import("../components/v3/invite/invite-accept");
  let visible: DocumentVisibilityState = "visible", shown = 0, pending = () => {};
  const page = new EventTarget() as unknown as Window;
  const schedule = ((fn: () => void, ms: number) => {
    assert.equal(ms, 1500); pending = fn; return 1;
  }) as unknown as typeof setTimeout;
  const cancel = (() => {}) as typeof clearTimeout;
  let cleanup = scheduleHandoffFallback(() => { shown++; }, () => visible, schedule, cancel, page);
  assert.equal(shown, 0);
  visible = "hidden"; pending(); assert.equal(shown, 0); cleanup();
  cleanup = scheduleHandoffFallback(() => { shown++; }, () => visible, schedule, cancel, page);
  visible = "visible"; page.dispatchEvent(new Event("pagehide")); pending(); assert.equal(shown, 0); cleanup();
  cleanup = scheduleHandoffFallback(() => { shown++; }, () => visible, schedule, cancel, page);
  page.dispatchEvent(new Event("beforeunload")); pending(); assert.equal(shown, 0); cleanup();
  cleanup = scheduleHandoffFallback(() => { shown++; }, () => visible, schedule, cancel, page);
  pending(); assert.equal(shown, 1); cleanup();
  let copied = "";
  const location = { origin: "https://example.test", pathname: "/accept/" + TOKEN, search: "?handoff=synthetic" };
  assert.equal(await copyInvitePage(location, async value => { copied = value; }), true);
  assert.equal(copied, location.origin + location.pathname);
  assert.equal(await copyInvitePage({ origin: "https://liff.line.me", pathname: "/liff" }, async () => assert.fail("never copy handoff")), false);
  assert.equal(await copyInvitePage(location, async () => { throw Error("denied"); }), false);
  assert.equal(invitePageUrl(location), location.origin + location.pathname);
});

test("PLT-59 clipboard failure labels manual-copy textbox by fallback line, not copy button", async () => {
  const filename = resolve("src/components/v3/invite/invite-accept.tsx");
  const code = ts.transpileModule(readFileSync(filename, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } }).outputText;
  const localRequire = createRequire(filename);
  const { lineTenantCopy } = await import("../i18n/line-tenant");
  const { caseShareCopy } = await import("../i18n/lanes/brand-v3-case-share");
  const fallback = lineTenantCopy("zh-TW").handoffFallback, copy = caseShareCopy("zh-TW").copy;
  const location = { origin: "https://example.test", pathname: "/accept/" + TOKEN };
  const url = location.origin + location.pathname;
  let attempts = 0, hook = 0;
  let click: (() => Promise<void>) | undefined;
  // Start in the visible fallback state. Capture the real copy handler and its state updates across SSR renders.
  const state = new Map<number, unknown>([[7, true]]);
  const injectedReact = {
    ...React,
    default: {
      ...React,
      createElement: (...args: Parameters<typeof React.createElement>) => {
        const element = React.createElement(...args);
        if (element.type === "button" && args[2] === copy) click = (args[1] as { onClick: () => Promise<void> }).onClick;
        return element;
      },
    },
    useState: (initial: unknown) => {
      const index = ++hook;
      const [value] = React.useState(state.has(index) ? state.get(index) : initial);
      return [value, (next: unknown) => state.set(index, next)];
    },
  };
  const exports: { InviteAcceptV3?: typeof InviteAcceptV3 } = {};
  new Function("require", "exports", "window", "navigator", code)((name: string) => name === "react" ? injectedReact : localRequire(name), exports,
    { location }, { clipboard: { writeText: async (value: string) => { attempts++; assert.equal(value, url); throw Error("denied"); } } });
  const Component = exports.InviteAcceptV3!;
  const show = () => { hook = 0; return renderToStaticMarkup(<Component {...base} line={{ orgId: "org-1", persona: "tenant", handoff: true }} />); };
  assert.doesNotMatch(show(), /<input[^>]*type="text"/);
  assert.ok(click);
  await click();
  assert.equal(attempts, 1);
  const html = show();
  const input = html.match(/<input[^>]*type="text"[^>]*>/)?.[0];
  assert.ok(input);
  assert.ok(input.includes(`value="${url}"`));
  assert.match(input, /readOnly=""/i);
  assert.doesNotMatch(input, /aria-label=/);
  const labelId = input.match(/aria-labelledby="([^"]+)"/)?.[1];
  assert.ok(labelId);
  assert.ok(html.includes(`<p id="${labelId}">${fallback}</p>`));
  assert.equal(count(html, `id="${labelId}"`), 1);
  assert.equal(count(html, `>${copy}</button>`), 1);
  assert.doesNotMatch(html, new RegExp(`aria-label="${copy}"`));
});

test("PLT-59 OFF invite ready card retains identical markup without handoff preparation", () => {
  const old = render();
  const off = render({ line: { orgId: "org-1", persona: "tenant", handoff: false } });
  assert.equal(off, old);
  // Spec-Change: PLT-59 PR 3 — fixed #483 SSR ready card digest, independently derived from faec5ec1.
  assert.equal(createHash("sha256").update(off).digest("hex"), "bc537fc3c6bf186aab1f860ea94251960d1277f992d324cf4cd86e40e11e9b36");
  assert.doesNotMatch(off, /liff\.line\.me|如果 LINE 沒有開啟|已複製連結/);
});


test("PLT-59 /accept ignores lineError when tenant handoff OFF, owner or email-only; ON shows one status", async () => {
  const source = readFileSync("src/app/accept/[token]/page.tsx", "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } }).outputText;
  const show = async (enabled: boolean, kind: "tenant" | "owner", hasLine: boolean, lineError?: string) => {
    const mocks: Record<string, unknown> = {
      "@/server/line/card-gate": { lineCardEnabled: async () => enabled },
      "@/server/line/tenant-entry": { lineInviteEntry: async () => hasLine ? { orgId: "org-1", persona: kind } : null },
      "next/headers": { headers: async () => new Headers() },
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
  assert.equal(count(await show(true, "tenant", true, "1"), 'data-testid="invite-v3-line-failed"'), 1);
});

test("PLT-59 handoff lineError plus failed bootstrap renders exactly one status", () => {
  // SSR with the real component's post-bootstrap failure state injected into its second local hook.
  const filename = resolve("src/components/v3/invite/invite-accept.tsx");
  const code = ts.transpileModule(readFileSync(filename, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } }).outputText;
  const localRequire = createRequire(filename);
  let hook = 0;
  const injectedReact = { ...React, default: React, useState: (initial: unknown) => React.useState(++hook === 6 ? true : initial) };
  const exports: { InviteAcceptV3?: typeof InviteAcceptV3 } = {};
  new Function("require", "exports", code)((name: string) => name === "react" ? injectedReact : localRequire(name), exports);
  const Component = exports.InviteAcceptV3!;
  for (const lineFailed of [false, true]) {
    hook = 0;
    const html = renderToStaticMarkup(<Component {...base} line={{ orgId: "org-1", persona: "tenant", handoff: true }} lineFailed={lineFailed} />);
    assert.ok(hook >= 6);
    assert.equal(count(html, 'data-testid="invite-v3-line-failed"'), 1);
    assert.match(html, /請重新登入或開啟邀請。/);
  }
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
 assert.equal(await lineCardEnabled("org", {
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
 assert.match(source, /if \(!await lineCardEnabled\(\)\) return null;/);
 // Spec-Change: PLT-59 PR 3, CoS 12/07 A1 — strip only the live entry additions; demo markup stays pinned.
 const off = source.replace('import { lineCardEnabled } from "@/server/line/card-gate";\n', "")
  .replace('import { unifiedEntryAdmission } from "@/server/line/entry";\n', "")
  .replace('import { buildLiffUrl, LIFF_ID } from "@/server/line/liff-url";\n', "")
  .replace('import { lineTenantCopy } from "@/i18n/line-tenant";\n', "")
  .replace(`async function loginLineEntry(locale: Parameters<typeof lineTenantCopy>[0]) {
  // Fails closed: any flag, DB or configuration error hides the LINE link and leaves Email login working.
  try {
    if (!await lineCardEnabled()) return null;
    const liffId = (await unifiedEntryAdmission())?.channel?.liff_id;
    if (!liffId || !LIFF_ID.test(liffId)) return null;
    return <a className="btn block" href={buildLiffUrl({ liffId })} data-testid="login-line-entry">{lineTenantCopy(locale).login}</a>;
  } catch {
    return null;
  }
}

`, "")
  .replace(`  // PLT-59 PR 3 (A1): the live LINE link replaces the demo-only LINE button, so one LINE entry shows at most.
  // Read only when the Email form renders (after the session redirect and the 2FA/backup steps).
  const emailForm = !(params.step === "backup" && backup?.clearCookie) && params.step !== "2fa" && params.step !== "enroll";
  const liveLine = emailForm ? await loginLineEntry(prefs.locale) : null;
`, "")
  .replace('            {liveLine}\n', "")
  .replace('            {!liveLine && demoLine && lineLoginEnabled() ? (\n', '            {demoLine && lineLoginEnabled() ? (\n');
 const digest = (text: string) => createHash("sha256").update(text).digest("hex");
 assert.equal(digest(off), "d85b55ead244bc8243f61371c6261e7ee6fab026616f8f8f3a0fd6ed43249249");
});

test("PLT-59 /login renders approved LINE outline link only ON; email form unchanged", async () => {
  const source = readFileSync("src/app/login/page.tsx", "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } }).outputText;
  const { lineTenantCopy } = await import("../i18n/line-tenant");
  type Opts = { fail?: "gate" | "admission" | "shape"; params?: object; session?: boolean; reads?: string[]; backupCodes?: boolean };
  const offOn = async (enabled: boolean, liffId: string | null = "1234567890-Configured", demo = false, demoLogin = true, opts: Opts = {}) => {
    const noop = () => null;
    const mocks: Record<string, unknown> = {
      "@/server/line/card-gate": { lineCardEnabled: async () => {
        opts.reads?.push("gate");
        if (opts.fail === "gate") throw new Error("flag store unavailable");
        return enabled;
      } },
      "@/server/line/entry": { unifiedEntryAdmission: async () => {
        opts.reads?.push("admission");
        assert.equal(enabled, true, "OFF must not read LIFF configuration");
        if (opts.fail === "admission") throw new Error("line_channels unavailable");
        if (opts.fail === "shape") return {};
        return liffId === null ? null : { channel: { liff_id: liffId } };
      } },
      "next/navigation": { redirect: (to: string) => { throw new Error(`REDIRECT ${to}`); } },
      "@/server/role-home-v3": { roleHomeForSession: async () => "/t" },
      "@/server/auth": { CHALLENGE_COOKIE: "c", peekChallenge: async () => null },
      "@/server/backup": { BACKUP_COOKIE: "b", backupDisplay: () => (opts.backupCodes ? { codes: ["1111-2222"], clearCookie: true } : null) },
      "@/components/backup-codes": { BackupCodes: () => React.createElement("ol", { "data-testid": "backup-codes" }) },
      "@/server/line/liff-url": await import("./line/liff-url"),
      "@/i18n/line-tenant": { lineTenantCopy },
      "next/headers": { cookies: async () => ({ get: () => undefined }) },
      "@/i18n": { makeT: () => (key: string) => key },
      "@/components/auth-hash": { AuthHashForward: noop },
      "@/components/brand": { AuthBrand: noop },
      "@/server/brand-v2": { brandV2Enabled: () => false },
      "@/line-copy": { appFooterText: (value: string) => value, footerHasProductLine: () => false },
      "@/server/demo": { showDemoLineCopy: () => demo, lineLoginEnabled: () => demoLogin, demoModeEnabled: () => demo },
      "@/server/session": { readSession: async () => (opts.session ? { userId: "u" } : null), requestPrefs: async () => ({ locale: "zh-TW" }) },
    };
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
  // step=backup without codes falls through to the Email form, so the link renders there.
  const noCodes = await offOn(true, undefined, false, true, { params: { step: "backup" } });
  assert.match(noCodes, /login-submit/);
  assert.equal(count(noCodes, 'data-testid="login-line-entry"'), 1);
});
