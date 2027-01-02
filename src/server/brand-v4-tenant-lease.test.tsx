// Brand 4.0 我的租約 and the list of leases: terms, files and ways on are 3.0's; only the drawing differs. Synthetic data only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { prerenderToNodeStream } from "react-dom/static";
import ts from "typescript";
import * as i18n from "../i18n";
import * as signedPdfWords from "../i18n/tenant-signed-pdf";
import * as signerPages from "../components/v4/signer-pages";
import * as v4 from "../components/v4/tenant-lease";
import * as sample from "./sandbox-data";
import { LeasePickerV4, LeaseWayRows, TenantLeaseErrorV4, TenantLeaseV4, TenantNoLeaseV4, TenantPaperV4 } from "../components/v4/tenant-lease";
import type { SignerView3 } from "../lib/esign-signer-v3";

(globalThis as { React?: typeof React }).React = React;
const html = (node: React.ReactNode) => renderToStaticMarkup(<>{node}</>);
const count = (text: string, part: string) => text.split(part).length - 1;
const L = "zh-TW" as const, id = "00000000-0000-4000-8000-000000000003";
const terms = { place: "測試公寓 4B", start: "2026-08-29", end: "2027-08-28", rentMinor: 950000, depositMinor: 1900000, currency: "TWD", dueDay: 5 };
const basis = null;
const page = (more: Partial<React.ComponentProps<typeof TenantLeaseV4>> = {}) => html(<TenantLeaseV4 terms={terms} place="測試公寓 4B" locale={L} calendar="gregorian" status="active" today="2027-08-28" firm="測試管理公司" photos={false}
  online={null} paper={null} signedPdfs={[]} firstPeriod={basis} ways={files => <LeaseWayRows locale={L} handover="/t/handover" settlement={null}>{files}</LeaseWayRows>} {...more} />);

test("the page says until when, then the same terms as today", () => {
  const text = page();
  assert.match(text, /<h1[^>]*>你的租約到 2027\/8\/28。<\/h1>/); assert.match(text, /2026\/8\/29～2027\/8\/28/); assert.match(text, /NT\$9,500／月/); assert.match(text, /每月 5 日/); assert.match(text, /NT\$19,000/);
  assert.match(text, /測試管理公司 使用 .+ 管理此物件/); assert.doesNotMatch(text, /b4-btn pri/);
  assert.doesNotMatch(page({ terms: { ...terms, dueDay: null } }), /繳租日/); assert.doesNotMatch(text, /搬離日/);
  // An older lease may have no last day: the page still opens.
  const open = page({ terms: { ...terms, end: null as never } }); assert.match(open, /<h1[^>]*>我的租約<\/h1>/); assert.match(open, /2026\/8\/29～無固定結束日期/);
  // Once the company recorded the day of moving out, the contract's last day no longer leads.
  const leaving = page({ movedOutOn: "2026-12-31" }); assert.match(leaving, /<h1[^>]*>我的租約<\/h1>/); assert.match(leaving, /2026\/8\/29～2027\/8\/28<\/dd><\/div><div data-testid="tenant-lease-moved-out"><dt>搬離日<\/dt><dd>2026\/12\/31</);
  for (const [status, today] of [["pending_signature", "2027-08-28"], ["draft", "2027-08-28"], ["ended", "2027-08-28"], ["terminated", "2027-08-28"], ["active", "2027-08-29"]]) {
    const other = page({ status, today }); assert.match(other, /<h1[^>]*>我的租約<\/h1>/, `${status} on ${today}`); assert.doesNotMatch(other, /你的租約到/); assert.match(other, /2026\/8\/29～2027\/8\/28/);
  }
});
test("files: the signed copy is a row and only for a finished signing; paper files each have their download", () => {
  const online = { caseId: "c", versionId: "v", versionStatus: "completed" } as unknown as SignerView3;
  assert.match(page({ online }), /href="\/api\/esign\/c\/v\?final=1" download=""><b>下載已簽署的租約/); assert.doesNotMatch(page({ online: { ...online, versionStatus: "sent" } as SignerView3 }), /下載已簽署的租約/);
  const paper = html(<TenantPaperV4 leaseId={id} view={{ contract: { signedOn: "2026-08-20", files: [{ id: "f1", name: "租約 4B.pdf" }, { id: "f2", name: "附件.pdf" }] }, legacy: [] } as never} />);
  assert.match(paper, /已簽約（紙本）/); assert.match(paper, /簽約日 2026\/8\/20/); assert.ok(paper.includes(`/api/paper-contract/${id}/f1`)); assert.equal(count(paper, ">下載</a>"), 2);
  assert.equal(html(<TenantPaperV4 leaseId={id} view={null} />), "");
  const copies = page({ signedPdfs: [{ id: "s1", current: true, created_at: "2026-01-01T00:00:00Z" }] }); assert.match(copies, /目前版本/); assert.equal(count(copies, "/t/lease/signed/s1"), 2);
});
test("signed, with ID photos still to come: it says so and shows the way", () => {
  assert.match(page({ photos: true }), /b4-note warn.*你已完成簽署。<\/p><p>請拍攝身分證件。<\/p>.*href="\/t\/id">開始拍攝/); assert.doesNotMatch(page(), /\/t\/id/);
});
test("ways on: only those that exist, and no empty list", () => {
  assert.equal(html(<LeaseWayRows locale={L} handover={null} settlement={null} />), "");
  const both = html(<LeaseWayRows locale={L} handover="/t/handover" settlement="/t/settlement" />); assert.match(both, /點交紀錄/); assert.match(both, /退租結算/); assert.equal(count(both, "<li"), 2);
});
test("the page itself, with 4.0 on: the title by the lease's status, a voided signing above it, and never the file this app would make", async () => {
  const js = ts.transpileModule(readFileSync("src/components/v3/tenant/lease-route.tsx", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText, here = createRequire(import.meta.url), none = async () => null;
  const draw = async (o: { status?: string; end?: string; voided?: object; signed?: object; photos?: boolean }) => {
    const never = () => assert.fail("3.0's page is drawn"), waiting = o.photos ? { status: "completed", needsIdPhotos: true } : null, exports: Record<string, unknown> = {};
    const mocks: Record<string, unknown> = { "../../../server/brand-v4": { pageBrandV4: async () => true }, "../../../server/esign/signer-ui": { signerLeaseUI3: async () => waiting, signerVoidedUI3: async () => o.voided ?? null, signerCompletedUI3: async () => o.signed ?? null },
      "../../esign-signer-v3-route": { SignerPaper3: none, signerPaperOpen3: none, SignerRoute3: never, TenantSignedFile3: never, SignerVoidedNotice3: never }, "../../esign-signer-v3": { SignerPage3: ({ children }: { children: React.ReactNode }) => children },
      "../../../server/b090-tenant-lease-repair": { tenantLeaseView: async () => ({ state: "ready", terms: { ...terms, end: o.end ?? "2099-08-28" }, signedPdfs: [], money: { lease: { status: o.status ?? "active", start_date: terms.start, place: "測試公寓 4B", firm: "測試管理公司", first_period_basis: null } } }) },
      "../../v4/tenant-lease": { ...v4, TenantLeaseV4Page: (props: React.ComponentProps<typeof TenantLeaseV4>) => <TenantLeaseV4 {...props} />, LeaseWaysV4: ({ children }: { children?: React.ReactNode }) => <LeaseWayRows locale={L} handover={null} settlement={null}>{children}</LeaseWayRows> }, "../../v4/signer-pages": signerPages,
      "../../../i18n": i18n, "../../../i18n/tenant-signed-pdf": signedPdfWords, "../../../server/sandbox-data": sample, "../../../i18n/lanes/brand-v3-b089": { B089_COPY: {} },
      "./lease": { TenantLeaseV3: never, TenantLeaseError: never, TenantLeaseLoading: () => null }, "./intent-entry": { tenantIntentEntry: () => assert.fail("no renewal question here") } };
    new Function("require", "exports", js)((name: string) => name in mocks ? mocks[name] : /^react(\/|$)/.test(name) ? here(name) : new Proxy({}, { get: (_, key) => key === "__esModule" ? undefined : never }), exports);
    const Route = exports.TenantLeaseV3Route as React.FC<Record<string, unknown>>, { prelude } = await prerenderToNodeStream(<Route session={{ orgId: id, locale: L, calendar: "gregorian", kind: "tenant" }} leaseId={id} />);
    let out = ""; for await (const chunk of prelude) out += chunk; return out;
  };
  // Spec-Change: MGT-203-AC6: a tenant is offered only signed copies. The download button draws nothing on the server, so the place itself is checked:
  // without a signed copy the company's line follows the terms directly.
  const NO_FILE = /<\/dl><p class="b4-m">測試管理公司 使用/, runs = await draw({}); assert.match(runs, /<h1[^>]*>你的租約到 2099\/8\/28。/); assert.match(runs, NO_FILE);
  for (const o of [{ status: "pending_signature" }, { end: "2020-08-28" }, { status: "ended" }]) { const page = await draw(o); assert.match(page, /<h1[^>]*>我的租約<\/h1>/, JSON.stringify(o)); assert.doesNotMatch(page, /你的租約到/); assert.match(page, NO_FILE, JSON.stringify(o)); }
  const gone = await draw({ status: "pending_signature", voided: { company: "測試管理公司", cancelled: false } }); assert.ok(gone.indexOf("signer-voided-v4") > 0 && gone.indexOf("signer-voided-v4") < gone.indexOf("tenant-lease-v4")); assert.doesNotMatch(gone, /你的租約到/); assert.match(gone, NO_FILE);
  const signed = await draw({ signed: { caseId: "c", versionId: "v", versionStatus: "completed" } }); assert.match(signed, /api\/esign\/c\/v\?final=1/); assert.match(signed, /<\/ul><p class="b4-m">測試管理公司 使用/, "only the signed copy");
  assert.match(await draw({ status: "pending_signature", photos: true }), /你已完成簽署。<\/p><p>請拍攝身分證件。<\/p>/);
});
test("no lease, a failed read: each says which it is", () => {
  assert.match(html(<TenantNoLeaseV4 locale={L} />), /<h1[^>]*>目前沒有進行中的租約。/);
  const failed = html(<TenantLeaseErrorV4 locale={L} />); assert.match(failed, /role="alert".*目前無法載入，請再試一次。/); assert.match(failed, /href="\/t\/lease"[^>]*>再試一次/); assert.doesNotMatch(failed, /沒有進行中/);
});
test("two leases: the room comes first, then the company, and what waits to be signed says so", () => {
  const list = html(<LeasePickerV4 locale={L} pick={async () => {}} toSign={["b"]} leases={[{ lease_id: "a", firm_name: "測試管理公司", place: "測試公寓 4B" }, { lease_id: "b", firm_name: "測試管理公司", place: "測試公寓 5A" }]} />);
  assert.equal(count(list, 'name="leaseId"'), 2); assert.equal(count(list, "待簽署"), 1); assert.ok(list.indexOf("待簽署") > list.indexOf("5A"));
  assert.ok(list.indexOf("測試公寓 4B") < list.indexOf("測試管理公司"));
  // A page that needed a lease first: the choice leads back to it.
  const back = html(<LeasePickerV4 locale={L} pick={async () => {}} to="/t/pay?report=1" toSign={[]} leases={[{ lease_id: "a", firm_name: "測試管理公司", place: "測試公寓 4B" }]} />);
  assert.match(back, /<form action="\/t\/lease\/open"><input type="hidden" name="lease" value="a"\/><input type="hidden" name="to" value="\/t\/pay\?report=1"\/>/); assert.equal(count(back, "leaseId"), 0);
});
test("the renewal question keeps the 3.0 page; without the switch everything after it is today's", () => {
  const route = readFileSync("src/components/v3/tenant/lease-route.tsx", "utf8");
  assert.match(route, /if \(v4 && \(!intent \|\| intent\.noLease\)\) return/); assert.ok(route.indexOf("<TenantLeaseV4") < route.indexOf("const lease = <TenantLeaseV3"));
  assert.match(readFileSync("src/app/t/page.tsx", "utf8"), /if \(v3 && await pageBrandV4\(session\.orgId\)\) return withAccount\(<LeasePickerV4/);
});
