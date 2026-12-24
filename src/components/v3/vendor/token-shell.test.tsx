import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { VendorTokenShell, type VendorTokenShellProps } from "./token-shell";
import { vendorTokenCopy } from "../../../i18n/lanes/brand-v3-vendor-token";
import { ownStatusCopy } from "../../../i18n/lanes/brand-v3-own-status";

const props: VendorTokenShellProps = {
  locale: "zh-TW", context: { name: "陳師傅", company: "測試公司", property: "測試公寓", status: "assigned", accounts: true },
  title: "水龍頭", address: "測試地址", window: "Monday", status: "已指派", reported: false, canReport: true,
  children: <section data-testid="existing">Existing controls</section>,
};

test("V-TOKEN / OV-SH-PHONE: ven-off lead, scoped brand, exact job card, no avatar or login", () => {
  const html = renderToStaticMarkup(<VendorTokenShell {...props} />);
  for (const text of ["租多啦・廠商", "陳師傅 你好｜管理方：測試公司", "本案", "測試公寓・水龍頭", "狀態", "地址", "約定到場", "已指派", "測試地址", "Monday", vendorTokenCopy("zh-TW").off, "回報進度"]) assert.ok(html.includes(text), text);
  assert.match(html, /href="#.*?"/);
  assert.match(html, /data-testid="existing"/);
  assert.doesNotMatch(html, /href="\/(?:login|v|api)|avatar|role="menu"|sidebar|登入後看全部未結案件/);
  assert.equal((html.match(/aria-haspopup="dialog"/g) ?? []).length, 3, "three restricted tabs; bell hidden");
});

test("MGT-206-AC5: with vendor accounts off no page behind the link has a tab or the sheet; the job stays", () => {
  const html = renderToStaticMarkup(<VendorTokenShell {...props} context={{ ...props.context, accounts: false }} notificationHref="/v/token/notifications" />);
  assert.doesNotMatch(html, /v-token-tabs|v-token-sheet|<dialog|aria-haspopup|\/notifications|>工作台<|>收款<|>通知</);
  assert.match(html, /測試公寓・水龍頭/); assert.match(html, /data-testid="existing"/);
});

test("V-TOKEN: reported handoff uses clock, no completion tick or report primary", () => {
  const html = renderToStaticMarkup(<VendorTokenShell {...props} reported canReport={false} status="已回報，待公司核對" />);
  assert.match(html, /v3-wait/); assert.match(html, /已回報，待公司核對/);
  assert.doesNotMatch(html, /v3-completion|>回報進度</);
});

test("OV-SH-NONAME / locale: absent names never invent a signed-in identity", () => {
  for (const locale of ["en", "zh-TW"] as const) {
    const html = renderToStaticMarkup(<VendorTokenShell {...props} locale={locale} context={{ ...props.context, name: "" }} />);
    assert.ok(html.includes(vendorTokenCopy(locale).contextNoName.replace("{company}", props.context.company)));
    assert.ok(html.includes(ownStatusCopy(locale).vendorTab));
    assert.doesNotMatch(html, /你好｜|Hello |avatar/);
  }
});

// Spec-Change: VEN-01, the shell is drawn on the server; its tabs and sheet are their own browser part (token-tabs.tsx).
test("V-TOKEN-TABS: each actual handler opens the same native modal, return closes, zero network", t => {
  let calls = 0; let opened = 0; let closed = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; throw new Error("No network allowed"); });
  const requireHere = createRequire(import.meta.url);
  const source = readFileSync(new URL("./token-tabs.tsx", import.meta.url), "utf8");
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  const exports: Record<string, unknown> = {};
  let ids = 0;
  new Function("require", "exports", output)((name: string) => name === "react" ? {
    ...React, useId: () => `test-${++ids}`, useRef: () => ({ current: { showModal() { opened++; }, close() { closed++; } } }),
  } : requireHere(name), exports);
  const Component = exports.VendorTokenTabs as (p: Pick<VendorTokenShellProps, "locale">) => React.ReactNode;
  type Element = React.ReactElement<Record<string, unknown>>;
  function all(node: React.ReactNode): Element[] {
    if (Array.isArray(node)) return node.flatMap(all);
    if (!React.isValidElement(node)) return [];
    const element = node as Element;
    return [element, ...all(element.props.children as React.ReactNode)];
  }
  const nodes = all(Component({ locale: props.locale }));
  const tabs = nodes.filter(node => node.type === "button" && node.props["aria-haspopup"] === "dialog");
  assert.equal(tabs.length, 3);
  for (const tab of tabs) (tab.props.onClick as () => void)();
  assert.equal(opened, 3);
  // VEN-16-AC6 (Round 10 batch 2, Q33) + Grill 5 = A: a token page has no notification page, so no bell, and the
  // 通知 tab opens V-TOKEN-TABS like the other two (Spec-Change: hub 07-brand/brand-3.0-1113/stories.md § Round 10 batch 2).
  assert.ok(!nodes.some(node => node.props.className === "v-token-bell"), "no bell on a token page");
  assert.ok(!nodes.some(node => node.type === "a" && typeof node.props.href === "string" && String(node.props.href).includes("/notifications")));
  const modal = nodes.find(node => node.type === "dialog")!;
  assert.ok(modal.props["aria-labelledby"]); assert.ok(modal.props["aria-describedby"]);
  const html = renderToStaticMarkup(modal);
  assert.match(html, /登入後才能看全部未結案件/);
  assert.match(html, /單案連結僅能處理此張工單，無法查看歷史清單。/);
  assert.equal((html.match(/<button/g) ?? []).length, 1);
  const back = nodes.find(node => node.type === "button" && node.props.children === vendorTokenCopy("zh-TW").back)!;
  (back.props.onClick as () => void)();
  assert.equal(closed, 1); assert.equal(calls, 0);
  assert.doesNotMatch(source, /fetch\(|useRouter|useEffect|\/login|\/notifications|\/api\//);
});

test("V-TOKEN: token-only scoped CSS, 44px controls, centered phone at desktop, outline existing actions", () => {
  const css = readFileSync("public/brand/v3/vendor-token.css", "utf8");
  assert.doesNotMatch(css, /#[a-f0-9]{3,8}\b|linear-gradient|@media/i);
  assert.match(css, /min-height: 44px/); assert.match(css, /min-width: 44px/);
  assert.match(css, /max-width: 560px; margin-inline: auto/);
  assert.match(css, /safe-area-inset-bottom/);
  assert.match(css, /\.v-token-existing \.btn \{[^}]*background: var\(--c-surface\)/);
});
