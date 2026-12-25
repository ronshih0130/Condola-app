import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { readFileSync, readdirSync } from "node:fs";
import ts from "typescript";
import { statusTones, managerStatusTone, statusIcons } from "./status-tone";
import { ManagerStatusTag } from "./m/status-tag";
import { WideStatus } from "./m/wide-status";
import { leaseEndStatus } from "./m/money/lease-end";
import { moneyMonthStatus, type MoneyMonthBill } from "../../server/b3-money-month";
// The no-channel sentence comes from the lane (demo.test.ts flags hardcoded product names in components; b129-reminder-copy.test.ts pins it exactly).
import { reminderEvidenceCopy } from "../../i18n/lanes/notification-center";

// Spec-Change: 07-brand/brand-3.0-1113/data-components-spec.md §5 / stories.md PLT-58-AC4.
// Spec-Change: hub #172 Round 30, MGT-168-AC5: 已刪除 (settlement 更正紀錄) joins the §5 mute row.
// Spec-Change: hub #232 (data-components-spec §5, 2026-11-29 rows): B-071 續約 tones 要續約/依授權規則 ok, 不續約/有變動 warn, 已修改 mute.
// Spec-Change: hub c92ade6f, 07-brand/brand-3.0-1113/stories.md MGT-169-AC3/AC7 (Round 35): 未產生 danger tag, 未通過 grey tag.
// Spec-Change: MGT-170 / Round 37 (Ron 2026-12-06), frames.html warn tag.
// Spec-Change: MGT-175-AC2 — approved failure and joined-without-lease row words.
// Spec-Change: MGT-181-AC3 / Round 52 no-channel reminder danger.
// Spec-Change: MGT-157-AC9 amended — a bill settled from the deposit owes nothing and isn't a payment: mute.
const table = {
  danger: [reminderEvidenceCopy["zh-TW"].no_channel, "邀請寄送失敗", "已過期", "逾期未繳", "逾期 N 天", "不同意電子簽署", "簽署已過期", "身分驗證未通過", "未產生"],
  warn: ["已加入・尚未建立租約", "未列帳", "即將到期", "待出租", "即將空出", "續租倒數", "屋主退回了估價", "屋主要求補充資料", "新進", "已分類", "已回報・待確認", "待派工", "待補", "待補資料", "待核對證件", "待你回覆・N 小時", "待你簽署", "尚未確認", "尚未決定", "不續約", "有變動"],
  info: ["未加入", "招租中", "待簽約", "待加入並簽署", "已指派", "待繳", "部分已繳", "已退租・待收", "處理中", "已派工", "待到場", "待約時間", "待租客確認", "等師傅提時間", "待屋主核准", "待簽署", "邀請中", "已送出", "進行中", "待接單"],
  ok: ["出租中", "估價已核准", "已解決", "已結案", "已繳", "已簽署", "已完成", "已核准", "使用中", "已加入", "已付清", "要續約", "依授權規則：交給管理方"],
  mute: ["已取消", "租約草稿", "待確認", "暫停", "停用", "提前結束", "未到期", "草稿", "已結束", "已作廢", "已更正", "已轉呆帳", "已撤回", "已刪除", "已修改", "未通過", "已用押金扣抵"],
};
test("PLT-58-AC4: entire manager table and maintenance override, no inferred aliases", () => {
  assert.deepEqual(statusTones, { maintenance: { "待派工": "info" }, manager: Object.fromEntries(Object.entries(table).flatMap(([tone, statuses]) => statuses.map(status => [status, tone]))) });
  for (const status of ["未列狀態", "toString", "constructor"]) assert.equal(managerStatusTone(status), null);
  assert.equal(managerStatusTone("逾期 7 天"), "danger");
  assert.equal(managerStatusTone("待你回覆・24 小時"), "warn");
});
test("PLT-58-AC4: every mapped tag is noninteractive with D2 icon; every mute has no icon", () => {
  for (const [tone, statuses] of Object.entries(table)) for (const status of statuses) {
    const html = render(<ManagerStatusTag status={status}>{status}</ManagerStatusTag>);
    assert.match(html, new RegExp(`class="v3-wide-status v3-wide-${tone}"`));
    assert.doesNotMatch(html, /<(button|a)\b|tabindex|onclick/);
    const icon = statusIcons[tone as keyof typeof table];
    if (icon) assert.ok(html.includes(`data-status-icon="${icon}"`));
    else assert.doesNotMatch(html, /svg|data-status-icon/);
  }
});
test("PLT-58-AC4: overdue switches reuse moneyMonthStatus and captured property calendar, incl partial and lease-end", () => {
  for (const confirmed of ["0", "25"]) for (const today of ["2026-11-24", "2026-11-25", "2026-11-26"]) {
    const status = moneyMonthStatus("100", confirmed, false, "2026-11-25", today);
    const late = today === "2026-11-26";
    const bill: MoneyMonthBill = { status, leaseId: "synthetic", month: "2026-11", place: "Synthetic", tenantName: null,
      currency: "TWD", totalMinor: "100", confirmedMinor: confirmed, remainingMinor: String(100 - Number(confirmed)), dueDate: "2026-11-25", propertyToday: today,
      leaseEnd: { ended: true, endDate: "2026-11-20", stop: null, bills: [], canStop: false, canVoid: false, counted: true } };
    const regular = render(<WideStatus status={status}>{status}</WideStatus>);
    assert.match(regular, new RegExp(`v3-wide-${late ? "danger" : status === "future" ? "mute" : "info"}`));
    {
      const html = render(<>{leaseEndStatus(bill, "zh-TW")}</>);
      assert.match(html, new RegExp(`v3-wide-${late ? "danger" : "info"}`));
      assert.ok(html.includes(late ? "逾期未繳" : "已退租・待收"));
      if (late) assert.ok(!html.includes("已退租・待收"));
    }
  }
});

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(`${dir}/${e.name}`) : [`${dir}/${e.name}`]);
}
// Derive the adapter labels from its source, rather than maintaining a second mapping.
const adapterSource = ts.createSourceFile("wide-status.tsx", readFileSync("src/components/v3/m/wide-status.tsx", "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const adapterLabels: Record<string, string> = {};
function readAdapter(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(adapterSource) === "statuses" && node.initializer && ts.isAsExpression(node.initializer) && ts.isObjectLiteralExpression(node.initializer.expression)) {
    for (const prop of node.initializer.expression.properties) if (ts.isPropertyAssignment(prop) && ts.isStringLiteral(prop.initializer)) adapterLabels[prop.name.getText(adapterSource)] = prop.initializer.text;
  }
  ts.forEachChild(node, readAdapter);
}
readAdapter(adapterSource);
/** Reviewed baseline unknown/nonstatus tags are pinned to exact JSX, not a directory-wide exemption. */
function localTags(file: string, text = readFileSync(file, "utf8")) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  // Resolve identifiers via TypeScript symbols so aliases respect lexical scope.
  const host = ts.createCompilerHost({ noLib: true });
  host.getSourceFile = name => name === file ? source : undefined;
  const checker = ts.createProgram([file], { noLib: true }, host).getTypeChecker();
  function resolvedText(node: ts.Node, seen = new Set<ts.Symbol>()): string {
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      if (symbol && !seen.has(symbol)) {
        const next = new Set(seen); next.add(symbol);
        return (symbol.declarations ?? []).map(d => ts.isVariableDeclaration(d) && d.initializer ? resolvedText(d.initializer, next) : "").join(" ");
      }
    }
    return node.getText(source) + " " + node.getChildren(source).map(child => resolvedText(child, seen)).join(" ");
  }
  const found: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const open = ts.isJsxElement(node) ? node.openingElement : node;
      const name = open.tagName.getText(source);
      const props = open.attributes.properties.filter(p => ts.isJsxAttribute(p) && p.name.getText(source) === "className").map(p => resolvedText(p)).join(" ");
      if ((!file.startsWith("src/app/m/") || /v3-/.test(props)) && !/className="v3-(ops|leases|tenants)-badges"/.test(props) && /className=/.test(props) && /badge|\bchip\b|pill|v3-wide-(?:status|danger|warn|info|ok|mute|\$)|v3-money-status/.test(props)) found.push(node.getText(source));
      if ((name === "ManagerStatusTag" || name === "WideStatus") && ts.isJsxElement(node)) {
        const status = open.attributes.properties.find(p => ts.isJsxAttribute(p) && p.name.getText(source) === "status");
        const label = node.children.filter(ts.isJsxText).map(n => n.text.trim()).join("");
        if (status && ts.isJsxAttribute(status) && status.initializer && ts.isStringLiteral(status.initializer) && label) {
          assert.equal(name === "WideStatus" ? adapterLabels[status.initializer.text] : status.initializer.text, label, `${file}: status differs from visible label`);
        }
      }
      if (name === "ManagerStatusTag" || name === "WideStatus") assert.ok(!open.attributes.properties.some(p => ts.isJsxAttribute(p) && ["tone", "icon", "className", "style"].includes(p.name.getText(source))), `${file}: caller overrides shared tone/icon`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return found;
}
test("PLT-58-AC4: manager sweep rejects local status tone/tag choices beyond exact surveyed exceptions", () => {
  const baseline = JSON.parse(readFileSync("src/components/v3/status-tone-exceptions.json", "utf8"));
  const actual = Object.fromEntries([...files("src/components/v3/m"), ...files("src/app/m")].filter(f => f.endsWith(".tsx") && !f.includes(".test.") && !f.endsWith("/status-tag.tsx")).map(f => [f, localTags(f)]).filter(([, tags]) => (tags as string[]).length));
  assert.deepEqual(actual, baseline, "New/local manager status tag: use ManagerStatusTag and the approved §5 map; unknowns require OPEN-QUESTIONS");
});

test("PLT-58-AC4: shared tag retains 24px pill, small/500 tokens, and legacy unknowns are not assigned a tone", () => {
  const css = readFileSync("public/brand/v3/shell.css", "utf8");
  const rule = css.match(/html\[data-brand="v2"\]\[data-brand-v3\] \.v3-wide-status \{([^}]+)\}/)?.[1] ?? "";
  for (const declaration of ["height:var(--sp-6)", "font-size:var(--fs-small)", "font-weight:var(--fw-medium)", "border-radius:var(--r-btn)"]) assert.ok(rule.includes(declaration), declaration);
  const tokens = readFileSync("public/brand/v3/data-tokens.css", "utf8");
  assert.match(tokens, /\.v3-wide-status \{/);
  for (const declaration of ["--sp-6:24px", "--fs-small:.875rem", "--fw-medium:500"]) assert.ok(tokens.includes(declaration));
  assert.equal(render(<ManagerStatusTag status="未列狀態" fallback={<span>原文字</span>}>原文字</ManagerStatusTag>), "<span>原文字</span>");
});

test("PLT-58-AC4 hub #155: P-MNT dispatch info, other statuses inherit manager", () => {
  for (const [status, managerTone] of Object.entries(statusTones.manager)) {
    const tone = status === "待派工" ? "info" : managerTone;
    const html = render(<ManagerStatusTag status={status} viewerRole="maintenance">{status}</ManagerStatusTag>);
    assert.ok(html.includes(`v3-wide-${tone}`));
  }
});

test("PLT-58-AC4: sweep detects an injected off-map tone and rejects a caller override", () => {
  const injected = localTags("synthetic.tsx", '<span className="v3-wide-status v3-wide-danger">待派工</span>');
  assert.throws(() => assert.deepEqual(injected, []), assert.AssertionError);
  assert.throws(() => localTags("synthetic.tsx", '<ManagerStatusTag status="待派工" tone="danger">待派工</ManagerStatusTag>'), /caller overrides/);
});

// Fix round 1: PLT-58-AC4 must detect both dynamic and non-span local tags.
for (const probe of ['<span className={`v3-wide-${tone}`}>待繳</span>', '<div className="v3-wide-status v3-wide-info">待繳</div>']) {
  test(`PLT-58-AC4 sweep failing probe: ${probe}`, () => assert.notDeepEqual(localTags("synthetic.tsx", probe), []));
}
test("PLT-58-AC4 sweep rejects status different from visible label", () => {
  assert.throws(() => localTags("synthetic.tsx", '<ManagerStatusTag status="已繳">待繳</ManagerStatusTag>'), /visible label/);
  assert.throws(() => localTags("synthetic.tsx", '<WideStatus status="paid">待繳</WideStatus>'), /visible label/);
});

for (const declaration of ['const cls = "v3-wide-status v3-wide-danger";', 'let cls = "v3-wide-status v3-wide-danger";', 'const tone = "v3-wide-danger"; const cls = `v3-wide-status ${tone}`;']) {
  test(`PLT-58-AC4 round 3 sweep variable probe: ${declaration}`, () => {
    assert.notDeepEqual(localTags("src/app/m/probe.tsx", `${declaration}<span className={cls}>待派工</span>`), []);
  });
}
