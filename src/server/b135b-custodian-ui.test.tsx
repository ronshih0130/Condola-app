import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PropertyCustodianPanel, PropertyCustodianLoading } from "../components/v3/m/custodian/property-custodian";
import { OwnerCustodianCard, OwnerCustodianLoading, CustodianLoadError } from "../components/v3/m/custodian/owner-custodian";
import type { PropertyCustodianView, OwnerCustodianView } from "./b135b-custodian";
import { brandV3CustodianCopy } from "../i18n/lanes/brand-v3-custodian";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve, dirname } from "node:path";
import ts from "typescript";
import type { CustodianRequest, CustodianSave } from "../components/v3/m/custodian/shared";

const property: PropertyCustodianView = { status: "ok", name: "測試物件", canEdit: true, override: null, overrideAt: null,
  ownerContactId: "o", ownerCustodian: "owner", resolved: "owner", source: "owner" };
const owner: OwnerCustodianView = { status: "ok", name: "測試屋主", canEdit: true, custodian: "owner", effectiveAt: null };
const forbidden = /管理費|電費規則|收款方|撥款方式|下一期|押金轉預付/;
const renderProperty = (view = property) => renderToStaticMarkup(<PropertyCustodianPanel locale="zh-TW" propertyId="p" view={view} />);
const renderOwner = (view = owner) => renderToStaticMarkup(<OwnerCustodianCard locale="zh-TW" ownerId="o" view={view} />);

test("MGT-83 AC1/3/5: only custody, real source and value, controls only for editors", () => {
  for (const canEdit of [true, false]) {
    const inherit = renderProperty({ ...property, canEdit });
    assert.match(inherit, /押金保管方.*屋主自行保管.*沿用屋主/);
    assert.equal(inherit.includes("覆寫部分設定"), canEdit);
    const overridden = renderProperty({ ...property, canEdit, override: "company", resolved: "company", source: "property" });
    assert.match(overridden, /公司保管.*本物件/);
    assert.equal(overridden.includes("編輯設定"), canEdit);
    assert.equal(overridden.includes("全部恢復沿用屋主"), canEdit);
    const missing = renderProperty({ ...property, canEdit, ownerCustodian: null, ownerContactId: null, resolved: null, source: "missing" });
    assert.match(missing, /尚未設定，補上屋主後即可沿用其設定/);
    assert.doesNotMatch(missing, /屋主自行保管|公司保管/);
    // Owner present but not set: 尚未設定 alone, no "add an owner" hint.
    const unset = renderProperty({ ...property, canEdit, ownerCustodian: null, ownerContactId: "o", resolved: null, source: "missing" });
    assert.match(unset, /尚未設定/); assert.doesNotMatch(unset, /補上屋主/);
    const ownerHtml = renderOwner({ ...owner, canEdit });
    assert.equal(ownerHtml.includes('type="radio"'), canEdit);
    assert.equal(ownerHtml.includes("儲存變更"), canEdit);
    assert.match(ownerHtml, /屋主自行保管/);
    for (const html of [inherit, overridden, missing, ownerHtml]) assert.doesNotMatch(html, forbidden);
  }
  assert.match(renderOwner({ ...owner, custodian: null, canEdit: false }), /尚未設定/);
  assert.deepEqual(Object.keys(brandV3CustodianCopy("en")), Object.keys(brandV3CustodianCopy("zh-TW")));
});

test("MGT-83 loading and failure bodies carry no fake value or editing controls", () => {
  for (const node of [<PropertyCustodianLoading key="property" />, <OwnerCustodianLoading key="owner" />]) {
    const html = renderToStaticMarkup(node);
    assert.match(html, /aria-busy="true"/);
    assert.doesNotMatch(html, /屋主自行保管|公司保管|<button/);
  }
  const error = renderToStaticMarkup(<CustodianLoadError locale="zh-TW" retryHref="/retry" />);
  assert.match(error, /目前無法載入，請再試一次。/);
  assert.match(error, /href="\/retry">再試一次/);
});

// Execute actual component event handlers via the isolated hooks pattern used by
// paper-contract/card-interactions.test.tsx. No browser launch, network or database.
type Node = React.ReactElement<Record<string, unknown>>;
function harness(kind: "owner" | "property", save: CustodianSave) {
  const cells: unknown[] = []; let cursor = 0, ids = 0;
  const dialog = { open: false, showModal() { this.open = true; }, close() { this.open = false; } };
  const hooks = { ...React,
    useState(initial: unknown) { const i = cursor++; if (!(i in cells)) cells[i] = typeof initial === "function" ? initial() : initial;
      return [cells[i], (value: unknown) => { cells[i] = typeof value === "function" ? value(cells[i]) : value; }]; },
    useRef(initial: unknown) { const i = cursor++; if (!(i in cells)) cells[i] = { current: initial }; return cells[i]; },
    useId: () => "fixture-" + ++ids, useEffect: () => {},
  };
  const modules = new Map<string, Record<string, unknown>>();
  function load(file: string): Record<string, unknown> {
    if (modules.has(file)) return modules.get(file)!;
    const exports: Record<string, unknown> = {}; modules.set(file, exports);
    const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
    } }).outputText;
    new Function("require", "exports", code)((name: string) => {
      if (name === "react") return hooks;
      if (name.startsWith("./")) {
        const path = resolve(dirname(file), name);
        if (["shared", "loading"].includes(name.slice(2))) return load(path + ".tsx");
      }
      return createRequire(file)(name);
    }, exports);
    return exports;
  }
  const file = resolve("src/components/v3/m/custodian", kind + "-custodian.tsx");
  const Component = load(file)[kind === "owner" ? "OwnerCustodianCard" : "PropertyCustodianPanel"] as (props: unknown) => React.ReactNode;
  function expand(value: React.ReactNode): React.ReactNode {
    if (Array.isArray(value)) return value.map((child, key) => { const expanded = expand(child);
      return React.isValidElement(expanded) ? React.cloneElement(expanded, { key: expanded.key ?? key }) : expanded; });
    if (!React.isValidElement(value)) return value;
    const el = value as Node;
    if (el.type === React.Fragment) return expand(el.props.children as React.ReactNode);
    if (typeof el.type === "function") {
      // ToastRegion has a real timer effect; use its presentation only in this harness.
      if (el.type.name === "ToastRegion") return el.props.toast ? String((el.props.toast as {text: string}).text) : null;
      return expand((el.type as (p: unknown) => React.ReactNode)(el.props));
    }
    if (el.type === "dialog") (el.props.ref as { current: unknown }).current = dialog;
    return React.cloneElement(el, undefined, expand(el.props.children as React.ReactNode));
  }
  function tree() { cursor = 0; ids = 0; return expand(Component({ locale: "zh-TW", propertyId: "p", ownerId: "o", view: kind === "owner" ? owner : property, save })); }
  function walk(value: React.ReactNode): Node[] {
    if (Array.isArray(value)) return value.flatMap(walk);
    if (!React.isValidElement(value)) return [];
    const el = value as Node;
    return el.type === "dialog" && !dialog.open ? [] : [el, ...walk(el.props.children as React.ReactNode)];
  }
  function find(predicate: (n: Node) => boolean) { const el = walk(tree()).find(predicate); assert.ok(el, "control exists"); return el; }
  const button = (label: string) => find(n => n.type === "button" && n.props.children === label);
  const radio = (value: string) => find(n => n.type === "input" && n.props.value === value);
  const fire = (el: Node, event: string) => { assert.notEqual(el.props.disabled, true); (el.props[event] as () => void)(); };
  return { button, radio, dialog, click: (label: string) => fire(button(label), "onClick"),
    toggle: () => fire(find(n => n.props.role === "switch"), "onClick"),
    choose: (value: string) => fire(radio(value), "onChange"), html: () => renderToStaticMarkup(tree()) };
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test("MGT-83 AC2/4/6: handlers preserve selection, retry identity, confirm restore and report conflict", async () => {
  const calls: CustodianRequest[] = [];
  let status = "unavailable";
  const save: CustodianSave = async req => { calls.push(req); return { status }; };
  const h = harness("property", save);
  h.click("覆寫部分設定"); h.toggle();
  assert.equal(h.radio("owner").props.checked, false); assert.equal(h.radio("company").props.checked, false);
  h.choose("company"); assert.match(h.html(), /只影響之後新收的押金/);
  h.click("儲存物件設定"); await flush();
  assert.match(h.html(), /沒有存成功/); assert.equal(h.radio("company").props.checked, true);
  status = "ok"; h.click("再試一次"); await flush();
  assert.match(h.html(), /已更新物件金流設定/);
  assert.deepEqual(calls[0], calls[1]);
  h.click("全部恢復沿用屋主"); assert.equal(h.dialog.open, true); assert.equal(calls.length, 2);
  h.click("取消"); assert.equal(h.dialog.open, false); assert.equal(calls.length, 2);
  h.click("全部恢復沿用屋主"); h.click("恢復沿用"); await flush();
  assert.equal(h.dialog.open, false); assert.match(h.html(), /沿用屋主/);
  assert.equal(calls[2].custodian, null); assert.notEqual(calls[2].requestId, calls[0].requestId);
  const o = harness("owner", save);
  assert.equal(o.button("儲存變更").props.disabled, true);
  o.choose("company"); assert.match(o.html(), /保管方依收款當時的設定/);
  status = "conflict"; o.click("儲存變更"); await flush();
  assert.match(o.html(), /狀態已變更，請重新整理。/); assert.equal(o.radio("company").props.checked, true);
});
