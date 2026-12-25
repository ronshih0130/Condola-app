import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { custodianSettingsEnabled, readCustodian, setCustodian, type CustodianCommand } from "./b135b-custodian";
import type { Session } from "./types";

// B-135(b) PR 4: the adapter in front of app.b135b_read_custodian / app.b135b_set_custodian (MGT-83-AC1/AC5/AC6).
const ORG = "10000000-0000-4000-8000-000000000001", LIVE = "10000000-0000-4000-8000-0000000000aa";
const SID = "30000000-0000-4000-8000-000000000001", TARGET = "40000000-0000-4000-8000-000000000001";
const REQ = "50000000-0000-4000-8000-000000000001";
const session = (role: Session["role"], kind: Session["kind"] = "staff"): Session => ({
  userId: "20000000-0000-4000-8000-000000000001", sessionId: SID, email: "a@example.invalid", name: "A", kind, role,
  orgId: ORG, liveOrgId: LIVE, environment: "sandbox", locale: "zh-TW", calendar: "gregorian", leaseId: null,
} as Session);

type Call = { sql: string; args: unknown[] };
function fakeDb(answer: unknown | ((sql: string) => unknown)) {
  const calls: Call[] = [];
  const transaction = (async (_user: string, run: (c: { query: (sql: string, args?: unknown[]) => Promise<{ rows: unknown[] }> }) => unknown) => run({
    async query(sql: string, args: unknown[] = []) {
      calls.push({ sql, args });
      const value = typeof answer === "function" ? (answer as (sql: string) => unknown)(sql) : answer;
      if (value instanceof Error) throw value;
      return { rows: /b135b_(read|set)_custodian|EXISTS/.test(sql) ? [value] : [] };
    },
  })) as never;
  return { calls, transaction };
}
const command = (over: Partial<CustodianCommand> = {}): CustodianCommand => ({ requestId: REQ, kind: "property", target: TARGET, custodian: "company", ...over });

test("B-135(b) flag read: strict true only, pinned org/live/environment, any failure is OFF", async () => {
  for (const [row, expected] of [[{ enabled: true }, true], [{ enabled: false }, false], [{ enabled: "true" }, false], [undefined, false]] as const) {
    const db = fakeDb(row);
    assert.equal(await custodianSettingsEnabled(session("admin"), { transaction: db.transaction }), expected);
    assert.deepEqual(db.calls[0].args, [ORG, LIVE, "sandbox"]);
    assert.match(db.calls[0].sql, /feature_flags->'b135b_custodian_settings'='true'::jsonb/);
  }
  assert.equal(await custodianSettingsEnabled(session("admin"), { transaction: fakeDb(new Error("down")).transaction }), false);
  assert.equal(await custodianSettingsEnabled(session("admin"), { enabled: async () => { throw new Error("x"); } }), false);
});

test("B-135(b) read: admin, manager and accountant reach the command with the session pins in order", async () => {
  for (const role of ["admin", "manager", "accountant"] as const) {
    const db = fakeDb({ result: { status: "ok", canEdit: role === "admin", custodian: "owner", effectiveAt: null } });
    const r = await readCustodian(session(role), "owner", TARGET, { transaction: db.transaction });
    assert.equal(r.status, "ok");
    const sql = db.calls.find(c => /b135b_read_custodian/.test(c.sql))!;
    assert.deepEqual(sql.args, [ORG, LIVE, "sandbox", SID, "owner", TARGET]);
    assert.ok(db.calls.some(c => /set_config\('app.active_org_id'/.test(c.sql) && c.args[0] === ORG && c.args[1] === "sandbox"));
    assert.ok(db.calls.some(c => /statement_timeout='5s'/.test(c.sql)));
  }
});

test("B-135(b) read: other roles and portal sessions are refused before any database call; bad input is invalid", async () => {
  for (const s of [session("maintenance"), session(null, "tenant"), session(null, "owner")]) {
    const db = fakeDb({ result: { status: "ok" } });
    assert.deepEqual(await readCustodian(s, "owner", TARGET, { transaction: db.transaction }), { status: "forbidden" });
    assert.equal(db.calls.length, 0);
  }
  const db = fakeDb({ result: { status: "ok" } });
  assert.deepEqual(await readCustodian(session("admin"), "lease" as never, TARGET, { transaction: db.transaction }), { status: "invalid" });
  assert.deepEqual(await readCustodian(session("admin"), "owner", "not-a-uuid", { transaction: db.transaction }), { status: "invalid" });
  assert.equal(db.calls.length, 0);
});

test("B-135(b) read: a database refusal is forbidden, anything else unavailable, a malformed answer unavailable", async () => {
  const refused = Object.assign(new Error("errors.forbidden"), { code: "42501" });
  assert.deepEqual(await readCustodian(session("admin"), "owner", TARGET, { transaction: fakeDb((sql: string) => /b135b_/.test(sql) ? refused : undefined).transaction }), { status: "forbidden" });
  assert.deepEqual(await readCustodian(session("admin"), "owner", TARGET, { transaction: fakeDb((sql: string) => /b135b_/.test(sql) ? new Error("timeout") : undefined).transaction }), { status: "unavailable" });
  assert.deepEqual(await readCustodian(session("admin"), "owner", TARGET, { transaction: fakeDb({ result: { nope: 1 } }).transaction }), { status: "unavailable" });
});

test("B-135(b) write: admin only, and a refused role never reads the body", async () => {
  for (const role of ["manager", "accountant", "maintenance"] as const) {
    let reads = 0;
    const db = fakeDb({ result: { status: "ok" } });
    assert.deepEqual(await setCustodian(session(role), async () => { reads++; return command(); }, { transaction: db.transaction }), { status: "forbidden" });
    assert.equal(reads, 0); assert.equal(db.calls.length, 0);
  }
});

test("B-135(b) write: invalid commands never reach the database; owner restore (null) is invalid", async () => {
  const bad: unknown[] = [null, command({ requestId: "x" }), command({ target: "x" }), command({ kind: "lease" as never }),
    command({ custodian: "tenant" as never }), command({ kind: "owner", custodian: null })];
  for (const body of bad) {
    const db = fakeDb({ result: { status: "ok" } });
    assert.deepEqual(await setCustodian(session("admin"), async () => body as CustodianCommand, { transaction: db.transaction }), { status: "invalid" });
    assert.equal(db.calls.length, 0);
  }
});

test("B-135(b) write: admin sends the 8 arguments in order; property restore sends null", async () => {
  for (const custodian of ["owner", "company", null] as const) {
    const db = fakeDb({ result: { status: "ok" } });
    assert.equal((await setCustodian(session("admin"), async () => command({ custodian }), { transaction: db.transaction })).status, "ok");
    const sql = db.calls.find(c => /b135b_set_custodian/.test(c.sql))!;
    assert.deepEqual(sql.args, [ORG, LIVE, "sandbox", SID, REQ, "property", TARGET, custodian]);
  }
});

test("B-135(b) route: GET and POST are behind withFlagGate on b135b_custodian_settings; POST is same-origin and capped", () => {
  const source = readFileSync("src/app/api/custodian-settings/route.ts", "utf8");
  assert.equal(source.match(/withFlagGate\(\{ flagKey: 'b135b_custodian_settings'/g)?.length, 2);
  assert.match(source, /tag: 'custodian_write', sameOrigin: true/);
  assert.match(source, /readCappedJson\(request, 4096\)/);
  const flags = readFileSync("ops/flags.yaml", "utf8");
  assert.match(flags, /b135b_custodian_settings/);
});

// Gemini PR 4 review minor 2: run the real route through the real withFlagGate, not only its source text.
function compileRoute(state: { flag: boolean; calls: string[] }) {
  const tsOpts = { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } };
  const load = (file: string, mocks: Record<string, unknown>) => {
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", ts.transpileModule(readFileSync(file, "utf8"), tsOpts).outputText)((name: string) => {
      if (name in mocks) return mocks[name]; throw new Error(`Unmocked: ${name}`);
    }, exports);
    return exports;
  };
  const gateMocks = {
    "@/server/consent-gate": { requireCurrentConsent: async () => null },
    "@/server/session": { readSession: async () => session("admin") },
    "@/server/errors": { logServerError: (tag: string) => state.calls.push(`error:${tag}`) },
  };
  return load("src/app/api/custodian-settings/route.ts", {
    "@/server/flag-gate": load("src/server/flag-gate.ts", gateMocks),
    "@/server/read-capped-json": { readCappedJson: async () => { state.calls.push("body"); return { ok: true, value: command() }; } },
    "@/server/mgt176-payee": { m176Enabled: async () => false, m176Call: () => assert.fail("MGT-176 OFF") },
    "@/components/v3/payee/settings": {},
    "@/server/b135b-custodian": {
      custodianSettingsEnabled: async () => { state.calls.push("flag"); return state.flag; },
      readCustodian: async (_s: unknown, kind: string, target: string) => { state.calls.push(`read:${kind}:${target}`); return { status: "ok" }; },
      setCustodian: async (_s: unknown, read: () => Promise<unknown>) => { state.calls.push("set"); await read(); return { status: "forbidden" }; },
    },
  }) as Record<"GET" | "POST", (r: Request, c: unknown) => Promise<Response>>;
}

test("B-135(b) route at runtime: flag OFF is 404 before the body or the adapter; ON reaches them; POST needs same origin", async () => {
  const post = (origin: string) => new Request("http://localhost/api/custodian-settings", { method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}" });
  const off = { flag: false, calls: [] as string[] };
  const routeOff = compileRoute(off);
  assert.equal((await routeOff.GET(new Request(`http://localhost/api/custodian-settings?kind=owner&target=${TARGET}`), {})).status, 404);
  assert.equal((await routeOff.POST(post("http://localhost"), {})).status, 404);
  assert.deepEqual(off.calls, ["flag", "flag"]);
  const on = { flag: true, calls: [] as string[] };
  const routeOn = compileRoute(on);
  assert.equal((await routeOn.GET(new Request(`http://localhost/api/custodian-settings?kind=owner&target=${TARGET}`), {})).status, 200);
  assert.equal((await routeOn.POST(post("http://evil.example"), {})).status, 403);
  assert.equal((await routeOn.POST(post("http://localhost"), {})).status, 403);
  assert.deepEqual(on.calls, ["flag", `read:owner:${TARGET}`, "flag", "set", "body"]);
});

// ---- Pages: Brand 3.0 OFF or the custodian flag OFF is a 404 before any custodian read (MGT-83; CoS partial render).
import ts from "typescript";
import { createRequire } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
const requireHere = createRequire(import.meta.url);
class NotFound extends Error {} class Redirect extends Error {}
function compilePage(path: string, state: { v3: boolean; flag: boolean; answer: { status: string; name?: string } ; calls: string[]; v4?: boolean; payee?: boolean }) {
  const code = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  const mocks: Record<string, unknown> = {
    react: requireHere("react"), "react/jsx-runtime": requireHere("react/jsx-runtime"),
    "next/navigation": { notFound: () => { state.calls.push("notFound"); throw new NotFound(); }, redirect: (to: string) => { state.calls.push(`redirect:${to}`); throw new Redirect(); } },
    "@/server/consent-gate": { requireCurrentConsent: async () => { state.calls.push("consent"); } },
    "@/server/brand-v3": { brandV3EnabledForOrg: async () => { state.calls.push("brand_v3"); return state.v3; } },
    "@/server/mgt176-payee": { m176Enabled: async () => state.payee === true, m176Call: async () => state.payee ? { status: "ok", name: state.answer.name } : assert.fail("MGT-176 OFF") },
    "@/server/brand-v4": { pageBrandV4: async () => { state.calls.push("brand_v4"); return state.v4 === true; } },
    "@/components/v4/owner-billing": { OwnerBillingV4: (p: { fee: { name: string }; custody: { status: string } | string | null; report?: string }) => `v4|${p.fee.name}|${p.custody === null || typeof p.custody === "string" ? p.custody : p.custody.status}|${p.report}` },
    "@/components/v3/payee/settings": { StaffPayeeSettings: () => "payee" },
    "@/server/perms": { can: () => true },
    "@/server/owner-fee": { readOwnerFee: async () => ({ state: "ready", view: { name: state.answer.name } }) },
    "@/components/v3/m/owner-fee/section": { OwnerFeeSection: () => "fee" },
    "@/server/b135b-custodian": {
      custodianSettingsEnabled: async () => { state.calls.push("custodian_flag"); return state.flag; },
      readCustodian: async (_s: unknown, kind: string) => { state.calls.push(`read:${kind}`); return state.answer; },
    },
    "@/server/repair-rules": { isUuid: (v: string) => /^[0-9a-f-]{36}$/.test(v) },
    "@/server/session": { getSession: async () => session("admin") },
    "@/components/v3/m/custodian/property-custodian": { PropertyCustodianPanel: () => "panel" },
    "@/components/v3/m/custodian/owner-custodian": { OwnerCustodianCard: () => "card" },
    "@/components/v3/m/custodian/loading": { PropertyCustodianLoading: () => "loading", OwnerCustodianLoading: () => "loading", CustodianLoadError: () => "load-error",
      CustodianHead: (p: { template: string; name: string; href: string }) => `head|${p.template}|${p.name}|${p.href}` },
    "@/server/sandbox-data": { displaySampleName: (v: string) => v },
    "@/i18n/lanes/brand-v3-custodian": requireHere("../i18n/lanes/brand-v3-custodian"),
    "@/i18n/lanes/brand-v3-invite-card": requireHere("../i18n/lanes/brand-v3-invite-card"),
  };
  new Function("require", "exports", code)((name: string) => { if (name in mocks) return mocks[name]; throw new Error(`Unmocked: ${name}`); }, exports);
  return exports.default as (p: { params: Promise<{ id: string }>; searchParams: Promise<{ report?: string }> }) => Promise<React.ReactElement<{ children: React.ReactElement<{ session: Session; id: string }> }>>;
}
const PAGES = [["src/app/m/properties/[id]/financial/page.tsx", "property"], ["src/app/m/owners/[id]/billing/page.tsx", "owner"]] as const;

test("B-135(b) pages: Brand 3.0 OFF or the custodian flag OFF is a 404 before any read; a bad id is a 404", async () => {
  for (const [path] of PAGES) {
    // Spec-Change: MGT-197 — under Brand 3.0 the owner page always opens, for 「管理費」; the flag only decides the custodian card.
    for (const [v3, flag] of [[false, true], [true, false], [false, false]].filter(([v3]) => !v3 || path.includes("properties"))) {
      const state = { v3, flag, answer: { status: "ok" }, calls: [] as string[] };
      await assert.rejects(compilePage(path, state)({ params: Promise.resolve({ id: TARGET }), searchParams: Promise.resolve({}) }), NotFound);
      assert.ok(!state.calls.some(c => c.startsWith("read:")), `${path} read with v3=${v3} flag=${flag}`);
      assert.equal(state.calls[0], "consent");
    }
    const state = { v3: true, flag: true, answer: { status: "ok" }, calls: [] as string[] };
    await assert.rejects(compilePage(path, state)({ params: Promise.resolve({ id: "nope" }), searchParams: Promise.resolve({}) }), NotFound);
    assert.deepEqual(state.calls, ["consent", "brand_v3", "custodian_flag", "notFound"]);
  }
});

test("B-135(b) pages: ok renders the view; forbidden goes to noperm; unavailable shows retry; not_found/disabled/invalid 404", async () => {
  for (const [path, kind] of PAGES) {
    const outcome = async (status: string) => {
      const state = { v3: true, flag: true, answer: { status, name: "測試物件" }, calls: [] as string[] };
      const page = await compilePage(path, state)({ params: Promise.resolve({ id: TARGET }), searchParams: Promise.resolve({}) });
      const body = page.props.children; // <Suspense><Body/></Suspense>
      const Body = body.type as unknown as (p: { session: Session; id: string }) => Promise<unknown>;
      try { return { value: await Body(body.props), calls: state.calls }; } catch (e) { return { error: e, calls: state.calls }; }
    };
    const ok = await outcome("ok"); assert.ok(ok.calls.includes(`read:${kind}`)); assert.ok(React.isValidElement(ok.value));
    // CoS 12/05: head crumb above the card, with the name linking back to the property or owner page.
    const head = renderToStaticMarkup(ok.value as React.ReactElement);
    const crumb = kind === "property" ? `head|物件與租客 › 物件 › {name} › 金流設定|測試物件|/m/properties/${TARGET}` : `head|物件與租客 › 屋主 › {name}|測試物件|/m/owners/${TARGET}`;
    assert.ok(head.startsWith(crumb), head);
    const forbidden = await outcome("forbidden"); assert.ok(forbidden.error instanceof Redirect); assert.ok(forbidden.calls.includes("redirect:/m/noperm?need=props.view"));
    const unavailable = await outcome("unavailable"); assert.ok(React.isValidElement(unavailable.value));
    for (const status of ["not_found", "disabled", "invalid"]) assert.ok((await outcome(status)).error instanceof NotFound, `${path} ${status}`);
  }
});

test("MGT-197: with the custodian flag off the owner page still opens and shows only 「管理費」", async () => {
  const state = { v3: true, flag: false, answer: { status: "ok", name: "測試屋主" }, calls: [] as string[] };
  const page = await compilePage(PAGES[1][0], state)({ params: Promise.resolve({ id: TARGET }), searchParams: Promise.resolve({ report: "2026-11" }) });
  const Body = page.props.children.type as unknown as (p: { report?: string }) => Promise<React.ReactElement>;
  assert.equal((page.props.children.props as { report?: string }).report, "2026-11");
  const html = renderToStaticMarkup(await Body(page.props.children.props as never));
  assert.match(html, /測試屋主・帳務設定<\/h1>fee$/);
  assert.ok(!state.calls.some(call => call.startsWith("read:")));
});

test("Brand 4.0 帳務設定: the same reads and refusals; with the payee settings on, or brand_v4 off, 3.0's page", async () => {
  const open = async ({ status = "ok", ...state }: Partial<Parameters<typeof compilePage>[1]> & { status?: string }) => {
    const at = { v3: true, flag: true, v4: true, answer: { status, name: "測試屋主" }, calls: [] as string[], ...state };
    const page = await compilePage(PAGES[1][0], at)({ params: Promise.resolve({ id: TARGET }), searchParams: Promise.resolve({ report: "2026-11" }) });
    const Body = page.props.children.type as unknown as (p: unknown) => Promise<React.ReactElement>;
    // The part under the fee is an async component, so it is resolved before drawing.
    const settle = async (node: React.ReactNode): Promise<React.ReactNode> => { if (Array.isArray(node)) return Promise.all(node.map(settle)); if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return node;
      if (typeof node.type === "function" && node.type.constructor.name === "AsyncFunction") return settle(await (node.type as (p: unknown) => Promise<React.ReactNode>)(node.props)); return node.props.children === undefined ? node : React.cloneElement(node, {}, await settle(node.props.children)); };
    try { return { html: renderToStaticMarkup(<>{await settle(await Body(page.props.children.props))}</>), calls: at.calls }; } catch (error) { return { error, calls: at.calls }; }
  };
  assert.equal((await open({})).html, "v4|測試屋主|ok|2026-11");
  assert.equal((await open({ status: "unavailable" })).html, "v4|測試屋主|failed|2026-11");
  const off = await open({ flag: false }); assert.equal(off.html, "v4|測試屋主|null|2026-11"); assert.ok(!off.calls.includes("read:owner"));
  const refused = await open({ status: "forbidden" }); assert.ok(refused.error instanceof Redirect); assert.ok(refused.calls.includes("redirect:/m/noperm?need=props.view"));
  for (const status of ["not_found", "disabled", "invalid"]) assert.ok((await open({ status })).error instanceof NotFound, status);
  const old = await open({ v4: false }); assert.match(old.html!, /測試屋主・帳務設定<\/h1>feecard$/); assert.equal(old.calls.filter(call => call === "read:owner").length, 1);
  const payee = await open({ payee: true }); assert.match(payee.html!, /feepayeecard$/); assert.ok(!payee.calls.includes("brand_v4"));
});

test("B-135(b) entry rows: 物件設定 › 金流設定 only when given; property page computes it from role and the custodian flag", async () => {
  const { PropertyView } = await import("../components/v3/m/properties/property");
  const data = { state: "ready", name: "測試", rooms: 0, pending: 0, occupied: 0, unknown: 0, archived: false, canInvite: false, rows: [] } as never;
  const withLink = renderToStaticMarkup(<PropertyView data={data} locale="zh-TW" id={TARGET} settingsTitle="物件設定" settingsLinks={[{ href: `/m/properties/${TARGET}/financial`, label: "金流設定" }]} />);
  assert.match(withLink, /data-testid="property-settings"/); assert.match(withLink, /金流設定/); assert.match(withLink, new RegExp(`/m/properties/${TARGET}/financial`));
  const without = renderToStaticMarkup(<PropertyView data={data} locale="zh-TW" id={TARGET} />);
  assert.doesNotMatch(without, /property-settings|金流設定/);
  const page = readFileSync("src/components/v3/m/properties/page.tsx", "utf8");
  assert.match(page, /\["admin","manager","accountant"\]\.includes\(session\.role \?\? ""\) && await custodianSettingsEnabled\(session\)/);
  // Spec-Change: MGT-176-AC2/AC3: this page is available when either approved lane is live.
  assert.match(page, /const settingsLinks=\(custodyOn \|\| payeeOn\)/);
  const owner = readFileSync("src/app/m/owners/[id]/page.tsx", "utf8");
  // Spec-Change: MGT-197 — the entry no longer waits for a flag: without 「管理費」 no report can be made.
  assert.match(owner, /\["admin", "manager", "accountant"\]\.includes\(session\.role \?\? ""\)\n    && await brandV3EnabledForOrg\(session\.orgId\)\.catch\(\(\) => false\)\n/);
  assert.equal(owner.match(/\{billing\}/g)?.length, 2);
});

test("B-135(b) head crumb: the name is a link back; the text around it stays as written", async () => {
  const { CustodianHead } = await import("../components/v3/m/custodian/loading");
  const html = renderToStaticMarkup(<CustodianHead template="物件與租客 › 物件 › {name} › 金流設定" name="和平東路 A" href={`/m/properties/${TARGET}`} />);
  assert.match(html, /data-testid="custodian-head"/);
  assert.match(html, new RegExp(`物件與租客 › 物件 › <a href="/m/properties/${TARGET}">和平東路 A</a> › 金流設定`));
  assert.match(html, /invite-card\.css/);
});
