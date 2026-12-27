import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { LocaleProvider } from "../components/locale";
import { OwnerForm } from "../components/owner-form";
import { OwnerNewV4, OwnersListV4, OwnerV4, phoneV4 } from "../components/v4/owners";
import { makeT } from "../i18n";

(globalThis as { React?: typeof React }).React = React;
const t = makeT("zh-TW"), act = () => {}, router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
const html = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={router}><LocaleProvider locale="zh-TW">{node}</LocaleProvider></AppRouterContext.Provider>).replaceAll("<!-- -->", "");
const rows = [{ id: "1", name: "陳美玲", email: "chen@example.com", phone: "+886900000011", properties: "永和中正路公寓" }, { id: "2", name: "許淑惠", email: null, phone: null, properties: "" }];
const properties = [{ id: "a", name: "永和中正路公寓" }, { id: "b", name: "中和景平路套房" }];
const fields = (markup: string) => (markup.match(/<(?:input|select|button)\b[^>]*>/g) ?? []).map(tag => tag.replace(/ (?:class|id|style)="[^"]*"/g, ""));

test("the list keeps every owner; only who may edit gets 「新增屋主」 and a way into an owner", () => {
  const may = html(<OwnersListV4 rows={rows} editable locale="zh-TW" empty={null} />), not = html(<OwnersListV4 rows={rows} editable={false} locale="zh-TW" empty={null} />);
  for (const page of [may, not]) for (const text of ["陳美玲", "永和中正路公寓", "0900-000-011", "chen@example.com", "許淑惠"]) assert.ok(page.includes(text), text);
  assert.match(may, /href="\/m\/owners\/new"/); assert.match(may, /href="\/m\/owners\/1"/);
  assert.doesNotMatch(not, /href="\/m\/owners/);
  // The phone's list has the address too: who may not edit can't open the owner to find it. Without one there is no line.
  for (const page of [may, not]) { const phone = page.slice(page.indexOf("v3-narrow-only")); assert.match(phone, /<span class="b4-m b4-line">chen@example\.com<\/span>/); assert.equal(phone.match(/@/g)?.length, 1); }
});
test("no owner yet: today's empty state, and no second button for the same step", () => {
  const page = html(<OwnersListV4 rows={[]} editable locale="zh-TW" empty={<p>尚無屋主</p>} />);
  assert.match(page, /尚無屋主/); assert.doesNotMatch(page, /data-testid="new-owner"/);
});
test("the form in 4.0 posts exactly the fields of today's form", () => {
  for (const extra of [{}, { ownerId: "o", name: "許淑惠", email: "hsu@example.com", phone: "+886900000013", selected: ["a"], ownerInviteOpen: true }, { ownerId: "o", name: "許淑惠", selected: ["a", "b"] }]) {
    const form = (look?: "v4") => html(<OwnerForm t={t} action={act} properties={properties} selected={[]} {...extra} look={look} />);
    assert.deepEqual(fields(form("v4")).map(tag => tag.replace('value="0900-000-013"', 'value="+886900000013"')), fields(form()));  // the same number, written as staff write it
    assert.doesNotMatch(form(), /b4-/);
  }
});
const owner = { id: "o", name: "許淑惠", email: "hsu@example.com", phone: "+886900000013" };
const one = (extra: object = {}) => html(<OwnerV4 owner={owner} homes={[{ id: "a", name: "永和中正路公寓", address: "新北市永和區中正路 218 號" }]} joined={false} invite={<p>INVITE</p>} form={<p>FORM</p>} editing={false} billing locale="zh-TW" {...extra} />);
test("one owner: 「尚未加入」 only when that is known, the form only in its panel, 帳務設定 only for its roles", () => {
  const not = one(), joined = one({ joined: true }), unknown = one({ joined: null, billing: false });
  assert.match(not, /許淑惠尚未加入租多啦。/); for (const page of [joined, unknown]) assert.doesNotMatch(page, /尚未加入/);
  assert.ok(not.indexOf("INVITE") < not.indexOf("聯絡資料") && joined.indexOf("INVITE") > joined.indexOf("名下物件"));
  for (const page of [not, joined, unknown]) { assert.doesNotMatch(page, /FORM/); assert.match(page, /href="\/m\/owners\/o\?edit=1"/); assert.match(page, /href="\/m\/properties\/a"/); assert.equal(page.split("INVITE").length, 2); }
  assert.match(one({ editing: true }), /<dialog[\s\S]*FORM/);
  assert.match(not, /\/m\/owners\/o\/billing/); assert.doesNotMatch(unknown, /\/billing/);
});
test("MGT-236-AC12: rent still to be taken back stands on the 4.0 page of an owner too, before 帳務設定", () => {
  const page = one({ openRent: <p>OPEN RENT</p> });
  assert.ok(page.indexOf("名下物件") < page.indexOf("OPEN RENT") && page.indexOf("OPEN RENT") < page.indexOf("/billing")); assert.doesNotMatch(one(), /OPEN RENT/);
  assert.match(readFileSync("src/app/m/owners/[id]/page.tsx", "utf8"), /<OwnerV4 [^\n]* openRent=\{takeBack\(/);
});
test("a phone that isn't a Taiwanese mobile number stays as stored", () => {
  assert.equal(phoneV4("+14155550100"), "+14155550100"); assert.equal(phoneV4(null), "—");
  assert.match(html(<OwnerNewV4 locale="zh-TW"><i /></OwnerNewV4>), /新增屋主/);
});
test("the pages read the switch after every refusal, and a refused save opens the form again with its reason", () => {
  for (const path of ["src/app/m/owners/page.tsx", "src/app/m/owners/new/page.tsx", "src/app/m/owners/[id]/page.tsx"]) {
    const page = readFileSync(path, "utf8"); assert.ok(page.indexOf("await pageBrandV4(") > Math.max(page.lastIndexOf("notFound();"), page.lastIndexOf("listProperties(session)")), path);
  }
  assert.match(readFileSync("src/app/m/owners/[id]/page.tsx", "utf8"), /editing=\{query\.edit === "1" \|\| Boolean\(query\.error\)\}/);
});
