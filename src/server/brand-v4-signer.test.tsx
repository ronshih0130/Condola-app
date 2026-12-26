// Brand 4.0 簽署: the steps, sentences and actions are 3.0's; only the drawing differs. Synthetic data only.
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { SignerV3, type SignerActions3 } from "../components/esign-signer-v3";
import { SignerV4 } from "../components/v4/signer";
import { OwnerLeaseV4, SignerNoIdentityV4, SignerPaperFilesV4, SignerVoidedV4, TenantSigningV4 } from "../components/v4/signer-pages";
import { signingDay4, slashDay } from "../i18n/lanes/brand-v4-signer";
import type { SignerView3 } from "../lib/esign-signer-v3";

(globalThis as { React?: typeof React }).React = React;
const router = { refresh() {}, replace() {}, push() {}, back() {}, forward() {}, prefetch() {} } as never;
const html = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>);
const count = (text: string, part: string) => text.split(part).length - 1;
const never = async () => { throw new Error("nothing is sent by drawing"); };
const actions = { email: never, step: never, sign: never } as unknown as SignerActions3;
const base = { caseId: "00000000-0000-4000-8000-000000000001", versionId: "00000000-0000-4000-8000-000000000002", leaseId: "00000000-0000-4000-8000-000000000003",
  company: "測試管理公司", timezone: "Asia/Taipei", place: "測試公寓 4B", maskedEmail: "c***@example.com", versionStatus: "sent", digest: "digest", status: "pending_consent",
  identityMethods: ["email"], signBy: "2027-01-21T16:00:00.000Z", halted: null, expired: false, pages: null, secondsUntilResend: 0, emailAvailable: true, canRequestCode: true,
  challengeExpiresAt: null, retryAt: null, remainingResends: 5, resendsLeftToday: 5, documentCheckPending: false, challenge: null, identityFailed: false,
  identityAvailable: { email: true, line: false }, tenantName: null } as unknown as SignerView3;
const challenge = { issuedAt: "2026-11-24T00:00:00Z", expiresAt: "2026-11-24T00:10:00Z" };
const draw = (patch: Partial<SignerView3> = {}, party: "t" | "o" | "m" = "t") => html(<SignerV4 view={{ ...base, ...patch }} party={party} actions={actions} />);

const steps: [Partial<SignerView3>, number, string, string][] = [
  [{}, 1, "同意並開始簽署", "不同意，改為紙本簽約"], [{ status: "pending_identity", challenge }, 2, "確認", "驗證碼已寄至 c***@example.com，請於 10 分鐘內輸入。"],
  [{ status: "pending_review", pages: 8 }, 3, "已閱讀，下一步", "共 8 頁，請閱讀至最後一頁。"], [{ status: "pending_signature" }, 4, "完成簽署", "送出後無法修改。"]];
for (const party of ["t", "o", "m"] as const) test(`${party}: four steps, each with its number, its sentence and one solid button`, () => {
  for (const [patch, step, button, words] of steps) {
    const page = draw(patch, party);
    assert.ok(page.includes(`步驟 ${step}／4`)); assert.ok(page.includes(words), words);
    assert.equal(count(page, "b4-btn pri wide"), 1); assert.match(page, new RegExp(`b4-btn pri wide"[^>]*>${button}<`));
    assert.equal(count(page, "<h1"), 1); assert.doesNotMatch(page, /class="(?:btn|card|inp)|signer-v3/);
    // Nothing can be passed on before the last page is read, or before there is a signature.
    if (step > 2) assert.match(page, new RegExp(`disabled=""[^>]*>${button}`));
  }
});
test("which lease it is: the owner sees home and tenant, a hidden name stays hidden; the company signs for itself", () => {
  const owner = draw({ tenantName: "測試租客" }, "o");
  assert.match(owner, /<dt>物件<\/dt><dd>測試公寓 4B<\/dd>/); assert.match(owner, /<dt>租客<\/dt><dd>測試租客<\/dd>/); assert.match(owner, /<dt>簽署期限<\/dt><dd>2027\/1\/21<\/dd>/);
  assert.doesNotMatch(draw({}, "o"), /<dt>租客/);
  assert.match(draw({ status: "pending_review", tenantName: "測試租客" }, "o"), /測試公寓 4B，租客測試租客/);
  assert.match(draw({}, "m"), /<h1[^>]*>請代表測試管理公司簽署租約。<\/h1><p class="b4-m">測試公寓 4B<\/p>/); assert.match(draw(), /<h1[^>]*>測試管理公司邀請你簽署租約<\/h1>/);
});
test("the code: wrong, not yet to be sent again, used up, not sent yet and not to be sent at all", () => {
  const wrong = draw({ status: "pending_identity", challenge, identityFailed: true });
  assert.match(wrong, /aria-invalid="true" aria-describedby="([^"]+)".*id="\1"[^>]*role="alert"[^>]*>驗證碼不正確或已逾期/); assert.match(wrong, /class="b4-lk"[^>]*>重寄驗證碼/);
  assert.match(draw({ status: "pending_identity", challenge, secondsUntilResend: 48 }), /<p class="b4-m">48 秒後可重新寄送/);
  const capped = draw({ status: "pending_identity", challenge, resendsLeftToday: 0 }); assert.match(capped, /今天已重寄 5 次/); assert.doesNotMatch(capped, />重寄驗證碼/);
  const first = draw({ status: "pending_identity" }); assert.match(first, /驗證碼將寄至/); assert.match(first, /b4-btn pri wide"[^>]*>寄送驗證碼/); assert.doesNotMatch(first, /<input/);
  const paused = draw({ status: "pending_identity", identityAvailable: { email: false, line: false } }); assert.match(paused, /b4-note warn">目前無法寄送驗證碼/); assert.match(paused, /href="\/t">回首頁/); assert.doesNotMatch(paused, /<button|<input/);
  assert.match(draw({ status: "pending_identity", identityMethods: ["line"] as never }), /b4-note warn">目前尚無法以 LINE 確認你的身分/);
});
test("ID photos and a check of a foreign document: what is missing, and the way there or home", () => {
  assert.match(draw({ needsIdPhotos: true } as never), /簽署前，請先拍攝身分證件。.*href="\/t\/id">開始拍攝.*不同意，改為紙本簽約/);
  const check = draw({ status: "pending_review", documentCheckPending: true }); assert.match(check, /步驟 2／4/); assert.match(check, /需要先核對你的護照或居留證/); assert.match(check, /回首頁/); assert.doesNotMatch(check, /b4-btn pri/);
});
test("whatever 3.0 doesn't show, 4.0 doesn't either", () => {
  for (const patch of [{ halted: "objection" }, { halted: "identity_failed" }, { expired: true }, { status: "completed" }, { versionStatus: "voided" }, { versionStatus: "completed" }] as Partial<SignerView3>[]) {
    assert.equal(draw(patch), ""); assert.equal(html(<SignerV3 view={{ ...base, ...patch }} party="t" actions={actions} />), "");
  }
});
test("voided, and nothing to check who they are: a page with a way home; above a lease only the notice", () => {
  const page = html(<SignerVoidedV4 view={base} home="/o" />); assert.match(page, /<h1[^>]*>此份簽署已由測試管理公司作廢，你無需再簽署。/); assert.match(page, /你會另外收到通知/); assert.match(page, /href="\/o"[^>]*>回首頁/);
  const notice = html(<SignerVoidedV4 view={base} />); assert.doesNotMatch(notice, /<h1|回首頁/); assert.match(notice, /b4-note" role="status"/);
  assert.doesNotMatch(html(<SignerVoidedV4 view={{ ...base, cancelled: true }} home="/t" />), /你會另外收到通知/);
  assert.match(html(<SignerNoIdentityV4 view={{ ...base, identityAvailable: { email: false, line: false } }} />), /目前無法寄送驗證碼.*href="\/m"/);
});

const lease = { leaseId: base.leaseId, completed: false, caseId: base.caseId, versionId: base.versionId, v3: true, waiting: false, tenantName: "測試租客", startDate: "2027-01-11", endDate: "2028-01-10", signedDate: null, signedOn: null, place: "測試公寓 4B", pages: null };
test("the owner's lease: waiting for others, all signed with the file, and signed on paper", () => {
  const waits = html(<OwnerLeaseV4 lease={{ ...lease, waiting: true }} />); assert.match(waits, /<h1[^>]*>你已完成簽署。.*等待簽署.*測試租客.*2027\/1\/11～2028\/1\/10.*href="\/o"/); assert.doesNotMatch(waits, /下載/);
  const all = html(<OwnerLeaseV4 lease={{ ...lease, completed: true, signedDate: "12/23", signedOn: "2026-12-23", pages: 8 }} />);
  assert.match(all, /<h1[^>]*>租約已完成簽署。<\/h1><p class="b4-m">測試公寓 4B<\/p>/); assert.match(waits, /<\/h1><p class="b4-m">測試公寓 4B<\/p>/); assert.match(all, /線上簽署，2026\/12\/23 完成/); assert.match(all, /PDF，8 頁/);
  assert.ok(all.includes(`href="/api/esign/${base.caseId}/${base.versionId}?final=1&amp;lease=${base.leaseId}"`));
  assert.doesNotMatch(html(<OwnerLeaseV4 lease={{ ...lease, tenantName: null }} />), /<dt>租客/);
  const view = { contract: { signedOn: "2026-03-08", files: [{ id: "f1", name: "測試租約.pdf" }] }, legacy: [] } as never;
  const paper = html(<OwnerLeaseV4 lease={lease} paper={<SignerPaperFilesV4 view={view} leaseId={base.leaseId} />} />);
  assert.match(paper, /<h1[^>]*>租約與合約.*目前租約.*檔案.*測試租約\.pdf/); assert.ok(paper.includes(`/api/paper-contract/${base.leaseId}/f1`)); assert.match(paper, /已簽約（紙本），簽約日 2026\/3\/8/);
});
test("the tenant's home: signing leads with the solid button while there is no bill; beside a bill it is a link", () => {
  const lead = html(<TenantSigningV4 view={base} lead locale="zh-TW" />); assert.match(lead, /<h1[^>]*>測試管理公司邀請你簽署租約/); assert.match(lead, /2027\/1\/21/); assert.match(lead, /b4-btn pri wide" href="\/t\/lease">前往簽署/);
  const beside = html(<TenantSigningV4 view={base} lead={false} locale="zh-TW" />); assert.match(beside, /<h2[^>]*>待簽署的租約/); assert.doesNotMatch(beside, /b4-btn/);
  const waits = html(<TenantSigningV4 view={{ ...base, status: "completed", waitingFor: "company" } as never} lead locale="zh-TW" />);
  assert.match(waits, /<h1[^>]*>你已完成簽署，正在等待公司簽署。.*第一張帳單會顯示在這裡/); assert.doesNotMatch(waits, /前往簽署/);
  // TEN-62-AC2a: 「簽署前」 only for a tenant who still has to sign.
  const photos = (status: string) => html(<TenantSigningV4 view={{ ...base, status, needsIdPhotos: true } as never} lead locale="zh-TW" />);
  assert.match(photos("pending_consent"), /邀請你簽署租約.*<p>簽署前，請先拍攝身分證件。<\/p>.*href="\/t\/id">開始拍攝/);
  assert.match(photos("completed"), /你已完成簽署。.*<p>請拍攝身分證件。<\/p>.*href="\/t\/id">開始拍攝/);
  assert.doesNotMatch(photos("completed"), /簽署期限|2027\/1\/21/, "signed: no deadline any more"); assert.match(photos("open"), /簽署期限/);
});
test("the pages are counted for the reading step only: without a count nothing can be read, or passed as read", () => {
  for (const party of ["t", "o", "m"] as const) {
    assert.match(draw({ status: "pending_review", pages: 8 }, party), /已閱讀，下一步/);
    const page = draw({ status: "pending_review", pages: null }, party); assert.match(page, /步驟 3／4/); assert.doesNotMatch(page, /已閱讀，下一步|共 .*頁|null/);
  }
});
test("the deadline is the day itself, not the moment after it", () => {
  assert.equal(signingDay4("2027-01-21T16:00:00.000Z", "Asia/Taipei"), "2027/1/21"); assert.equal(signingDay4(null, "Asia/Taipei"), ""); assert.equal(slashDay("2026-12-03"), "2026/12/3"); assert.equal(slashDay("12/23"), "12/23");
});
