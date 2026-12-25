// Spec-Change: docs/b001-s3-signer-r3.md (PR-086 a; R3-B1, SHOULD, NIT).
// TEN-60-AC1…AC7, OWN-37-AC1/AC2; approved R14/R15 + R22-BELL-DOCCHECK.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { canResend3, resendSeconds3, signerState3, signingDate3, type SignerView3 } from "../../lib/esign-signer-v3";
import { signerLeaseUI3, signerVoidedUI3, signerTasksUI3, type SignerReadDeps } from "./signer-ui";
import { sessionLanding } from "../b064-notification-landing";
import type { CenterOpened } from "../notification-center";
import type { Session } from "../types";
import type { SignerActions3 } from "../../components/esign-signer-v3";

(globalThis as typeof globalThis & { React?: typeof React }).React = React;
const base: SignerView3 = {
  caseId: "00000000-0000-4000-8000-000000000001", versionId: "00000000-0000-4000-8000-000000000002",
  leaseId: "00000000-0000-4000-8000-000000000003", company: "安居物業", timezone: "Asia/Taipei", place: "信義路 2 樓",
  maskedEmail: "c***@example.com", versionStatus: "sent", digest: "digest", status: "pending_consent", identityMethods: ["email"],
  signBy: "2026-12-01T16:00:00.000Z", halted: null, expired: false, pages: 2, secondsUntilResend: 0,
  emailAvailable: true, canRequestCode: true, challengeExpiresAt: null, retryAt: null, remainingResends: 5,
  resendsLeftToday: 5, documentCheckPending: false, challenge: null, identityFailed: false,
  identityAvailable: { email: true, line: false }, tenantName: "陳怡君",
};
function compile(file: string, mocks: Record<string, unknown>) {
  const req = createRequire(resolve(file));
  const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true,
  } }).outputText;
  const exports: Record<string, any> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  new Function("require", "exports", code)((name: string) => name in mocks ? mocks[name] : req(name), exports);
  return exports;
}
const review = compile("src/components/esign-review.tsx", { "@/server/esign/actions": { actionEsignStep: async () => {} } });
function component(hooks: Record<string, unknown> = {}) {
  return compile("src/components/esign-signer-v3.tsx", {
    react: { ...React, ...hooks }, "next/navigation": { useRouter: () => ({ refresh() {} }) }, "./esign-review": review,
  });
}
const ui = component();
const actions: SignerActions3 = { email: async () => ({ ok: true, leaseId: base.leaseId }), step: async () => ({ ok: true, leaseId: base.leaseId }), sign: async () => ({ ok: true, leaseId: base.leaseId }) };
const render = (patch: Partial<SignerView3> = {}, party: "t" | "o" = "t") => renderToStaticMarkup(React.createElement(ui.SignerV3, { view: { ...base, ...patch }, party, actions }));

for (const party of ["t", "o"] as const) {
  test(`TEN-60-AC1 / OWN-37-AC1 ${party}: home card has approved copy, property, deadline and text CTA`, () => {
    const html = renderToStaticMarkup(React.createElement(ui.SigningTaskV3, { view: base, party }));
    for (const text of ["待簽署的租約", party === "o" ? "信義路 2 樓・租客陳怡君・簽署期限 12/01（二）" : "信義路 2 樓・簽署期限 12/01（二）", "前往簽署"]) assert.ok(html.includes(text));
    assert.match(html, party === "t" ? /href="\/t\/lease"/ : /href="\/o\/leases\/[^/]+\/esign"/);
    assert.doesNotMatch(html, /btn pri|去簽約|合約要你簽/);
  });
  test(`TEN-60-AC2 / OWN-37-AC1 ${party}: consent, identity, review, signature verbatim and one primary`, () => {
    const cases: [Partial<SignerView3>, number, string[]][] = [
      [{}, 1, ["安居物業邀請你簽署租約", "安居物業邀請你以電子方式簽署本租約，簽署期限為", "如不同意以電子方式簽署，可改為紙本簽約。", "同意並開始簽署", "不同意，改為紙本簽約"]],
      [{ status: "pending_identity", challenge: { issuedAt: "2026-11-24T00:00:00Z", expiresAt: "2026-11-24T00:10:00Z" }, secondsUntilResend: 42 }, 2,
        ["身分驗證", "驗證碼已寄至 c***@example.com，請於 10 分鐘內輸入。", "確認", "42 秒後可重新寄送"]],
      [{ status: "pending_review" }, 3, ["閱讀租約內容", "共 2 頁，請閱讀至最後一頁。", "已閱讀，下一步", "下載 PDF"]],
      [{ status: "pending_signature" }, 4, ["手寫簽名", "請在框內簽名。", "清除", "送出後無法修改。", "完成簽署"]],
    ];
    for (const [patch, step, strings] of cases) {
      const html = render(patch, party);
      assert.ok(html.includes(`步驟 ${step}／4`));
      for (const text of strings) assert.ok(html.includes(text), text);
      assert.equal((html.match(/class="btn pri block"/g) ?? []).length, 1);
      assert.doesNotMatch(html, /以 LINE 驗證|改用 LINE 驗證|SHA-256|digest/);
      if (step === 3 || step === 4) assert.match(html, /disabled=""[^>]*>(?:已閱讀，下一步|完成簽署)/);
    }
  });
  test(`TEN-60-AC3 ${party}: persisted personal and global completion both fall through`, () => {
    assert.equal(render({ status: "completed" }, party), "");
    assert.equal(render({ status: "completed", versionStatus: "completed", expired: true }, party), "");
  });
}

test("TEN-60-AC5: resend 59/60 seconds, five/day, disabled countdown and verbatim cap", () => {
  const challenge = { issuedAt: "2026-11-24T00:00:00Z", expiresAt: "2026-11-24T00:10:00Z" };
  const v = { ...base, challenge };
  assert.equal(resendSeconds3(v, Date.parse(challenge.issuedAt) + 59000), 1);
  assert.equal(resendSeconds3(v, Date.parse(challenge.issuedAt) + 60000), 0);
  assert.equal(canResend3(v, 1, false), false); assert.equal(canResend3(v, 0, false), true);
  assert.equal(canResend3(v, 0, true), false); assert.equal(canResend3({ resendsLeftToday: 0 }, 0, false), false);
  const capped = render({ status: "pending_identity", resendsLeftToday: 0, challenge });
  assert.ok(capped.includes("今天已重寄 5 次，請明天再試，或聯絡安居物業。"));
  assert.doesNotMatch(capped, /<button[^>]*>重寄驗證碼/);
  assert.match(render({ status: "pending_identity", secondsUntilResend: 1, challenge }), /disabled=""[^>]*>1 秒後可重新寄送/);
  // Spec-Change: TEN-60-AC2, WALK-1222 E8 (adopted 2026-12-22): the wrong-code sentence.
  assert.match(render({ status: "pending_identity", challenge, identityFailed: true }), /驗證碼不正確或已逾期，請再試一次，或重新寄送。/);
  assert.doesNotMatch(render({ status: "pending_identity", challenge: null }), /驗證碼已寄至/);
});

test("TEN-60-AC6: LINE-only omits unavailable method; no invented success", () => {
  const html = render({ status: "pending_identity", identityMethods: ["line"] });
  assert.match(html, /目前尚無法以 LINE 確認你的身分。請聯絡安居物業，改以 Email 驗證碼或紙本簽約。/);
  assert.match(html, /回首頁/); assert.doesNotMatch(html, /<button/);
});

test("TEN-60-AC7: identity must finish before document wait, then checked state opens step 3", () => {
  assert.equal(signerState3({ ...base, status: "pending_identity", documentCheckPending: true }), "identity");
  const html = render({ status: "pending_review", documentCheckPending: true });
  assert.ok(html.includes("安居物業需要先核對你的護照或居留證。核對完成後，會在 App 內通知你繼續簽署。"));
  assert.ok(html.includes("步驟 2／4")); assert.doesNotMatch(html, /<iframe|btn pri/);
  assert.equal(signerState3({ ...base, status: "pending_review", documentCheckPending: false }), "review");
});

test("TEN-60-AC2 B1: objection / identity halt / expiry fall through without staff text", () => {
  for (const patch of [{ halted: "objection" }, { halted: "identity_failed" }, { expired: true }] as Partial<SignerView3>[]) {
    assert.equal(render(patch), "");
  }
});

test("Round 22: display the selected deadline date, not next-day exclusive expiry (including DST)", () => {
  assert.match(signingDate3("2026-12-01T16:00:00Z", "Asia/Taipei"), /12\/01/);
  assert.match(signingDate3("2026-11-02T08:00:00Z", "America/Los_Angeles"), /11\/01/);
});

const session = { kind: "tenant", orgId: "org", leaseId: base.leaseId } as Session;
function deps(calls: string[], override: Partial<SignerReadDeps> = {}): SignerReadDeps {
  return { enabled: () => true, brand: async () => true, available: async () => true, flow: {
    signerLeaseVersion: async () => { calls.push("version"); return { caseId: base.caseId, versionId: base.versionId }; },
    signerView: async () => { calls.push("view"); return base; },
    tasks: async () => { calls.push("tasks"); return [{ caseId: base.caseId, versionId: base.versionId, leaseId: base.leaseId, signBy: base.signBy! }]; },
  }, ...override };
}

test("TEN-60/OWN-37 gate OFF or failed lookup: no version/task/content reads; legacy returns null", async () => {
  for (const override of [
    { enabled: () => false }, { brand: async () => false }, { available: async () => false },
    { brand: async () => { throw new Error("lookup"); } }, { available: async () => { throw new Error("lookup"); } },
  ]) {
    const calls: string[] = [], d = deps(calls, override);
    assert.equal(await signerLeaseUI3(session, base.leaseId, d), null);
    assert.equal(await signerVoidedUI3(session, base.leaseId, d), null);
    assert.deepEqual(await signerTasksUI3(session, base.leaseId, d), []);
    assert.deepEqual(calls, []);
  }
  const calls: string[] = [], d = deps(calls);
  d.flow.signerLeaseVersion = async () => null;
  assert.equal(await signerLeaseUI3(session, base.leaseId, d), null); assert.deepEqual(calls, []);
});

test("R22-BELL-DOCCHECK tenant/owner real landing + read wiring resolves to step 3", async () => {
  const opened = { item: { kind: "esign_document_checked", occurred_at: "2026-11-24T00:00:00Z", org_timezone: "Asia/Taipei" },
    destination: { kind: "esign", ref: base.versionId, lease: base.leaseId } } as CenterOpened;
  for (const kind of ["tenant", "owner"] as const) {
    const s = { ...session, kind } as Session;
    const landing = await sessionLanding(s, opened, { billCursor: async () => { throw new Error("billing read"); } });
    const url = new URL(landing.location, "https://example.invalid");
    assert.equal(url.pathname, kind === "tenant" ? "/t/lease" : `/o/leases/${base.leaseId}/esign`);
    assert.equal(url.searchParams.get("nk"), "esign_document_checked");
    const calls: string[] = [], d = deps(calls);
    d.flow.signerView = async () => ({ ...base, status: "pending_review" });
    const view = await signerLeaseUI3(s, base.leaseId, d);
    assert.equal(signerState3(view!), "review"); assert.deepEqual(calls, ["version"]);
  }
});

// Exercise the real onClick/form callbacks without a browser, using deterministic hook storage.
function tree(patch: Partial<SignerView3>, record: string[], sign = actions.sign) {
  const hooks = { useEffect() {}, useState: (v: unknown) => [v, () => {}], useRef: (v: unknown) => ({ current: v }),
    useContext: () => () => {}, useTransition: () => [false, (fn: () => void) => fn()] };
  const c = component(hooks);
  return c.SignerV3({ view: { ...base, ...patch }, party: "t", actions: {
    email: async () => { record.push("email"); return { ok: true, leaseId: base.leaseId }; },
    step: async (form: FormData) => { assert.equal(form.get("caseId"), base.caseId); assert.equal(form.get("versionId"), base.versionId); record.push(String(form.get("step"))); return { ok: true, leaseId: base.leaseId }; },
    sign,
  } });
}
function elements(node: React.ReactNode): React.ReactElement<Record<string, any>>[] { // eslint-disable-line @typescript-eslint/no-explicit-any
  if (!React.isValidElement<Record<string, any>>(node)) return []; // eslint-disable-line @typescript-eslint/no-explicit-any
  return [node, ...React.Children.toArray(node.props.children).flatMap(elements)];
}
test("TEN-60-AC2: objection calls object once, consent calls consent then first email; no writes on render", async () => {
  const writes: string[] = [], nodes = elements(tree({}, writes));
  assert.deepEqual(writes, []);
  await nodes.find(n => n.props.children === "不同意，改為紙本簽約")!.props.onClick();
  assert.deepEqual(writes, ["object"]);
  writes.length = 0;
  await elements(tree({}, writes)).find(n => n.props.children === "同意並開始簽署")!.props.onClick();
  assert.deepEqual(writes, ["consent", "email"]);
  writes.length = 0;
  assert.equal(tree({ identityMethods: [] }, writes), null, "pending joiner cannot assume a method before lazy bind");
  assert.deepEqual(writes, []);
});

test("legacy presentation is unchanged without optional v3 presentation props", () => {
  const html = renderToStaticMarkup(React.createElement(review.EsignReview, { caseId: "c", versionId: "v", pages: 1, locale: "zh-TW" }));
  assert.match(html, /契約內容審閱/); assert.match(html, /已閱畢，下一步/); assert.doesNotMatch(html, /已閱讀，下一步|btn pri/);
  const req = createRequire(import.meta.url);
  const Canvas = req("../../components/esign-signature-canvas").default;
  const signature = renderToStaticMarkup(React.createElement(Canvas, { onSubmit: async () => {} }));
  assert.match(signature, /清除重簽/); assert.match(signature, /送出簽名/); assert.doesNotMatch(signature, /完成簽署|btn pri/);
});

test("TEN-60-AC4/AC9 / OWN-37-AC2: paper reader result only; voided/null hides all files and legacy remains separate", () => {
  const route = compile("src/components/esign-signer-v3-route.tsx", {
    "../server/esign/actions-v3": {}, "../server/esign/signer-ui": {}, "./esign-signer-v3": ui,
  });
  const contract = { id: "paper", signedOn: "2026-11-24", uploadedAt: "2026-11-24T00:00:00Z", uploadedBy: { id: "u", name: null }, files: [{ id: "file", name: "租約.pdf", mime: "application/pdf", size: 42 }] };
  const html = renderToStaticMarkup(React.createElement(route.SignerPaperFiles3, { leaseId: base.leaseId, view: { contract, legacy: [] } }));
  assert.match(html, /已簽約（紙本）/); assert.match(html, /簽約日 2026-11-24/);
  assert.match(html, /\/api\/paper-contract\/[^/]+\/file/); assert.match(html, /租約.pdf/);
  for (const view of [null, { contract: null, legacy: [{ id: "old", name: "old.pdf" }], voidedCount: 1 }]) {
    assert.equal(renderToStaticMarkup(React.createElement(route.SignerPaperFiles3, { leaseId: base.leaseId, view })), "");
  }
  const pdf = renderToStaticMarkup(React.createElement(route.OwnerSignedFile3, { lease: { leaseId: base.leaseId, caseId: base.caseId, versionId: base.versionId, completed: true, startDate: "2026-05-01", endDate: "2027-04-30", signedDate: "11/23", tenantName: "陳怡君", pages: 12 } }));
  assert.match(pdf, /租約與合約/); assert.match(pdf, /已簽署的租約/); assert.match(pdf, /final=1&amp;lease=/);
});

test("TEN-60-AC5: resend and confirm callbacks target S3a and bind the persisted version", async () => {
  const writes: string[] = [], challenge = { issuedAt: "2026-11-24T00:00:00Z", expiresAt: "2026-11-24T00:10:00Z" };
  const nodes = elements(tree({ status: "pending_identity", challenge }, writes));
  await nodes.find(n => n.props.children === "重寄驗證碼")!.props.onClick();
  assert.deepEqual(writes, ["email"]);
  const form = new FormData(); form.set("response", "123456");
  await nodes.find(n => n.type === "form")!.props.action(form);
  assert.deepEqual(writes, ["email", "confirm"]);
  assert.equal(form.get("response"), "123456");
});

test("TEN-60-AC2: signature callback passes original digest/strokes to S3a and rejects an unsuccessful response", async () => {
  const writes: string[] = [], strokes = [[{ x: 0, y: 0 }, { x: 30, y: 40 }]];
  const nodes = elements(tree({ status: "pending_signature" }, writes, async input => {
    assert.deepEqual(input, { caseId: base.caseId, versionId: base.versionId, digest: base.digest, strokes });
    return { ok: false, error: "errors.forbidden" };
  }));
  const canvas = nodes.find(n => typeof n.props.onSubmit === "function")!;
  await assert.rejects(() => canvas.props.onSubmit({ strokes }), /Signing refused/);
  assert.deepEqual(writes, [], "never calls the legacy step action");
});

test("TEN-60-AC7: both route hosts use persisted S3a view and do not trust a requested step", () => {
  for (const file of ["src/components/v3/tenant/lease-route.tsx", "src/app/o/leases/[id]/esign/page.tsx"]) {
    const code = readFileSync(file, "utf8");
    assert.match(code, /await signerLeaseUI3\(session,/);
    assert.match(code, /if \(signing(?: && !paper)?\) return <SignerRoute3/);
    assert.doesNotMatch(code, /searchParams.*step|step.*searchParams/);
  }
});

test("TEN-60-AC5 S3a rules: 59s rejected, 60s allowed, exactly five resends/day, new code invalidates old", async () => {
  const { createCase3, transition } = await import("./rules");
  const { emailCode, matchesEmailCode } = await import("./email");
  const at = "2026-11-24T00:00:00.000Z", day = "2026-11-24", deadline = "2026-12-01T16:00:00Z";
  const actor = { actorId: "t", signerId: "t", role: "tenant" as const, versionId: "v", at };
  let state = createCase3({ versionId: "v", body: "Synthetic contract", documentDigest: "a".repeat(64), signingPair: "owner_tenant", signBy: deadline,
    signers: [{ id: "t", role: "tenant", identityMethods: ["email"] }, { id: "o", role: "owner", identityMethods: ["email"] }], pending: [] });
  state = transition(state, { actorId: "staff", role: "company_admin", versionId: "v", at, type: "send", presumedConsentDeadline: deadline, termsVersion: "t" });
  state = transition(state, { ...actor, type: "consent", kind: "explicit" });
  const issue = (second: number) => ({ ...actor, at: new Date(Date.parse(at) + second * 1000).toISOString(), type: "issue_identity" as const,
    method: "email" as const, expiresAt: deadline, attemptCap: 5, day });
  state = transition(state, issue(0));
  assert.throws(() => transition(state, issue(59)), /Resend too soon/);
  for (let i = 1; i <= 5; i++) state = transition(state, issue(i * 60));
  assert.equal(state.versions[0].signers[0].emailResends?.length, 5);
  assert.throws(() => transition(state, issue(360)), /Resend limit/);
  const context = { caseId: "c", versionId: "v", signerId: "t", email: "synthetic@example.invalid", issuedAt: at };
  const old = await emailCode(context, "synthetic-test-secret-only-32-bytes-long");
  const current = { ...context, issuedAt: state.versions[0].signers[0].emailChallenge!.issuedAt };
  assert.equal(await matchesEmailCode(await emailCode(current, "synthetic-test-secret-only-32-bytes-long"), old), false);
  const nextDay = { ...issue(86400), day: "2026-11-25" };
  assert.doesNotThrow(() => transition(state, nextDay));
});

test("OWN-37-AC2: PDF read routing uses current-owner S3a only for the exact completed 3.0 version", async () => {
  const file = "src/app/api/esign/[caseId]/[versionId]/route.ts";
  for (const mode of ["off", "legacy", "other-version", "completed"] as const) {
    const calls: string[] = [];
    const api = compile(file, {
      "@/server/esign/signer-ui": { ownerLeaseFilesUI3: async () => {
        calls.push("owner-read"); return mode === "legacy" ? null : { completed: true, leaseId: base.leaseId, caseId: base.caseId, versionId: mode === "other-version" ? "other" : base.versionId };
      } },
      "@/server/esign/v3": { esignFlowV3: { ownerFinalPdf: async () => { calls.push("v3-pdf"); return { bytes: new Uint8Array([1]), digest: "d" }; } } },
      "@/server/esign/flow": { esignFlow: { pdf: async () => { calls.push("legacy-pdf"); return { bytes: new Uint8Array([2]), digest: "d" }; } } },
      "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => s },
      "@/server/session": { getSession: async () => ({ ...session, kind: "owner" }) },
      "@/server/consent-gate": { requireCurrentConsent: async () => null },
      "@/server/esign/access": { esignEnabled: () => mode !== "off", esignAvailableFor: async () => true },
      "next/navigation": { notFound: () => { throw new Error("NEXT_NOT_FOUND"); } },
    });
    const run = () => api.GET(new Request(`https://example.invalid/api/esign/c/v?final=1&lease=${base.leaseId}`), { params: Promise.resolve({ caseId: base.caseId, versionId: base.versionId }) });
    if (mode === "off") { await assert.rejects(run, /NEXT_NOT_FOUND/); assert.deepEqual(calls, []); }
    else { assert.equal((await run()).status, 200); assert.deepEqual(calls, ["owner-read", mode === "completed" ? "v3-pdf" : "legacy-pdf"]); }
  }
});

test("OWN-37-AC3: unit entry has no links when read gate is off; exact approved row when complete", async () => {
  for (const completed of [null, false, true]) {
    const route = compile("src/components/esign-signer-v3-route.tsx", {
      "../server/esign/actions-v3": {}, "./esign-signer-v3": ui,
      "../server/esign/signer-ui": { signerLeaseUI3: async () => base, ownerLeaseFilesUI3: async () => completed === null ? null : { leaseId: base.leaseId, completed } },
    });
    const html = renderToStaticMarkup(await route.OwnerLeaseFilesEntry3({ session: { ...session, kind: "owner" }, unitId: "unit", roomId: null }));
    if (completed === null) assert.equal(html, "");
    else { assert.match(html, /租約與合約/); assert.ok(html.includes(`/o/leases/${base.leaseId}/esign`)); if (completed) assert.match(html, /已完成簽署・線上/); }
  }
});

test("TEN-60 S11/S4: unavailable transport hides home entry; first-send and recovery frames remain reachable", () => {
  for (const status of ["pending_consent", "pending_identity"] as const) {
    const view = { ...base, status, identityAvailable: { email: false, line: false } };
    if (status === "pending_identity") assert.match(render(view), /目前無法寄送驗證碼，請稍後再試，或聯絡安居物業。/);
    else assert.equal(render(view), "");
    assert.equal(renderToStaticMarkup(React.createElement(ui.SigningTaskV3, { view, party: "t" })), "");
  }
  assert.match(render({ status: "pending_identity", challenge: null }), /寄送驗證碼/);
  assert.match(render({ status: "pending_review", identityAvailable: { email: false, line: false } }), /閱讀租約內容/);
});

test("OWN-37-AC3 S6: current lease metadata, completed date, final PDF pages and paper heading", () => {
  const route = compile("src/components/esign-signer-v3-route.tsx", {
    "../server/esign/actions-v3": {}, "../server/esign/signer-ui": {}, "./esign-signer-v3": ui,
  });
  const lease = { leaseId: base.leaseId, caseId: base.caseId, versionId: base.versionId, completed: true,
    tenantName: "陳怡君", startDate: "2026-05-01", endDate: "2027-04-30", signedDate: "11/23", pages: 12 };
  const html = renderToStaticMarkup(React.createElement(route.OwnerSignedFile3, { lease }));
  for (const text of ["租約與合約", "目前租約", "租客", "陳怡君", "期間", "2026-05-01～2027-04-30", "簽署", "線上簽署・11/23 完成", "PDF・12 頁"]) assert.ok(html.includes(text), text);
  assert.ok(html.indexOf("目前租約") < html.indexOf("已簽署的租約"));
  const paper = renderToStaticMarkup(React.createElement(route.OwnerSignedFile3, { lease: { ...lease, completed: false }, paper: <p>已簽約（紙本）</p> }));
  assert.match(paper, /<h1>租約與合約<\/h1>/); assert.match(paper, /已簽約（紙本）/);
  assert.doesNotMatch(paper, /線上簽署|final=1/);
});

test("TEN-60-AC2a: the tenant's and the owner's signing pages pass on whether the company takes paper contracts", async () => {
  for (const [paper, v4] of [[true, false], [false, false], [true, true], [false, true]]) {
    // With Brand 4.0 on, the 4.0 drawing gets the same answer: `SignerRoute3` stands for the drawing that is right here, `other` for the wrong one.
    const SignerRoute3 = () => null, other = () => null, brand = { pageBrandV4: async () => v4 }, drawn = { SignerRouteV4: v4 ? SignerRoute3 : other }, asked: string[] = [];
    const route = { SignerRoute3: v4 ? other : SignerRoute3, SignerPaper3: async () => null, signerPaperOpen3: async (org: string) => { asked.push(org); return paper; } };
    const reads = { signerVoidedUI3: async () => null, signerCompletedUI3: async () => null, signerLeaseUI3: async () => ({ ...base, status: "pending_review" }) };
    const { default: Owner } = compile("src/app/o/leases/[id]/esign/page.tsx", {
      "@/server/brand-v4": brand, "@/components/v4/signer-pages": drawn,
      "@/server/esign/signer-ui": reads, "@/components/esign-signer-v3-route": route, "@/components/esign-signer-v3": ui, "@/components/esign-section": {},
      "@/server/consent-gate": { requireCurrentConsent: async () => {} }, "@/server/session": { getSession: async () => ({ ...session, kind: "owner" }) },
      "@/server/esign/access": { esignEnabled: () => true, esignAvailableFor: async () => true }, "@/server/esign/flow": { esignFlow: {} },
    });
    const { TenantLeaseV3Route } = compile("src/components/v3/tenant/lease-route.tsx", {
      "../../../server/brand-v4": brand, "../../v4/signer-pages": drawn,
      "../../../server/esign/signer-ui": reads, "../../esign-signer-v3-route": route, "../../esign-signer-v3": ui, "./lease": {}, "./handover-entry": {}, "../topup/entry": {},
      "../../../server/b090-tenant-lease-repair": { tenantLeaseView: async () => ({ state: "ready", terms: {}, signedPdfs: [], money: { lease: { place: "信義路", firm: "公司" } } }) },
      "../../first-period-summary": {}, "../../pdf-download-button": {},
    });
    const owner = (await Owner({ params: Promise.resolve({ id: base.leaseId }) })).props.children;
    let tenant = TenantLeaseV3Route({ session: { ...session, locale: "zh-TW" }, leaseId: base.leaseId }).props.children;
    tenant = await (tenant.props.children.type)(tenant.props.children.props);
    for (const [shown, party] of [[owner, "o"], [tenant, "t"]] as const) {
      assert.equal(shown.type, SignerRoute3); assert.equal(shown.props.party, party); assert.equal(shown.props.paper, paper, party);
    }
    assert.deepEqual(asked, [session.orgId, session.orgId]);
  }
});

test("OWN-37-AC3 B1: globally completed/halted/expired signing opens lease files", async () => {
  for (const patch of [{ versionStatus: "completed" }, { halted: "objection" }, { expired: true }] as Partial<SignerView3>[]) {
    const d = deps([]); d.flow.signerView = async () => ({ ...base, ...patch });
    const files = { leaseId: base.leaseId, v3: true, completed: patch.versionStatus === "completed" };
    const fileMarker = () => null, signMarker = () => null;
    const page = compile("src/app/o/leases/[id]/esign/page.tsx", {
      "@/server/esign/signer-ui": { signerVoidedUI3: async () => null, signerLeaseUI3: (s: Session, id: string) => signerLeaseUI3(s, id, d), ownerLeaseFilesUI3: async () => files },
      "@/server/brand-v4": { pageBrandV4: async () => false }, "@/components/v4/signer-pages": {}, // 4.0 has its own test
      "@/components/esign-signer-v3-route": { SignerRoute3: signMarker, SignerPaper3: async () => null, OwnerSignedFile3: fileMarker },
      "@/server/consent-gate": { requireCurrentConsent: async () => {} },
      "@/server/session": { getSession: async () => ({ ...session, kind: "owner" }) },
      "@/server/esign/access": { esignEnabled: () => true, esignAvailableFor: async () => true },
      "@/server/esign/flow": { esignFlow: { list: async () => { throw new Error("legacy not expected for v3 files"); } } },
      "@/components/esign-section": {},
    });
    // Spec-Change: OWN-39-AC3: the owner's page is held while they sign, so the lease files are one level further in.
    const result = (await page.default({ params: Promise.resolve({ id: base.leaseId }) })).props.children;
    assert.equal(result.type, fileMarker); assert.deepEqual(result.props.lease, files);
  }
});

test("TEN-60-AC3 B1: RT-LEASE persists and contains final download only for completed version", async () => {
  const signingRoute = compile("src/components/esign-signer-v3-route.tsx", {
    "../server/esign/actions-v3": {}, "../server/esign/signer-ui": {}, "./esign-signer-v3": ui,
  });
  for (const patch of [{ status: "completed", versionStatus: "completed" }, { halted: "objection" }, { expired: true }] as Partial<SignerView3>[]) {
    const view = { ...base, ...patch }, d = deps([]); d.flow.signerView = async () => view;
    const leaseMarker = () => null;
    const route = compile("src/components/v3/tenant/lease-route.tsx", {
      "../../../server/esign/signer-ui": { signerVoidedUI3: async () => null, signerLeaseUI3: (s: Session, id: string) => signerLeaseUI3(s, id, d),
        signerCompletedUI3: async () => view.versionStatus === "completed" ? view : null },
      "../../../server/brand-v4": { pageBrandV4: async () => false }, "../../v4/signer-pages": {}, "../../v4/tenant-lease": {}, // 4.0 has its own test
      "../../esign-signer-v3-route": { ...signingRoute, SignerPaper3: async () => null },
      "../../../server/b090-tenant-lease-repair": { tenantLeaseView: async () => ({ state: "ready", terms: {}, signedPdfs: [], money: { lease: { place: "信義路", firm: "公司" } } }) },
      "./lease": { TenantLeaseV3: leaseMarker },
      "./handover-entry": { TenantHandoverLeaseEntry: () => null }, "../topup/entry": { TenantSettlementEntry: () => null },
      "../../first-period-summary": { FirstPeriodSummary: () => null },
      "../../pdf-download-button": { PdfDownloadButton: () => <p>existing lease PDF</p> },
    });
    const shell = route.TenantLeaseV3Route({ session: { ...session, locale: "zh-TW" }, leaseId: base.leaseId }).props.children;
    const result = await shell.props.children.type(shell.props.children.props);
    assert.equal(result.type, leaseMarker, JSON.stringify(patch));
    const after = renderToStaticMarkup(result.props.after);
    // Spec-Change: MGT-203-AC6: a signed lease offers only its signed copy, never the unsigned file beside it.
    assert.equal(after.includes("existing lease PDF"), view.versionStatus !== "completed");
    assert.equal(after.includes("下載已簽署的租約"), view.versionStatus === "completed");
  }
});

test("S8 / OWN-37: optional RO-UNIT read errors hide the row; signed owner has no pending badge", async () => {
  for (const kind of ["throw-files", "throw-signing", "signed"] as const) {
    const route = compile("src/components/esign-signer-v3-route.tsx", {
      "../server/esign/actions-v3": {}, "./esign-signer-v3": ui,
      "../server/paper-contract-v3": { paperContractAvailableFor: async () => false },
      "../server/esign/signer-ui": {
        ownerLeaseFilesUI3: async () => { if (kind === "throw-files") throw new Error("read"); return { leaseId: base.leaseId, v3: true, completed: false }; },
        signerLeaseUI3: async () => { if (kind === "throw-signing") throw new Error("read"); return null; },
      },
    });
    const html = renderToStaticMarkup(await route.OwnerLeaseFilesEntry3({ session: { ...session, kind: "owner" }, unitId: "unit", roomId: null }));
    if (kind === "signed") { assert.match(html, /租約與合約/); assert.doesNotMatch(html, /待簽署/); }
    else assert.equal(html, "");
  }
});

test("S5: approved PDF page indicator, read error and frame element order", () => {
  const presentation = elements(tree({ status: "pending_review" }, [])).find(n => n.props.onReview)!.props.presentation;
  for (const failed of [false, true]) {
    const values = [0, 1, failed ? "failed" : "", { 0: 1.4 }, true, 0];
    const pdf = compile("src/components/esign-review.tsx", {
      "@/server/esign/actions": {}, react: { ...React, useState: () => [values.shift(), () => {}], useRef: () => ({ current: null }), useEffect() {} },
    });
    const html = renderToStaticMarkup(React.createElement(pdf.EsignReview, { caseId: "c", versionId: "v", pages: 1, locale: "zh-TW", presentation }));
    assert.match(html, /<p>第 1 頁<\/p>/); assert.doesNotMatch(html, /1 \/ 1/);
    assert.ok(html.indexOf("第 1 頁") < html.indexOf("請閱讀至最後一頁"));
    assert.ok(html.indexOf("下載 PDF") < html.indexOf("已閱讀，下一步"));
    if (failed) assert.match(html, /目前無法載入，請再試一次。/);
  }
  const signature = render({ status: "pending_signature" });
  assert.ok(signature.indexOf(">清除<") < signature.indexOf("送出後無法修改。"));
});

test("TEN-60-AC2a: the signing page knows whether paper is another way from the switches it has already read; a failed read is no", async () => {
  const paper = await import("../paper-contract-v3"), before = process.env.PAPER_CONTRACT_V3_ENABLED;
  const open = (switches: () => unknown, v3 = true) => compile("src/components/esign-signer-v3-route.tsx", {
    "../server/esign/actions-v3": {}, "../server/esign/signer-ui": {}, "./esign-signer-v3": ui, "../server/paper-contract-v3": paper,
    "../server/brand-switches": { readBrandSwitches: async () => switches() }, "../server/brand-v3": { brandV3EnabledForOrg: async () => v3 },
  }).signerPaperOpen3("00000000-0000-4000-8000-000000000009") as Promise<boolean>;
  try {
    process.env.PAPER_CONTRACT_V3_ENABLED = "true";
    assert.equal(await open(() => ({ paper: true })), true);
    for (const value of ["true", 1, null]) assert.equal(await open(() => ({ paper: value })), false);
    assert.equal(await open(() => undefined), false); assert.equal(await open(() => ({ paper: true }), false), false);
    assert.equal(await open(() => { throw new Error("db"); }), false);
    delete process.env.PAPER_CONTRACT_V3_ENABLED;
    assert.equal(await open(() => ({ paper: true })), false);
  } finally { if (before === undefined) delete process.env.PAPER_CONTRACT_V3_ENABLED; else process.env.PAPER_CONTRACT_V3_ENABLED = before; }
});

test("TEN-60 / OWN-37 S7: signing card is immediately after each home heading; the owner's is first in 待你處理", () => {
  const tenant = compile("src/components/v3/tenant/home.tsx", {});
  const owner = compile("src/components/v3/owner/home.tsx", { "./payment": {}, "../completion-check": {},
    "next/navigation": { useRouter: () => ({}) }, "../../../app/o/approvals/decision-request": {},
    "../o/renewal/renewal": {}, // B-094 RO-RENEW is absent from this signing-card test.
  });
  const signing = <section data-testid="synthetic-signing-card">待簽署的租約</section>;
  for (const html of [
    renderToStaticMarkup(React.createElement(tenant.TenantHomeV3, { view: { headline: { kind: "paid", month: "2026-11" }, repairs: [], currency: "TWD", waiting: false }, name: "Tenant", company: "公司", locale: "zh-TW", signing })),
    renderToStaticMarkup(React.createElement(owner.OwnerHomeV3, { name: "Owner", locale: "zh-TW", state: { status: "ready", rows: [] }, signing, signings: 1 })),
  // Spec-Change: brand-3.0 B1 shared lead (Branch D, CoS 12/21): the home heading sits in the lead <header>; the card still follows it directly.
  // Spec-Change: MGT-203-AC5: the owner's card is the first entry of 待你處理, which directly follows the heading.
  ]) assert.match(html, /<\/h1>(?:<\/header>)?(?:<section class="owner-task-card"[^>]*><h2[^>]*>待你處理<\/h2>)?<section data-testid="synthetic-signing-card">/);
});

test("TEN-60 S10: each actionable step heading is focusable and step change focuses it", () => {
  for (const patch of [{}, { status: "pending_identity", challenge: { issuedAt: "2026-11-24T00:00:00Z", expiresAt: "2026-11-24T00:10:00Z" } }, { status: "pending_review", documentCheckPending: true }, { status: "pending_review" }, { status: "pending_signature" }] as Partial<SignerView3>[]) {
    const effects: { run: () => void; deps: unknown[] }[] = [];
    const comp = component({ useEffect: (run: () => void, deps: unknown[]) => effects.push({ run, deps }),
      useState: (v: unknown) => [v, () => {}], useRef: (v: unknown) => ({ current: v }), useContext: () => () => {}, useTransition: () => [false, () => {}] });
    const nodes = elements(comp.SignerV3({ view: { ...base, ...patch }, party: "t", actions }));
    const h1 = nodes.find(n => n.type === "h1")!;
    assert.ok(h1.props.children); assert.equal(h1.props.tabIndex, -1);
    let focused = false; h1.props.ref.current = { focus: () => { focused = true; } };
    effects.find(e => e.deps[0] === signerState3({ ...base, ...patch }))!.run();
    assert.equal(focused, false, "initial render does not steal focus");
  }
});

test("TEN-60-AC5: a successful resend immediately clears the previous identity failure", async () => {
  const values: unknown[] = []; let index = 0;
  const comp = component({ useEffect() {}, useState: (initial: unknown) => {
    const slot = index++;
    if (!(slot in values)) values[slot] = initial;
    return [values[slot], (value: unknown) => { values[slot] = value; }];
  }, useRef: (v: unknown) => ({ current: v }), useContext: () => () => {}, useTransition: () => [false, () => {}] });
  const view = { ...base, status: "pending_identity", identityFailed: true,
    challenge: { issuedAt: "2026-11-24T00:00:00Z", expiresAt: "2026-11-24T00:10:00Z" } };
  const draw = () => { index = 0; return elements(comp.SignerV3({ view, party: "t", actions })); };
  let nodes = draw(); assert.ok(nodes.some(n => n.props.role === "alert"));
  await nodes.find(n => n.props.children === "重寄驗證碼")!.props.onClick();
  nodes = draw(); assert.equal(nodes.some(n => n.props.role === "alert"), false);
});

test("OWN-37 S9: lease version query selects latest before evaluating party membership", async () => {
  let selected = false;
  const flowModule = compile("src/server/esign/v3.ts", {
    "./access": { requireEsign() {}, requireEsignOrganization: async () => {} },
    "../brand-v3": { brandV3ReadForOrg: async () => true },
  });
  const connection = { query: async (sql: string, params: unknown[]) => {
    if (sql.includes("FROM auth_sessions")) return { rowCount: 1, rows: [] };
    assert.match(sql, /WITH latest AS/);
    const latest = sql.slice(0, sql.indexOf("SELECT v.case_id::text"));
    assert.match(latest, /ec.org_id=\$1 AND ec.lease_id=\$2/);
    assert.match(latest, /ORDER BY v.created_at DESC, v.id DESC LIMIT 1/);
    assert.doesNotMatch(latest, /esign_signers|pendingSigners|\$3|\$4/);
    assert.match(sql.slice(latest.length), /FROM latest v[\s\S]*s.id=\$3 AND s.party_role=\$4/);
    assert.equal(params[1], base.leaseId); selected = true;
    return { rowCount: 0, rows: [] }; // Latest excludes this owner; never query an older version.
  } };
  const flow = new flowModule.EsignFlowV3({ enabled: () => true, run: async (_user: string, work: (c: unknown) => Promise<unknown>) => work(connection) });
  assert.equal(await flow.signerLeaseVersion({ ...session, kind: "owner", userId: "owner", sessionId: base.caseId }, base.leaseId), null);
  assert.equal(selected, true);
});

test("MGT-138-AC2 N1: both owner readers honor showName; tenant props never contain co-tenant names", async () => {
  for (const kind of ["tenant", "owner"] as const) for (const showName of [false, true]) {
    let privacyReads = 0;
    const compiled = compile("src/server/esign/v3.ts", {
      "../auth": { ownerPrivacy: async (orgId: string) => { assert.equal(orgId, "org"); privacyReads++; return { showName }; } },
      "./access": { requireEsign() {}, requireEsignOrganization: async () => {} },
      "../brand-v3": { brandV3ReadForOrg: async () => true },
      "pdf-lib": { PDFDocument: { load: async () => ({ getPageCount: () => 2 }) } },
    });
    const names = kind === "owner" && showName ? "Tenant One、Tenant Two" : null;
    const connection = { query: async (sql: string) => {
      if (sql.includes("FROM auth_sessions")) return { rowCount: 1, rows: [] };
      if (sql.includes(" AS day")) return { rows: [{ day: "2026-11-24" }] };
      if (sql.includes("SELECT email")) return { rows: [{ email: "own@example.invalid" }] };
      assert.equal(sql.includes("tc.display_name"), names !== null, "hidden names must not be queried");
      return { rows: [{ company: base.company, timezone: base.timezone, place: base.place, tenantName: names,
        lease_id: base.leaseId, tenant_names: names, completed: false }] };
    } };
    const flow = new compiled.EsignFlowV3({ enabled: () => true, run: async (_user: string, work: (c: unknown) => Promise<unknown>) => work(connection) });
    flow.load = async () => ({ leaseId: base.leaseId, pdf_bytes: Buffer.from([]), state: { status: "sent", signers: [{ id: "user", role: kind, status: "pending_identity", identityMethods: ["email"] }] } });
    const actor = { ...session, kind, userId: "user", sessionId: base.caseId };
    assert.equal((await flow.signerView(actor, base.caseId, base.versionId)).tenantName, names);
    if (kind === "owner") assert.equal((await flow.ownerLeaseFiles(actor, { leaseId: base.leaseId })).tenantName, names);
    assert.equal(privacyReads, kind === "owner" ? 2 : 0);
  }
});

test("MGT-138-AC2 N1: hidden name retains owner task and omits lease tenant row", () => {
  const route = compile("src/components/esign-signer-v3-route.tsx", { "../server/esign/actions-v3": {}, "../server/esign/signer-ui": {}, "./esign-signer-v3": ui });
  for (const tenantName of [null, "Tenant One、Tenant Two"]) {
    const task = renderToStaticMarkup(React.createElement(ui.SigningTaskV3, { view: { ...base, tenantName }, party: "o" }));
    assert.match(task, /待簽署的租約/); assert.match(task, /信義路 2 樓・/);
    assert.equal(task.includes("租客"), !!tenantName);
    const file = renderToStaticMarkup(React.createElement(route.OwnerSignedFile3, { lease: { tenantName } }));
    assert.equal(file.includes("<dt>租客</dt>"), !!tenantName);
  }
});

test("TEN-60-AC12/13/14: first send, paused, LINE unavailable and void frames", async () => {
  const writes: string[] = [];
  const first = elements(tree({ status: "pending_identity" }, writes));
  assert.deepEqual(writes, [], "opening never sends");
  await first.find(n => n.props.children === "寄送驗證碼")!.props.onClick();
  assert.deepEqual(writes, ["email"]);
  assert.match(render({ status: "pending_identity" }), /驗證碼將寄至 c\*\*\*@example.com。/);
  assert.doesNotMatch(render({ status: "pending_identity" }), /<input|重寄驗證碼/);
  for (const party of ["t", "o"] as const) {
    assert.equal(render({ versionStatus: "voided" }, party), "");
  }
  const d = deps([]); d.flow.signerView = async () => ({ ...base, versionStatus: "voided" });
  assert.equal(await signerLeaseUI3(session, base.leaseId, d), null);
  assert.deepEqual(await signerTasksUI3(session, undefined, d), []);
});

// Persist hooks across redraws, exercising event transitions without a browser or network.
function interactive(patch: Partial<SignerView3>, overrides: Partial<SignerActions3> = {}) {
  const slots: unknown[] = []; let index = 0;
  const hook = (initial: unknown) => { const i = index++; if (!(i in slots)) slots[i] = initial;
    return [slots[i], (v: unknown) => { slots[i] = typeof v === "function" ? v(slots[i]) : v; }]; };
  const effects: (() => void)[] = [];
  const comp = component({ useState: hook, useRef: (v: unknown) => hook({ current: v })[0],
    useEffect: (run: () => void) => effects.push(run), useContext: () => () => {}, useTransition: () => [false, (run: () => void) => run()] });
  return { effects, draw: () => { index = 0; effects.length = 0; return elements(comp.SignerV3({ view: { ...base, ...patch }, party: "t", actions: { ...actions, ...overrides } })); } };
}

test("TEN-60-AC12: definite failure retries immediately; unknown keeps code/countdown and never auto-resends", async () => {
  for (const structured of [false, true]) for (const outcome of ["failed", "unknown", "paused", "throw"] as const) {
    let calls = 0;
    const h = interactive({ status: "pending_identity" }, { email: async () => {
      calls++; if (outcome === "throw") throw new Error("disconnect");
      return structured ? { ok: false, error: "errors.generic", emailOutcome: outcome === "failed" ? "rejected" : outcome }
        : { ok: false, error: `esign.email.${outcome}` };
    } });
    await h.draw().find(n => n.props.children === "寄送驗證碼")!.props.onClick();
    const nodes = h.draw(); const html = nodes.map(n => typeof n.props.children === "string" ? n.props.children : "").join(" ");
    assert.equal(calls, 1);
    if (outcome === "failed") {
      assert.match(html, /驗證碼未能寄出，請再試一次。/);
      assert.equal(nodes.find(n => n.props.children === "寄送驗證碼")!.props.disabled, false);
      assert.equal(nodes.some(n => n.type === "input"), false);
    } else if (outcome === "paused") {
      assert.match(html, /目前無法寄送驗證碼，請稍後再試，或聯絡安居物業。/);
      assert.equal(nodes.some(n => n.type === "button"), false);
    } else {
      assert.match(html, /驗證碼可能已寄出，請先查看信箱（包含垃圾郵件）。如未收到，可於 60 秒後重新寄送。/);
      assert.equal(nodes.find(n => n.type === "input")!.props.disabled, false);
      assert.equal(nodes.find(n => n.props.children === "60 秒後可重新寄送")!.props.disabled, true);
    }
  }
});

test("TEN-60-AC12: a used-up day of test Emails is named instead of asking for another try", async () => {
  const h = interactive({ status: "pending_identity" }, { email: async () => ({ ok: false, error: "errors.generic", emailOutcome: "rejected", reason: "mail_limit" }) });
  await h.draw().find(n => n.props.children === "寄送驗證碼")!.props.onClick();
  const html = h.draw().map(n => typeof n.props.children === "string" ? n.props.children : "").join(" ");
  assert.match(html, /今天的測試信已達上限，這次沒有寄出。請明天再試。/);
  assert.doesNotMatch(html, /請再試一次/);
});

test("TEN-60-AC3: own signature shows approved personal or global completion until navigation", async () => {
  for (const completion of ["done", "complete"] as const) {
    const h = interactive({ status: "pending_signature" }, { sign: async () => ({ ok: true, leaseId: base.leaseId, completion }) });
    await h.draw().find(n => n.props.onSubmit)!.props.onSubmit({ strokes: [] });
    const nodes = h.draw(); const text = nodes.map(n => typeof n.props.children === "string" ? n.props.children : "").join(" ");
    assert.match(text, completion === "done" ? /你已完成簽署。/ : /租約已完成簽署。/);
    assert.match(text, completion === "done" ? /所有簽署人完成後，即可在「我的租約」下載已簽署的租約。/ : /下載已簽署的租約/);
    if (completion === "done") assert.ok(nodes.some(n => n.props.children === "回首頁"));
    assert.equal(nodes.some(n => n.props.onSubmit), false);
  }
});

test("TEN-60-AC12: server preserves an uncertain challenge, rolls back rejection, and reports commit uncertainty", async (t) => {
  const old = process.env.ESIGN_V3_MAIL_ENABLED;
  process.env.ESIGN_V3_MAIL_ENABLED = "true";
  t.after(() => { if (old === undefined) delete process.env.ESIGN_V3_MAIL_ENABLED; else process.env.ESIGN_V3_MAIL_ENABLED = old; });
  for (const outcome of ["sent", "rejected", "unknown", "paused", "commit-unknown"] as const) {
    const events: string[] = [];
    const compiled = compile("src/server/esign/v3.ts", {
      "./access": { requireEsign() {} }, "./email-v3": { emailCodeV3: async () => "synthetic-code" },
    });
    const connection = { query: async (sql: string) => ({ rows: [sql.includes("SELECT email") ? { email: "test@example.invalid" } : { day: "2026-11-24", name: "Test company" }] }) };
    const flow = new compiled.EsignFlowV3({ enabled: () => true, secret: "synthetic-key-longer-than-thirty-two-characters",
      mail: outcome === "paused" ? undefined : async () => {
        events.push("send");
        if (outcome === "unknown") throw new Error("synthetic disconnect");
        return outcome === "rejected" ? { ok: false, skipped: true, reason: "synthetic" } : { ok: true };
      },
      run: async (_user: string, work: (c: unknown) => Promise<unknown>) => {
        try { const result = await work(connection); if (outcome === "commit-unknown") throw new Error("commit disconnected"); events.push("commit"); return result; }
        catch (error) { events.push("rollback-or-unknown"); throw error; }
      },
    });
    flow.emailAvailable = async () => outcome !== "paused";
    flow.signerEmail = async () => "test@example.invalid";
    flow.load = async () => ({ leaseId: base.leaseId, state: { signers: [{ id: "user", role: "tenant", status: "pending_identity" }] } });
    flow.repo = () => ({ apply: async () => { events.push("challenge"); } });
    const run = () => flow.step({ ...session, userId: "user", environment: "live", liveOrgId: session.orgId }, { type: "email", caseId: base.caseId, versionId: base.versionId });
    if (outcome === "sent" || outcome === "unknown") {
      const result = await run(); assert.equal(result.emailOutcome, outcome === "unknown" ? "unknown" : "sent");
      assert.deepEqual(events, ["challenge", "send", "commit"]);
    } else {
      await assert.rejects(run, (error: { outcome: string }) => error.outcome === (outcome === "commit-unknown" ? "unknown" : outcome));
      assert.deepEqual(events, outcome === "paused" ? [] : ["challenge", "send", "rollback-or-unknown"]);
    }
  }
});

test("TEN-60-AC3: signature action preserves committed receipt without revalidating away the done frame", async () => {
  const refreshed: string[] = [];
  const compiled = compile("src/server/esign/actions-v3.ts", {
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => s },
    "next/headers": { headers: async () => new Headers({ "cf-connecting-ip": "127.0.0.1", "user-agent": "test" }) },
    "next/navigation": { notFound: () => { throw new Error("notFound"); } }, "next/cache": { revalidatePath: (path: string) => refreshed.push(path) },
    "../brand-v3": { brandV3ReadForOrg: async () => true }, "../consent-gate": { requireCurrentConsent: async () => {} },
    "../session": { getSession: async () => session }, "./access": { esignEnabled: () => true, esignAvailableFor: async () => true },
    "./send3": {}, "./v3": { esignFlowV3: { step: async () => ({ leaseId: base.leaseId, completion: "complete" }) } },
  });
  assert.deepEqual(await compiled.actionEsignSign3({ caseId: base.caseId, versionId: base.versionId, digest: base.digest, strokes: [] }), { ok: true, leaseId: base.leaseId, completion: "complete" });
  assert.deepEqual(refreshed, []);
});

test("TEN-60 S10: heading focus moves only after a step transition", async () => {
  const h = interactive({ status: "pending_signature" });
  let nodes = h.draw(), focused = 0;
  nodes.find(n => n.type === "h1")!.props.ref.current = { focus: () => { focused++; } };
  const cleanups = h.effects.map(run => run());
  for (const cleanup of cleanups) if (typeof cleanup === "function") (cleanup as () => void)();
  assert.equal(focused, 0);
  await nodes.find(n => n.props.onSubmit)!.props.onSubmit({ strokes: [] });
  nodes = h.draw();
  nodes.find(n => n.type === "h1")!.props.ref.current = { focus: () => { focused++; } };
  const after = h.effects.map(run => run());
  for (const cleanup of after) if (typeof cleanup === "function") (cleanup as () => void)();
  assert.equal(focused, 1);
});

test("TEN-60 S11: an unbound invitee with available email has an entry before lazy binding", async () => {
  const compiled = compile("src/server/esign/v3.ts", {
    "./access": { requireEsign() {} },
    "../auth": { ownerPrivacy: async () => { throw new Error("tenant must not read owner names"); } },
    "pdf-lib": { PDFDocument: { load: async () => ({ getPageCount: () => 1 }) } },
  });
  const connection = { query: async (sql: string) => {
    assert.doesNotMatch(sql, /tc.display_name/);
    return { rows: [sql.includes(" AS day") ? { day: "2026-11-24" } : { company: base.company, timezone: base.timezone, place: base.place, tenantName: null }] };
  } };
  const flow = new compiled.EsignFlowV3({ enabled: () => true, mail: async () => { throw new Error("never send on read"); }, run: async (_user: string, work: (c: unknown) => Promise<unknown>) => work(connection) });
  flow.load = async () => ({ leaseId: base.leaseId, pdf_bytes: Buffer.from([]), state: { status: "sent", signers: [] } });
  flow.emailAvailable = async () => true;
  flow.pendingFor = async () => ({ pending: { contactId: "contact" }, contactEmail: "invitee@example.invalid" });
  flow.facts = async () => ({ loginEmail: null, lineLinked: false });
  const view = await flow.signerView({ ...session, userId: "user" }, base.caseId, base.versionId);
  assert.deepEqual(view.identityMethods, ["email"]); assert.equal(view.maskedEmail, "i***@example.invalid");
  assert.equal(view.tenantName, null);
  const d = deps([]); d.flow.signerView = async () => view;
  assert.equal((await signerTasksUI3(session, undefined, d)).length, 1);
});


test("TEN-60-AC12 NIT: uncertain-send countdown sentence disappears at zero", async (t) => {
  let now = Date.parse("2026-11-24T00:00:00Z");
  t.mock.method(Date, "now", () => now);
  const h = interactive({ status: "pending_identity" }, { email: async () => ({ ok: true, leaseId: base.leaseId, emailOutcome: "unknown" }) });
  await h.draw().find(n => n.props.children === "寄送驗證碼")!.props.onClick();
  h.draw();
  now += 60_000;
  const cleanup = h.effects[0]() as unknown;
  if (typeof cleanup === "function") cleanup();
  const nodes = h.draw();
  const text = nodes.map(n => typeof n.props.children === "string" ? n.props.children : "").join(" ");
  assert.match(text, /驗證碼可能已寄出，請先查看信箱（包含垃圾郵件）。/);
  assert.doesNotMatch(text, /可於 0 秒後重新寄送/);
  assert.equal(nodes.find(n => n.props.children === "重寄驗證碼")!.props.disabled, false);
});

// Spec-Change: docs/b001-s3-owner-files-composition.md (OWN-37-AC3 / R15-OWN-FILES).
test("OWN-37-AC3 merge: exactly one unit contracts slot on normal and notification landings", () => {
  const source = readFileSync("src/app/o/units/[unitId]/page.tsx", "utf8");
  assert.doesNotMatch(source, /<<<<<<<|=======|>>>>>>>|OwnerLeaseFilesEntry3|\{files\}/);
  assert.equal((source.match(/const contracts = <OwnerPaperEntry/g) ?? []).length, 1);
  assert.equal((source.match(/contracts=\{contracts\}/g) ?? []).length, 2);
});

test("OWN-37-AC3 merge: one contracts row reaches paper or online files with room targeting", async () => {
  for (const mode of ["paper", "online", "off", "voided"] as const) {
    const entry = compile("src/components/v3/paper-contract/owner-entry.tsx", {
      "../../../server/paper-contract-v3": {
        paperContractAvailableFor: async () => mode === "paper",
        paperContractView3: async () => ({ contract: { files: [] }, legacy: [] }),
      },
      "../../../server/paper-contract-ui": { ownerPaperLease: async () => base.leaseId },
      "../../../server/esign/signer-ui": {
        ownerLeaseFilesUI3: async () => mode === "off" ? null : { leaseId: base.leaseId, completed: mode === "online", v3: true },
        signerLeaseUI3: async () => null,
      },
    });
    const html = renderToStaticMarkup(await entry.OwnerPaperEntry({ session: { ...session, kind: "owner" }, unitId: "unit", roomId: "room" }));
    if (mode === "off") { assert.equal(html, ""); continue; }
    assert.equal((html.match(/租約與合約/g) ?? []).length, 1);
    assert.match(html, /href="\/o\/units\/unit\/contracts\?room=room"/);
    if (mode === "paper") assert.match(html, /已簽約（紙本）/);
    if (mode === "online") assert.match(html, /已完成簽署・線上/);
    if (mode === "voided") assert.doesNotMatch(html, /已完成|已簽約|待簽署/);
  }
});

test("OWN-37-AC3 merge: contracts destination composes live paper, online PDF, privacy and voided notice", async () => {
  const owner = { ...session, kind: "owner" };
  const components = compile("src/components/esign-signer-v3-route.tsx", {
    "../server/esign/actions-v3": {}, "../server/esign/signer-ui": {}, "./esign-signer-v3": ui,
  });
  for (const mode of ["paper", "online", "paper-off", "hidden", "voided", "off", "failed", "forbidden"] as const) {
    const calls: string[] = [];
    const online = mode !== "off" && mode !== "failed";
    const paper = !["paper-off", "off", "failed"].includes(mode);
    const lease = { leaseId: base.leaseId, caseId: base.caseId, versionId: base.versionId, v3: true,
      completed: mode !== "voided", tenantName: mode === "hidden" ? null : "陳怡君", startDate: "2026-05-01", endDate: "2027-04-30", signedDate: "11/23", pages: 12 };
    const route = compile("src/app/o/units/[unitId]/contracts/page.tsx", {
      "next/navigation": { notFound: () => { throw Error("NEXT_NOT_FOUND"); } },
      "@/server/page-flag-gate": { withPageFlagGate: (gate: { flag: (s: unknown) => Promise<boolean> }, handler: (p: unknown, s: unknown) => unknown) => async (p: unknown) => {
        if (!(await gate.flag(owner))) throw Error("NEXT_NOT_FOUND");
        return handler(p, owner);
      } },
      "@/server/paper-contract-v3": {
        paperContractAvailableFor: async () => paper,
        paperContractView3: async () => { calls.push("paper"); return { contract: mode === "paper" ? { signedOn: "2026-11-23", files: [{ id: "file", name: "live.pdf" }] } : null, legacy: [], voidedCount: 0 }; },
      },
      "@/server/paper-contract-ui": { ownerPaperLease: async () => base.leaseId, paperDateContext: async () => ({ timezone: "Asia/Taipei" }) },
      "@/server/esign/signer-ui": {
        signerAvailableFor3: async () => online,
        ownerLeaseFilesUI3: async () => { calls.push("files"); return lease; },
        signerVoidedUI3: async () => mode === "voided" ? { ...base, versionStatus: "voided" } : null,
      },
      "@/server/b092-owner-unit": { ownerUnit: async () => { calls.push("unit"); return mode === "forbidden" ? { state: "forbidden" } : { state: "ready", unit: { vacant: false, tenant: mode === "hidden" ? null : "陳怡君" } }; } },
      "@/components/esign-signer-v3-route": components,
      "@/components/v3/owner/unit": { OwnerUnitNoPerm: () => <p>denied</p>, OwnerUnitError: () => <p>error</p>, termText: () => "2026-05-01～2027-04-30" },
      "@/components/v3/paper-contract/owner-entry": { ownerPaperHref: () => "/contracts" },
      "@/server/sandbox-data": { displaySampleName: (name: string) => name },
    });
    const props = { get params() { calls.push("params"); return Promise.resolve({ unitId: "unit" }); }, searchParams: Promise.resolve({ room: "room" }) };
    if (mode === "off" || mode === "failed") {
      await assert.rejects(route.default(props), /NEXT_NOT_FOUND/); assert.deepEqual(calls, []); continue;
    }
    const html = renderToStaticMarkup(await route.default(props));
    if (mode === "forbidden") { assert.equal(html, "<p>denied</p>"); assert.deepEqual(calls, ["params", "unit"]); continue; }
    assert.equal((html.match(/<h1>租約與合約<\/h1>/g) ?? []).length, 1);
    if (mode === "paper") { assert.match(html, /owner-paper-contract.*live.pdf/); assert.doesNotMatch(html, /final=1|線上簽署/); }
    else if (mode === "voided") { assert.match(html, /signer-voided-v3/); assert.doesNotMatch(html, /final=1|live.pdf/); }
    else for (const text of ["目前租約", "期間", "線上簽署・11/23 完成", "PDF・12 頁", "final=1"]) assert.ok(html.includes(text), `${mode}: ${text}`);
    if (mode === "hidden") assert.doesNotMatch(html, /陳怡君|<dt>租客<\/dt>/);
    if (mode === "paper-off") assert.ok(!calls.includes("paper"));
  }
});

test("OWN-37-AC3 merge: parity stripper removes only the two exact approved unit slots", async () => {
  const { withoutPaperOwnerUi } = await import("../b001-s3-paper-ui-reviewed-edits");
  const source = readFileSync("src/app/o/units/[unitId]/page.tsx", "utf8");
  const stripped = withoutPaperOwnerUi(source);
  assert.doesNotMatch(stripped, /OwnerPaperEntry|contracts=\{contracts\}/);
  assert.match(stripped, /ownerUnitLanding/);
  assert.throws(() => withoutPaperOwnerUi(source.replace('calendar={session.calendar} contracts={contracts}', 'calendar={session.calendar} unexpected contracts={contracts}')), /unexpected edit shape/);
  assert.throws(() => withoutPaperOwnerUi(source.replace('contracts={contracts}', 'contracts={other}')), /unexpected edit shape/);
});

test("TEN-62-AC1/2: unsigned home has either preparation copy or a single signing task", () => {
  const { TenantHomeV3 } = compile("src/components/v3/tenant/home.tsx", {});
  const home = (signing?: React.ReactNode) => renderToStaticMarkup(React.createElement(TenantHomeV3, {
    view: { headline: { kind: "none", state: "unsigned" }, repairs: [], currency: "TWD" },
    locale: "zh-TW", company: "測試公司", name: "", signing,
  }));
  assert.match(home(), /測試公司正在準備租約，會與你確認簽約方式。.*簽約完成後，帳單會顯示在這裡。/);
  assert.doesNotMatch(home(), /<button|<a |合約尚未簽署|開始拍攝/);
  for (const needsIdPhotos of [true, false]) {
    const html = home(React.createElement(ui.SigningTaskV3, { party: "t", view: { ...base, needsIdPhotos } }));
    assert.equal(html.match(/<a /g)?.length, 1);
    assert.match(html, needsIdPhotos ? /簽署前，請先拍攝身分證件。.*href="\/t\/id"[^>]*>開始拍攝/ : /href="\/t\/lease"[^>]*>前往簽署/);
    assert.doesNotMatch(html, /正在準備租約|合約尚未簽署/);
    assert.doesNotMatch(html, needsIdPhotos ? /前往簽署/ : /開始拍攝/);
  }
});

test("TEN-60-AC3: after the tenant signs, 首頁 says once who is left, by role only, and when the first bill comes", async () => {
  const home = compile("src/components/v3/tenant/home.tsx", {}), route = compile("src/components/esign-signer-v3-route.tsx", {
    "../server/errors": { logServerError() {} }, "../server/esign/actions-v3": {}, "./esign-signer-v3": ui,
    "../server/esign/signer-ui": { signerTasksUI3: async () => tasks },
  });
  let tasks: SignerView3[] = [];
  const show = async (view: SignerView3 | null, headline: object, locale = "zh-TW") => {
    tasks = view ? [view] : [];
    const task = await route.TenantSigningHome3({ ...session, locale }, base.leaseId);
    return renderToStaticMarkup(React.createElement(home.TenantHomeV3, { view: { headline, repairs: [], currency: "TWD" }, locale, company: "測試公司", name: "", ...task }));
  };
  const unsigned = { kind: "none", state: "unsigned" }, done: SignerView3 = { ...base, status: "completed" };
  for (const [waitingFor, line, en] of [
    ["owner", "你已完成簽署，正在等待屋主簽署。", "You have signed. Waiting for the owner to sign."],
    ["company", "你已完成簽署，正在等待公司簽署。", "You have signed. Waiting for the company to sign."],
    ["others", "你已完成簽署，正在等待其他簽署人簽署。", "You have signed. Waiting for the other signers."],
    [null, "你已完成簽署，正在等待其他簽署人簽署。", "You have signed. Waiting for the other signers."],
  ] as const) {
    const html = await show({ ...done, waitingFor }, unsigned);
    assert.equal(html.split(line).length, 2, "said once");
    assert.match(html, /所有人完成簽署後，第一張帳單會顯示在這裡。/);
    assert.doesNotMatch(html, /簽約完成後|正在準備租約|陳怡君|<a |<button/);
    const english = await show({ ...done, waitingFor }, unsigned, "en");
    assert.ok(english.includes(en) && english.includes("Your first bill appears here once everyone has signed."));
  }
  // A bill is already there: the page keeps its own headline and only the waiting line is added.
  const billed = await show({ ...done, waitingFor: "owner" }, { kind: "none", state: "no_invoice" });
  assert.match(billed, /正在等待屋主簽署。/); assert.doesNotMatch(billed, /第一張帳單/);
  // Not signed yet: as before.
  const before = await show(base, unsigned);
  assert.match(before, /簽約完成後，帳單會顯示在這裡。/); assert.match(before, /前往簽署/); assert.doesNotMatch(before, /你已完成簽署/);
  assert.match(await show(null, unsigned), /正在準備租約/);
});

test("TEN-62-AC2: direct visits, stale steps and an earlier signature can all reach upload", async () => {
  for (const status of ["pending_consent", "pending_identity", "pending_review", "pending_signature", "completed"] as const) {
    const view = { ...base, status, needsIdPhotos: true, identityAvailable: { email: false, line: false } };
    const d = deps([]);
    d.flow.signerView = async () => view;
    assert.equal((await signerTasksUI3(session, base.leaseId, d)).length, 1);
    assert.ok(await signerLeaseUI3(session, base.leaseId, d));
    const html = render(view);
    assert.match(html, /簽署前，請先拍攝身分證件。.*href="\/t\/id"[^>]*>開始拍攝/);
    assert.doesNotMatch(html, /同意並開始簽署|寄送驗證碼|已閱讀，下一步|手寫簽名/);
    if (status === "pending_consent") assert.match(html, /不同意，改為紙本簽約/);
    for (const closed of [{ expired: true }, { halted: "objection" }, { versionStatus: "completed" }, { versionStatus: "voided" }] as const)
      assert.equal(render({ ...view, ...closed }), "");
  }
});

test("TEN-62: final owner or co-tenant sees the reason without an upload link or signature pad", () => {
  for (const party of ["t", "o"] as const) {
    const view = { ...base, status: "pending_signature" as const, waitingForId: true };
    assert.match(render(view, party), /租客尚未上傳身分證件與手持證件自拍，上傳後才能簽署。/);
    assert.doesNotMatch(render(view, party), /開始拍攝|手寫簽名|完成簽署/);
    assert.match(render({ ...view, status: "pending_consent" }, party), /同意並開始簽署/);
    assert.match(render({ ...view, waitingForId: false }, party), /手寫簽名/);
  }
});

test("TEN-62: a missing ID gives only the primary an upload task, and only the last other signer a wait", async () => {
  let required = true, ready = false;
  const { signingPhotoGate } = compile("src/server/esign/repo.ts", {
    "../id-sign-gate": { identityRequiredForSigning: async () => required },
    "../id-docs": { leaseIdentityReady: async () => ready },
  });
  const client = { query: async (_sql: string, [org, lease, user]: string[]) => {
    assert.equal(org, session.orgId);
    return { rows: lease === base.leaseId ? [{ is_primary: user === "primary" }] : [] };
  } };
  const gate = (userId: string, last = false, lease = base.leaseId) => signingPhotoGate(client,
    { ...session, userId, kind: userId === "company" ? "staff" : userId === "owner" ? "owner" : "tenant" }, lease, last);
  for (const user of ["co", "owner", "company"]) {
    assert.deepEqual(await gate(user), {});
    assert.deepEqual(await gate(user, true), { waitingForId: true });
  }
  assert.deepEqual(await gate("primary"), { needsIdPhotos: true });
  assert.deepEqual(await gate("primary", true), { needsIdPhotos: true });
  assert.deepEqual(await gate("primary", true, "replacement"), {});
  required = false;
  assert.deepEqual(await gate("primary"), {});
  required = ready = true;
  assert.deepEqual(await gate("primary"), {});
  assert.deepEqual(await gate("company", true), {});
});

test("TEN-62: v3 primary writes reject missing photos before any state, evidence or challenge write", async () => {
  const lock = { lockSigningCase: async () => base.leaseId };
  const repository = compile("src/server/esign/repo.ts", {
    "./lock": lock,
    "../id-sign-gate": { identityRequiredForSigning: async () => true },
    "../id-docs": { leaseIdentityReady: async () => false },
  });
  const actor = { ...session, userId: "primary" };
  const c = { query: async (sql: string) => {
    if (/^SELECT id FROM (esign_signers|auth_sessions)/.test(sql)) return { rows: [] };
    if (sql.includes("FROM esign_versions")) return { rows: [{ state: {
      id: base.versionId, v3: true, status: "sent", signBy: base.signBy,
      signers: [{ id: actor.userId, role: "tenant", status: "pending_consent", notice: {} }],
    } }] };
    if (sql.includes("FROM esign_audit_events")) return { rows: [] };
    if (sql.includes("lease_parties")) return { rows: [{ is_primary: true }] };
    throw new Error("unexpected query");
  } };
  const run = async (_actor: unknown, work: (client: unknown) => Promise<unknown>) => work(c);
  const repo = new repository.EsignRepo({ check: assert.fail }, run);
  repo.save = async () => assert.fail("TEN-62: attempted a signer write without photos");
  const input = { signerId: actor.userId, versionId: base.versionId, kind: "explicit", at: "2026-11-25T00:00:00Z" };
  for (const write of [
    ...["consent", "issue_identity", "review"].map(type => () => repo.apply(actor, base.caseId, { ...input, type })),
    () => repo.recordEmailStep(actor, base.caseId, input),
    () => repo.recordLineIdentity(actor, base.caseId, base.versionId, "", {}),
    () => repo.recordSignature(actor, base.caseId, input),
  ]) await assert.rejects(write(), { key: "errors.idDocRequired" });

  // A LINE challenge must not even be created when an old page tries to start verification.
  const { LineIdentity } = compile("src/server/esign/line-identity.ts", { "./lock": lock, "./repo": repository });
  const line = new LineIdentity({ enabled: () => true, callbackOrigin: "https://example.invalid", run });
  line.gate = line.currentConsent = async () => {};
  await assert.rejects(line.start(actor, base), { key: "errors.idDocRequired" });
});

test("WALK-1222 E7: 「同意並開始簽署」 says it is working at once, and a second press sends nothing", async () => {
  let release = () => {};
  const calls: string[] = [], held = new Promise<void>(resolve => { release = resolve; });
  const h = interactive({}, { step: async form => { calls.push(String(form.get("step"))); await held; return { ok: true, leaseId: base.leaseId }; } });
  const find = (label: string) => h.draw().find(n => n.type === "button" && n.props.children === label);
  const first = find("同意並開始簽署")!.props.onClick();
  const busy = find("處理中…");
  assert.ok(busy, "the pressed button changes before the server answers");
  assert.equal(busy.props["aria-busy"], true);
  assert.ok(find("不同意，改為紙本簽約"), "only the pressed button changes");
  await busy.props.onClick(); await find("不同意，改為紙本簽約")!.props.onClick();
  assert.deepEqual(calls, ["consent"]);
  release(); await first;
  assert.ok(find("同意並開始簽署"), "ready again after the answer");
});
test("WALK-1222 E9: 「下載 PDF」 is an outline button above the contract", () => {
  const presentation = elements(tree({ status: "pending_review" }, [])).find(n => n.props.onReview)!.props.presentation;
  const html = renderToStaticMarkup(React.createElement(review.EsignReview, { caseId: "c", versionId: "v", pages: 1, locale: "zh-TW", presentation }));
  assert.match(html, /<a class="btn sec" href="\/api\/esign\/[^"]+"[^>]*>下載 PDF<\/a>/);
  assert.ok(html.indexOf("下載 PDF") < html.indexOf('aria-label="閱讀租約內容"'));
});
test("WALK-1222 E11: on 3.0 no empty legacy 「電子簽約」 card under 我的租約; a legacy signing and the page before 3.0 keep it", async () => {
  for (const v3 of [true, false]) for (const versions of [[], [{ id: "legacy" }]]) {
    const layout = compile("src/app/t/lease/layout.tsx", {
      "@/server/consent-gate": { requireCurrentConsent: async () => {} }, "@/server/session": { getSession: async () => ({ orgId: "org", locale: "zh-TW" }) }, "@/lib/tenant-lease": { selectedLease: async (session: unknown) => ({ session, lease: { lease_id: "lease" } }) },
      "@/server/brand-v3": { brandV3EnabledForOrg: async (org: string) => org === "org" && v3 },
      "@/server/esign/access": { EsignDenied: class extends Error {}, EsignUnavailable: class extends Error {}, esignAvailableFor: async () => true, esignEnabled: () => true },
      "@/server/esign/flow": { esignFlow: { list: async () => ({ versions }) } }, "@/components/esign-section": { EsignSection: () => React.createElement("section", null, "電子簽約") },
    });
    const html = renderToStaticMarkup(await layout.default({ children: React.createElement("main") }));
    assert.equal(html, versions.length || !v3 ? "<main></main><section>電子簽約</section>" : "<main></main>");
  }
});
