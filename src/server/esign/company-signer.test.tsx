// MGT-158-AC6 / AC20, TEN-60-AC2/AC11/AC14: the company signer's page, ways in and bell row in the staff app.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { NextRequest } from "next/server";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { signerHasFrame3, signerNoIdentity3, type SignerView3 } from "../../lib/esign-signer-v3";
import { middleware } from "../../middleware";
import { sessionLanding } from "../b064-notification-landing";
import type { CenterOpened } from "../notification-center";
import type { Session } from "../types";
import { EsignDenied, EsignUnavailable } from "./access";
import { companySigningsToday3, companySigningUI3, signerAvailableFor3, companySigningAvailable3 } from "./signer-ui";

(globalThis as typeof globalThis & { React?: typeof React }).React = React;
const LEASE = "00000000-0000-4000-8000-000000000003", CASE = "00000000-0000-4000-8000-000000000001", VERSION = "00000000-0000-4000-8000-000000000002";
const view: SignerView3 = {
  caseId: CASE, versionId: VERSION, leaseId: LEASE, company: "安居物業", timezone: "Asia/Taipei", place: "信義路 2 樓",
  maskedEmail: "c***@example.com", versionStatus: "sent", digest: "digest", status: "pending_consent", identityMethods: ["email"],
  signBy: "2026-12-01T16:00:00.000Z", halted: null, expired: false, pages: 2, secondsUntilResend: 0,
  emailAvailable: true, canRequestCode: true, challengeExpiresAt: null, retryAt: null, remainingResends: 5,
  resendsLeftToday: 5, documentCheckPending: false, challenge: null, identityFailed: false,
  identityAvailable: { email: true, line: false }, tenantName: null,
};
const staff = { kind: "staff", role: "manager", orgId: "org", userId: "u", customRole: null } as unknown as Session;
function compile(file: string, mocks: Record<string, unknown>) {
  const req = createRequire(resolve(file));
  const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true } }).outputText;
  const exports: Record<string, any> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  new Function("require", "exports", code)((name: string) => name in mocks ? mocks[name] : req(name), exports);
  return exports;
}
const ui = compile("src/components/esign-signer-v3.tsx", { "next/navigation": { useRouter: () => ({ refresh() {} }) },
  "./esign-review": compile("src/components/esign-review.tsx", { "@/server/esign/actions": {} }) });
const route = compile("src/components/esign-signer-v3-route.tsx", { "../server/esign/actions-v3": {}, "../server/esign/signer-ui": {}, "./esign-signer-v3": ui,
  "./link": { __esModule: true, default: "a" } });

test("staff admission: only management roles, only with e-sign and brand_v3 on; refusals are null and a failed read is an error", async () => {
  const run = async (session: Session, patch: { enabled?: boolean; brand?: boolean | Error; available?: boolean | Error; read?: Error } = {}) => {
    const calls: string[] = [], answer = (v: boolean | Error | undefined) => { if (v instanceof Error) throw v; return v !== false; };
    const deps = { enabled: () => patch.enabled !== false, brand: async () => answer(patch.brand), available: async () => answer(patch.available), link: async () => null,
      flow: { signerLeaseVersion: async () => { calls.push("version"); if (patch.read) throw patch.read; return { caseId: CASE, versionId: VERSION }; },
        signerView: async () => { calls.push("view"); return view; }, tasks: async () => [],
        openSignings: async () => { calls.push("today"); if (patch.read) throw patch.read; return []; } } };
    return { calls, page: () => companySigningUI3(session, LEASE, deps), today: () => companySigningsToday3(session, deps), admitted: await signerAvailableFor3(session, deps), gate: () => companySigningAvailable3(session, deps) };
  };
  const ok = await run(staff);
  assert.equal(await ok.page(), view); assert.deepEqual(ok.calls, ["version", "view"]);
  for (const [label, r] of [
    ["accountant", await run({ ...staff, role: "accountant" })], ["maintenance", await run({ ...staff, role: "maintenance" })],
    ["e-sign off", await run(staff, { enabled: false })], ["brand off", await run(staff, { brand: false })],
    ["not rolled out", await run(staff, { available: false })],
    ["membership gone", await run(staff, { available: new EsignDenied("gone") })],
  ] as const) {
    assert.equal(r.admitted, false, label); assert.equal(await r.gate(), false, label); assert.equal(await r.page(), null, label);
    assert.deepEqual(await r.today(), { state: "off" }, label); assert.deepEqual(r.calls, [], `${label}: no signing read`);
  }
  for (const kind of ["tenant", "owner"] as const) assert.equal(await (await run({ ...staff, kind, role: null })).page(), null, `${kind} never uses the staff page`);
  for (const read of [new EsignDenied("Membership changed"), new EsignUnavailable("off")]) {
    assert.equal(await (await run(staff, { read })).page(), null); assert.deepEqual(await (await run(staff, { read })).today(), { state: "off" });
  }
  // MGT-210: a company role that may sign but not open leases learns nothing about other people's signings.
  const rows = [{ versionId: "a", mine: true }, { versionId: "b", mine: false }];
  const custom = (keys: string[]) => ({ ...staff, sessionId: "s", customRole: { orgId: "org", userId: "u", sessionId: "s", nativeRole: "manager", keys, photos: false, audit: false } }) as unknown as Session;
  const listed = async (session: Session) => {
    const read = await companySigningsToday3(session, { enabled: () => true, brand: async () => true, available: async () => true, flow: { openSignings: async () => rows as never } });
    return read.state === "ready" ? read.rows.map(row => row.versionId) : read.state;
  };
  assert.deepEqual(await listed(staff), ["a", "b"]); assert.deepEqual(await listed(custom(["leases.edit", "props.view"])), ["a", "b"]);
  assert.deepEqual(await listed(custom(["leases.edit"])), ["a"]);
  // A setting that can't be read is an error on the staff page and 今天, not "off"; the shared helper still fails closed.
  for (const patch of [{ brand: new Error("lookup") }, { available: new Error("lookup") }]) {
    const r = await run(staff, patch);
    assert.equal(r.admitted, false);
    for (const read of [r.gate, r.page, r.today]) await assert.rejects(read(), /lookup/);
    assert.deepEqual(r.calls, []);
  }
  await assert.rejects((await run(staff, { read: new Error("database") })).page(), /database/);
  await assert.rejects((await run(staff, { read: new Error("database") })).today(), /database/);
});

test("page: the named signer gets the shared steps; others get 404; finished states go to the lease card; a void is the tenant's notice", async () => {
  const run = async (signing: unknown, search: Record<string, string> = {}, id = LEASE, session = staff, v4 = false) => {
    const calls: string[] = [], SignerRoute3 = () => null, SignerVoidedNotice3 = () => null, SignerNoIdentity3 = () => null, SignerRouteV4 = () => null, SignerVoidedV4 = () => null, SignerNoIdentityV4 = () => null;
    const page = compile("src/app/m/leases/[id]/esign/page.tsx", {
      "@/server/brand-v4": { pageBrandV4: async (org: string) => v4 && org === session.orgId }, "@/components/v4/signer-pages": { SignerRouteV4, SignerVoidedV4, SignerNoIdentityV4 },
      "@/components/esign-signer-v3-route": { SignerRoute3, SignerVoidedNotice3, SignerNoIdentity3, signerPaperOpen3: async (org: string) => org === session.orgId }, "@/lib/esign-signer-v3": { signerHasFrame3, signerNoIdentity3 },
      "@/lib/notification-context": createRequire(import.meta.url)("../../lib/notification-context"), "@/server/repair-rules": createRequire(import.meta.url)("../repair-rules"),
      "@/server/esign/signer-ui": { companySigningAvailable3: async (s: Session) => s.kind === "staff", companySigningUI3: async (_s: Session, lease: string) => { calls.push(lease); return signing; } },
      "@/server/page-flag-gate": { withPageFlagGate: (spec: { flag: (s: Session) => Promise<boolean> }, Page: (p: unknown, s: Session) => unknown) =>
        async (props: unknown) => { if (!await spec.flag(session)) throw new Error("404"); return Page(props, session); } },
      "next/navigation": { notFound: () => { throw new Error("404"); }, redirect: (to: string) => { throw new Error("to " + to); } },
    });
    const result = await page.default({ params: Promise.resolve({ id }), searchParams: Promise.resolve(search) }).catch((e: Error) => e.message);
    return { calls, result, SignerRoute3, SignerVoidedNotice3, SignerNoIdentity3, SignerRouteV4, SignerVoidedV4, SignerNoIdentityV4 };
  };
  for (const patch of [{}, { status: "pending_identity" }, { status: "pending_review" }, { status: "pending_signature" }, { status: "pending_identity", identityMethods: ["line"] }] as Partial<SignerView3>[]) {
    const r = await run({ ...view, ...patch }, { step: "4" });
    assert.equal(r.result.type, r.SignerRoute3); assert.equal(r.result.props.party, "m"); assert.equal(r.result.props.paper, true); assert.equal(r.result.props.view.status, patch.status ?? view.status);
  }
  assert.equal((await run(null)).result, "404");
  for (const kind of ["tenant", "owner"] as const) { const r = await run(view, {}, LEASE, { ...staff, kind }); assert.equal(r.result, "404"); assert.deepEqual(r.calls, []); }
  const bad = await run(view, {}, "not-a-uuid"); assert.equal(bad.result, "404"); assert.deepEqual(bad.calls, []);
  for (const patch of [{ status: "completed" }, { status: "completed", versionStatus: "completed" }, { halted: "objection" }, { expired: true }] as Partial<SignerView3>[])
    assert.equal((await run({ ...view, ...patch })).result, `to /m/leases/${LEASE}`);
  for (const cancelled of [true, false]) {
    const r = await run({ company: "安居物業", cancelled, versionStatus: "voided" });
    assert.equal(r.result.type, r.SignerVoidedNotice3); assert.equal(r.result.props.view.cancelled, cancelled);
    assert.equal(r.result.props.home, "/m", "TEN-60-AC14: the way back");
  }
  // No way to check who they are before step 1: say so, also from the bell, instead of a round trip to 「前往簽署」.
  for (const patch of [{ identityAvailable: { email: false, line: false } }, { identityMethods: ["line"] }] as Partial<SignerView3>[]) for (const search of [{}, { via: "n", nk: "esign_signer_assigned" }] as Record<string, string>[]) {
    const r = await run({ ...view, ...patch }, search);
    assert.equal(r.result.type, r.SignerNoIdentity3); assert.equal(r.result.props.view.versionId, VERSION);
  }
  // MGT-158-AC20: an old bell row opens the lease's card, with its notification line kept.
  const bell = { via: "n", nk: "esign_signer_assigned", other: "x" };
  for (const signing of [null, { company: "安居物業", cancelled: false, versionStatus: "voided" }, { ...view, expired: true }])
    assert.equal((await run(signing, bell)).result, `to /m/leases/${LEASE}?via=n&nk=esign_signer_assigned`);
  const open = await run(view, bell); assert.equal(open.result.type, open.SignerRoute3);
  // Brand 4.0: the same people reach the same three pages, in the 4.0 drawing; whoever gets a 404 or the lease's card still does.
  const v4 = (signing: unknown, session = staff) => run(signing, {}, LEASE, session, true);
  const steps = await v4(view); assert.equal(steps.result.type, steps.SignerRouteV4); assert.equal(steps.result.props.party, "m"); assert.equal(steps.result.props.paper, true);
  const none = await v4({ ...view, identityAvailable: { email: false, line: false } }); assert.equal(none.result.type, none.SignerNoIdentityV4);
  const gone = await v4({ company: "安居物業", cancelled: false, versionStatus: "voided" }); assert.equal(gone.result.type, gone.SignerVoidedV4); assert.equal(gone.result.props.home, "/m");
  assert.equal((await v4(null)).result, "404"); assert.equal((await v4(view, { ...staff, kind: "tenant" })).result, "404"); assert.equal((await v4({ ...view, status: "completed" })).result, `to /m/leases/${LEASE}`);
});

test("the four steps in the staff app: the tenant's approved copy, no ID photo step, home is 今天", () => {
  const actions = { email: async () => ({}), step: async () => ({}), sign: async () => ({}) };
  const render = (patch: Partial<SignerView3>, party: "m" | "t" = "m") => renderToStaticMarkup(React.createElement(ui.SignerV3, { view: { ...view, ...patch }, party, actions }));
  const challenge = { issuedAt: "2026-11-24T00:00:00Z", expiresAt: "2026-11-24T00:10:00Z" };
  for (const [patch, step, texts] of [
    [{}, 1, ["安居物業邀請你簽署租約", "同意並開始簽署", "不同意，改為紙本簽約"]],
    [{ status: "pending_identity", challenge }, 2, ["身分驗證", "驗證碼已寄至 c***@example.com，請於 10 分鐘內輸入。"]],
    [{ status: "pending_review" }, 3, ["閱讀租約內容", "已閱讀，下一步"]], [{ status: "pending_signature" }, 4, ["手寫簽名", "完成簽署"]],
  ] as [Partial<SignerView3>, number, string[]][]) {
    const html = render(patch);
    assert.equal(html, render(patch, "t"), "one component, one wording"); assert.ok(html.includes(`步驟 ${step}／4`));
    for (const text of texts) assert.ok(html.includes(text), text);
    assert.doesNotMatch(html, /\/t\/|身分證件/);
  }
  assert.match(render({ waitingForId: true, status: "pending_signature" }), /href="\/m"/);
});

test("staff page without the steps: the adopted sentence for why, and the way back to 今天", () => {
  const blocked = (patch: Partial<SignerView3>) => renderToStaticMarkup(React.createElement(route.SignerNoIdentity3, { view: { ...view, ...patch } }));
  const noMail = blocked({ identityAvailable: { email: false, line: false } }), lineOnly = blocked({ identityMethods: ["line"] });
  assert.match(noMail, /簽署租約.*目前無法寄送驗證碼，請稍後再試，或聯絡安居物業。.*href="\/m"[^>]*>回首頁/);
  assert.match(lineOnly, /目前尚無法以 LINE 確認你的身分。請聯絡安居物業，改以 Email 驗證碼或紙本簽約。.*href="\/m"[^>]*>回首頁/);
  const notice = (props: object) => renderToStaticMarkup(React.createElement(route.SignerVoidedNotice3, props));
  const voided = { company: "安居物業", cancelled: false };
  assert.match(notice({ view: voided, home: "/m" }), /此份簽署已由安居物業作廢，你無需再簽署。.*href="\/m"[^>]*>回首頁/);
  assert.doesNotMatch(notice({ view: voided }), /<a /, "a tenant's notice sits above their lease");
});

test("lease card: 「前往簽署」 opens the steps only for the named signer, in the card with and without paper upload", async () => {
  for (const paper of [false, true]) for (const [selfSign, v3, state] of [[true, true, "open"], [false, true, "open"], [true, false, "open"], [true, true, "halted"]] as const) {
    let electronic: { signerHref?: string } | undefined;
    const marker = (props: { signerHref?: string }) => { electronic = props; return null; };
    const online = { mode: "online", caseId: CASE, versionId: VERSION, v3, state, selfSign, signers: [] };
    const panel = compile("src/components/v3/m/leases/esign-panel.tsx", {
      "../../../../server/esign/v3": { esignFlowV3: { view: async () => online, sendForm: async () => ({}), log: async () => [] } },
      "../../../../server/esign/actions-v3": {}, "../../../../server/invite-card": {}, "../invite-card": {}, "./esign-card": { EsignCardV3: marker },
      "../../paper-contract/views": {}, "../../../../server/paper-contract-ui": {}, "../../../../server/esign/access": { management: () => true },
      "../../paper-contract/entry": { PaperContractEntry: async (props: { electronic: { signerHref?: string } }) => { electronic = props.electronic; return null; } },
      "../../../../server/paper-contract-v3": { paperContractAvailableFor: async () => paper },
    });
    renderToStaticMarkup(await panel.EsignPanelV3({ session: { ...staff, locale: "zh-TW" }, leaseId: LEASE, paper: { esign: "sent" } }));
    assert.ok(electronic); assert.equal(electronic.signerHref, selfSign && v3 ? `/m/leases/${LEASE}/esign` : undefined);
  }
});

test("bell and mail: the signer's own row opens the steps, other staff rows the lease; a mail link reaches only the void notice", async () => {
  const landing = async (kind: string) => new URL((await sessionLanding(staff, { item: { kind, occurred_at: "2026-11-24T00:00:00Z", org_timezone: "Asia/Taipei" },
    destination: { kind: "esign", lease: LEASE } } as unknown as CenterOpened, { billCursor: async () => ({ found: false }) })).location, "https://example.invalid").pathname;
  assert.equal(await landing("esign_signer_assigned"), `/m/leases/${LEASE}/esign`);
  for (const kind of ["esign_objected", "esign_identity_failed", "esign_expired"]) assert.equal(await landing(kind), `/m/leases/${LEASE}`);
  const header = (path: string) => middleware(new NextRequest(`https://example.com${path}?caseId=${CASE}&versionId=${VERSION}`, { headers: { "x-esign-link": "spoofed" } }))
    .headers.get("x-middleware-request-x-esign-link");
  assert.equal(header(`/m/leases/${LEASE}/esign`), `${CASE}/${VERSION}`); assert.equal(header(`/m/leases/${LEASE}`), null);
});

test("MGT-190-AC7: cancelled while the company signer is signing gives the tenant's cancelled answer; not to anyone the version refuses", async () => {
  for (const [admitted, expected] of [[true, true], [false, undefined]] as const) {
    const api = compile("src/server/esign/actions-v3.ts", {
      "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => s }, "next/headers": { headers: async () => new Map() },
      "next/cache": { revalidatePath() {} }, "../brand-v3": { brandV3ReadForOrg: async () => true }, "../consent-gate": { requireCurrentConsent: async () => {} },
      "../session": { getSession: async () => staff }, "./access": { EsignUnavailable, esignEnabled: () => true, esignAvailableFor: async () => true }, "./send3": {},
      "./v3": { esignFlowV3: { step: async () => { throw new EsignDenied("Version is voided"); },
        signerView: async () => { if (!admitted) throw new EsignDenied("Only the signer may read"); return { cancelled: true, versionStatus: "voided" }; } } },
    });
    const result = await api.actionEsignSign3({ caseId: CASE, versionId: VERSION, digest: "d", strokes: [] });
    assert.equal(result.ok, false); assert.equal(result.cancelled, expected);
  }
});
