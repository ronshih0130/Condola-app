import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { ticketRelayCopy } from "./lanes/brand-v3-ticket-relay";
import { brandV3TenantPayCopy } from "./lanes/brand-v3-tenant-pay";
import { vendorTokenCopy } from "./lanes/brand-v3-vendor-token";
import { vendorCaseCopy } from "./lanes/brand-v3-vendor-case";
import { moneyPageCopy } from "./lanes/brand-v3-money";
import { tenantPaymentHistoryCopy } from "./tenant-payment-history";
import r16ReplacedPending from "../../config/exemptions/r16-replaced-pending.json";
import r16RulePending from "../../config/exemptions/r16-rule-pending.json";

const root = fileURLToPath(new URL("../..", import.meta.url));

// Ron 2026-11-13 terminology decision: 「收款」 only in the manager nav name and the owner/vendor own-status strings
// (exact allowlists below); 收租 and 代收 are banned phrases everywhere; Condola is never the subject of 收款.
const FORBIDDEN = ["房東", "房客", "收款", "收租", "代收", "即將推出", "測試模式", "範例沙盒", "示範", "欠租", "本月實收"];

const PHRASES = [
  "🧪 測試模式",
  "範例沙盒",
  "這裡不會實際傳送 LINE 訊息",
  "收入是已確認的收款",
  "待確認收款",
  "以 LINE 身分驗證",
];

const SKIP_DIRS = new Set(["node_modules", ".next", ".open-next", ".git", "coverage", "playwright-report", "test-results", ".wrangler", "out", "dist"]);

function read(path: string) {
  return readFileSync(path, "utf8");
}

function decode(source: string) {
  return source.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function sourceFiles() {
  const out: string[] = [];
  // Verbatim 內政部 contract text, including the required 「二房東」 note. Not product copy.
  const officialLease = join(root, "src", "assets", "leases") + sep;
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (path.startsWith(officialLease)) continue;
      if (/\.test\.tsx?$|\.spec\.tsx?$/.test(entry.name)) continue;
      if (/\.(ts|tsx|json)$/.test(entry.name)) out.push(path);
    }
  };
  walk(join(root, "src"));
  return out;
}

// Approved manager-area exception: one exact property in its owning lane only.
// S2-custodian / MGT-83 AC6: one approved sentence about the time of deposit collection.
function withoutCustodianNote(source: string, rel: string) {
  const exact = 'ownerNote: "保管方依收款當時的設定。之後改設定，只影響之後收的押金。"';
  return rel === "src/i18n/lanes/brand-v3-custodian.ts" && source.split(exact).length === 2
    ? source.replace(exact, exact.replace("收款", "")) : source;
}
test("S2-custodian note exception is exact and lane-local", () => {
  const lane = "src/i18n/lanes/brand-v3-custodian.ts";
  const exact = 'ownerNote: "保管方依收款當時的設定。之後改設定，只影響之後收的押金。"';
  assert.doesNotMatch(withoutCustodianNote(exact, lane), /收款/);
  assert.equal(withoutCustodianNote(exact + exact, lane), exact + exact);
  assert.equal(withoutCustodianNote(exact, "src/i18n/lanes/other.ts"), exact);
});

function withoutManagerAreaName(source: string, rel: string) {
  const exact = /^    money: "收款",$/gm;
  if (rel !== "src/i18n/lanes/brand-v3.ts" || [...source.matchAll(exact)].length !== 1) return source;
  return source.replace(exact, '    money: "",');
}

// PR-018 / PR-019 P52: exact approved report section names only. Do not exempt
// the containing file, the banned substring globally, or duplicate/extended values.
function withoutApprovedReportRentNames(source: string, rel: string) {
  if (rel !== "src/i18n/lanes/brand-v3-report.ts") return source;
  for (const exact of [/^    earlyRent: "預收租金",$/gm, /^    earlyRentHeading: "另外列：預收租金",$/gm]) {
    if ([...source.matchAll(exact)].length === 1) source = source.replace(exact, "");
  }
  return source;
}

// Round 33: 07-brand/brand-3.0-1113/stories.md, MGT-110-AC10 (P52, 2026-11-26).
// MGT-110 R3-DEP: 10-product/moneyflow-followups-1111/screens.md, dep-record proof label.
// Only complete literals / link text in this file; the extended optional label is not approved here.
function withoutApprovedDepositCopy(source: string, rel: string) {
  if (rel !== "src/components/v3/deposit/deposit.tsx") return source;
  for (const [exact, count] of [
    ['"更正收款紀錄"', 1], // Round 33 correction sheet title.
    ['"作廢此筆收款紀錄？"', 1], // Round 33 void confirmation.
    ['"收款紀錄"', 1], // Brand 4.0: the heading above the payments (hub brand-4.0/wave6 x-dep*, x-desktop-deposit).
    [">收款證明</a>", 3], // MGT-110 R3-DEP proof links, including history.
    ['"收款證明"', 1], // MGT-110 R3-DEP proof filename fallback.
    ['>收款證明（選填）<', 1], // Round 33 frames (brand-3.0.html 「第三十三輪」, approved 2026-11-28): the optional proof field label.
  ] as const) {
    if (source.split(exact).length - 1 === count) source = source.split(exact).join(exact.replace("收款", ""));
  }
  return source;
}

// PENDING-RON PR-016 (Ron 2026-11-15 11:42 PT): exact owner/vendor own-status strings, in their own lane only.
const OWN_STATUS_LANE = "src/i18n/lanes/brand-v3-own-status.ts";
// B-063 adds two approved vendor empty-state strings (VEN-14-AC4 V-EMPTY; V-RECV empty, PR-018).
// Spec-Change: hub tone-formal-r16.md § 第 16b 輪 (Ron 2026-11-30 「A 全部照建議改 (Recommended)」): the proxy-done line is
// 「已代{屋主}記下此筆收款。」 (was 這筆). The same single exact entry in the same lane, swapped, not widened.
const OWN_STATUS_EXACT = ["代屋主確認收款", "收款帳戶是屋主的，你只是代他在系統裡記下「已收到」，不是代他收錢。", "已代{屋主}記下此筆收款。", "收款", "待收款", "待收款紀錄",
  "目前沒有未結案件，也沒有待收款。免下載 App，用這個網頁就行。", "尚無待收款紀錄"];
function withoutOwnStatus(source: string, rel: string) {
  if (rel !== OWN_STATUS_LANE) return source;
  let out = source;
  for (const exact of OWN_STATUS_EXACT) out = out.split(`"${exact}"`).join('""');
  return out;
}

// GS-32 rec-type1-preview: the approved vendor-frontend-1112 primary (VEN-21-AC4, rec-preview), exact, in its own lane only.
const VENDOR_DOCS_LANE = "src/i18n/lanes/brand-v3-vendor-docs.ts";
function withoutVendorDocsIssue(source: string, rel: string) {
  if (rel !== VENDOR_DOCS_LANE) return source;
  const exact = /^    issue: "確認已全額收款並開立", close: "關閉",$/gm;
  return [...source.matchAll(exact)].length === 1 ? source.replace(exact, '    issue: "", close: "關閉",') : source;
}

// PR-018 (Ron 2026-11-15, round 5 strings approved as written): the R5-ADD maintenance role description names the
// manager 「收款」 area (the exempt nav name above). Exactly one line in the R5-TEAM lane only (MGT-133-AC2/AC3).
const R5_TEAM_LANE = "src/i18n/lanes/brand-v3-r5-team.ts";
function withoutR5TeamRole(source: string, rel: string) {
  if (rel !== R5_TEAM_LANE) return source;
  const exact = /^    roleMaintenance: "處理報修、聯絡租客；看不到收款和報表。",$/gm;
  return [...source.matchAll(exact)].length === 1 ? source.replace(exact, '    roleMaintenance: "",') : source;
}

// B-125 R16-TONE 繳款與帳務: one exact approved stop-collection note, in its v3 lane only.
const STOP_NOTE_LANE = "src/i18n/lanes/brand-v3-lease-end.ts";
const STOP_NOTE = '    ? "此筆將不再計入應收款項。租客會看到此筆已停止收取，但看不到原因。"';
function withoutV3StopNote(source: string, rel: string) {
  if (rel !== STOP_NOTE_LANE || source.split(STOP_NOTE).length !== 2) return source;
  return source.replace(STOP_NOTE + "\n", "\n");
}

// B-129 PLT-57-AC1/AC3: 07-brand/brand-3.0-1113/grill-r26-email-copy.md Q2 A #3.
// Keep the approved sentence and CTA verbatim; exempt each complete source line only once.
function withoutR26ReminderCopy(source: string, rel: string) {
  if (rel !== "src/server/b129-reminder-copy.ts") return source;
  for (const exact of [
    "如租客已繳款，請至「收款」記錄或確認，即不再提醒。",
    '[查看收款]({url})`, { ...v, place: [v.property, v.space].filter(Boolean).join(" ") });',
  ]) {
    if (source.split(exact).length !== 2) continue;
    source = source.split("\n").map(line => line === exact ? "" : line).join("\n");
  }
  return source;
}

// MGT-169 R35-BILL-DONE (07-brand/brand-3.0-1113/screens.md § Round 35; stories.md MGT-169-AC7; Ron 2026-11-29
// 「A 全部核准 (Recommended)」): the outline button 「前往收款」, one exact line in its lane only.
function withoutR35ToMoney(source: string, rel: string) {
  const exact = '  toMoney: "前往收款",';
  if (rel !== "src/i18n/lanes/brand-v3-mgt169.ts" || source.split(exact).length !== 2) return source;
  return source.split("\n").map(line => line === exact ? "" : line).join("\n");
}

// 確認已繳款: whose account the payment goes to. Ron used the word 「收款人」 for this row himself (2026-12-28, via the
// Chief of Staff). One exact entry in the panel's own lane.
function withoutPayeeRow(source: string, rel: string) {
  const exact = 'payee: "收款人",';
  return rel === "src/i18n/lanes/brand-v3-pay-confirm.ts" && source.split(exact).length === 2 ? source.replace(exact, 'payee: "",') : source;
}
test("the 收款人 exception is one exact entry in the confirm panel's lane", () => {
  const lane = "src/i18n/lanes/brand-v3-pay-confirm.ts", exact = 'payee: "收款人",';
  assert.doesNotMatch(withoutPayeeRow(exact, lane), /收款/);
  assert.equal(withoutPayeeRow(exact + exact, lane), exact + exact);
  assert.equal(withoutPayeeRow('payee: "收款人姓名",', lane), 'payee: "收款人姓名",');
  assert.equal(withoutPayeeRow(exact, "src/i18n/lanes/other.ts"), exact);
});

// Spec-Change: copy audit Ruling 3, Z6. Only these complete, Ron-approved
// rent-received values are exempt from the substring 收租 (not the verb 收租).
const C2_RENT_RECEIVED: Record<string, string> = {
  s_08b662f: "報表內容：實收租金（依您確認的繳款）、代管費、代墊費用與收據。押金另列，不計入收入。",
  s_d237544: "實收租金百分比",
  i_fee_pct: "實收租金 {pct}%",
  i_fee_hybrid: "實收租金 {pct}%，最低 {amount}",
  i_w20: "屋主月結報表：實收租金、管理費、代墊支出、應付屋主。",
};
// RD-03 / MGT-60-AC1 authorizes this one complete statement label.
function approvedCollectedCharges(file: string, key: string, value: string) {
  return file === "src/i18n/zh-TW.json" && key === "i_stmt_collected_charges" && value === "代收水電及其他費用";
}

test("RD-03 limits the 代收 exception to one exact Traditional Chinese statement label", () => {
  const file = "src/i18n/zh-TW.json", key = "i_stmt_collected_charges", label = "代收水電及其他費用";
  assert.ok(approvedCollectedCharges(file, key, label));
  assert.equal(approvedCollectedCharges("src/i18n/en.json", key, label), false);
  assert.equal(approvedCollectedCharges(file, "i_other_income", label), false);
  assert.equal(approvedCollectedCharges(file, key, label + "代收"), false);
});

function hitsFor(words: string[]) {
  const hits: string[] = [];
  for (const file of sourceFiles()) {
    const rel = relative(root, file);
    const text = withoutPayeeRow(withoutR35ToMoney(withoutR26ReminderCopy(withoutR5TeamRole(withoutVendorDocsIssue(withoutApprovedReportRentNames(withoutOwnStatus(withoutManagerAreaName(withoutV3StopNote(withoutApprovedDepositCopy(withoutCustodianNote(decode(read(file)), rel), rel), rel), rel), rel), rel), rel), rel), rel), rel), rel);
    if (file.endsWith(".json")) {
      const data = JSON.parse(text) as Record<string, unknown>;
      for (const [key, value] of Object.entries(data)) {
        const rendered = String(value);
        for (const word of words) {
          if (word === "代收" && approvedCollectedCharges(rel, key, rendered)) continue;
          if (word === "收租" && rel === "src/i18n/zh-TW.json" && C2_RENT_RECEIVED[key] === rendered) continue;
          if (rendered.includes(word)) hits.push(`${rel} ${key}: ${word}`);
        }
      }
      continue;
    }
    text.split("\n").forEach((line, index) => {
      for (const word of words) {
        if (line.includes(word)) hits.push(`${rel}:${index + 1}: ${word}`);
      }
    });
  }
  return hits;
}

test("rendered and i18n copy omit forbidden landlord, payment, and demo words", () => {
  assert.deepEqual(hitsFor(FORBIDDEN), []);
});

// PLT-57-AC1/AC3 edge case: Round 26 Q2 A approves these manager-area references,
// once each in the reminder template only; duplicates, edits and other files remain forbidden.
test("B-129 PLT-57-AC1/AC3: reminder exceptions are exact, single-occurrence and file-scoped", () => {
  const lane = "src/server/b129-reminder-copy.ts";
  const approved = [
    "如租客已繳款，請至「收款」記錄或確認，即不再提醒。",
    '[查看收款]({url})`, { ...v, place: [v.property, v.space].filter(Boolean).join(" ") });',
  ];
  for (const exact of approved) {
    assert.equal(withoutR26ReminderCopy(exact + "\n", lane).includes("收款"), false);
    for (const source of [exact + "\n" + exact + "\n", "extended" + exact + "\n",
      exact + "extended\n", exact.replace("收款", "收款紀錄") + "\n",
      exact + "\nconst other = \"收款\";", exact + "\n" + exact + "extended\n"]) {
      assert.equal(withoutR26ReminderCopy(source, lane).includes("收款"), true, source);
    }
    for (const other of ["src/server/mail-copy.ts", "src/i18n/lanes/brand-v3.ts"]) {
      assert.equal(withoutR26ReminderCopy(exact + "\n", other).includes("收款"), true, other);
    }
  }
  const source = read(join(root, lane));
  for (const exact of approved) assert.equal(source.split(exact).length - 1, 1);
  assert.equal(withoutR26ReminderCopy(source, lane).includes("收款"), false);
});

test("retired sandbox and payment phrases stay out of rendered copy", () => {
  assert.deepEqual(hitsFor(PHRASES), []);
});

test("sandbox chrome uses the sample company, the amber banner, and a native switcher", () => {
  const zh = JSON.parse(read(join(root, "src/i18n/zh-TW.json"))) as Record<string, string>;
  assert.equal(zh.i_sandbox_banner, "範例環境：資料僅供練習，不會出現在正式公司");
  assert.equal(zh.i_sandbox_back, "回到正式公司");
  assert.equal(zh.i_sandbox_suffix, "（範例）");
  assert.equal(zh.i_sandbox_company, "範例公司");
  assert.equal(zh.i_report_hint.startsWith("收入是已確認的繳款"), true);
  const chrome = read(join(root, "src/components/chrome.tsx"));
  assert.doesNotMatch(chrome, /demo-badge|i_demo_only|示範/);
  assert.match(chrome, /<details className="org-switch">/);
  assert.match(chrome, /<summary className="org-toggle" data-testid="org-switch">/);
  assert.match(chrome, /data-testid="org-pick-sandbox"/);
  assert.match(chrome, /sandbox \? t\("i_sandbox_company"\) : firm/);
  assert.doesNotMatch(chrome, /i_sandbox_suffix/);
  assert.doesNotMatch(chrome, /EnvSwitch|env-switch|useState/);
  const layout = read(join(root, "src/app/layout.tsx"));
  assert.doesNotMatch(layout, /EnvSwitch|env-switch/);
  const banner = read(join(root, "src/components/env-mode.tsx"));
  assert.match(banner, /i_sandbox_banner/);
  assert.match(banner, /i_sandbox_back/);
  assert.doesNotMatch(banner, /function EnvSwitch|env-switch/);
});

test("login, an empty live company, the sidebar, and audit use the live-company wording", () => {
  const zh = JSON.parse(read(join(root, "src/i18n/zh-TW.json"))) as Record<string, string>;
  assert.equal(zh.i_dash_first, "新增第一個物件");
  assert.equal(zh.i_dash_sample, "先看看範例公司");
  assert.equal(zh.i_login_invite_lead, "還沒有帳號？");
  assert.equal(zh.i_login_signup, "免費註冊");
  assert.equal(zh.i_login_invite_tail, undefined);
  assert.equal(zh.i_login_invite, "還沒有帳號？免費註冊");
  assert.equal(`${zh.i_login_invite_lead}${zh.i_login_signup}`, "還沒有帳號？免費註冊");
  const en = JSON.parse(read(join(root, "src/i18n/en.json"))) as Record<string, string>;
  assert.equal(en.i_login_invite_tail, undefined);
  assert.equal(en.i_login_invite, "No account yet? Sign up free");
  assert.equal(zh.i_nav_inbox, "待確認繳款");
  assert.equal(zh.i_audit_ev_line_sign_in, "租客登入");
  assert.equal(zh.i_audit_rec_line, "邀請連結");
  assert.equal(zh.i_sandbox_suffix, "（範例）");
  assert.equal(zh.i_settings_plan, "方案：免費方案依官網公告・設計夥伴合作期間免費");
  assert.equal(zh.i_outstanding, "未繳清租客");
  assert.equal(zh.i_receipt, "收據（範例檔名）");
  assert.equal(zh.i_pick_room_type, "請選擇房型");
  const dash = read(join(root, "src/components/dashboard-content.tsx"));
  assert.match(dash, /i_outstanding/);
  assert.doesNotMatch(dash, /未收款/);
  const statements = read(join(root, "src/app/m/statements/page.tsx"));
  assert.match(statements, /i_receipt/);
  assert.doesNotMatch(statements, /示範檔名/);
  assert.match(dash, /!setup\.hasUnits/);
  assert.match(dash, /<EmptyState id="DASH"/);
  assert.doesNotMatch(dash, /i_dash_step[123]|i_empty/);
  const emptyActions = read(join(root, "src/lib/empty-cta.ts"));
  assert.match(emptyActions, /es_DASH_sample/);
  assert.match(emptyActions, /\/api\/env\?set=sandbox&next=\/m/);
  const settings = read(join(root, "src/app/m/settings/page.tsx"));
  assert.match(settings, /data-testid="settings-plan"/);
  assert.match(settings, /i_settings_plan/);
  assert.doesNotMatch(settings, /i_price_upgrade/);
  const login = read(join(root, "src/app/login/page.tsx"));
  assert.match(login, /href="\/signup" data-testid="login-signup"/);
  assert.doesNotMatch(login, /先在測試模式試用全部功能/);
  const banner = read(join(root, "src/components/env-mode.tsx"));
  assert.doesNotMatch(banner, /🧪|測試模式|示範/);
  assert.doesNotMatch(banner, /GoLiveForm|actionGoLive|i_golive_|開始正式使用/);
  assert.match(banner, /i_sandbox_banner/);
  assert.equal("i_golive_start" in zh, false);
  assert.equal("i_admin_pause" in zh, false);
  assert.equal(zh.i_audit_ev_go_live, "開始正式使用");
  const audit = read(join(root, "src/app/m/audit/page.tsx"));
  assert.match(audit, /event !== "go_live"/);
  assert.doesNotMatch(audit, /line_sign_in|line_account_links/);
  const signIn = read(join(root, "src/server/auth-actions.ts"));
  assert.match(signIn, /clearStoredEnvChoice\(jar\)/);
  const surfaces = [
    "src/app/m/account/page.tsx",
    "src/app/m/settings/page.tsx",
    "src/app/m/audit/page.tsx",
    "src/components/audit-log.tsx",
    "src/components/env-mode.tsx",
    "src/components/chrome.tsx",
  ];
  const renderedKeys = [
    "i_footer",
    "i_login_footer",
    "i_price_footer",
    "i_nav_inbox",
    "i_audit_ev_line_sign_in",
    "i_audit_rec_line",
    "i_dash_first",
    "i_dash_sample",
    "i_login_invite",
    "i_login_invite_lead",
    "i_login_signup",
    "i_sandbox_banner",
    "i_sandbox_suffix",
    "i_sandbox_plan",
    "i_rules_note",
  ];
  for (const rel of surfaces) {
    const text = read(join(root, rel)).split("LINE @644odqoe").join("");
    assert.equal(text.includes("LINE"), false, rel);
    assert.equal(text.includes("待確認收款"), false, rel);
    assert.equal(text.includes("🧪 測試模式"), false, rel);
  }
  for (const key of renderedKeys) {
    const stripped = String(zh[key]).split("LINE @644odqoe").join("");
    assert.equal(stripped.includes("LINE"), false, key);
    assert.equal(stripped.includes("待確認收款"), false, key);
    assert.equal(stripped.includes("示範"), false, key);
    assert.equal(stripped.includes("測試模式"), false, key);
  }
});

test("tenant pages drop the LINE demo sentence and never say 示範, 測試模式, or 即將推出", () => {
  const zh = JSON.parse(read(join(root, "src/i18n/zh-TW.json"))) as Record<string, string>;
  const en = JSON.parse(read(join(root, "src/i18n/en.json"))) as Record<string, string>;
  const banned = ["示範", "測試模式", "即將推出", "LINE 登入與推播"];
  const tenantDir = join(root, "src/app/t");
  const files = readdirSync(tenantDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".tsx"))
    .map((entry) => join(entry.parentPath ?? tenantDir, entry.name));
  assert.ok(files.some((file) => file.endsWith(`${join("t", "layout.tsx")}`)));
  const keys = new Set<string>();
  for (const file of files) {
    const text = read(file);
    for (const word of banned) assert.equal(text.includes(word), false, `${file} ${word}`);
    assert.doesNotMatch(text, /i_line_stub|line-stub|showDemoLineCopy/);
    assert.equal(text.includes("@644odqoe"), false, file);
    assert.equal(text.includes("LINE_SUPPORT_CONTACT"), false, file);
    for (const match of text.matchAll(/from\s+"(@\/[^"]+|\.\.?\/[^"]+)"/g)) {
      const spec = match[1];
      const base = spec.startsWith("@/") ? join(root, "src", spec.slice(2)) : join(dirname(file), spec);
      const imported = [".tsx", ".ts", "/index.tsx", "/index.ts"].map((suffix) => base + suffix).find((path) => existsSync(path));
      if (!imported) continue;
      const source = read(imported);
      assert.equal(source.includes("@644odqoe"), false, imported);
      assert.equal(source.includes("LINE_SUPPORT_CONTACT"), false, imported);
    }
    for (const match of text.matchAll(/\bt\(\s*"([^"]+)"/g)) keys.add(match[1]);
  }
  assert.ok(keys.has("i_rich_pay"));
  assert.ok(keys.has("i_pay_direct"));
  for (const key of keys) {
    for (const catalog of [zh, en]) {
      const value = catalog[key];
      assert.equal(typeof value, "string", key);
      for (const word of banned) assert.equal(value.includes(word), false, `${key} ${word}`);
      assert.equal(value.includes("@644odqoe"), false, key);
    }
  }
  for (const catalog of [zh, en]) {
    assert.equal("i_line_stub" in catalog, false);
    for (const value of Object.values(catalog)) {
      assert.equal(String(value).includes("LINE 登入與推播"), false);
    }
  }
});

test("the build stamps a short git SHA into the staff footer and /api/version", () => {
  const config = read(join(root, "next.config.ts"));
  assert.match(config, /NEXT_PUBLIC_BUILD_SHA/);
  assert.match(config, /git rev-parse --short=7 HEAD/);
  const layout = read(join(root, "src/app/m/layout.tsx"));
  assert.match(layout, /data-testid="build-sha"/);
  assert.match(layout, /BUILD_SHA/);
  const route = read(join(root, "src/app/api/version/route.ts"));
  assert.match(route, /sha: BUILD_SHA/);
});


test("PLT-49-AC4: only the exact single manager navigation area value is exempt", () => {
  const lane = "src/i18n/lanes/brand-v3.ts";
  const allowed = '    money: "收款",';
  assert.equal(withoutManagerAreaName(allowed, lane).includes("收款"), false);
  for (const source of [allowed + "\n" + allowed, '    other: "收款",', '    money: "待收款",', '    money: "收款紀錄",', allowed + ' // 收款', 'const text = "收款";']) {
    assert.equal(withoutManagerAreaName(source, lane).includes("收款"), true, source);
  }
  assert.equal(withoutManagerAreaName(allowed, "src/i18n/zh-TW.json").includes("收款"), true);
  const source = read(join(root, lane));
  assert.equal([...source.matchAll(/收款/g)].length, 1);
  assert.equal(withoutManagerAreaName(source, lane).includes("收款"), false);
  assert.deepEqual(hitsFor(FORBIDDEN), []);
});

test("PR-019: only exact approved early-rent names in the report lane are exempt", () => {
  const lane = "src/i18n/lanes/brand-v3-report.ts";
  for (const allowed of ['    earlyRent: "預收租金",', '    earlyRentHeading: "另外列：預收租金",']) {
    assert.equal(withoutApprovedReportRentNames(allowed, lane).includes("收租"), false);
    for (const source of [allowed + "\n" + allowed, allowed + " // 收租", allowed.replace("預收租金", "預收租金紀錄"),
      allowed.replace("earlyRent", "other"), 'const text = "收租";', allowed + '\n    other: "收租",']) {
      assert.equal(withoutApprovedReportRentNames(source, lane).includes("收租"), true, source);
    }
    assert.equal(withoutApprovedReportRentNames(allowed, "src/i18n/lanes/brand-v3.ts").includes("收租"), true);
  }
  assert.deepEqual(hitsFor(FORBIDDEN), []);
});

test("PR-016: the owner/vendor own-status lane holds exactly the approved 「收款」 strings, each once, and nothing else with 收款", () => {
  const source = read(join(root, OWN_STATUS_LANE));
  for (const exact of OWN_STATUS_EXACT) assert.equal(source.split(`"${exact}"`).length - 1, 1, exact);
  const stripped = withoutOwnStatus(decode(source), OWN_STATUS_LANE).replace(/^\s*\/\/.*$/gm, "");
  assert.equal(stripped.includes("收款"), false, "only the exact approved literals may contain 收款");
  // The exemption is file-scoped: the same literal elsewhere is still a hit.
  assert.equal(withoutOwnStatus('"代屋主確認收款"', "src/i18n/lanes/brand-v3.ts").includes("收款"), true);
});


test("GS-32 exemption covers exactly one approved line in the vendor-docs lane", () => {
  const lane = read(join(root, VENDOR_DOCS_LANE));
  assert.equal(withoutVendorDocsIssue(lane, VENDOR_DOCS_LANE).includes("收款"), false);
  assert.equal(withoutVendorDocsIssue('    issue: "確認已全額收款並開立", close: "關閉",', "src/i18n/lanes/brand-v3.ts").includes("收款"), true);
  assert.equal(withoutVendorDocsIssue('    other: "確認已全額收款並開立",', VENDOR_DOCS_LANE).includes("收款"), true);
});

test("PR-018 R5-TEAM exemption covers exactly the approved maintenance role description, in its lane only", () => {
  const allowed = '    roleMaintenance: "處理報修、聯絡租客；看不到收款和報表。",';
  assert.equal(withoutR5TeamRole(allowed, R5_TEAM_LANE).includes("收款"), false);
  for (const source of [allowed + "\n" + allowed, allowed + " // 收款", allowed.replace("roleMaintenance", "other"), 'const text = "收款";', allowed.replace("報表。", "報表和收款。")]) {
    assert.equal(withoutR5TeamRole(source, R5_TEAM_LANE).includes("收款"), true, source);
  }
  assert.equal(withoutR5TeamRole(allowed, "src/i18n/lanes/brand-v3.ts").includes("收款"), true);
  const lane = read(join(root, R5_TEAM_LANE));
  assert.equal([...lane.matchAll(/收款/g)].length, 1);
  assert.equal(withoutR5TeamRole(lane, R5_TEAM_LANE).includes("收款"), false);
});

// One copy value at a time, read by the TypeScript parser (cooked values: escapes and line continuations resolved).
// A template's literal parts are joined with its expressions left out, so `租多啦${x}收款` is one claim while
// `${a ? "租多啦" : "收款"}` is two separate values; nested literals are checked on their own. JSON values likewise.
// Whitespace (incl. U+3000 and line breaks) is removed and there is no distance limit.
const SUBJECT = /(Condola|租多啦)[\s\S]*(收款|收租|代收)/i;
// Invisible format characters (soft hyphen, zero-width, bidi marks, word joiner, BOM) are removed with the whitespace.
const squash = (value: string) => value.replace(/[\s\u3000\u00ad\u200b-\u200f\u2060\ufeff]+/g, "");
// JSX text and quoted JSX attributes render character references; ordinary TS/JSON strings keep them literal.
// Named references are case-sensitive (unknown names stay literal). The XHTML set has no CJK letters, so the only
// named references that could hide a claim are the punctuation, whitespace and invisible ones listed here.
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", ensp: "\u2002",
  emsp: "\u2003", thinsp: "\u2009", shy: "\u00ad", zwnj: "\u200c", zwj: "\u200d", lrm: "\u200e", rlm: "\u200f" };
const jsxDecode = (value: string) => value.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*);/g, (whole, ref: string) =>
  ref[0] !== "#" ? (Object.hasOwn(NAMED, ref) ? NAMED[ref] : whole)
  : String.fromCodePoint(Number.parseInt(ref.slice(ref[1].toLowerCase() === "x" ? 2 : 1), ref[1].toLowerCase() === "x" ? 16 : 10)));
function copyValues(source: string, fileName = "copy.tsx"): string[] {
  if (fileName.endsWith(".json")) {
    const out: string[] = [];
    const walk = (v: unknown) => { if (typeof v === "string") out.push(v); else if (v && typeof v === "object") Object.values(v).forEach(walk); };
    walk(JSON.parse(source)); return out;
  }
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, fileName.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.TSX);
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node) || (ts.isStringLiteral(node) && ts.isJsxAttribute(node.parent))) out.push(jsxDecode(node.text));
    else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push(node.text);
    else if (ts.isTemplateExpression(node)) out.push(node.head.text + node.templateSpans.map(span => span.literal.text).join(""));
    ts.forEachChild(node, visit);
  };
  visit(file); return out;
}
const subjectClaims = (source: string, fileName?: string) => copyValues(source, fileName).map(squash).filter(v => SUBJECT.test(v));

test("terminology: Condola / 租多啦 is never the subject of 收款, 收租 or 代收 — in any source file, allowlisted lanes included", () => {
  const hits = sourceFiles().flatMap(file => subjectClaims(read(file), file).map(value => `${relative(root, file)}: ${value}`));
  assert.deepEqual(hits, []);
  // Caught: plain, full-width space, a real line break in a template, escaped CRLF, LF and CRLF line continuations in
  // quoted strings and templates, a long sentence, case, a split template, nested templates, JSX text and JSON.
  const bad = ['x = "租多啦幫你收款";', 'x = "Condola 代收租金";', 'x = "由 Condola 收租";', 'x = "租多啦　會幫你收款";', 'x = `租多啦\n會幫你收款`;',
    'x = "租多啦\\r\\n會幫你收款";', 'x = "租多啦\\\n會幫你收款";', 'x = "租多啦\\\r\n會幫你收款";', 'x = `租多啦\\\n會幫你收款`;',
    `x = "租多啦${"，每個月固定在月初提醒租客並且".repeat(4)}代收";`, "x = 'condola collects 收款';",
    'x = `租多啦\\\r\n會幫你收款`;', 'x = `租多啦${name}幫你收款`;', 'x = `租多啦${`會幫你`}收款`;', 'x = <p>租多啦會幫你收款</p>;',
    'x = <p>租多啦收&#x6B3E;</p>;', 'x = <p>租多啦收&#27454;</p>;', 'x = <img alt="租多啦會幫你收&#x6b3e;" />;',
    'x = <p>租多啦收&ensp;款</p>;', 'x = <img alt="租多啦收&ensp;款" />;', 'x = <p>租多啦收&thinsp;款</p>;',
    'x = <p>租多啦收&zwj;款</p>;', 'x = <img alt="租多啦收&shy;款" />;', 'x = <p>租多啦收&#X6B3E;</p>;', 'x = "租多啦收\\u200B款";'];
  for (const source of bad) assert.equal(subjectClaims(source).length, 1, source);
  assert.equal(subjectClaims('{ "a": { "b": "租多啦\\n代收" } }', "copy.json").length, 1);
  // Not claims: approved strings, separate values, mutually exclusive branches.
  for (const source of ['x = "租多啦・廠商";', 'x = "收款帳戶是屋主的";', 'x = { brand: "租多啦", money: "收款" };',
    'x = ["租多啦・屋主", "待收款"];', 'x = `${flag ? "租多啦" : "收款"}`;', 'x = "租多啦收&#x6B3E;";',
    'x = <p>租多啦收&nBsP;款</p>;', 'x = <img alt="租多啦收&toString;款" />;']) {
    assert.deepEqual(subjectClaims(source), [], source);
  }
});

test("B-125 R16-TONE: the stop-collection note exception is exact and v3-only", () => {
  assert.equal(withoutV3StopNote(STOP_NOTE + "\n", STOP_NOTE_LANE).includes("收款"), false);
  for (const source of [STOP_NOTE + "extended\n", STOP_NOTE + "\n" + STOP_NOTE + "\n"]) {
    assert.equal(withoutV3StopNote(source, STOP_NOTE_LANE).includes("收款"), true);
  }
  assert.equal(withoutV3StopNote(STOP_NOTE + "\n", "src/i18n/zh-TW.json").includes("收款"), true);
});

// Round 33 / MGT-110 R3-DEP: exact copy only, with no file-wide or substring exemption.
test("MGT-110: deposit copy exemptions preserve unapproved labels and other files", () => {
  const lane = "src/components/v3/deposit/deposit.tsx";
  for (const exact of ['"更正收款紀錄"', '"作廢此筆收款紀錄？"', '"收款紀錄"', '"收款證明"', '>收款證明</a>'.repeat(3), '>收款證明（選填）<']) {
    assert.equal(withoutApprovedDepositCopy(exact, lane).includes("收款"), false);
    assert.equal(withoutApprovedDepositCopy(exact + exact, lane).includes("收款"), true);
    assert.equal(withoutApprovedDepositCopy(exact, "src/components/other.tsx"), exact);
  }
  for (const other of ['"收款證明（選填）"', '>收款證明（選填）延伸<', 'const 收款證明 = true;', '"更正收款紀錄延伸"', '"作廢此筆收款紀錄？延伸"']) {
    assert.equal(withoutApprovedDepositCopy(other, lane), other);
  }
});

// ---------- tone-formal-r16 (hub 07-brand/brand-3.0-1113/tone-formal-r16.md, APPROVED 2026-11-23, option A) ----------
// components-basic-spec §9 adds r16 to this copy guard, over the same files it already scans. R16_REPLACED is the
// 「現在」 column of every r16 table row (「不變」 rows left out), each reduced to its longest literal piece with the
// placeholders removed; Ron's option A replaces them on built pages too. Hits that remain are NOT silently allowed:
// R16_REPLACED_PENDING (config/exemptions/r16-replaced-pending.json) names each one for the copy sweep (reported to
// Ron), and must shrink as they are fixed: b124-lease-end's legacy base value (the zh page renders the r16 note), the
// legacy vendor LINE match lane (brand-v3-vendor-line-match carries r16), and 2.0 catalog strings in zh-TW.json.
const R16_REPLACED = [
  "早，今天輪到你的有", "早，今天沒有輪到你的事。", "早，今天都處理好了。", "步就設定好了。", "今天輪到你的有", "今天沒有輪到你的事。", "今天都處理好了。", "輪到你・", "等別人・", "輪到你的事都先收起來了。",
  "輪到你的有 0 件", "件事要你處理。", "，目前沒有要你處理的事。", "目前沒有要你處理的事，放心。", "要你處理", "筆等你核對", "這些不會擋你處理日常", "三樣都對上，還沒確認", "還沒確認・缺單據", "還沒決定",
  "狀態已經變了，請重新整理。", "這裡暫時讀不到，請再試一次。", "你的資料都還在，稍後再看一次。", "有結果了", "輪到我處理時，用 LINE 或 Email 告訴我。", "我處理過的事有結果時，用 LINE 或 Email 告訴我。",
  "關掉也不會漏：App 裡的鈴鐺照樣會有。", "輪到你、有結果了會用 LINE 告訴你，也可以用 LINE 登入。", "回覆你了", "用 LINE 加入了", "LINE 通知會改寄到你的 Email。",
  "沒綁定時，通知會寄到你的 Email。", "在這之前，通知會寄到你的 Email。", "已綁定，但 LINE 收不到：你封鎖了或刪除了租多啦官方帳號。", "LINE：還沒綁定", "通知設定：決定你自己收哪些提醒，也決定租客收哪些。",
  "這一頁只存設定，改了不會因此多寄任何東西。", "掃完後，LINE 會請你把租多啦官方帳號加為好友，加了才收得到通知。", "打開租多啦", "系統不會再自動提醒；要提醒的話由你決定寄不寄。", "不用提醒", "租約已終止：不用提醒",
  "月租金還沒繳，已經過了", "，收到了就按一下。", "已停止向你收這筆", "已記下你確認收到這筆租金。", "已經確認了，要更正請傳訊息給", "撤回了，不算進已繳。", "撤回這筆回報？撤回後不算數，可以重新回報。",
  "金額超過還沒回報的部分", "這筆已經確認過了，不能再按。", "這筆已經記錄過了，剛剛的修改沒有存。", "之後就不會再算進要收的錢。租客看得到這筆已經不收了，看不到原因。", "還沒繳清的帳單", "還沒有確認的繳款",
  "租客應補的錢由你在系統外收；收到後記一筆。", "管理方還沒提供匯款帳戶，請直接問他們。", "筆還沒確認", "筆還沒確認。", "筆銀行明細還沒對上", "月的銀行明細有", "月帳單還沒產生：", "位屋主在等報表", "份還沒做",
  "去收款看這一筆", "這不是帳單，點一下看總覽", "這是已記錄的實收，不是稅務證明，也不會幫你算稅。", "還沒有一次性費用", "還沒有待收款紀錄", "還沒有月報", "這筆還沒有改過。",
  "樓梯、走廊這類大家一起用的電，每期度數依這裡的設定分給各間。", "記下你已接這一件。", "派了這一件給你，下一步：決定要不要接。", "不接這一件？", "你沒有接這一件，",
  "廠商沒有接這一件。", "要求補充資料，輪到你重新估價。", "退回了估價，輪到你重新估價。", "沒有接，輪到你重新派工。", "件報修沒結案，停用前先交給別人。", "件報修還沒結案。", "先處理這一案，想看全部可以登入。",
  "這一案等安居物業派工。", "這一案已結案，照片不能再改。要補照片，請", "工作台還沒開放。請先處理這一案，或等管理方通知你。", "單案連結只能處理這一張工單，不會因此看到歷史清單。", "我們把還開著的工單歸到你的帳號，確認一下。",
  "確認要歸到你帳號的工單", "每一筆都會先問你", "超過你設的 NT", "超過預設的 NT", "尚未設定金額上限，任何維修都會先問你", "你還沒設定，目前用預設：NT", "還沒設定上限，請先設定，廠商才能送估價",
  "這筆超過管理公司門檻。你核准前，廠商不能把工單標成施工中。", "目前沒有請你核准估價，所以這裡沒有紀錄。", "還沒有決定過的估價。", "師傅會來", "從你方便的時段挑，師傅會再提一個時間。",
  "這個時間在你勾的時段內，所以直接約好了。不方便可以換。", "取消後，師傅要先跟你約時間。請勾你方便的時段。", "我會在家，請先跟我約時間", "只限這一件報修，隨時可以取消。", "寫下你看到的情況", "會到場開門，",
  "過了這天還沒完工，管理方會看到逾期。沒填也可以接單。", "系統不會代你寄出連結。請複製後，自己傳給需要的人", "這個連結 90 天沒有再複製、也沒有新文件，就會過期；再複製一次會重新算。", "，等租客確認。", "租客想換時間，方便",
  "這是電話約好的時間。", "師傅說：", "會跟你約點交。", "到期，要續約嗎？", "你的回答會直接告訴", "留了{入住", "退租}點交紀錄，請你看一下。", "在現場確認了點交", "同意了 NT", "還沒有點交紀錄",
  "・點交完成，押金還沒結算", "你有一份還沒完成的租約", "你有一筆還沒完成的單位", "這位租客還沒有租約", "還沒有租約", "建立第一筆租約就會出現在這裡。", "只要補齊租客這幾項就能送簽，租約條件已在建立時確認過。",
  "確認租金和可入住日，就能開始招租。", "個物件沒封存，先封存物件或換給別的屋主。", "還沒有可檢視的物件。請管理者完成設定後，這裡就會出現物件與帳務。", "位租客還沒加入", "位還沒加入", "還沒加入", "位還沒留手機。",
  "還沒有手機號碼", "還沒有改號紀錄。", "還沒用簡訊確認過，號碼可能有誤。", "請在 3 天內完成驗證。逾期這次改號會失效，你目前的號碼不變。", "管理公司想更新你的手機號碼", "才聯絡得到你。",
  "系統這樣拆你的地址，對嗎？不對可以直接改。", "則在等你回覆。", "沒有在等你回覆的訊息。", "等你回覆・", "新訊息：選一位租客，就會打開你們的對話。", "已經有對話的租客，會直接打開原本那一則。", "租客傳訊息給你時會出現在這裡。",
  "租客加入後就能對話", "還沒有租客加入，所以還沒有訊息。先把邀請傳給租客。", "還沒有對話", "還沒有訊息", "不用回覆", "標記不用回覆・", "也可以直接打電話或傳 LINE 給你的管理公司。", "你沒有權限看這頁",
  "你看不到這一頁", "你目前的角色看不到這一頁，需要的話請公司管理員幫你開。", "這一頁你目前看不到，需要的話請聯絡", "這裡只有管理員、經理和維修人員能看。", "這裡只有管理員和經理能看。", "找不到這一頁",
  "連結可能已經過期，或網址打錯了。", "要切換身分，點左上角有你名字的那一行。", "切換後只會看到該身分能看的資料，不會把權限加在一起。", "解除後就不能再用", "至少要留一種登入方式，這一種不能解除。",
  "這裡可以解除某一種登入方式。至少要留一種，才能登入。", "重新產生後，舊連結就不能用了。", "。點信裡的連結後，就能用這個 email 登入。", "，他用 LINE 打開就能加入。系統不會發簡訊給他。",
  "填手機的話，系統不發簡訊；送出後你會拿到一個加入連結，自己傳給他，他用 LINE 加入。", "另一位同事的帳號。請用你自己的 LINE 加入。", "這個 LINE 沒有加入任何管理公司。請用 Email 登入，或請管理員給你加入連結。",
  "這個加入連結已經失效。請", "之後可以在「登入方式」加上其他方式，都是同一個帳號。", "已經有帳號？登入後加入", "每一件工單都有自己的連結，在 LINE 收到的派工訊息裡，點那則訊息就會打開。",
];
const R16_REPLACED_PENDING: readonly string[] = r16ReplacedPending;
// Spec-Change: CoS 2026-12-11 RM-REOPEN r16 tone (Ron 11/23)
const r16Values = (file: string) => copyValues(decode(read(file)), file);

test("R16-TONE: strings tone-formal-r16 replaced stay out of rendered copy; every remaining hit is a listed copy-sweep item", () => {
  assert.equal(R16_REPLACED.length, new Set(R16_REPLACED).size);
  assert.ok(R16_REPLACED.length >= 170, "the whole r16 table");
  const hits = new Set<string>();
  for (const file of sourceFiles()) for (const value of r16Values(file)) for (const old of R16_REPLACED) {
    if (r16ApprovedSwitchValue(relative(root, file), value)) continue;
    if (value.includes(old)) hits.add(`${relative(root, file)} :: ${old}`);
  }
  assert.deepEqual([...hits].sort(), [...R16_REPLACED_PENDING].sort(), "A new r16-replaced string: use the r16 「改成」 wording. A fixed one: drop it from R16_REPLACED_PENDING.");
});

// PLT-55-AC5/AC8…AC14 notification switch: Ron re-approved these 6 strings verbatim on 2026-12-18, after r16.
// Source: hub 07-brand/brand-3.0-1113/tone-formal-r16.md「核准例外：通知開關文字」. Exact whole values, switch lane only.
// PLT-55-AC16b (Ron, 2026-12-23): the three sentences no longer promise an Email that nothing sends.
const R16_SWITCH_LANE = "src/i18n/lanes/brand-v3-notification-switch.ts";
const R16_SWITCH_APPROVED: readonly string[] = [
  "輪到我", "有結果了", "輪到我處理時，用 LINE 告訴我。", "輪到我處理時，用 LINE 告訴我；繳費提醒會用 LINE 或 Email。",
  "我處理過的事有結果時，用 LINE 告訴我。", "關掉也不會漏：App 裡的鈴鐺照樣會有。",
];
function r16ApprovedSwitchValue(rel: string, value: string) {
  return rel === R16_SWITCH_LANE && R16_SWITCH_APPROVED.includes(value);
}

// The r16 rules themselves, on Brand 3.0 copy (the brand-v3 lanes and src/components/v3). R16_RULE_PENDING lists the
// approved strings that predate r16 and are not in its table (so r16 did not replace them); they are reported to
// Ron for a decision instead of being allowed silently, and new strings may not join them.
const R16_RULES: [string, RegExp][] = [
  ["輪到你／輪到我 → 待你處理／待我處理", /輪到[你我]/], ["要你處理／要你看 → 待你處理／待你查看", /要你(?:處理|看)|待你看/],
  ["還沒 → 尚未／尚無", /還沒/], ["這一案／這一頁／這筆／這裡 → 本案／此頁／此筆／此處", /這一[案頁件張]|這筆|這裡/],
  ["告訴你／問你／點這裡／看一下／就能／不用 → 通知你／徵詢你／點此／查看／即可／無需", /告訴[你我]|問你|點這裡|看一下|就能|不用/],
  ["人稱維持「你」", /您/], ["句尾「了」 → 「已…」", /了(?=[。！」]|$)/],
];
const R16_RULE_PENDING: readonly string[] = r16RulePending;
function brandV3CopyFiles() {
  return sourceFiles().filter(file => {
    const rel = relative(root, file);
    return rel.startsWith("src/components/v3/") || /^src\/i18n\/lanes\/brand-v3[^/]*\.ts$/.test(rel);
  });
}

test("R16-TONE rules: Brand 3.0 lanes and v3 components follow r16; only the listed pre-r16 strings remain", () => {
  const hits = new Set<string>();
  // Spec-Change: db6c17ba 07-brand/brand-3.0-1113/stories.md:5116 (TEN-62-AC1) adopts this exact sentence with 這裡.
  let unsignedBillLines = 0;
  // Spec-Change: TEN-60-AC3 (On 首頁, adopted 2026-12-22) adopts this exact sentence with 這裡 for a tenant who has signed.
  let signedBillLines = 0;
  for (const file of brandV3CopyFiles()) for (const value of r16Values(file)) {
    if (r16ApprovedSwitchValue(relative(root, file), value)) continue;
    if (relative(root, file) === "src/i18n/lanes/brand-v3-signer.ts" && value === "簽約完成後，帳單會顯示在這裡。") {
      unsignedBillLines++;
      continue;
    }
    if (relative(root, file) === "src/i18n/lanes/brand-v3-signer.ts" && value === "所有人完成簽署後，第一張帳單會顯示在這裡。") {
      signedBillLines++;
      continue;
    }
    if (R16_RULES.some(([, rule]) => rule.test(value))) hits.add(`${relative(root, file)}: ${value}`);
  }
  assert.equal(unsignedBillLines, 1, "TEN-62-AC1 permits one exact line in the signer lane");
  assert.equal(signedBillLines, 1, "TEN-60-AC3 permits one exact line in the signer lane");
  assert.deepEqual([...hits].sort(), [...R16_RULE_PENDING].sort(), "New Brand 3.0 copy follows tone-formal-r16; a fixed string leaves R16_RULE_PENDING.");
  assert.ok(brandV3CopyFiles().some(file => file.endsWith(join("lanes", "brand-v3-kit.ts"))), "the components lane is scanned");
});

test("R16-TONE rules catch each colloquial form and pass the formal ones", () => {
  const hit = (value: string) => R16_RULES.filter(([, rule]) => rule.test(value)).map(([name]) => name);
  for (const bad of ["輪到你・派工", "要你處理", "待你看", "還沒確認", "還沒有訊息", "這一案", "這一頁", "這筆", "這裡", "告訴你", "問你", "點這裡",
    "看一下", "就能登入", "不用回覆", "請您確認", "租客加入了", "都處理好了。"]) assert.ok(hit(bad).length >= 1, bad);
  for (const good of ["待你處理・派工", "待你查看", "尚未確認", "尚無訊息", "本案", "此頁", "此筆", "此處", "通知你", "徵詢你", "點此", "查看",
    "即可登入", "無需回覆", "請確認", "租客已加入", "輪到誰", "了解", "已處理完成。"]) assert.deepEqual(hit(good), [], good);
  for (const old of ["輪到你的事都先收起來了。", "還沒決定", "不用提醒"]) assert.ok(R16_REPLACED.includes(old), old);
  assert.equal(R16_REPLACED.includes("待你回覆"), false, "「不變」 rows are not replaced strings");
});

test("R16-TONE, mutation: a new violation fails unless it is added to a pending list", () => {
  // A new colloquial Brand 3.0 string is a rule hit that the pending list does not hold, so the exact test fails…
  const added = "src/i18n/lanes/brand-v3-synthetic.ts: 還沒有資料";
  assert.ok(R16_RULES.some(([, rule]) => rule.test("還沒有資料")));
  assert.notDeepEqual([...R16_RULE_PENDING, added].sort(), [...R16_RULE_PENDING].sort());
  const replaced = "src/i18n/zh-TW.json :: 還沒決定";
  assert.ok(R16_REPLACED.some(old => "還沒決定".includes(old)));
  assert.notDeepEqual([...R16_REPLACED_PENDING, replaced].sort(), [...R16_REPLACED_PENDING].sort());
});

// Spec-Change: copy audit Ruling 3, Z2, Z9, Z13, Z14
test("C2 payment wording only warns for a positive payment below the recorded unpaid balance", async () => {
  const { partialPaymentCopy, unpaidBalanceMinor } = await import("./copy-limits");
  const { makeT } = await import("./index");
  const t = makeT("zh-TW");
  const balance = unpaidBalanceMinor([{status:"open", balance:"100000"}, {status:"partially_paid", balance:"50000"}, {status:"paid", balance:"999"}]);
  assert.equal(balance, 150000);
  assert.equal(partialPaymentCopy(t, "1499", balance, "TWD"), "此筆少於未繳餘額 NT$1,500，確認後仍有未繳餘額。");
  for (const amount of ["1500", "1501", "0", "-1", "", "invalid"]) assert.equal(partialPaymentCopy(t, amount, balance, "TWD"), "");
  const { errorText } = await import("./errors");
  assert.equal(errorText(t, "errors.amountTooHigh"), "金額超過未結餘額。");
});
test("C2 signer copy fills {signer}; Z13/Z14 literals match the real validator limits (hub #287 follow-ups)", async () => {
  const { makeT } = await import("./index");
  const { errorText } = await import("./errors");
  const { PHOTO_LIMIT } = await import("../server/repair-rules");
  const { MAX_PHOTO_BYTES } = await import("../lib/jpeg-size");
  const t = makeT("zh-TW");
  assert.equal(t("i_await_manager", { signer: t("i_firm_label") }), "待管理方簽署");
  // Z13 (ADOPTED-DEFAULT): keep the existing one-number string; it must stay true to the code's cap.
  assert.equal(PHOTO_LIMIT, 8);
  assert.equal(errorText(t, "errors.photoLimit"), "每筆報修最多 8 張照片。");
  // Z14: the approved literal names JPG/PNG and 800 KB; if the validator changes, this copy needs a new ruling.
  assert.equal(MAX_PHOTO_BYTES, 800 * 1024);
  for (const key of ["errors.idPhoto", "errors.idPhotoType"]) assert.equal(errorText(t, key), "可上傳 JPG 或 PNG，每張 800 KB 以內。");
});
// Spec-Change: copy audit Ruling 1, C1 catalog rows A P0/P1/P2 and C P1 not-found.
test("C1: approved zh-TW catalog copy and shared design entries agree", () => {
  const app = JSON.parse(read(join(root, "src/i18n/zh-TW.json")));
  const design = JSON.parse(read(join(root, "design/strings/zh-TW.json")));
  const expected = {
    i_report_confirmed: "{company}已確認此筆，無法再修改。",
    i_signup_code_list: "代碼在送出時已無法使用，已先完成註冊。之後可再聯絡我們。",
    i_pay_rejected: "未通過",
    s_e3ca7e4: "匯款回報未通過",
    s_ebeb852: "不通過",
    es_PROP_title: "尚無物件",
    es_UNIT_title: "尚無單位",
    es_TEN_title: "尚無租客加入",
    es_BANK_title: "尚無對帳建議",
    es_UTIL_title: "尚未設定電費",
    es_STMT_title: "這個月尚無報表",
    es_OWN_title: "尚無屋主",
    es_DASH_pay_title: "尚無繳租紀錄",
    i_forbidden: "這個身分不能做這件事。請改由有權限的人操作，或回到上一頁。",
    i_switch: "切換身分",
    i_audit_hidden: "這個身分看不到稽核紀錄。管理員與會計可以查看。",
    i_page_missing_title: "找不到此頁",
  };
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(app[key], value, key);
    if (Object.hasOwn(design, key)) assert.equal(design[key], value, key);
  }
});

// Copy audit C4, Ruling 3: E1–E14 apply to the 3.0 display vocabulary.
// Match complete words in display literals, never keys, enum values or template variables.
// E3: resident certificate is a document name, not a role. E5: uniform invoice and
// e-invoice are document types, not bills. The qualified terms in E2/E6 are approved.
// Other legal names, if encountered, require an exact, file-scoped C4_ALLOWED entry.
const C4_REPLACED = /\b(?:landlords?|firms?|residents?(?! certificate\b)|log (?:in|out)|tax id|payment reports?|return payments|repair requests?|tickets?|partly|cancelled|cancelling|recognised|authorised|authorisation|licences?|lessor|jobs?|monthly (?:reports?|statements?)|(?:open|new|view|matching) repairs?|repair (?:progress|threshold|history|jobs?))\b|(?<!\bproperty )\bmanagers?\b|(?<!\bsecurity )\bdeposits?\b|(?<!\buniform )(?<!\be-)\binvoices?\b|(?<!\bproperty )\bmanagement compan(?:y|ies)\b|租多啦/i;
const C4_ALLOWED = new Map<string, readonly string[]>([
  // Ruling 4: the legacy bell label has an explicit v3 override in brand-v3-mgt169.
  ["src/i18n/lanes/notification-center.ts", ["Payment report returned"]],
  // E1: only the lease document party name may be called lessor.
  ["src/i18n/lanes/brand-v3-esign.ts", ["Lessor", "lessor"]],
  ["src/i18n/lanes/brand-v3-signer.ts", ["Lessor", "lessor"]],
]);
// G10 (Ron 「先只有中文，試行後再補 (Recommended)」): deposit, paper lease, vendor receipt PDF and share pages stay
// zh-TW only during the pilot; their existing English is frozen until the post-pilot EN batch.
// The deposit surface includes the deposit top-up (brand-v3-topup, components/v3/topup) and the move-out deposit
// settlement (brand-v3-r3mo, components/v3/settlement-r3mo) — both are deposit pages (MGT-151 / B-011).
// Paper-contract and deposit components have no English lane in this check; share uses case-share.
const C4_G10 = new Set([
  "src/i18n/lanes/brand-v3-case-share.ts",
  "src/i18n/lanes/brand-v3-topup.ts",
  "src/i18n/lanes/brand-v3-r3mo.ts",
  "src/i18n/lanes/vendor-receipt.ts",
]);

// Spec-Change: copy audit E2, E3, E4, E5, E6, E7
test("C4: glossary guard catches unqualified terms without flagging approved document names", () => {
  for (const value of ["Deposit received", "Refund deposits", "Outstanding invoice", "Invoices due",
    "Contact the management company", "Management companies", "Monthly report", "Monthly reports",
    "Resident", "Repair jobs", "Payment report", "Open jobs", "Accept job", "Leave it to the manager",
    "Only admins and managers", "Monthly statements", "Open repairs", "New repair", "Repair progress",
    "Repair threshold", "Cancelled", "Your management company has checked your ID.",
    "Your management company asked you to upload your ID again. Reason: {r}",
    "Income is confirmed receipts and leaves out the deposit. Expenses are approved and posted charges billed to the owner, the same amounts as the monthly owner statement. Totals and net are calculated in the database.",
    "The deposit is over the rule limit and can't be saved.",
    "Deposit {amount} listed separately; not income."]) assert.ok(C4_REPLACED.test(value), value);
  for (const value of ["Security deposit received", "Security deposits", "Uniform invoice",
    "Businesses using uniform invoices", "e-invoice", "e-invoices", "Property management company",
    "Property management companies", "Resident certificate", "Owner statement", "Repair work",
    "Property manager", "Property managers", "Payment details", "Do the repair", "Work order",
    "Canceled", "Your property management company has checked your ID.",
    "Submit a maintenance request", "My maintenance requests", "No open maintenance requests",
    "A maintenance request shows up here", "Only maintenance requests on this lease are shown.",
    "Security deposit {amount} listed separately; not income.", "Complete the repair"]) assert.equal(C4_REPLACED.test(value), false, value);
});

test("C4: 3.0 English lanes do not reintroduce replaced glossary terms", () => {
  const hits: string[] = [];
  const files = readdirSync(join(root, "src/i18n/lanes")).filter(name =>
    /^brand-v3.*\.ts$/.test(name) && !/email|mail/.test(name) || ["notification-center.ts", "repair-owner-policy.ts", "repair-owner-override.ts"].includes(name),
  );
  const paths = [
    ...files.map(name => "src/i18n/lanes/" + name),
    "src/i18n/record-archive.ts",
    "src/i18n/tenant-payment-history.ts",
  ].sort();
  for (const rel of paths) {
    if (C4_G10.has(rel)) continue;
    const source = ts.createSourceFile(rel, read(join(root, rel)), ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      // Conditional branches and block-bodied returns are also display values.
      let expression = node;
      while (expression.parent && (ts.isParenthesizedExpression(expression.parent) ||
        (ts.isConditionalExpression(expression.parent) && expression.parent.condition !== expression))) {
        expression = expression.parent;
      }
      const parent = expression.parent;
      if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) &&
        (ts.isPropertyAssignment(parent) && parent.initializer === expression ||
         ts.isArrowFunction(parent) && parent.body === expression ||
         ts.isReturnStatement(parent) || ts.isArrayLiteralExpression(parent))) {
        const value = ts.isTemplateExpression(node) ? node.getText(source).replace(/\$\{[^}]*\}/g, "") : node.text;
        // Exclude zh-TW values, not English sentences that accidentally include the Chinese brand.
        const english = value.replace(/租多啦/g, "");
        if (/[A-Za-z]/.test(english) && !/[\u3400-\u9fff]/.test(english) &&
          C4_REPLACED.test(value.replace(/\{[^}]*\}/g, "")) &&
          !(C4_ALLOWED.get(rel) ?? []).includes(value)) hits.push(rel + ": " + value);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  assert.deepEqual(hits, []);
});

// Spec-Change: copy audit E2, E4, E8
test("C4: repair work, managing party and payment details preserve meaning", () => {
  assert.equal(ticketRelayCopy("en").steps.do_repair, "Repair work");
  assert.match(brandV3TenantPayCopy("en").editMax, /plus the amount in these payment details/);
  assert.match(vendorTokenCopy("en").off, /update from the property management company/);
  assert.match(vendorCaseCopy("en").duePreset, /The company admin set/);
  assert.match(vendorCaseCopy("en").dueHelp, /the property management company will see it as overdue/);
  const money = moneyPageCopy("en");
  assert.equal(money.withdrawnLine, "Tenant withdrew their payment details · {date} {time}");
  assert.equal(money.editedLine, "Tenant edited their payment details · {date} {time}");
  assert.equal(money.other, "Payment details not linked to this month");
  const history = tenantPaymentHistoryCopy("en");
  assert.equal(history.pending, history.submitted);
  assert.match(history.pending, /^Payment details submitted, awaiting confirmation/);
  assert.match(history.unavailable, /^Payment details and bills are currently unavailable/);
});

test("C4: exact English sentence corrections and shared catalog parity", () => {
  const app = JSON.parse(read(join(root, "src/i18n/en.json"))) as Record<string, string>;
  const design = JSON.parse(read(join(root, "design/strings/en.json"))) as Record<string, string>;
  const expected = {
    // Spec-Change: copy audit E15
    pm_pay_record: "Record payments, confirm payment details or send them back, and add charges",
    i_mfa_required_err: "Your company requires two-step verification, so it cannot be turned off. Contact your company admin for help.",
    i_role_hint: "Invitations expire after 7 days. Pending invitations count toward your team size.",
    i_repair_internal_hint: "When selected, the tenant cannot see this and is not notified.",
    im_err_n: "{n} rows with errors",
    im_warn_n: "{n} rows with warnings",
    i_page_missing_title: "Page not found",
    i_page_missing_body: "This page may have been removed, or the link is incorrect.",
    i_page_missing_home: "Back to home",
  };
  for (const [key, value] of Object.entries(expected)) assert.equal(app[key], value, key);
  for (const [key, value] of Object.entries(design)) {
    if (Object.hasOwn(app, key)) assert.equal(app[key], value, key);
  }
  assert.match(read(join(root, "src/i18n/lanes/notification-center.ts")), /esign_document_checked:"Your ID has been checked\. Continue signing\."/);
});

// Both catalogs contain v2-only entries. Check the same 3.0/shared key scope in
// each catalog, including the reviewed common routes/forms, not the entire legacy
// prototype catalog (Ruling 4).
test("C4: directly referenced 3.0 catalog keys obey the English glossary", () => {
  const app = JSON.parse(read(join(root, "src/i18n/en.json"))) as Record<string, string>;
  const design = JSON.parse(read(join(root, "design/strings/en.json"))) as Record<string, string>;
  // Explicitly reviewed catalog values without direct references, or reached via
  // mixed v2/v3 routes and dynamic lookups.
  const keys = new Set<string>(["i_repair_save", "i_vlink_read_only", "im_tpl_r4", "date.roc",
    "i_page_missing_title", "i_page_missing_body", "i_page_missing_home",
    "i_repair_empty", "i_repair_empty_hint", "i_repair_own_hint",
    "i_deposit_cap", "i_deposit_separate"]);
  const sharedSurfaces = new Set([
    // TEN-52-AC2: keep scanning i_pay_direct through the shared pay route after v3 moved to its own copy.
    "src/app/t/pay/page.tsx",
    "src/app/t/repair/page.tsx",
    "src/app/t/layout.tsx",
    "src/app/m/reports/page.tsx",
    "src/components/idv-flow.tsx",
    "src/components/import-wizard.tsx",
    "src/components/lease-terms-form.tsx",
    "src/components/lease-wizard.tsx",
    "src/components/repair-thread.tsx",
  ]);
  const hasCatalogKey = (key: string) => Object.hasOwn(app, key) || Object.hasOwn(design, key);
  const g10Component = /^src\/components\/v3\/(?:deposit|paper-contract|share|settlement-r3mo|topup)\//;
  for (const file of sourceFiles()) {
    const rel = relative(root, file);
    if (!(rel.startsWith("src/components/v3/") || rel === "src/server/nav-v3.ts" ||
      /^src\/i18n\/lanes\/brand-v3.*\.ts$/.test(rel) || sharedSurfaces.has(rel)) || g10Component.test(rel) || C4_G10.has(rel)) continue;
    const source = ts.createSourceFile(rel, read(file), ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      if (ts.isStringLiteral(node) && hasCatalogKey(node.text)) keys.add(node.text);
      if (ts.isPropertyAccessExpression(node) && hasCatalogKey(node.name.text)) keys.add(node.name.text);
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  assert.ok(keys.has("i_pay_direct") && keys.has("i_role_hint"));
  // Round-3 review: ensure the external route/form scan actually discovers these keys.
  for (const key of ["i_repair_cancelled_status", "idv_ten_ok", "idv_ten_returned",
    "i_rich_repair", "i_repair_mine", "i_report_hint"]) assert.ok(keys.has(key), key);
  const hits: string[] = [];
  for (const [rel, catalog] of [["src/i18n/en.json", app], ["design/strings/en.json", design]] as const) {
    for (const key of keys) {
      // Owner decision: the verbatim PDPA legal notice remains outside C4.
      if (key === "idv_notice") continue;
      // Spec-Change: CoS deputy approved this exact B-073 blocked sentence (2026-12-04).
      if (key === "i_offboarding_billing_and_repairs" && catalog[key] === "This colleague has open repair requests and is the billing owner. Transfer one of these responsibilities before deactivating them.") continue;
      if (Object.hasOwn(catalog, key) && C4_REPLACED.test(catalog[key].replace(/\{[^}]*\}/g, ""))) {
        hits.push(`${rel}:${key}`);
      }
    }
  }
  assert.deepEqual(hits, []);
});

// MGT-107: Design Session 2026-12-07
test("MGT-107 approved removal copy",async()=>{
 const {R3MO_COPY:c,R3MO_ELECTRICITY_EN:en}=await import("./lanes/brand-v3-r3mo");
 // Spec-Change: MGT-170-AC8 the English list also holds this story's sentences, tested below.
 assert.equal(c.removeItem,"移除項目"); assert.equal(en.removeItem,"Remove item");
});

// MGT-170-AC8 (Design, adopted 2026-12-24)
test("MGT-170-AC8 approved copy, both languages",async()=>{
 const {R3MO_COPY:c,R3MO_ELECTRICITY_EN:en}=await import("./lanes/brand-v3-r3mo"),{j32Copy}=await import("./lanes/brand-v3-j32");
 assert.deepEqual(en,{removeItem:"Remove item",
  electricityWhole:"{金額} for the whole period",
  electricityAddByHand:"Add electricity deduction",electricityByHandAdded:"Electricity deduction added, with an amount entered by hand.",
  electricityOnlyPart:"Electricity for the whole period is {金額}. Please enter only this tenant's part.",
  electricityRest:"The remaining {金額} won't be charged to any tenant automatically.",
  electricityCorrect:"The move-out date or a lease changed after this electricity was registered, so it can't be filled in automatically. Please correct the registration. If the readings and amounts are right, leave them as they are, then calculate and confirm. The electricity is then worked out again by the days lived here.",
  electricitySettledMeter:"The move-out date or a lease changed after this electricity was registered, but another tenant's part is already on a bill or taken from a security deposit, so the registration can't be corrected. Please add this tenant's electricity from the meter reading on the move-out day.",
  electricitySettledDays:"The move-out date or a lease changed after this electricity was registered, but another tenant's part is already on a bill or taken from a security deposit, so the registration can't be corrected. Please add this tenant's electricity for the days they lived here.",
  electricityAskMeter:"The move-out date or a lease changed after this electricity was registered, so it can't be filled in automatically. Please ask an administrator or property manager to correct the registration. If that isn't possible, add this tenant's electricity from the meter reading on the move-out day.",
  electricityAskDays:"The move-out date or a lease changed after this electricity was registered, so it can't be filled in automatically. Please ask an administrator or property manager to correct the registration. If that isn't possible, add this tenant's electricity for the days they lived here.",
  electricityOtherMeter:"The electricity registered doesn't match the days this tenant lived here, so it can't be filled in automatically. Please add this tenant's electricity from the meter reading on the move-out day.",
  electricityOtherDays:"The electricity registered doesn't match the days this tenant lived here, so it can't be filled in automatically. Please add this tenant's electricity for the days they lived here.",
  electricityRegistered:"{金額} registered",
  electricityOwnPart:"{金額} is registered. Please enter this tenant's part.",
  electricityAboveOwnPart:"This is more than the {金額} registered. Please check it.",
  electricityReplacedLeft:"The electricity registration was corrected, but this settlement still has an electricity deduction entered by hand ({起}–{迄}, {金額}). Please remove it.",
  electricityEarlier:"The electricity registration was corrected, but this settlement still has the earlier electricity deduction ({起}–{迄}, {金額}). Please remove it first, then deduct the corrected amount, {分攤金額}, from the security deposit.",
  electricityEarlierByHand:"The electricity registration was corrected, but this settlement still has the earlier electricity deduction ({起}–{迄}, {金額}). Please remove it first, then choose “{按鈕}” and enter the amount again.",
  electricityEarlierLeft:"The electricity registration was corrected, but this settlement still has the earlier electricity deduction ({起}–{迄}, {金額}). Please remove it.",
  electricityChanged:"The move-out date or a lease changed after this electricity was registered, so the electricity deduction in this settlement ({起}–{迄}, {金額}) has to be worked out again. Please correct the registration first. If the readings and amounts are right, leave them as they are, then calculate and confirm.",
  electricityChangedRemove:"The move-out date or a lease changed after this electricity was registered, so the electricity deduction in this settlement ({起}–{迄}, {金額}) has to be worked out again. Please remove it first, then choose “{按鈕}” and enter the amount.",
  electricityUnsigned:"The lease for {房間} from {起租日} isn't signed by everybody yet, so this tenant's amount includes the electricity for {起租日} to {迄}. Have the lease signed and correct the electricity registration before you send this settlement, or add this tenant's electricity from the meter reading on the move-out day. After it is sent, the registration can't be corrected.",
  electricityOwnerUntilSigned:"The lease for {房間} from {起租日} isn't signed by everybody yet, so the owner bears the electricity for {起租日} to {迄} for now. To charge it to that tenant, correct the electricity registration once the lease is signed.",
  electricityCorrectLink:"Correct registration",
  electricityReplaced:"The electricity registration was corrected, but this settlement still has an electricity deduction entered by hand ({起}–{迄}, {金額}). Please remove it first, then deduct this tenant's part, {分攤金額}, from the security deposit.",
  electricityReplacedByHand:"The electricity registration was corrected, but this settlement still has an electricity deduction entered by hand ({起}–{迄}, {金額}). Please remove it first, then choose “{按鈕}” and enter the amount again.",
  electricityAbove:"This is more than the {金額} registered for the whole period. Please check it.",electricityChecked:"I've checked the electricity deduction",
  electricityUnspecified:"There is also an electricity deduction without a period. Please check whether it already covers the periods above.",
  electricityPart:"{金額} taken from the security deposit"});
 assert.deepEqual([c.electricityWhole,c.electricityAddByHand,c.electricityByHandAdded,c.electricityOnlyPart,c.electricityRest,c.electricityUnsigned,c.electricityCorrectLink,c.electricityReplaced,c.electricityReplacedByHand,c.electricityAbove,c.electricityChecked,c.electricityUnspecified,c.electricityPart],
 ["整段期間 {金額}","新增電費扣款","已新增電費扣款，金額為人工填寫。",
  "整段期間的電費為 {金額}，請只填寫這位租客的部分。","其餘 {金額} 不會自動向租客收取。",
  "{房間}自 {起租日} 起的租約尚未完成簽署，因此這位租客的金額包含 {起租日} 至 {迄} 的電費。請先完成簽署並更正電費登記，再送出結算；或依搬離日的電表度數，新增這位租客的電費扣款。結算送出後，即無法更正。","更正電費登記",
  "電費登記已更正，此份結算仍有人工填寫的電費扣款（{起}–{迄}，{金額}）。請先移除此筆扣款，再按「從押金扣」加入分攤後的 {分攤金額}。",
  "電費登記已更正，此份結算仍有人工填寫的電費扣款（{起}–{迄}，{金額}）。請先移除此筆扣款，再按「{按鈕}」重新填寫金額。",
  "此金額高於整段期間的電費 {金額}，請確認是否正確。","我已確認電費扣款金額","另有未指定期間的電費扣款，請確認是否已包含上列期間。","已用押金扣抵 {金額}"]);
 // MGT-208 (Design, adopted 2026-12-24)
 assert.equal(c.electricityOwnerUntilSigned,"{房間}自 {起租日} 起的租約尚未完成簽署，因此 {起租日} 至 {迄} 的電費暫由屋主負擔。如要向該租客收取，請於簽署完成後更正電費登記。");
 for(const [key,text] of Object.entries({
  electricityCorrect:"登記電費後，搬離日或租約有變更，因此無法自動帶入。請更正此筆電費登記：度數和金額正確時無需修改，按「試算」和「確認登記電費」後，系統會依入住天數重新計算。",
  electricitySettledMeter:"登記電費後，搬離日或租約有變更，但另一位租客的電費已列入帳單或已用押金扣抵，因此無法更正。請依搬離日的電表度數，新增這位租客的電費扣款。",
  electricitySettledDays:"登記電費後，搬離日或租約有變更，但另一位租客的電費已列入帳單或已用押金扣抵，因此無法更正。請依這位租客的入住天數，新增電費扣款。",
  electricityAskMeter:"登記電費後，搬離日或租約有變更，因此無法自動帶入。請管理員或經理更正此筆電費登記；無法更正時，請依搬離日的電表度數，新增這位租客的電費扣款。",
  electricityAskDays:"登記電費後，搬離日或租約有變更，因此無法自動帶入。請管理員或經理更正此筆電費登記；無法更正時，請依這位租客的入住天數，新增電費扣款。",
  electricityOtherMeter:"已登記的電費與這位租客的入住天數不一致，因此無法自動帶入。請依搬離日的電表度數，新增這位租客的電費扣款。",
  electricityOtherDays:"已登記的電費與這位租客的入住天數不一致，因此無法自動帶入。請依這位租客的入住天數，新增電費扣款。",
  electricityRegistered:"已登記 {金額}",
  electricityOwnPart:"已登記的電費為 {金額}，請填寫這位租客應付的部分。",
  electricityAboveOwnPart:"此金額高於已登記的電費 {金額}，請確認是否正確。",
  electricityReplacedLeft:"電費登記已更正，此份結算仍有人工填寫的電費扣款（{起}–{迄}，{金額}）。請移除此筆扣款。",
  electricityEarlier:"電費登記已更正，此份結算仍有更正前的電費扣款（{起}–{迄}，{金額}）。請先移除此筆扣款，再按「從押金扣」加入更正後的 {分攤金額}。",
  electricityEarlierByHand:"電費登記已更正，此份結算仍有更正前的電費扣款（{起}–{迄}，{金額}）。請先移除此筆扣款，再按「{按鈕}」重新填寫金額。",
  electricityEarlierLeft:"電費登記已更正，此份結算仍有更正前的電費扣款（{起}–{迄}，{金額}）。請移除此筆扣款。",
  electricityChanged:"登記電費後，搬離日或租約有變更，因此此份結算的電費扣款（{起}–{迄}，{金額}）需要重新計算。請先更正此筆電費登記：度數和金額正確時無需修改，按「試算」和「確認登記電費」即可。",
  electricityChangedRemove:"登記電費後，搬離日或租約有變更，因此此份結算的電費扣款（{起}–{迄}，{金額}）需要重新計算。請先移除此筆扣款，再按「{按鈕}」填寫金額。",
 }))assert.equal(c[key as keyof typeof c],text,key);
 assert.deepEqual([j32Copy("zh-TW").deductedPart,j32Copy("zh-TW").registered.bill,j32Copy("zh-TW").registered.settlement],["已用押金扣抵 {amount}","電費已登記，會列入租客的下一張帳單。","電費已登記。租客已登記搬離，請在退租結算處理此筆電費。"]);
 assert.deepEqual([j32Copy("en").deductedPart,j32Copy("en").registered.bill,j32Copy("en").registered.settlement],["{amount} taken from the security deposit","Electricity recorded. It goes on the tenant's next bill.","Electricity recorded. The tenant's move-out is recorded, so please handle this electricity in the move-out settlement."]);
});

// MGT-170 / Round 37 (Ron 2026-12-06)
test("MGT-170 approved electricity card copy",async()=>{
 const {R3MO_COPY:c}=await import("./lanes/brand-v3-r3mo");
 assert.deepEqual([c.postLeaseElectricity,c.electricityUnbilled,c.electricityPeriod,c.electricityCalculation,c.electricityShared,c.electricityCategory,c.electricityNote,c.electricitySharedNote,c.electricitySentLocked,c.electricityAdd,c.electricityAdded,c.electricityDeducted],
 ["尚未列入帳單的電費","未列帳","電費・{起}–{迄}","NT${金額}・{n} 度 × NT${單價}","分攤","電費","{起}–{迄}，{n} 度","{起}–{迄}，分攤","結算已送出，請按「更正」加入扣款。","從押金扣","已加入扣款","已用押金扣抵"]);
});

test("PLT-55 R16-TONE: the notification-switch exception is the 6 exact approved values in the switch lane only", () => {
  assert.equal(R16_SWITCH_APPROVED.length, 6);
  for (const value of R16_SWITCH_APPROVED) assert.equal(r16ApprovedSwitchValue(R16_SWITCH_LANE, value), true);
  for (const value of R16_SWITCH_APPROVED) {
    assert.equal(r16ApprovedSwitchValue("src/i18n/lanes/brand-v3-kit.ts", value), false);
    assert.equal(r16ApprovedSwitchValue(R16_SWITCH_LANE, value + "。"), false);
    assert.equal(r16ApprovedSwitchValue(R16_SWITCH_LANE, "現在" + value), false);
  }
  assert.equal(r16ApprovedSwitchValue(R16_SWITCH_LANE, "輪到你、有結果了會用 LINE 告訴你。"), false);
});
