import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { makeT } from "../../../i18n";
import { brandV3NotificationsCopy } from "../../../i18n/lanes/brand-v3-notifications";
import { plt77 as copy } from "../../../i18n/lanes/brand-v3-plt77";
import { EsignDenied } from "../../../server/esign/access";
import { signingFailure } from "../../../server/esign/failure-v3";
import type { CancelJoinOffer, JoinCard } from "../../../server/join-card";
import { payeeReplaced, payeeToChoose } from "../../../server/mgt176-copy";
import type { M176StaffView } from "../../../server/mgt176-payee";
import { StaffPayeeSettings } from "../payee/settings";
import { CancelJoin } from "./join-cancel";
import { JoinCardV3 } from "./join-card";
import { refusalSentence } from "./leases/esign-model";
import { TicketVisitCard } from "./tickets/ticket-visit";

const offer: CancelJoinOffer = { version: "a".repeat(64), company: "測試公司", both: false, signing: false, signed: false, closes: false };
const joined = (over: Partial<JoinCard["joined"] & object> = {}): JoinCard => ({
  joined: { method: "line", at: "2026/12/22 14:32", offer, ...over }, closed: false, promise: true, records: [], visits: [],
  payees: [], emailTaken: false });
const left = (over: Partial<JoinCard> = {}): JoinCard => ({ joined: null, closed: false, promise: true, visits: [], payees: [], emailTaken: false,
  records: [{ id: "one", by: "王小姐", at: "12/22 15:00", reason: "加錯人" }], ...over });
const show = (card: JoinCard, props: Partial<React.ComponentProps<typeof JoinCardV3>> = {}) => renderToStaticMarkup(
  <JoinCardV3 card={card} kind="tenant" contactId="contact" name="陳先生" {...props} />);

test("PLT-74-AC7/PLT-77-AC1: how and when they joined; only an administrator gets the link, the others are told whom to ask", () => {
  const admin = show(joined());
  for (const text of ["已加入", "加入方式", copy.line, "加入時間", "2026/12/22 14:32", "請向租客確認是本人加入。", "取消這次加入"]) assert.ok(admin.includes(text), text);
  assert.ok(!admin.includes(copy.askAdmin));
  const other = show(joined({ offer: null }));
  assert.ok(other.includes("如果不是本人，請管理員取消這次加入。"));
  assert.doesNotMatch(other, /<button|<dialog/);
  const practice = show(joined({ offer: null, practice: true }));
  assert.ok(practice.includes("加入時間") && !practice.includes("取消這次加入"), "practice mode");
  assert.ok(show(joined({ method: "email" })).includes("<dd>Email</dd>"));
  assert.ok(show(joined({ method: null, at: null })).includes("<dd>—</dd>"));
  assert.ok(show(joined(), { kind: "owner" }).includes("請向屋主確認是本人加入。"));
});

test("PLT-77-AC2: the dialog says only what is true of this contact, and asks for a reason", () => {
  const lines = { both: "陳先生同時是租客和屋主，兩邊都會取消。",
    closes: "對方已留下訊息、報修、證件或繳款資料等。取消後暫時無法重新邀請。如需協助，請聯絡租多啦。",
    signing: copy.signing, signed: "已完成簽署的租約紀錄會保留，請另外確認如何處理。" };
  for (const on of [[], ["both"], ["closes"], ["signing"], ["signed"], Object.keys(lines)] as (keyof typeof lines)[][]) {
    const html = renderToStaticMarkup(<CancelJoin contactId="contact" name="陳先生" idempotencyKey={randomUUID()} action={async () => "saved"}
      offer={{ ...offer, ...Object.fromEntries(on.map(k => [k, true])) }} />);
    for (const key of Object.keys(lines) as (keyof typeof lines)[]) assert.equal(html.includes(lines[key]), on.includes(key), `${on}: ${key}`);
    for (const text of ["取消陳先生的這次加入？", "對方將無法再查看陳先生在測試公司的資料。對方已經看過的內容無法收回。", "系統不會通知對方。", "只有公司的人看得到。"])
      assert.ok(html.includes(text), text);
    assert.match(html, /原因<textarea[^>]*required/);
    assert.match(html, /type="submit"[^>]*disabled[^>]*>取消這次加入/);
    assert.match(html, />返回<\/button>/);
    assert.doesNotMatch(html, />取消<\/button>/);
  }
  assert.equal(copy.stale, "狀態已變更，請重新整理。");
});

test("PLT-77-AC4/AC7/AC9: afterwards the page says it, keeps the record, and offers an invitation only where one works", () => {
  const card = <p>existing card</p>;
  const open = show(left(), { children: card, edit: <a href="#edit">編輯</a> });
  for (const text of ["已取消這次加入。請先確認手機和 Email，再重新邀請。", "尚未加入", "王小姐 12/22 15:00 取消加入。原因：加錯人", "#edit"]) assert.ok(open.includes(text), text);
  assert.match(open, /data-testid="join-invite-again"/);
  assert.ok(!open.includes("existing card"), "the invitation card opens on the button");

  const closed = show(left({ closed: true, promise: false }), { children: card, edit: <a href="#edit">編輯</a> });
  assert.ok(closed.includes("前一次加入留下了訊息、報修、證件或繳款資料等，目前無法重新邀請。如需協助，請聯絡租多啦。"));
  assert.ok(closed.includes("已取消這次加入。") && !closed.includes("再重新邀請"));
  assert.doesNotMatch(closed, /<button|existing card|#edit/);

  // A record that began as a room QR application: no promise, and the existing card gives its own answer.
  const qr = show(left({ promise: false }), { children: card });
  assert.ok(!qr.includes("再重新邀請") && qr.includes("join-invite-again"));
  // An invitation is out: its own card shows, the record stays, and nothing says it was just cancelled.
  const live = show(left(), { children: card, live: true });
  assert.ok(live.includes("existing card") && live.includes("取消加入。原因：") && !live.includes("已取消這次加入。"));
  // The next person joined: the record stays with the new join.
  assert.ok(show({ ...joined(), records: left().records }).includes("取消加入。原因：加錯人"));
});

test("PLT-77-AC4: when the record still has the cancelled account's Email, the page asks for another one before inviting again", () => {
  const tenant = "這個 Email 已用於前一次加入的帳號。請先改為租客本人的另一個 Email，再重新邀請。";
  assert.ok(show(left({ emailTaken: true })).includes(tenant));
  assert.ok(show(left({ emailTaken: true }), { kind: "owner" }).includes(tenant.replace("租客", "屋主")));
  // Not where it would be wrong or useless: another Email, inviting closed, an invitation already out, joined again.
  for (const html of [show(left()), show(left({ emailTaken: true, closed: true, promise: false })), show(left({ emailTaken: true }), { live: true }), show(joined())])
    assert.ok(!html.includes("前一次加入的帳號"));
});

test("PLT-77-AC3: the owner's page, the property and its setting say that an account must be chosen again", () => {
  const sentence = "先前的匯款帳戶已停用，請重新選擇匯款帳戶。";
  const card = show(left({ payees: [{ propertyId: "11111111-1111-4111-8111-111111111111", name: "測試公寓" }] }), { kind: "owner" });
  assert.ok(card.includes(sentence) && card.includes("測試公寓"));
  assert.match(card, /href="\/m\/properties\/11111111-1111-4111-8111-111111111111\/financial"/);
  assert.ok(!show(left(), { kind: "owner" }).includes(sentence));

  const account = { id: "kept", holder_name: "測試戶名", bank_name: null, bank_code: "013", branch_code: "1234", account_last5: "12345", owner_contact_id: "owner", is_default_payee: false, details: {} };
  const view = { status: "ok", name: "測試公寓", canEdit: true, accounts: [account], owners: [{ id: "owner", name: "測試屋主" }], mode: "inherit", resolvedMode: "owner",
    accountId: "gone", previous: null, inherited: account, company: null, version: 3, latest: null, country: "TW", coowned: false, missing: false } as unknown as M176StaffView;
  const settings = (v: M176StaffView) => renderToStaticMarkup(<AppRouterContext.Provider value={{} as never}>
    <StaffPayeeSettings view={v} kind="property" target="property" locale="zh-TW" /></AppRouterContext.Provider>);
  const again = settings(view);
  assert.ok(again.includes(sentence));
  assert.match(again, /匯到哪個帳戶/, "the choice is open at once, also where the property followed the owner's setting");
  assert.equal(again.match(/data-selected="true"/g)?.length, 1, "「直接匯給屋主」 only: no account is chosen for staff");
  assert.match(again, /<button[^>]*disabled=""[^>]*>儲存變更/);
  assert.ok(!settings({ ...view, accountId: "kept", previous: view.accounts[0] }).includes(sentence));
  // The save names the account it replaces, also when there is nothing left to show of it.
  assert.deepEqual([payeeReplaced(view), payeeReplaced({ ...view, accountId: "kept", previous: view.accounts[0] }), payeeReplaced({ resolvedMode: "company", accountId: null, previous: null })],
    ["gone", "kept", null]);
  assert.equal(payeeToChoose({ resolvedMode: "company", accountId: null, previous: null }), false, "no company account is its own state");
});

test("PLT-77-AC11: the repairs that need a new time are listed under their heading and link to the repair", () => {
  const visits = [{ ticketId: "11111111-1111-4111-8111-111111111111", title: "水龍頭漏水" }];
  for (const card of [left({ visits }), { ...joined(), visits }]) {
    const html = show(card);
    assert.match(html, /<h2[^>]*>需要重新約定時間的報修<\/h2>/);
    assert.match(html, /href="\/m\/tickets\/11111111-1111-4111-8111-111111111111"/);
    assert.ok(html.includes("水龍頭漏水"));
  }
  assert.ok(!show(left()).includes("需要重新約定時間的報修"));
});

test("PLT-77-AC11: the repair says the permission and time ended, for a vendor or none, and shows no old time", () => {
  const base = { ticketId: "synthetic", subject: "測試案件", nowIso: "2026-12-22T03:00:00Z", visit: null };
  const vendor = renderToStaticMarkup(<TicketVisitCard {...base} vendor="測試師傅" notice="vendor" />);
  assert.ok(vendor.includes("先前的進門授權和時段已取消。請通知廠商，並重新與租客約定時間。") && vendor.includes("測試師傅"));
  const none = renderToStaticMarkup(<TicketVisitCard {...base} vendor={null} notice="none" />);
  assert.ok(none.includes("先前的進門授權和時段已取消，請重新與租客約定時間。"));
  assert.ok(none.includes("尚未派工") && none.includes("尚未約定"));
  assert.equal(renderToStaticMarkup(<TicketVisitCard {...base} vendor={null} notice={null} />), "");
});

test("PLT-77-AC9: a signing to a closed contact names the reason instead of a general failure", () => {
  const failure = signingFailure(new EsignDenied("Invitation unavailable: errors.joinInviteClosed"));
  assert.equal(failure.reason, "join_closed");
  assert.equal(refusalSentence(failure.reason), copy.closed);
});

test("PLT-77-AC5: the removed account reads which company to ask and nothing else; everyone else signs in", async () => {
  const code = ts.transpileModule(readFileSync("src/app/no-access/page.tsx", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } }).outputText;
  const page = async (company: string | null | Error, locale = "zh-TW") => {
    const mocks: Record<string, unknown> = {
      "next/navigation": { redirect: (to: string) => { throw new Error(`REDIRECT ${to}`); } },
      "@/components/brand": { AuthBrand: () => null }, "@/i18n": { makeT }, "@/i18n/lanes/brand-v3-notifications": { brandV3NotificationsCopy },
      "@/i18n/lanes/brand-v3-plt77": { plt77: copy }, "@/server/brand-v2": { brandV2Enabled: () => true },
      "@/server/join-removed": { removedCompany: async () => { if (company instanceof Error) throw company; return company; } },
      "@/server/session": { requestPrefs: async () => ({ locale }) },
    };
    const exports: { default?: () => Promise<React.ReactElement> } = {};
    new Function("require", "exports", "React", code)((name: string) => { assert.ok(name in mocks, name); return mocks[name]; }, exports, React);
    return renderToStaticMarkup(await exports.default!());
  };
  const html = await page("測試公司");
  assert.ok(html.includes("你目前無法查看測試公司的資料。") && html.includes("如有疑問，請聯絡測試公司。"));
  assert.deepEqual([...html.matchAll(/href="([^"]+)"/g)].map(x => x[1]), ["/login?other=1"]);
  assert.ok((await page("Fixture", "en")).includes("Fixture"));
  await assert.rejects(page(null), /REDIRECT \/login/);
  await assert.rejects(page(new Error("unavailable")), /REDIRECT \/login/);
});
