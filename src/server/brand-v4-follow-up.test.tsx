import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { LocaleProvider } from "@/components/locale";
import { OwnerForm } from "@/components/owner-form";
import { PartnerConsentScreen } from "@/components/partner-consent-form";
import { WizardSigningFields } from "@/components/v3/m/leases/esign-views";
import { ImportV4 } from "@/components/v4/import";
import { MoreV4 } from "@/components/v4/more";
import { TeamFullV4 } from "@/components/v4/team";
import { TenantsListV4 } from "@/components/v4/tenants-list";
import { VendorPhoneTimeV4 } from "@/components/v4/vendor-time";
import { makeT } from "@/i18n";
import { brandV4LeaseNewCopy } from "@/i18n/lanes/brand-v4-lease-new";
import { brandV4TeamCopy } from "@/i18n/lanes/brand-v4-team";
import { normalizeContactPhone } from "@/lib/owner-contact";
import { areaForPath, areasFor, type NavV3Extra } from "@/server/nav-v3";
import { can } from "@/server/perms";
import type { Session } from "@/server/types";

/* Design's follow-up list of 2026-12-24 for the first 4.0 pages. */
(globalThis as { React?: typeof React }).React = React;
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
const html = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={router}><LocaleProvider locale="zh-TW">{node}</LocaleProvider></AppRouterContext.Provider>).replaceAll("<!-- -->", "");

test("選單：沒開對帳的公司，側邊選單和更多都沒有銀行對帳，其他入口不變；3.0 照舊", () => {
  const staff = { kind: "staff", role: "admin", orgId: "org", liveOrgId: "org", locale: "zh-TW", environment: "live" } as unknown as Session;
  const links = (extra: NavV3Extra) => areasFor(staff, extra).flatMap(area => area.links.map(link => link.href)), before = links({});
  assert.ok(before.includes("/m/bank")); assert.ok(!before.some(href => /^\/m\/upgrade/.test(href)));
  assert.deepEqual(links({ bankOff: false }), before); assert.deepEqual(links({ bankOff: true }), before.filter(href => href !== "/m/bank"));
  assert.equal(areaForPath("/m/bank")?.id, "money"); // the address still works, inside 收款
  for (const bankOff of [true, false]) assert.equal(html(<MoreV4 areas={areasFor(staff, { bankOff })} locale="zh-TW" />).includes('href="/m/bank"'), !bankOff);
  assert.match(readFileSync("src/app/m/layout.tsx", "utf8"), /, bankOff: await bankMenuOffV4\(session\) \};/);
  assert.match(readFileSync("src/app/m/more/page.tsx", "utf8"), /, \.\.\.\(await bankMenuOffV4\(session\) \? \{ bankOff: true \} : \{\}\) \};/);
});

test("選單：對帳開關用側邊選單已經讀過的那一次；3.0 的公司和不能對帳的角色什麼都不問", async () => {
  const source = ts.transpileModule(readFileSync("src/server/bank-menu-v4.ts", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const run = async (v4: boolean, on: boolean | Error, role = "admin", kind = "staff") => {
    const asked: unknown[] = [], exports = {} as { bankMenuOffV4: (value: Session) => Promise<boolean> };
    const stubs: Record<string, unknown> = { "./perms": { can }, "./brand-v4": { brandV4EnabledForOrg: async (org: string) => { asked.push(org); return v4; } },
      "./company-switches": { companySwitchOn: async (...args: unknown[]) => { asked.push(args); if (on instanceof Error) throw on; return on; } } };
    // Only these three modules: nothing here can open a transaction or take a lock.
    new Function("require", "exports", source)((name: string) => stubs[name] ?? assert.fail(name), exports);
    return [await exports.bankMenuOffV4({ kind, role, orgId: "org" } as unknown as Session), asked];
  };
  const read = ["org", ["org", "bank_matching"]];
  assert.deepEqual(await run(true, true), [false, read]); assert.deepEqual(await run(true, false), [true, read]); assert.deepEqual(await run(true, new Error("read")), [true, read]);
  assert.deepEqual(await run(false, false), [false, ["org"]]);
  assert.deepEqual(await run(true, false, "maintenance"), [false, []]); assert.deepEqual(await run(true, false, "admin", "owner"), [false, []]);
});

test("團隊人數已滿：說自己能做的事，不提方案；暫停的同事只寫已暫停", () => {
  const full = html(<TeamFullV4 locale="zh-TW" seats={{ used: 5, limit: 5 }} />);
  assert.match(full, /團隊人數已滿（5／5）。請先停用一位同事，再新增。/); assert.doesNotMatch(full, /方案|升級|\/m\/upgrade/);
  assert.equal(brandV4TeamCopy("zh-TW").paused, "已暫停"); assert.doesNotMatch(readFileSync("src/components/v4/team.tsx", "utf8"), /pausedSub/);
});

test("廠商：電話約好的時間送出後，頁面先寫已送出的時間和在等誰", () => {
  const visit = { choice: "home", slots: ["weekend"], state: "question", start: "2026-12-26T06:00:00Z", phoneAgreed: false, timezone: "Asia/Taipei", blocker: null, reopenId: "r" } as never;
  const page = (one: never) => html(<VendorPhoneTimeV4 token="t" visit={one} nowIso="2026-12-22T01:00:00Z" phone="+886900000000" locale="zh-TW" />);
  assert.match(page(visit), /<h1[^>]*>[^<]+<\/h1><p[^>]*role="status"[^>]*>已送出 12\/26 14:00，待租客確認。<\/p>/);
  assert.doesNotMatch(page({ ...(visit as object), start: null } as never), /已送出/);
});

test("建立租約：檔案欄位寫租約檔案（選填）和點此上傳 PDF；選好後寫檔名和更換檔案；3.0 的欄位不變", () => {
  const words = brandV4LeaseNewCopy("zh-TW"), data = { organization: { name: "", timezone: "", firm_kind: null, created_by: "", today: "", maximum: "" }, companySigners: [], defaultCompanySigner: null, tenants: [], owners: [], ownerOption: false, onlineSendBlocked: false } as never;
  const field = (over: object) => html(<WizardSigningFields {...({ data, leaseId: "", locale: "zh-TW", pair: "company_tenant", companySigner: "", date: "", foreign: [], onFile() {}, ...over } as unknown as React.ComponentProps<typeof WizardSigningFields>)} />);
  const drawn = { fileWords: { label: words.file, pick: words.pickFile } }, input = (page: string) => page.match(/<input[^>]*type="file"[^>]*>/)![0];
  assert.match(field(drawn), /租約檔案（選填）[^]*點此上傳 PDF/); assert.doesNotMatch(field(drawn), /b4-imp-file" hidden/);
  const chosen = field({ ...drawn, fileSelected: true, fileName: "租約.pdf", showDetails: false });
  assert.match(chosen, /租約檔案（選填）[^]*b4-imp-file" hidden[^]*租約\.pdf[^]*更換檔案/);
  assert.equal(input(field(drawn)), input(field({}))); assert.doesNotMatch(field({}), /b4-|點此上傳/);
});

test("建立租約：租期的錯誤寫在租期下面，起租日的寫在起租日下面", () => {
  const source = readFileSync("src/components/v4/lease-new.tsx", "utf8"), order = ['data-testid="start-date"', 'testid="start-date-error"', "</div>", 'data-testid="term-months"', 'testid="term-months-error"'];
  let at = 0; for (const part of order) { const next = source.indexOf(part, at); assert.ok(next >= at && next > 0, part); at = next; }
});

test("編輯屋主：台灣手機寫成 0900-000-013，讀回來是同一支號碼；其他號碼照存的寫", () => {
  const t = makeT("zh-TW"), value = (phone: string, look?: "v4") => html(<OwnerForm t={t} action={() => {}} ownerId="o" name="許淑惠" phone={phone} properties={[]} selected={[]} look={look} />).match(/<input[^>]*name="phone"[^>]*>/)![0].match(/value="([^"]*)"/)?.[1];
  assert.equal(value("+886900000013", "v4"), "0900-000-013"); assert.equal(normalizeContactPhone("0900-000-013"), "+886900000013");
  for (const phone of ["+14155550100", "+886223456789", "", "0900000013"]) assert.equal(value(phone, "v4") ?? "", phone, phone);
  assert.equal(value("+886900000013"), "+886900000013", "3.0 is as before");
});

test("租客：找不到時只有一個清除搜尋；沒有權限時說找誰", () => {
  const row = { id: "1", name: "周雅婷", place: "5F", phone: null, turn: "rest", status: "joined", joined: true, leaseStatus: "active" } as never;
  const list = (q: string) => html(<TenantsListV4 locale="zh-TW" params={{ q }} data={{ state: "ready", rows: [row], accountant: false, phone: true, money: false, manage: true, clickable: true, month: "2026-12", canConfirm: false }} />);
  assert.equal(list("沒有這個人").split(">清除搜尋<").length, 2); assert.match(list("沒有這個人"), /class="b4-btn" href="[^"]*"[^>]*>清除搜尋/);
  assert.equal(list("周雅婷").split("清除搜尋").length, 2);
  assert.match(html(<TenantsListV4 locale="zh-TW" params={{}} data={{ state: "forbidden" }} />), /你目前的角色無法查看此頁。如有需要，請公司管理員為你開啟權限。/);
});

test("匯入：檢查讀不到時寫目前無法載入並可以再試；檔案本身的錯誤照原文", () => {
  const view = (notice: string) => ({ step: 2, fileName: "a.csv", rows: 1, notice, missing: [], encoding: { choice: "auto", found: "", choose() {} }, template() {}, pick() {}, go() {}, checked: false, checkFailed: true, recheck() {}, busy: false, failed: false, retry: false,
    canRun: false, run() {}, progress: "", ready: 0, problems: 0, refused: false, list: [], questions: [], notes: [], download() {}, result: null, imported: 0, already: "", next: "", again() {} }) as unknown as React.ComponentProps<typeof ImportV4>["view"];
  const generic = html(<ImportV4 view={view(makeT("zh-TW")("i_generic"))} />);
  assert.match(generic, /目前無法載入，請再試一次。[^]*data-testid="import-recheck"[^>]*>再試一次/); assert.doesNotMatch(generic, /請檢查欄位後/);
  assert.match(html(<ImportV4 view={view("檔案太大。")} />), /檔案太大。/);
  // The button asks the server again: the check's effect also depends on the counter.
  assert.match(readFileSync("src/components/import-wizard.tsx", "utf8"), /sameOwners, checks\]\);/);
});

test("公司同意頁：等待時寫公司名稱，讀不到名稱時照現在；日期寫 2026/12/1；讀不到文件時可以再試", () => {
  const doc = { doc_type: "privacy", version: "1.0", effective_date: "2026-12-01", locale: "zh-TW", fallback: false, full_text_url: "/privacy", sha256: "abc" } as never;
  const page = (over: object) => html(<PartnerConsentScreen locale="zh-TW" admin name="陳安禾" action={async () => {}} logout={async () => {}} documents={[doc]} {...over} />);
  assert.match(page({ admin: false, documents: [], look: "v4", company: "安禾租賃管理" }), />等待安禾租賃管理的管理員同意</);
  for (const company of ["", undefined]) assert.match(page({ admin: false, documents: [], look: "v4", company }), />等待公司管理員同意</);
  assert.match(page({ look: "v4" }), />2026\/12\/1</); assert.match(page({}), /2026-12-01/);
  assert.match(page({ documents: [], look: "v4" }), /暫時無法顯示[^]*href="\/partner-consent"[^>]*>再試一次/); assert.doesNotMatch(page({ documents: [] }), /再試一次/);
});

test("每個會拒絕關閉的面板，被瀏覽器關掉時都會知道", () => {
  // Its own address (sheet.tsx) or nothing being sent (notification-settings.tsx): these two may always close.
  const free = ["sheet.tsx", "notification-settings.tsx"], asks = readdirSync("src/components/v4").filter(name => !free.includes(name) && readFileSync(`src/components/v4/${name}`, "utf8").includes("onCancel="));
  assert.ok(asks.length >= 5, asks.join());
  for (const name of asks) { const text = readFileSync(`src/components/v4/${name}`, "utf8"); assert.equal(text.split("onClose=").length, text.split("onCancel=").length, name); }
});
