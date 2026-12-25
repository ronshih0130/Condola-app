// Brand 4.0 我的租約 and the list of leases: terms, files and ways on are 3.0's; only the drawing differs. Synthetic data only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LeasePickerV4, LeaseWayRows, TenantLeaseErrorV4, TenantLeaseV4, TenantNoLeaseV4, TenantPaperV4 } from "../components/v4/tenant-lease";
import type { SignerView3 } from "../lib/esign-signer-v3";

(globalThis as { React?: typeof React }).React = React;
const html = (node: React.ReactNode) => renderToStaticMarkup(<>{node}</>);
const count = (text: string, part: string) => text.split(part).length - 1;
const L = "zh-TW" as const, id = "00000000-0000-4000-8000-000000000003";
const terms = { place: "測試公寓 4B", start: "2026-08-29", end: "2027-08-28", rentMinor: 950000, depositMinor: 1900000, currency: "TWD", dueDay: 5 };
const basis = null;
const page = (more: Partial<React.ComponentProps<typeof TenantLeaseV4>> = {}) => html(<TenantLeaseV4 terms={terms} place="測試公寓 4B" locale={L} calendar="gregorian" closed={false} firm="測試管理公司" photos={false}
  online={null} paper={null} draft={null} signedPdfs={[]} firstPeriod={basis} ways={files => <LeaseWayRows locale={L} handover="/t/handover" settlement={null}>{files}</LeaseWayRows>} {...more} />);

test("the page says until when, then the same terms as today", () => {
  const text = page();
  assert.match(text, /<h1[^>]*>你的租約到 2027\/8\/28。<\/h1>/); assert.match(text, /2026\/8\/29～2027\/8\/28/); assert.match(text, /NT\$9,500／月/); assert.match(text, /每月 5 日/); assert.match(text, /NT\$19,000/);
  assert.match(text, /測試管理公司 使用 .+ 管理此物件/); assert.doesNotMatch(text, /b4-btn pri/);
  assert.doesNotMatch(page({ terms: { ...terms, dueDay: null } }), /繳租日/);
  const ended = page({ closed: true }); assert.match(ended, /<h1[^>]*>我的租約<\/h1>/); assert.doesNotMatch(ended, /你的租約到/);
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
  assert.match(page({ photos: true }), /b4-note warn.*簽署前，請先拍攝身分證件。.*href="\/t\/id">開始拍攝/); assert.doesNotMatch(page(), /\/t\/id/);
});
test("ways on: only those that exist, and no empty list", () => {
  assert.equal(html(<LeaseWayRows locale={L} handover={null} settlement={null} />), "");
  const both = html(<LeaseWayRows locale={L} handover="/t/handover" settlement="/t/settlement" />); assert.match(both, /點交紀錄/); assert.match(both, /退租結算/); assert.equal(count(both, "<li"), 2);
});
test("no lease, a failed read: each says which it is", () => {
  assert.match(html(<TenantNoLeaseV4 locale={L} />), /<h1[^>]*>目前沒有進行中的租約。/);
  const failed = html(<TenantLeaseErrorV4 locale={L} />); assert.match(failed, /role="alert".*目前無法載入，請再試一次。/); assert.match(failed, /href="\/t\/lease"[^>]*>再試一次/); assert.doesNotMatch(failed, /沒有進行中/);
});
test("two leases: the room comes first, then the company, and what waits to be signed says so", () => {
  const list = html(<LeasePickerV4 locale={L} pick={async () => {}} toSign={["b"]} leases={[{ lease_id: "a", firm_name: "測試管理公司", place: "測試公寓 4B" }, { lease_id: "b", firm_name: "測試管理公司", place: "測試公寓 5A" }]} />);
  assert.equal(count(list, 'name="leaseId"'), 2); assert.equal(count(list, "待簽署"), 1); assert.ok(list.indexOf("待簽署") > list.indexOf("5A"));
  assert.ok(list.indexOf("測試公寓 4B") < list.indexOf("測試管理公司"));
});
test("the renewal question keeps the 3.0 page; without the switch everything after it is today's", () => {
  const route = readFileSync("src/components/v3/tenant/lease-route.tsx", "utf8");
  assert.match(route, /if \(v4 && \(!intent \|\| intent\.noLease\)\) return/); assert.ok(route.indexOf("<TenantLeaseV4") < route.indexOf("const lease = <TenantLeaseV3"));
  assert.match(readFileSync("src/app/t/page.tsx", "utf8"), /if \(v3 && await pageBrandV4\(session\.orgId\)\) return withAccount\(<LeasePickerV4/);
});
