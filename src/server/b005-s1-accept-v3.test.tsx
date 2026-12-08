// B-005 S1 — R14-ACCEPT on Brand 3.0 (PLT-56-AC1, AC5, AC6, AC7; R10-JOIN-DEAD). Unit and source checks.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { InviteAcceptV3 } from "../components/v3/invite/invite-accept";
import { InviteShellV3 } from "../components/v3/invite/invite-shell";
import { InviteOtherAccountV3 } from "../components/v3/invite/invite-states";
import { runLineInvite, startLineInvite } from "../components/line-invite-entry";
import { acceptInviteV3Core, type InviteAcceptV3Deps } from "./invite-accept-v3";
import { ConsentGateForm } from "../components/consent-check";
import { inviteConsentNextOn } from "./line/login-link";
import { inviteAcceptCopy } from "../i18n/lanes/brand-v3-invite-accept";
import { inviteBrandV3 } from "./invite-brand";
import { makeT } from "../i18n";
import { inviteJoinPanel } from "./line/invite-join-panel";
import { inviteStateMessageKey } from "./team-invites";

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

// Spec-Change: #490 — R10-JOIN-DEAD company sentence removed (CoS 12/07); dead links use the generic web line.
// The former PLT-56-AC1 R10-JOIN-DEAD component test is replaced by the #490 regression below.

test("PLT-56-AC7 another signed-in account shows today's content inside the 3.0 card", () => {
  const html = renderToStaticMarkup(<InviteOtherAccountV3 locale="zh-TW" company="安居物業" inviteEmail="a@example.com"
    currentEmail="b@example.com" signOutAction="/api/auth/sign-out?next=%2Faccept%2Fx" />);
  for (const id of ["portal-invite-title", "portal-email", "portal-other-account", "portal-sign-out-continue"]) assert.ok(html.includes(`data-testid="${id}"`), id);
  assert.ok(html.includes('class="inv-v3"'));
});

test("Round 16 tone: S1's new strings use the approved formal versions and 你, never 您", () => {
  const zh = inviteAcceptCopy("zh-TW");
  // Spec-Change: #490 — R10-JOIN-DEAD company sentence removed (CoS 12/07); dead links use the generic web line.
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
    "next/headers": { headers: async () => new Headers() },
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
          for (const account of [null, { email: "other@example.invalid" }]) {
            session = account;
            const label = `${kind}/${state}/brand_v3=${brandV3}/${locale}/${session ? "other-account" : "signed-out"}`;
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
  const entities: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" };
  const htmlText = (html: string) => html.replace(/<[^>]*>/g, "").replace(/&(?:#x([0-9a-f]+)|#(\d+)|amp|lt|gt|quot|apos);/gi, (entity, hex, dec) => hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(Number(dec)) : entities[entity.toLowerCase()]);
  for (const locale of ["zh-TW", "en"] as const) {
    const copy = inviteAcceptCopy(locale);
    assert.equal("dead" in copy, false, locale);
    for (const [key, value] of Object.entries(copy)) {
      if (key.startsWith("dead")) assert.doesNotMatch(value, /\{company\}/, `${locale}: ${key}`);
    }
    // The current shell still has a company-bearing header and h1; #489 handles the shell separately.
    const html = inviteJoinPanel({ lineJoin: true, joinDead: true, company }, locale) ?? "";
    const paragraphs = [...html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/g)].map((m) => htmlText(m[1]));
    assert.ok(paragraphs.includes(makeT(locale)("i_portal_invite_invalid")), locale);
    for (const text of paragraphs) {
      assert.ok(!text.includes(company), `${locale}: company in paragraph`);
      assert.doesNotMatch(text, /安居物業|測試/, `${locale}: company fragment in paragraph`);
      assert.doesNotMatch(text, /\{company\}/, locale);
    }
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
