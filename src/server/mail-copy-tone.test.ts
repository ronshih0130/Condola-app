import assert from "node:assert/strict";
import test from "node:test";
import {
  leaseAdminMail, leaseTenantMail, overdueAdminMail, overdueTenantMail,
  signupConfirmMail, passwordResetMail,
} from "./mail-copy";

// PLT-57-AC3/AC6 — r16 tone (Ron 11/23; CoS 12/09).
// Synthetic inputs; no transport. The expected full rendered objects are from
// e6ef8d91 with only the pronoun changed, including links, HTML and footer.
const vars = {
  "name": "小林",
  "days": 30,
  "property": "信義路",
  "space": "2樓",
  "tenant": "小陳",
  "owner": "陳先生",
  "start": "2026年1月1日",
  "end": "2026年12月31日",
  "rent": "18,000",
  "url": "https://app.example.test/m/leases/lease-1",
  "address": "台北市信義路",
  "company": "安居物業",
  "contact": "02-1234-5678",
  "month": "2026年12月",
  "amount": "18,000",
  "due": "2026年12月5日"
};
const accountUrl = "https://example.invalid/confirm?token=synthetic&kind=fixture";
const renderers = {
  leaseAdminMail: () => leaseAdminMail(vars),
  leaseTenantMail: () => leaseTenantMail(vars),
  overdueAdminMail: () => overdueAdminMail(vars),
  overdueTenantMail: () => overdueTenantMail(vars),
  signupConfirmMail: () => signupConfirmMail(accountUrl),
  passwordResetMail: () => passwordResetMail(accountUrl),
  leaseTenantNoContact: () => leaseTenantMail({ ...vars, contact: "" }),
  overdueTenantNoContact: () => overdueTenantMail({ ...vars, contact: "" }),
};

const expected = {
  "leaseAdminMail": {
    "subject": "【租約到期提醒】信義路 2樓 將於 2026年12月31日 到期",
    "text": "小林 你好：\n\n以下租約將於 30 天後到期：\n\n- 物件：信義路 2樓\n- 租客：小陳\n- 屋主：陳先生\n- 租期：2026年1月1日 至 2026年12月31日\n- 月租：NT$18,000\n\n建議儘早和租客、屋主確認是否續約，並安排押金退還或點交時間。\n\n[查看租約](https://app.example.test/m/leases/lease-1)\n\n此信由租多啦依租約到期日自動寄出。如不想收到這類提醒，可在「帳號設定」關閉。\n\n租多啦 Condola｜營運者：艾隆科技 Airon Tech（負責人 施振榮）｜403 台中市西區府後街38號｜service@condola.app｜0975-317-990",
    "html": "<p>小林 你好：</p><p>以下租約將於 30 天後到期：</p><ul><li>物件：信義路 2樓</li><li>租客：小陳</li><li>屋主：陳先生</li><li>租期：2026年1月1日 至 2026年12月31日</li><li>月租：NT$18,000</li></ul><p>建議儘早和租客、屋主確認是否續約，並安排押金退還或點交時間。</p><p><a href=\"https://app.example.test/m/leases/lease-1\">查看租約</a></p><p>此信由租多啦依租約到期日自動寄出。如不想收到這類提醒，可在「帳號設定」關閉。</p><p>租多啦 Condola｜營運者：艾隆科技 Airon Tech（負責人 施振榮）｜403 台中市西區府後街38號｜service@condola.app｜0975-317-990</p>"
  },
  "leaseTenantMail": {
    "subject": "你的租約將於 2026年12月31日 到期",
    "text": "小林 你好：\n\n你承租的 台北市信義路 2樓，租約將於 2026年12月31日 到期。\n\n是否續約、退租或點交時間，請直接聯絡 安居物業：02-1234-5678。\n\n[查看我的租約](https://app.example.test/m/leases/lease-1)\n\n此信由租多啦代 安居物業 寄出。租多啦是管理公司使用的租賃管理軟體，不經手租金與押金；相關問題請洽 安居物業。\n\n租多啦 Condola｜營運者：艾隆科技 Airon Tech（負責人 施振榮）｜403 台中市西區府後街38號｜service@condola.app｜0975-317-990",
    "html": "<p>小林 你好：</p><p>你承租的 台北市信義路 2樓，租約將於 2026年12月31日 到期。</p><p>是否續約、退租或點交時間，請直接聯絡 安居物業：02-1234-5678。</p><p><a href=\"https://app.example.test/m/leases/lease-1\">查看我的租約</a></p><p>此信由租多啦代 安居物業 寄出。租多啦是管理公司使用的租賃管理軟體，不經手租金與押金；相關問題請洽 安居物業。</p><p>租多啦 Condola｜營運者：艾隆科技 Airon Tech（負責人 施振榮）｜403 台中市西區府後街38號｜service@condola.app｜0975-317-990</p>"
  },
  "overdueAdminMail": {
    "subject": "【繳款提醒】信義路 2樓 本期租金尚未繳清",
    "text": "小林 你好：\n\n以下帳單已過繳費日，系統尚未有繳款紀錄：\n\n- 物件：信義路 2樓\n- 租客：小陳\n- 帳單期間：2026年12月\n- 應繳金額：NT$18,000\n- 繳費日：2026年12月5日（已逾期 30 天）\n\n如果租客已經付款，請到「租金總覽」新增繳款紀錄，就不會再提醒。\n\n[查看帳單](https://app.example.test/m/leases/lease-1)\n\n此信由租多啦依帳單繳費日自動寄出。可在「帳號設定」關閉此類提醒。\n\n租多啦 Condola｜營運者：艾隆科技 Airon Tech（負責人 施振榮）｜403 台中市西區府後街38號｜service@condola.app｜0975-317-990",
    "html": "<p>小林 你好：</p><p>以下帳單已過繳費日，系統尚未有繳款紀錄：</p><ul><li>物件：信義路 2樓</li><li>租客：小陳</li><li>帳單期間：2026年12月</li><li>應繳金額：NT$18,000</li><li>繳費日：2026年12月5日（已逾期 30 天）</li></ul><p>如果租客已經付款，請到「租金總覽」新增繳款紀錄，就不會再提醒。</p><p><a href=\"https://app.example.test/m/leases/lease-1\">查看帳單</a></p><p>此信由租多啦依帳單繳費日自動寄出。可在「帳號設定」關閉此類提醒。</p><p>租多啦 Condola｜營運者：艾隆科技 Airon Tech（負責人 施振榮）｜403 台中市西區府後街38號｜service@condola.app｜0975-317-990</p>"
  },
  "overdueTenantMail": {
    "subject": "2026年12月 租金繳費提醒",
    "text": "小林 你好：\n\n你 台北市信義路 2樓 的 2026年12月 帳單，繳費日為 2026年12月5日，目前尚未有繳款紀錄：\n\n- 應繳金額：NT$18,000\n\n如果你已經付款，請忽略此信，或在租客頁「回報已付款」，方便管理公司核對。\n請與管理公司確認繳款：安居物業，02-1234-5678。\n\n[查看帳單](https://app.example.test/m/leases/lease-1)\n\n此信由租多啦代 安居物業 寄出。租多啦是管理公司使用的租賃管理軟體，不經手租金與押金。\n\n租多啦 Condola｜營運者：艾隆科技 Airon Tech（負責人 施振榮）｜403 台中市西區府後街38號｜service@condola.app｜0975-317-990",
    "html": "<p>小林 你好：</p><p>你 台北市信義路 2樓 的 2026年12月 帳單，繳費日為 2026年12月5日，目前尚未有繳款紀錄：</p><ul><li>應繳金額：NT$18,000</li></ul><p>如果你已經付款，請忽略此信，或在租客頁「回報已付款」，方便管理公司核對。<br>請與管理公司確認繳款：安居物業，02-1234-5678。</p><p><a href=\"https://app.example.test/m/leases/lease-1\">查看帳單</a></p><p>此信由租多啦代 安居物業 寄出。租多啦是管理公司使用的租賃管理軟體，不經手租金與押金。</p><p>租多啦 Condola｜營運者：艾隆科技 Airon Tech（負責人 施振榮）｜403 台中市西區府後街38號｜service@condola.app｜0975-317-990</p>"
  },
  "signupConfirmMail": {
    "subject": "請確認你的租多啦 Condola 帳號",
    "text": "你好：\n\n請在 60 分鐘內點下方按鈕確認你的電子郵件，完成租多啦帳號註冊。\n\n[確認電子郵件](https://example.invalid/confirm?token=synthetic&kind=fixture)\n\n如果不是你本人註冊，請忽略這封信。\n\n租多啦 Condola 只提供管理軟體，不經手任何款項。\n\n租多啦 Condola｜營運者：艾隆科技 Airon Tech（負責人 施振榮）｜403 台中市西區府後街38號｜service@condola.app｜0975-317-990",
    "html": "<p>你好：</p><p>請在 60 分鐘內點下方按鈕確認你的電子郵件，完成租多啦帳號註冊。</p><p><a href=\"https://example.invalid/confirm?token=synthetic&amp;kind=fixture\">確認電子郵件</a></p><p>如果不是你本人註冊，請忽略這封信。</p><p>租多啦 Condola 只提供管理軟體，不經手任何款項。</p><p>租多啦 Condola｜營運者：艾隆科技 Airon Tech（負責人 施振榮）｜403 台中市西區府後街38號｜service@condola.app｜0975-317-990</p>"
  },
  "passwordResetMail": {
    "subject": "重設你的租多啦密碼",
    "text": "你好：\n\n我們收到重設租多啦帳號密碼的申請。請在 60 分鐘內點下方連結設定新密碼：\n\n[設定新密碼](https://example.invalid/confirm?token=synthetic&kind=fixture)\n\n如果不是你本人申請，請忽略此信，你的密碼不會改變。\n\n租多啦 Condola 只提供管理軟體，不經手任何款項。\n\n租多啦 Condola｜營運者：艾隆科技 Airon Tech（負責人 施振榮）｜403 台中市西區府後街38號｜service@condola.app｜0975-317-990",
    "html": "<p>你好：</p><p>我們收到重設租多啦帳號密碼的申請。請在 60 分鐘內點下方連結設定新密碼：</p><p><a href=\"https://example.invalid/confirm?token=synthetic&amp;kind=fixture\">設定新密碼</a></p><p>如果不是你本人申請，請忽略此信，你的密碼不會改變。</p><p>租多啦 Condola 只提供管理軟體，不經手任何款項。</p><p>租多啦 Condola｜營運者：艾隆科技 Airon Tech（負責人 施振榮）｜403 台中市西區府後街38號｜service@condola.app｜0975-317-990</p>"
  },
  "leaseTenantNoContact": {
    "subject": "你的租約將於 2026年12月31日 到期",
    "text": "小林 你好：\n\n你承租的 台北市信義路 2樓，租約將於 2026年12月31日 到期。\n\n請聯絡安居物業。\n\n[查看我的租約](https://app.example.test/m/leases/lease-1)\n\n此信由租多啦代 安居物業 寄出。租多啦是管理公司使用的租賃管理軟體，不經手租金與押金；相關問題請洽 安居物業。\n\n租多啦 Condola｜營運者：艾隆科技 Airon Tech（負責人 施振榮）｜403 台中市西區府後街38號｜service@condola.app｜0975-317-990",
    "html": "<p>小林 你好：</p><p>你承租的 台北市信義路 2樓，租約將於 2026年12月31日 到期。</p><p>請聯絡安居物業。</p><p><a href=\"https://app.example.test/m/leases/lease-1\">查看我的租約</a></p><p>此信由租多啦代 安居物業 寄出。租多啦是管理公司使用的租賃管理軟體，不經手租金與押金；相關問題請洽 安居物業。</p><p>租多啦 Condola｜營運者：艾隆科技 Airon Tech（負責人 施振榮）｜403 台中市西區府後街38號｜service@condola.app｜0975-317-990</p>"
  },
  "overdueTenantNoContact": {
    "subject": "2026年12月 租金繳費提醒",
    "text": "小林 你好：\n\n你 台北市信義路 2樓 的 2026年12月 帳單，繳費日為 2026年12月5日，目前尚未有繳款紀錄：\n\n- 應繳金額：NT$18,000\n\n如果你已經付款，請忽略此信，或在租客頁「回報已付款」，方便管理公司核對。\n請聯絡安居物業。\n\n[查看帳單](https://app.example.test/m/leases/lease-1)\n\n此信由租多啦代 安居物業 寄出。租多啦是管理公司使用的租賃管理軟體，不經手租金與押金。\n\n租多啦 Condola｜營運者：艾隆科技 Airon Tech（負責人 施振榮）｜403 台中市西區府後街38號｜service@condola.app｜0975-317-990",
    "html": "<p>小林 你好：</p><p>你 台北市信義路 2樓 的 2026年12月 帳單，繳費日為 2026年12月5日，目前尚未有繳款紀錄：</p><ul><li>應繳金額：NT$18,000</li></ul><p>如果你已經付款，請忽略此信，或在租客頁「回報已付款」，方便管理公司核對。<br>請聯絡安居物業。</p><p><a href=\"https://app.example.test/m/leases/lease-1\">查看帳單</a></p><p>此信由租多啦代 安居物業 寄出。租多啦是管理公司使用的租賃管理軟體，不經手租金與押金。</p><p>租多啦 Condola｜營運者：艾隆科技 Airon Tech（負責人 施振榮）｜403 台中市西區府後街38號｜service@condola.app｜0975-317-990</p>"
  }
};

for (const kind of Object.keys(renderers) as (keyof typeof renderers)[]) {
  test(`r16 ${kind}: all copy is unchanged except the pronoun`, () => {
    const mail = renderers[kind]();
    for (const part of [mail.subject, mail.text, mail.html]) {
      assert.doesNotMatch(part, /您/);
    }
    assert.deepEqual(mail, expected[kind]);
  });
}
