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
    for (const text of ["待簽署的租約", "信義路 2 樓・簽署期限", "前往簽署"]) assert.ok(html.includes(text));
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
  test(`TEN-60-AC3 ${party}: personal done vs all done; completed signing never expires retroactively`, () => {
    const html = render({ status: "completed" }, party);
    assert.ok(html.includes("你已完成簽署。"));
    assert.ok(html.includes("所有簽署人完成後，即可在「我的租約」下載已簽署的租約。"));
    assert.match(html, new RegExp(`href="/${party}"`));
    const all = render({ status: "completed", versionStatus: "completed", expired: true }, party);
    assert.ok(all.includes("租約已完成簽署。")); assert.ok(all.includes("下載已簽署的租約"));
    assert.match(all, /\?final=1/); assert.doesNotMatch(all, /簽署已過期/);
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
  assert.match(render({ status: "pending_identity", challenge, identityFailed: true }), /Email 碼錯誤或已逾期，請重試或聯繫公司。/);
  assert.doesNotMatch(render({ status: "pending_identity", challenge: null }), /驗證碼已寄至/);
});

test("TEN-60-AC6: LINE-only omits unavailable method; no invented success", () => {
  const html = render({ status: "pending_identity", identityMethods: ["line"] });
  assert.match(html, /data-state="method-unavailable"/); assert.match(html, /回首頁/);
  assert.doesNotMatch(html, /<button|驗證碼|以 LINE 驗證/);
});

test("TEN-60-AC7: identity must finish before document wait, then checked state opens step 3", () => {
  assert.equal(signerState3({ ...base, status: "pending_identity", documentCheckPending: true }), "identity");
  const html = render({ status: "pending_review", documentCheckPending: true });
  assert.ok(html.includes("安居物業需要先核對你的護照或居留證。核對完成後，會在 App 內通知你繼續簽署。"));
  assert.ok(html.includes("步驟 2／4")); assert.doesNotMatch(html, /<iframe|btn pri/);
  assert.equal(signerState3({ ...base, status: "pending_review", documentCheckPending: false }), "review");
});

test("TEN-60-AC2 objection / identity halt / expiry / void never show active steps or completed claims", () => {
  for (const halted of ["objection", "identity_failed"] as const) {
    const html = render({ halted });
    assert.ok(html.includes("此份簽署已暫停，須先作廢，才能改用紙本或重新送出。"));
    assert.doesNotMatch(html, /<button|完成簽署|\?final=1/);
  }
  const expired = render({ expired: true, status: "completed" });
  assert.match(expired, /簽署已過期（期限 /); assert.doesNotMatch(expired, /你已完成簽署|<button/);
  const voided = render({ versionStatus: "voided", expired: true });
  assert.match(voided, /data-state="voided"/); assert.doesNotMatch(voided, /<button|完成簽署|\?final=1/);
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
  await elements(tree({ identityMethods: [] }, writes)).find(n => n.props.children === "同意並開始簽署")!.props.onClick();
  assert.deepEqual(writes, ["consent"], "pending joiner cannot assume a method before lazy bind");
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
  const pdf = renderToStaticMarkup(React.createElement(route.OwnerSignedFile3, { lease: { leaseId: base.leaseId, caseId: base.caseId, versionId: base.versionId } }));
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
