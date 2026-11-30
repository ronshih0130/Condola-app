import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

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
const OWN_STATUS_EXACT = ["代屋主確認收款", "收款帳戶是屋主的，你只是代他在系統裡記下「已收到」，不是代他收錢。", "已代{屋主}記下這筆收款。", "收款", "待收款", "待收款紀錄",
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

function hitsFor(words: string[]) {
  const hits: string[] = [];
  for (const file of sourceFiles()) {
    const rel = relative(root, file);
    const text = withoutR35ToMoney(withoutR26ReminderCopy(withoutR5TeamRole(withoutVendorDocsIssue(withoutApprovedReportRentNames(withoutOwnStatus(withoutManagerAreaName(withoutV3StopNote(withoutApprovedDepositCopy(decode(read(file)), rel), rel), rel), rel), rel), rel), rel), rel), rel);
    if (file.endsWith(".json")) {
      const data = JSON.parse(text) as Record<string, unknown>;
      for (const [key, value] of Object.entries(data)) {
        const rendered = String(value);
        for (const word of words) {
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
  for (const exact of ['"更正收款紀錄"', '"作廢此筆收款紀錄？"', '"收款證明"', '>收款證明</a>'.repeat(3), '>收款證明（選填）<']) {
    assert.equal(withoutApprovedDepositCopy(exact, lane).includes("收款"), false);
    assert.equal(withoutApprovedDepositCopy(exact + exact, lane).includes("收款"), true);
    assert.equal(withoutApprovedDepositCopy(exact, "src/components/other.tsx"), exact);
  }
  for (const other of ['"收款證明（選填）"', '>收款證明（選填）延伸<', 'const 收款證明 = true;', '"更正收款紀錄延伸"', '"作廢此筆收款紀錄？延伸"']) {
    assert.equal(withoutApprovedDepositCopy(other, lane), other);
  }
});
