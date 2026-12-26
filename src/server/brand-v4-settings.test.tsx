import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { LocaleProvider } from "@/components/locale";
import { leaseAccountsV4, SettingsV4, type PayeeV4, type SettingsDataV4, type SettingsQueryV4 } from "@/components/v4/settings";
import { NoPermissionV4 } from "@/components/v4/no-permission";
import type { PayeeAccount } from "@/server/payee-rules";

(globalThis as { React?: typeof React }).React = React;
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
const account = (id: string, over: Partial<PayeeAccount> = {}): PayeeAccount => ({ id, holder_name: "安禾租賃管理", bank_name: "示範銀行", bank_code: "000", branch_code: "0000", account_number: "0000-0000-0000", account_last5: "00000", owner_contact_id: null, is_default_payee: true, details: {}, ...over });
const ownerAccount = account("b", { holder_name: "陳美玲", owner_contact_id: "o", is_default_payee: false, account_number: "0000-0000-0017" });
const leases = Array.from({ length: 25 }, (_, n) => ({ id: `l${n}`, payee_bank_account_id: n === 24 ? "b" : null, status: "active", label: `安和公寓 · ${100 + n} · 2026-01-${String(n + 1).padStart(2, "0")}` }));
const payee: PayeeV4 = { country: "TW", accounts: [account("a"), ownerAccount], owners: [{ id: "o", display_name: "陳美玲" }], leases };
const base: SettingsDataV4 = { payee, mail: { contactEmail: "service@example.com", contactPhone: "0900-000-001" }, view: { state: "ready", privacy: { showName: true, showPhone: false }, company: { name: "安禾租賃管理", taxId: "00000000" } },
  consents: [{ doc_type: "privacy", version: "v1", consented_at: "2026-12-22T01:10:00Z", consenter: "陳安禾" }] };
const show = (query: SettingsQueryV4 = {}, data: Partial<SettingsDataV4> = {}, retention = true) => renderToStaticMarkup(<AppRouterContext.Provider value={router}><LocaleProvider locale="zh-TW">
  <SettingsV4 locale="zh-TW" query={query} data={{ ...base, ...data }} more={{ retention, platform: false }} plan={null} notice={null} trial={null} /></LocaleProvider></AppRouterContext.Provider>);

test("Brand 4.0 規則與資料：匯款資訊在最前面，表單按了才打開，頁面上不放整份租約清單", () => {
  const page = show(), order = ["匯款資訊", "租客提醒", "屋主看得到什麼", "公司資料", "合規同意紀錄", "身分證件照片保存期限", "法規檢查說明"].map(text => page.indexOf(text));
  assert.deepEqual(order, [...order].sort((a, b) => a - b)); assert.ok(order[0] > 0);
  assert.match(page, /屋主帳戶・陳美玲/); assert.match(page, /24 份使用公司預設帳戶，1 份另外指定/); assert.match(page, /隱私權政策，2026\/12\/22 09:10，陳安禾/);
  assert.match(page, /統編<\/dt><dd[^>]*>00000000/); assert.match(page, /href="\/m\/notify"/);
  assert.match(page, /data-field="showPhone"[^]*屋主仍可下載已簽署的租約，內含租客資料。/); // DECISIONS 1
  assert.doesNotMatch(page, /<form|安和公寓/);
  assert.doesNotMatch(show({}, {}, false), /身分證件照片保存期限/);
  assert.doesNotMatch(show({ open: "keep" }, {}, false), /idv-retain-days/);
  assert.match(page, /<a [^>]*href="\/m\/notify"[^>]*>前往通知設定<\/a>/); assert.doesNotMatch(page, /在「通知設定」/);
});

test("Brand 4.0 規則與資料：尚未設定帳戶時先說租客看不到，並寫出有幾份租約沒有帳戶", () => {
  const page = show({}, { payee: { ...payee, accounts: [], leases: leases.slice(0, 3) }, mail: { contactEmail: "", contactPhone: "" } });
  assert.match(page, /匯款資訊尚未設定[^]*設定前，租客看不到要匯到哪個帳戶。[^]*b4-btn pri wide[^>]*>新增帳戶/);
  assert.match(page, /3 份租約尚無匯款帳戶/); assert.match(page, /尚未填寫聯絡 Email 和電話/); assert.match(page, />填寫</);
  // An owner's account is not a default for the company: those leases still have none.
  assert.deepEqual(leaseAccountsV4({ ...payee, accounts: [ownerAccount] }).rows.at(-1)?.id, "l24");
  assert.equal(leaseAccountsV4({ ...payee, accounts: [ownerAccount] }).missing, 24);
});

test("Brand 4.0 規則與資料：表單的欄位名稱和現在送出的相同；Email 有誤時表單重新打開", () => {
  const add = show({ open: "bank" }), names = [...add.matchAll(/<(?:input|select)[^>]* name="(\w+)"/g)].map(match => match[1]);
  assert.deepEqual(names.sort(), ["accountNumber", "bankCode", "bankName", "branchCode", "holderName", "isDefault", "ownerContactId"]);
  const edit = show({ open: "bank-b" }); // An owner's account: no tick, and it says why.
  assert.doesNotMatch(edit, /name="isDefault"/); assert.match(edit, /屋主帳戶不能設為公司預設匯款帳戶。/); assert.doesNotMatch(add, /屋主帳戶不能設為/);
  assert.match(show({ open: "bank" }, { payee: { ...payee, accounts: [ownerAccount] } }), /name="isDefault" checked=""/, "the first company account is offered as the default");
  assert.match(add, /租約未另外指定匯款帳戶時，使用這個帳戶。/); assert.doesNotMatch(edit, /租約未另外指定匯款帳戶時/, "the tick says what it does");
  // Never a second one, also while the company has no default.
  for (const is_default_payee of [true, false]) assert.match(show({ open: "bank" }, { payee: { ...payee, accounts: [account("a", { is_default_payee }), ownerAccount] } }), /name="isDefault"\/?>/);
  // The company's default account can't be handed to an owner by mistake; any other company account can.
  const second = { payee: { ...payee, accounts: [account("a"), account("c", { is_default_payee: false }), ownerAccount] } };
  const own = show({ open: "bank-a" }, second); assert.match(own, /name="id" value="a"/); assert.doesNotMatch(own, /name="ownerContactId"/); assert.match(own, /name="isDefault" checked=""/);
  const other = show({ open: "bank-c" }, second); assert.match(other, /name="id" value="c"/); assert.match(other, /name="ownerContactId"/); assert.match(other, /name="isDefault"\/?>/);
  assert.match(edit, /name="id" value="b"/); assert.match(edit, /name="holderName"[^>]*value="陳美玲"/); assert.match(edit, /<option value="o" selected="">屋主帳戶・陳美玲/);
  assert.doesNotMatch(show({ open: "bank-other" }), /<form/, "an account that isn't in the list opens nothing");
  assert.match(show({ open: "bank" }, { payee: { ...payee, country: "US" } }), /name="swift"[^]*name="routing"/);
  assert.match(show({ open: "contact" }), /name="contactEmail"[^>]*value="service@example.com"/);
  assert.match(show({ error: "errors.email" }), /aria-invalid="true"[^]*role="alert">電子郵件格式不正確。/);
  assert.match(show({ open: "law" }), /押金超過上限時，須填寫原因才能儲存。逾期費用只提醒，不擋下儲存。[^]*規則數值待法務確認/);
});

test("MGT-212 Brand 4.0：找一份租約再換帳戶，一頁最多 20 份，沒有帳戶的在最前面", () => {
  const first = show({ leases: "1" }), rows = (page: string) => [...page.matchAll(/<b>(安和公寓 \d+)<\/b>/g)].map(match => match[1]);
  assert.equal(rows(first).length, 20); assert.match(first, /href="\/m\/settings\?leases=1&amp;p=2"[^>]*>下一頁/);
  assert.equal(rows(show({ leases: "1", p: "2" })).length, 5); assert.equal(rows(show({ leases: "1", p: "99" })).length, 5); assert.equal(rows(show({ leases: "1", p: "x" })).length, 20);
  assert.deepEqual(rows(show({ leases: "1", q: "124" })), ["安和公寓 124"]); assert.match(show({ leases: "1", q: "板橋" }), /找不到符合的租約。/);
  assert.match(show({ leases: "1", q: "124" }), /屋主帳戶：陳美玲/);
  const own = rows(show({ leases: "1", p: "2" }, { payee: { ...payee, accounts: [ownerAccount], leases: [leases[24], ...leases.slice(0, 24)] } }));
  assert.equal(own.at(-1), "安和公寓 124", "the one lease with an account comes last");
  const change = show({ leases: "1", lease: "l24" });
  assert.match(change, /name="leaseId" value="l24"/); assert.match(change, /<option value="b" selected=""/);
  assert.match(change, /儲存後，租客會看到新的帳戶。尚未繳清的帳單也請匯到新帳戶。[^]*指定匯款帳戶/);
  assert.doesNotMatch(show({ leases: "1", lease: "nope" }), /name="leaseId"/);
  // Following the company without a default leaves the tenant without an account: no new one is promised.
  assert.doesNotMatch(show({ leases: "1", lease: "l0" }, { payee: { ...payee, accounts: [ownerAccount] } }), /租客會看到新的帳戶/);
  assert.match(show({ leases: "1", lease: "l0" }, { payee: { ...payee, accounts: [account("a")] } }), /租客會看到新的帳戶/);
});

test("Brand 4.0 規則與資料：只數生效中的租約；其他狀態排在後面、寫出狀態，仍可換帳戶", () => {
  const old = (["ended", "cancelled", "draft", "pending_signature", "terminated"] as const).map((status, n) => ({ id: `o${n}`, payee_bank_account_id: null, status, label: `舊宅 · ${n} · 2024-01-01` }));
  const some = { ...payee, accounts: [ownerAccount], leases: [...old, ...leases.slice(22)] }, counts = leaseAccountsV4(some);
  assert.deepEqual([counts.missing, counts.own, counts.following], [2, 1, 0]); assert.deepEqual(counts.rows.map(lease => lease.id), ["l22", "l23", "l24", "o0", "o1", "o2", "o3", "o4"]);
  assert.match(show({}, { payee: some }), /2 份租約尚無匯款帳戶/); assert.match(show({}, { payee: { ...some, accounts: [account("a")], leases: some.leases.slice(0, 7) } }), /2 份使用公司預設帳戶，0 份另外指定/);
  const list = show({ leases: "1" }, { payee: some });
  for (const word of ["已結束", "已取消", "草稿", "待簽署", "提前結束"]) assert.match(list, new RegExp(`舊宅 \\d</b>[^]*?${word}`)); assert.equal([...list.matchAll(/>尚無匯款帳戶</g)].length, 2);
  assert.match(show({ leases: "1", lease: "o3" }, { payee: some }), /name="leaseId" value="o3"/);
  assert.doesNotMatch(show({}, { payee: { ...some, leases: old } }), /尚無匯款帳戶|使用公司預設帳戶/);
});

test("Brand 4.0 規則與資料：只有屋主帳戶時不說租客看不到；租約狀態只給 4.0", () => {
  const none = { ...payee, accounts: [], owners: [], leases: [] };
  assert.match(show({}, { payee: none }), /設定前，租客看不到要匯到哪個帳戶。/);
  const elsewhere = show({}, { payee: { ...none, elsewhere: true } }); assert.match(elsewhere, /匯款資訊尚未設定/); assert.doesNotMatch(elsewhere, /租客看不到/);
  const read = readFileSync("src/server/payee.ts", "utf8"), host = readFileSync("src/components/v4/settings-page.tsx", "utf8");
  assert.match(host, /elsewhere: data\.accounts\.some\(account => account\.owner_contact_id\)/); assert.match(host, /payeeSettings\(session, true\)/);
  assert.match(read, /withStatus = false/); assert.match(read, /\.\.\.\(withStatus \? \{ status:/); assert.match(readFileSync("src/components/payee-settings.tsx", "utf8"), /payeeSettings\(session\);/);
});

test("Brand 4.0 規則與資料：一段讀不到時只有那一段說明，其他照常", () => {
  const page = show({}, { payee: "failed", view: { state: "unavailable" }, consents: "failed" });
  assert.equal([...page.matchAll(/目前無法載入，請再試一次。/g)].length, 3); assert.match(page, /service@example\.com/); assert.doesNotMatch(page, /匯款資訊尚未設定/);
  assert.match(page, /<b>合規同意紀錄<\/b><div role="alert">/, "it says what can't be read"); assert.doesNotMatch(page, /公司資料/, "no empty section");
  const none = show({}, { payee: null, consents: [] });
  assert.doesNotMatch(none, /匯款資訊|合規同意紀錄/);
});

test("Brand 4.0 規則與資料、無法查看：權限檢查後才讀開關，關閉時頁面和現在相同", () => {
  const settings = readFileSync("src/app/m/settings/page.tsx", "utf8"), denied = readFileSync("src/app/m/noperm/page.tsx", "utf8");
  assert.ok(settings.indexOf("pageBrandV4(session.orgId)") > settings.indexOf('"settings.edit"')); assert.match(settings, /if \(v3 && await pageBrandV4\(session\.orgId\)\) \{/);
  assert.match(denied, /if \(v3\) \{\n\s+if \(await pageBrandV4\(session\.orgId\)\) return <NoPermissionV4/);
  assert.match(renderToStaticMarkup(<NoPermissionV4 locale="zh-TW" homeHref="/m/tickets" />), /<h1[^>]*>你無法查看此頁<\/h1>\s*<p>[^<]+<\/p><a class="b4-btn" href="\/m\/tickets">/);
  const page = readFileSync("src/components/v4/settings-page.tsx", "utf8");
  assert.match(page, /startsWith\("NEXT_"\)\) throw error/, "a redirect is not a failed part");
});
test("MGT-159-AC7 Brand 4.0: a partner sees no plan and no price, and closing a panel keeps the place in the list", () => {
  assert.doesNotMatch(show(), /方案|settings-plan|免費/);
  const sheet = readFileSync("src/components/v4/sheet.tsx", "utf8");
  assert.match(sheet, /router\.push\(back, \{ scroll: false \}\)/); assert.match(sheet, /href=\{back\} scroll=\{false\}/);
});
