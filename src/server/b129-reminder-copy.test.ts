// PLT-57-AC1/AC3 — Round 26 Q2/Q7 A texts, zh-TW only. No providers or DB.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import * as legacy from "./mail-copy";
import * as v3 from "./b129-reminder-copy";
import { CLOUDFLARE_FROM, MAIL_FROM } from "./mail";

const vars = { name: "小林", days: 30, property: "信義路", space: "2樓", tenant: "小陳", owner: "陳先生",
  start: "2026年1月1日", end: "2026年12月31日", rent: "18,000", url: "https://app.example.test/m/leases/lease-1",
  address: "台北市信義路", company: "安居物業", contact: "02-1234-5678", month: "12", amount: "18,000", due: "2026年12月5日" };
const staffEnd = "此信依你的通知設定寄出，可在「設定 › 通知設定」關閉。";
const tenantEnd = "此信由租多啦代安居物業寄出。租多啦是安居物業使用的管理軟體，不經手租金與押金；如有疑問，請聯絡安居物業。\n\n通知可在租多啦的「通知」頁調整。";
const footer = "租多啦 Condola｜營運者：艾隆科技 Airon Tech（負責人 施振榮）｜403 台中市西區府後街38號｜service@condola.app｜0975-317-990";

// Spec-Change: r16 tone (Ron 11/23; CoS 12/09)
// SHA-256 of the original rendered objects with only the pronoun replaced.
test("PLT-57-AC3 v2 with-contact subject, text and HTML match pre-change outputs except r16 tone", () => {
  const frozen = {
    leaseAdminMail: "fbca82ef672add4213e24ad01e3b792f4aca09b3c86cb1db59b9c8c48a151c56",
    leaseTenantMail: "656e18ba30ca38ac38521fe92af434b89128ca2870888a62d3b456d85ba045ba",
    overdueAdminMail: "6d3d401fb570b6d59260c764418f20da4029edf62dc8504292ab0ccb45b49c61",
    overdueTenantMail: "476408f1c2cdfa53759f4c56c7c811c25950c1ccdfc4771b8b2362aa3730dd5f",
  };
  for (const kind of Object.keys(frozen) as (keyof typeof frozen)[]) {
    const bytes = JSON.stringify(legacy[kind]({ ...vars, month: "2026年12月" }));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), frozen[kind], kind);
  }
});

test("PLT-57-AC1 sender and footer stay unchanged", () => {
  assert.equal(legacy.MAIL_FOOTER, footer);
  assert.deepEqual(CLOUDFLARE_FROM, { email: "noreply@send.condola.app", name: "租多啦 Condola" });
  assert.equal(MAIL_FROM, '"租多啦 Condola" <noreply@send.condola.app>');
});

// Spec-Change: copy audit G2/G3
const examples = [
  ["leaseAdminMail", "租多啦｜信義路 2樓 的租約將於 2026年12月31日 到期",
    `小林你好：\n\n以下租約將於 30 天後到期：\n\n- 物件：信義路 2樓\n- 租客：小陳\n- 屋主：陳先生\n- 租期：2026年1月1日 至 2026年12月31日\n- 月租：NT$18,000\n\n請及早與租客、屋主確認是否續約，並安排押金退還或點交時間。\n\n[查看租約](${vars.url})\n\n${staffEnd}`],
  ["leaseTenantMail", "租多啦｜你的租約將於 2026年12月31日 到期",
    `小林你好：\n\n你承租的 台北市信義路 2樓，租約將於 2026年12月31日 到期。\n\n如需確認續約、退租或點交時間，請聯絡安居物業：02-1234-5678。\n\n[查看我的租約](${vars.url})\n\n${tenantEnd}`],
  ["overdueAdminMail", "租多啦｜信義路 2樓 12 月帳單尚未繳清",
    `小林你好：\n\n以下帳單已過繳款日，尚未繳清：\n\n- 物件：信義路 2樓\n- 租客：小陳\n- 帳單月份：12 月\n- 尚欠金額：NT$18,000\n- 繳款日：2026年12月5日（已逾期 30 天）\n\n如租客已繳款，請至「收款」記錄或確認，即不再提醒。\n\n[查看收款](${vars.url})\n\n${staffEnd}`],
  ["dueTenantMail", "租多啦｜12 月帳單將於 2026年12月5日 到期",
    `小林你好：\n\n安居物業提醒你：12 月帳單尚欠 NT$18,000，將於 2026年12月5日 到期。\n\n如已繳款，可在租多啦回報已繳。\n\n[查看繳款](${vars.url})\n\n${tenantEnd}`],
  ["overdueTenantMail", "租多啦｜12 月帳單已過繳款日",
    `小林你好：\n\n安居物業提醒你：12 月帳單尚欠 NT$18,000，已過繳款日 2026年12月5日。\n\n如已繳款，請在租多啦回報已繳，方便安居物業核對；繳款問題請聯絡安居物業：02-1234-5678。\n\n[查看繳款](${vars.url})\n\n${tenantEnd}`],
] as const;
for (const [kind, subject, body] of examples) test(`PLT-57-AC3 verbatim ${kind}`, () => {
  const mail = v3[kind](vars);
  assert.equal(mail.subject, subject);
  assert.equal(mail.text, `${body}\n\n${footer}`);
  assert.doesNotMatch(mail.text, /您|租金總覽|帳號設定|應繳金額|尚無繳款紀錄/);
  assert.ok(mail.html.includes(`<a href="${vars.url}">`));
  assert.doesNotMatch(mail.html, /href="\//);
});

test("PLT-57-AC1 HTML escapes interpolated values and rejects non-absolute destinations", () => {
  const mail = v3.leaseTenantMail({ ...vars, name: '<script>"&' });
  assert.doesNotMatch(mail.html, /<script>/);
  assert.match(mail.html, /&lt;script&gt;&quot;&amp;/);
  for (const url of ["/t/pay", "javascript:alert(1)", "https://user:pass@example.test/t/pay", "https://example.test/"])
    assert.throws(() => v3.dueTenantMail({ ...vars, url }), /destination/);
});

// Spec-Change: copy audit G2/G3
// Unpaid NT$18,000 and partly paid NT$6,500 balances use the same approved templates.
for (const [kind, subject, body] of examples.slice(2)) {
  for (const balance of [1800000, 650000]) test(`G2 ${kind} balance ${balance}`, () => {
    const amount = legacy.formatMailAmount(balance);
    const mail = v3[kind]({ ...vars, amount });
    assert.equal(mail.subject, subject);
    assert.equal(mail.text, `${body.replace("NT$18,000", () => `NT$${amount}`)}\n\n${footer}`);
    for (const rendered of [mail.subject, mail.text, mail.html])
      assert.doesNotMatch(rendered, /應繳金額|尚無繳款紀錄/);
    assert.ok(mail.html.includes(`NT$${amount}`));
  });
}

test("G3 no-contact tenant copy never offers the service address as the company contact; the operator footer is unchanged", () => {
  for (const [email, phone] of [[null, null], ["", ""], ["  ", "  "]] as const) {
    const contact = legacy.contactMethod(email, phone);
    assert.equal(contact, "");
    const input = { ...vars, contact };
    for (const [render, expectedLine] of [
      [legacy.leaseTenantMail, "\n\n請聯絡安居物業。\n\n"],
      [legacy.overdueTenantMail, "\n請聯絡安居物業。\n\n"],
      [v3.leaseTenantMail, "\n\n請聯絡安居物業。\n\n"],
      // Due-soon has no separate contact block; its existing tenant disclaimer provides the instruction.
      [v3.dueTenantMail, "如有疑問，請聯絡安居物業。"],
      [v3.overdueTenantMail, "方便安居物業核對。請聯絡安居物業。\n\n"],
    ] as const) {
      const mail = render(input);
      assert.ok(mail.text.includes(expectedLine), expectedLine);
      for (const body of [mail.text, mail.html]) {
        assert.match(body, /請聯絡安居物業。/);
        // The operator footer (approved R26 copy) names Condola itself and stays; only the company-contact line changes.
        assert.match(body, /營運者：艾隆科技/);
        const withoutFooter = body.replace(/租多啦 Condola｜營運者[^<\n]*0975-317-990/g, "");
        assert.doesNotMatch(withoutFooter, /service@condola\.app|請聯絡安居物業：|安居物業，。/);
      }
      assert.doesNotMatch(mail.subject, /service@condola\.app/);
    }
  }
});

test("G3 company phone and/or email retain the existing contact lines and footer", () => {
  for (const [email, phone, expected] of [
    [" firm@example.test ", " 02-1234-5678 ", "02-1234-5678，firm@example.test"],
    [null, "02-1234-5678", "02-1234-5678"],
    ["firm@example.test", null, "firm@example.test"],
  ] as const) {
    const contact = legacy.contactMethod(email, phone);
    assert.equal(contact, expected);
    const input = { ...vars, contact };
    for (const [mail, line] of [
      [legacy.leaseTenantMail(input), `是否續約、退租或點交時間，請直接聯絡 安居物業：${expected}。`],
      [legacy.overdueTenantMail(input), `請與管理公司確認繳款：安居物業，${expected}。`],
      [v3.leaseTenantMail(input), `如需確認續約、退租或點交時間，請聯絡安居物業：${expected}。`],
      [v3.overdueTenantMail(input), `繳款問題請聯絡安居物業：${expected}。`],
    ] as const) {
      assert.ok(mail.text.includes(line), line);
      assert.ok(mail.html.includes(line), line);
      assert.ok(mail.text.endsWith(footer));
    }
  }
});

test("B136 v3 Email context uses the approved tenant rent copy, never fallback copy", async () => {
  const { renderB136RentMail } = await import("./b136-rent-mail");
  const ctx = { kind: "rent_due", email: "tenant@example.test", locale: "zh-TW", name: "小陳",
    company: "測試公司", companyEmail: null, companyPhone: null, dueDate: "2026-12-05",
    periodStart: "2026-12-01", balanceMinor: "1200000", currency: "TWD",
    address: "測試物件", unitLabel: null, roomLabel: null };
  const due = renderB136RentMail(ctx, "https://example.test");
  assert.ok(due);
  assert.match(due.subject, /12 月帳單將於/);
  assert.match(due.text, /測試公司提醒你/);
  assert.match(due.html, /https:\/\/example\.test\/t\/pay/);
  assert.doesNotMatch(due.text, /改以 Email/);
  const late = renderB136RentMail({ ...ctx, kind: "rent_overdue" }, "https://example.test");
  assert.ok(late);
  assert.match(late.subject, /12 月帳單已過繳款日/);
  assert.match(late.text, /請聯絡測試公司。/);
  // Spec-Change: English rent reminders (adopted 2026-12-22). A language without approved text still gets nothing.
  for (const invalid of [{ email: null }, { balanceMinor: "0" }, { currency: "USD" }, { locale: "ja" }, { kind: "payment_confirmed" }])
    assert.equal(renderB136RentMail({ ...ctx, ...invalid }, "https://example.test"), null);
});

test("rent reminders fill every field in both languages, with and without contact details", async () => {
  const { renderB136RentMail } = await import("./b136-rent-mail");
  const zhFooter = footer;
  const enEnd = `This email was sent by Condola on behalf of Test Co. Condola is the software Test Co uses to manage rentals; it does not handle rent or deposits. For questions, please contact Test Co.\n\nYou can change your notification settings in Condola under "Notifications".\n\nCondola 租多啦 | Operated by 艾隆科技 Airon Tech (owner: 施振榮) | No. 38, Fuhou St., West Dist., Taichung City 403, Taiwan | service@condola.app | +886 975-317-990`;
  const url = "https://example.test/t/pay";
  const english = {
    rent_due: () => ["Condola | Your December bill is due on December 5, 2026",
      `A reminder from Test Co: NT$18,000 of your December bill is still unpaid. It is due on December 5, 2026.\n\nIf you've already paid, you can submit your payment details in Condola.`],
    rent_overdue: (contact: string) => ["Condola | Your December bill is past due",
      `A reminder from Test Co: NT$18,000 of your December bill is still unpaid. It was due on December 5, 2026.\n\nIf you've already paid, please submit your payment details in Condola so that Test Co can check the payment. ${contact ? `For questions about the payment, contact Test Co: ${contact}.` : "For questions, please contact Test Co."}`],
  };
  for (const kind of ["rent_due", "rent_overdue"] as const) for (const name of ["Alex", " ", null]) for (const [companyEmail, companyPhone, contact] of [
    [null, null, ""], ["office@example.test", null, "office@example.test"], ["office@example.test", "02-1234-5678", "02-1234-5678, office@example.test"],
  ] as const) {
    const ctx = { kind, email: "tenant@example.test", name, company: "Test Co", companyEmail, companyPhone, dueDate: "2026-12-05",
      periodStart: "2026-12-01", balanceMinor: "1800000", currency: "TWD", address: "Test address", unitLabel: null, roomLabel: null };
    const en = renderB136RentMail({ ...ctx, locale: "en" }, "https://example.test")!;
    const [subject, body] = english[kind](contact);
    assert.equal(en.subject, subject);
    assert.equal(en.text, `${name === "Alex" ? "Hello Alex," : "Hello,"}\n\n${body}\n\n[View payment](${url})\n\n${enEnd}`);
    const zh = renderB136RentMail({ ...ctx, locale: "zh-TW" }, "https://example.test")!;
    assert.ok(zh.text.endsWith(zhFooter));
    for (const mail of [en, zh]) for (const text of [mail.subject, mail.text, mail.html]) assert.doesNotMatch(text, /[{}]|undefined|null|NaN/);
    assert.ok(en.html.includes(`<a href="${url}">View payment</a>`));
  }
});

test("B136 G4 manager status lists only accepted channels; no-channel is actual absence", async () => {
 const { b136RentStatus } = await import("./b136-rent-status");
 const base = { line_sent: false, email_sent: false, line_bound: true, email_present: true, pending: false };
 assert.deepEqual(b136RentStatus({ ...base, line_sent: true, email_sent: true }),
  { status: "sent", channels: ["LINE", "Email"], label: "已發送提醒（LINE、Email）" });
 assert.equal(b136RentStatus({ ...base, line_sent: true })?.label, "已發送提醒（LINE）");
 assert.equal(b136RentStatus({ ...base, email_sent: true })?.label, "已發送提醒（Email）");
 assert.deepEqual(b136RentStatus({ ...base, line_bound: false, email_present: false }),
  { status: "no_channel", channels: [], label: "無法發送提醒：租客未綁定 LINE，也沒有 Email。" });
 assert.equal(b136RentStatus({ ...base, pending: true })?.label, "");
 assert.equal(b136RentStatus(base)?.label, "");
 assert.equal(b136RentStatus(null), null);
});

test("MGT-181 evidence copy pins the exact no-channel sentence and the LINE label the component tests import", async () => {
 const { reminderEvidenceCopy } = await import("../i18n/lanes/notification-center");
 const { tenantsCopy } = await import("../i18n/lanes/brand-v3-tenants");
 assert.equal(reminderEvidenceCopy["zh-TW"].no_channel, "無法發送提醒：租客未綁定 LINE，也沒有 Email。");
 assert.equal(tenantsCopy("zh-TW").line, "LINE");
});
