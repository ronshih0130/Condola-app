// Spec-Change: docs/b001-s3-signer-review-fixes.md (Ron review corrections B1, S1–S11).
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
import { signerLeaseUI3, signerTasksUI3, type SignerReadDeps } from "./signer-ui";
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
const actions: SignerActions3 = { step: async () => ({ ok: true, leaseId: base.leaseId }), sign: async () => ({ ok: true, leaseId: base.leaseId }) };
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
  test(`TEN-60-AC3 ${party}: personal and global completion never render a signer frame`, () => {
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
  assert.match(render({ status: "pending_identity", challenge, identityFailed: true }), /沒有存成功，請再試一次。/);
  assert.doesNotMatch(render({ status: "pending_identity", challenge: null }), /驗證碼已寄至/);
});

test("TEN-60-AC6: LINE-only omits unavailable method; no invented success", () => {
  const html = render({ status: "pending_identity", identityMethods: ["line"] });
  assert.equal(html, "");
  assert.doesNotMatch(html, /<button|驗證碼|以 LINE 驗證/);
});

test("TEN-60-AC7: identity must finish before document wait, then checked state opens step 3", () => {
  assert.equal(signerState3({ ...base, status: "pending_identity", documentCheckPending: true }), "identity");
  const html = render({ status: "pending_review", documentCheckPending: true });
  assert.ok(html.includes("安居物業需要先核對你的護照或居留證。核對完成後，會在 App 內通知你繼續簽署。"));
  assert.ok(html.includes("步驟 2／4")); assert.doesNotMatch(html, /<iframe|btn pri/);
  assert.equal(signerState3({ ...base, status: "pending_review", documentCheckPending: false }), "review");
});

test("TEN-60-AC2 B1: objection / identity halt / expiry / void fall through without staff text", () => {
  for (const patch of [{ halted: "objection" }, { halted: "identity_failed" }, { expired: true }, { versionStatus: "voided" }] as Partial<SignerView3>[]) {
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
    useTransition: () => [false, (fn: () => void) => fn()] };
  const c = component(hooks);
  return c.SignerV3({ view: { ...base, ...patch }, party: "t", actions: {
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

test("TEN-60 S11/S4: no transport or first code means no frame/card; later verified steps remain usable", () => {
  for (const status of ["pending_consent", "pending_identity"] as const) {
    const view = { ...base, status, identityAvailable: { email: false, line: false } };
    assert.equal(render(view), "");
    assert.equal(renderToStaticMarkup(React.createElement(ui.SigningTaskV3, { view, party: "t" })), "");
  }
  assert.equal(render({ status: "pending_identity", challenge: null }), "", "never mislabel first send as resend");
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

test("OWN-37-AC3 B1: owner who signed opens lease files, terminal versions never open signer", async () => {
  for (const patch of [{ status: "completed" }, { versionStatus: "completed" }, { halted: "objection" }, { expired: true }, { versionStatus: "voided" }] as Partial<SignerView3>[]) {
    const d = deps([]); d.flow.signerView = async () => ({ ...base, ...patch });
    const files = { leaseId: base.leaseId, v3: true, completed: patch.versionStatus === "completed" };
    const fileMarker = () => null, signMarker = () => null;
    const page = compile("src/app/o/leases/[id]/esign/page.tsx", {
      "@/server/esign/signer-ui": { signerLeaseUI3: (s: Session, id: string) => signerLeaseUI3(s, id, d), ownerLeaseFilesUI3: async () => files },
      "@/components/esign-signer-v3-route": { SignerRoute3: signMarker, SignerPaper3: async () => null, OwnerSignedFile3: fileMarker },
      "@/server/consent-gate": { requireCurrentConsent: async () => {} },
      "@/server/session": { getSession: async () => ({ ...session, kind: "owner" }) },
      "@/server/esign/access": { esignEnabled: () => true, esignAvailableFor: async () => true },
      "@/server/esign/flow": { esignFlow: { list: async () => { throw new Error("legacy not expected for v3 files"); } } },
      "@/components/esign-section": {},
    });
    const result = await page.default({ params: Promise.resolve({ id: base.leaseId }) });
    assert.equal(result.type, fileMarker); assert.deepEqual(result.props.lease, files);
  }
});

test("TEN-60-AC3 B1: RT-LEASE persists and contains final download only for completed version", async () => {
  const signingRoute = compile("src/components/esign-signer-v3-route.tsx", {
    "../server/esign/actions-v3": {}, "../server/esign/signer-ui": {}, "./esign-signer-v3": ui,
  });
  for (const patch of [{ status: "completed" }, { status: "completed", versionStatus: "completed" }, { halted: "objection" }, { expired: true }, { versionStatus: "voided" }] as Partial<SignerView3>[]) {
    const view = { ...base, ...patch }, d = deps([]); d.flow.signerView = async () => view;
    const leaseMarker = () => null;
    const route = compile("src/components/v3/tenant/lease-route.tsx", {
      "../../../server/esign/signer-ui": { signerLeaseUI3: (s: Session, id: string) => signerLeaseUI3(s, id, d),
        signerCompletedUI3: async () => view.versionStatus === "completed" ? view : null },
      "../../esign-signer-v3-route": { ...signingRoute, SignerPaper3: async () => null },
      "../../../server/b090-tenant-lease-repair": { tenantLeaseView: async () => ({ state: "ready", terms: {}, signedPdfs: [], money: { lease: { place: "信義路", firm: "公司" } } }) },
      "./lease": { TenantLeaseV3: leaseMarker },
      "./handover-entry": { TenantHandoverLeaseEntry: () => null },
      "../../first-period-summary": { FirstPeriodSummary: () => null },
      "../../pdf-download-button": { PdfDownloadButton: () => <p>existing lease PDF</p> },
    });
    const shell = route.TenantLeaseV3Route({ session: { ...session, locale: "zh-TW" }, leaseId: base.leaseId });
    const result = await shell.props.children.type(shell.props.children.props);
    assert.equal(result.type, leaseMarker, JSON.stringify(patch));
    const after = renderToStaticMarkup(result.props.after);
    assert.match(after, /existing lease PDF/);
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
    const values = [["blob:synthetic"], failed, new Set([0]), true, 0];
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

test("TEN-60 / OWN-37 S7: signing card is immediately after each home heading", () => {
  const tenant = compile("src/components/v3/tenant/home.tsx", {});
  const owner = compile("src/components/v3/owner/home.tsx", {
    "next/navigation": { useRouter: () => ({}) }, "../../../app/o/approvals/decision-request": {},
  });
  const signing = <section data-testid="synthetic-signing-card">待簽署的租約</section>;
  for (const html of [
    renderToStaticMarkup(React.createElement(tenant.TenantHomeV3, { view: { headline: { kind: "paid", month: "2026-11" }, repairs: [], currency: "TWD", waiting: false }, name: "Tenant", company: "公司", locale: "zh-TW", signing })),
    renderToStaticMarkup(React.createElement(owner.OwnerHomeV3, { name: "Owner", locale: "zh-TW", state: { status: "ready", rows: [] }, signing })),
  ]) assert.match(html, /<\/h1><section data-testid="synthetic-signing-card">/);
});

test("TEN-60 S10: each actionable step heading is focusable and step change focuses it", () => {
  for (const patch of [{}, { status: "pending_identity", challenge: { issuedAt: "2026-11-24T00:00:00Z", expiresAt: "2026-11-24T00:10:00Z" } }, { status: "pending_review", documentCheckPending: true }, { status: "pending_review" }, { status: "pending_signature" }] as Partial<SignerView3>[]) {
    const effects: { run: () => void; deps: unknown[] }[] = [];
    const comp = component({ useEffect: (run: () => void, deps: unknown[]) => effects.push({ run, deps }),
      useState: (v: unknown) => [v, () => {}], useRef: (v: unknown) => ({ current: v }), useTransition: () => [false, () => {}] });
    const nodes = elements(comp.SignerV3({ view: { ...base, ...patch }, party: "t", actions }));
    const h1 = nodes.find(n => n.type === "h1")!;
    assert.ok(h1.props.children); assert.equal(h1.props.tabIndex, -1);
    let focused = false; h1.props.ref.current = { focus: () => { focused = true; } };
    effects.find(e => e.deps[0] === signerState3({ ...base, ...patch }))!.run();
    assert.equal(focused, true);
  }
});

test("TEN-60-AC5: a successful resend immediately clears the previous identity failure", async () => {
  const values: unknown[] = []; let index = 0;
  const comp = component({ useEffect() {}, useState: (initial: unknown) => {
    const slot = index++;
    if (!(slot in values)) values[slot] = initial;
    return [values[slot], (value: unknown) => { values[slot] = value; }];
  }, useRef: (v: unknown) => ({ current: v }), useTransition: () => [false, () => {}] });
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
