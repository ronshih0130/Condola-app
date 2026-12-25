// MGT-158-AC5/AC10/AC13/AC25: execute the actual card handlers with isolated hooks and transport.
// No browser, network, server action, database or secret configuration is loaded.
import React from "react";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import { renderToStaticMarkup } from "react-dom/server";
import * as views from "./views";
import { esignCopy } from "../../../i18n/lanes/brand-v3-esign";
import { EsignCardV3 } from "../m/leases/esign-card";
import * as dates from "./dates";
import * as request from "./request";
import { paperCopy } from "./copy";
import type { PaperCardProps } from "./card";

const id = "00000000-0000-4000-8000-000000000001";
const props: PaperCardProps = { leaseId: id, view: { contract: null, legacy: [], voidedCount: 1 },
  role: "admin", today: "2026-11-24", canUpload: true, canVoid: false, online: null,
  dates: { timezone: "Asia/Taipei", calendar: "gregorian", locale: "zh-TW" }, subtitle: "信義路 2 樓・陳怡君" };
const file = new File(["%PDF-synthetic"], "租約.pdf", { type: "application/pdf" });
type Node = React.ReactElement<Record<string, unknown>>;
const requireHere = createRequire(import.meta.url);
function harness(overrides: Record<string, unknown> = {}, initial = props) {
  const cells: unknown[] = []; let cursor = 0, refreshed = 0;
  const dialogs: { open: boolean; showModal(): void; close(): void }[] = [];
  const hooks = { ...React,
    useState(initial: unknown) { const at = cursor++; if (!(at in cells)) cells[at] = initial;
      return [cells[at], (value: unknown) => { cells[at] = typeof value === "function" ? value(cells[at]) : value; }]; },
    useRef(initial: unknown) { const at = cursor++; if (!(at in cells)) cells[at] = { current: initial }; return cells[at]; },
  };
  const mocks: Record<string, unknown> = { "../m/leases/esign-card": { EsignCardV3 }, react: hooks, "./views": views, "./copy": { paperCopy }, "./dates": dates,
    "./request": { ...request, ...overrides }, "next/navigation": { useRouter: () => ({ refresh() { refreshed++; } }) },
    "../../../i18n/lanes/brand-v3-esign": { esignCopy },
    "../../../server/esign/actions-v3": { actionEsignStep3: async () => { throw Error("unexpected online write"); } } };
  const code = ts.transpileModule(readFileSync("src/components/v3/paper-contract/card.tsx", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  const exports: { PaperCard?: (p: PaperCardProps) => React.ReactNode } = {};
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    if (name === "react/jsx-runtime") return requireHere(name);
    throw Error(`Unmocked ${name}`);
  }, exports);
  function expand(value: React.ReactNode): React.ReactNode {
    if (Array.isArray(value)) return value.map((child, key) => { const expanded = expand(child);
      return React.isValidElement(expanded) ? React.cloneElement(expanded, { key: expanded.key ?? key }) : expanded; });
    if (!React.isValidElement(value)) return value;
    const element = value as Node;
    if (typeof element.type === "function") return expand((element.type as (p: unknown) => React.ReactNode)(element.props));
    if (element.type === "dialog") {
      const ref = element.props.ref as { current: unknown };
      if (!ref.current) { const dialog = { open: false, showModal() { this.open = true; }, close() { this.open = false; } }; ref.current = dialog; dialogs.push(dialog); }
    }
    return React.cloneElement(element, undefined, expand(element.props.children as React.ReactNode));
  }
  function tree() { cursor = 0; return expand(exports.PaperCard!(initial)); }
  function walk(value: React.ReactNode): Node[] {
    if (Array.isArray(value)) return value.flatMap(v => walk(v));
    if (!React.isValidElement(value)) return [];
    const node = value as Node; return [node, ...walk(node.props.children as React.ReactNode)];
  }
  function nodes() { return walk(tree()); }
  function find(predicate: (n: Node) => boolean) { const node = nodes().find(predicate); assert.ok(node, "control exists"); return node; }
  const text = (node: Node) => renderToStaticMarkup(node);
  const button = (label: string) => find(n => n.type === "button" && text(n).includes(`>${label}</button>`));
  const fire = (n: Node, event: string, arg: unknown = {}) => (n.props[event] as (a: unknown) => unknown)(arg);
  return { nodes, find, button, fire, tree, dialogs, refreshed: () => refreshed,
    html: () => renderToStaticMarkup(tree()),
    choose: () => fire(find(n => n.type === "input" && n.props.type === "file"), "onChange", { target: { files: [file], value: "" } }),
    date: () => fire(find(n => n.type === "input" && n.props.type === "date"), "onChange", { target: { value: "2026-11-23" } }),
    submit: () => fire(find(n => n.type === "form"), "onSubmit", { preventDefault() {} }),
  };
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred<T>() { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }

test("AC5/AC13 choose stages; definite refusal keeps the file, uncertain retry retains request ID", async () => {
  let fail: "refused" | "uncertain" | "none" = "refused";
  const calls: string[] = [];
  const h = harness({ stageFile: async (_lease: string, chosen: File, key: string) => {
    assert.equal(chosen, file); calls.push(key);
    if (fail === "refused") return { ok: false, reason: "limit" };
    if (fail === "uncertain") throw Error("uncertain");
    return { ok: true, stagedId: id };
  } });
  h.fire(h.button(paperCopy.uploadTitle), "onClick"); assert.equal(h.dialogs[0].open, true);
  h.choose(); await flush();
  assert.match(h.html(), /租約.pdf/); assert.ok(h.html().includes(`<small role="alert">${paperCopy.refused}</small>`)); assert.ok(h.html().includes(`<p role="alert">${paperCopy.limits}</p>`));
  assert.equal(h.nodes().filter(n => n.type === "button" && n.props.children === paperCopy.retry).length, 0);
  h.date(); assert.equal(h.button(paperCopy.upload).props.disabled, true); h.submit();
  h.fire(h.button(paperCopy.remove), "onClick"); await flush(); assert.doesNotMatch(h.html(), /租約.pdf/); assert.equal(calls.length, 1);
  fail = "uncertain"; h.choose(); await flush(); assert.match(h.html(), /租約.pdf/);
  assert.match(h.html(), /role="alert"/); const uncertainId = calls.at(-1);
  fail = "none"; h.fire(h.button(paperCopy.retry), "onClick"); await flush();
  assert.equal(calls.at(-1), uncertainId); assert.equal(h.nodes().filter(n => n.type === "button" && n.props.children === paperCopy.retry).length, 0); assert.doesNotMatch(h.html(), /role="alert"/);
  assert.match(h.html(), /租約.pdf/); assert.equal(h.find(n => n.type === "form").props["aria-busy"], false);
});

test("AC5 remove resolves uncertain staging once and discards; refusal needs no unstage", async () => {
  let uncertain = true, refused = false, unstage = 0; const ids: string[] = [];
  const h = harness({ stageFile: async (_lease: string, _file: File, key: string) => {
    ids.push(key); if (uncertain) throw Error("uncertain");
    return refused ? { ok: false, reason: "invalid" } : { ok: true, stagedId: id };
  }, paperPost: async (_lease: string, body: unknown) => { assert.deepEqual(body, { op: "unstage", stagedId: id }); unstage++; return { ok: true }; } });
  h.choose(); await flush(); uncertain = false;
  h.fire(h.button(paperCopy.remove), "onClick"); await flush();
  assert.equal(ids[0], ids[1]); assert.equal(unstage, 1); assert.doesNotMatch(h.html(), /租約.pdf/);
  uncertain = true; h.choose(); await flush(); uncertain = false; refused = true;
  h.fire(h.button(paperCopy.remove), "onClick"); await flush();
  assert.equal(unstage, 1); assert.doesNotMatch(h.html(), /租約.pdf/);
});

test("AC5 record double-submit lock, uncertain retry identity, alert and refresh only after success", async () => {
  const pending = deferred<unknown>(); const calls: unknown[][] = []; let first = true;
  const h = harness({ stageFile: async () => ({ ok: true, stagedId: id }), recordPaper: async (...args: unknown[]) => {
    calls.push(args); if (first) { first = false; await pending.promise; throw Error("uncertain"); } return { ok: true };
  } });
  h.choose(); await flush(); h.date();
  const submit = h.find(n => n.type === "form");
  h.fire(submit, "onSubmit", { preventDefault() {} }); h.fire(submit, "onSubmit", { preventDefault() {} });
  assert.equal(calls.length, 1); assert.equal(h.button(paperCopy.upload).props.disabled, true);
  pending.resolve(null); await flush(); assert.match(h.html(), /role="alert"/); assert.equal(h.refreshed(), 0);
  h.submit(); await flush(); assert.deepEqual(calls[1], calls[0]);
  assert.deepEqual(calls[0].slice(2), ["2026-11-23", [id]]); assert.equal(h.refreshed(), 1); assert.doesNotMatch(h.html(), /租約.pdf/);
});

test("AC25 void reason, double-submit lock, failure alert and retry", async () => {
  const pending = deferred<unknown>(); const calls: unknown[][] = [];
  const live: PaperCardProps = { ...props, canUpload: false, canVoid: true, view: { legacy: [], contract: {
    id, signedOn: "2026-11-23", uploadedAt: "2026-11-23T08:40:00Z", uploadedBy: { id, name: "王怡君" },
    files: [{ id, name: "租約.pdf", mime: "application/pdf", size: 14 }],
  } } };
  const h = harness({ voidPaper: async (...args: unknown[]) => { calls.push(args); if (calls.length === 1) { await pending.promise; return { ok: false }; } return { ok: true }; } }, live);
  h.fire(h.button(paperCopy.voidEntry), "onClick");
  h.submit(); assert.equal(calls.length, 0);
  h.fire(h.find(n => n.type === "textarea"), "onChange", { target: { value: "上傳錯誤" } });
  const submit = h.find(n => n.type === "form");
  h.fire(submit, "onSubmit", { preventDefault() {} }); h.fire(submit, "onSubmit", { preventDefault() {} }); assert.equal(calls.length, 1); assert.equal(h.button(paperCopy.void).props.disabled, true);
  pending.resolve(null); await flush(); assert.match(h.html(), /role="alert"/);
  h.submit(); await flush(); assert.equal(calls.length, 2); assert.deepEqual(calls[1].slice(2), [id, "上傳錯誤"]);
  assert.equal(h.refreshed(), 1);
});

test("AC25 history loading state, read alert and retry", async () => {
  const pending = deferred<unknown>(); let calls = 0;
  const h = harness({ readHistory: async () => { if (++calls === 1) { await pending.promise; throw Error("unavailable"); } return []; } });
  h.fire(h.button(paperCopy.historyEntry), "onClick");
  assert.match(h.html(), /v3-paper-history-skeleton/); assert.match(h.html(), /aria-busy="true"/);
  pending.resolve(null); await flush(); assert.match(h.html(), /role="alert"/); assert.ok(h.html().includes(paperCopy.readFailed));
  h.fire(h.button(paperCopy.retry), "onClick"); await flush(); assert.equal(calls, 2); assert.doesNotMatch(h.html(), /role="alert"/);
});

test("MGT-158-AC5 upload refusals identify the requirement and preserve the signed date and staged file", async () => {
  let reason = "open";
  const h = harness({ stageFile: async () => ({ ok: true, stagedId: id }), recordPaper: async () => ({ ok: false, reason }) });
  h.choose(); await flush(); h.date();
  for (const [code, message] of [["open", paperCopy.blocked], ["signed", "此租約已簽署。"], ["failed", paperCopy.failed]]) {
    reason = code;
    h.submit(); await flush();
    assert.ok(h.html().includes(`role="alert">${message}</p>`), code);
    assert.equal(h.button(paperCopy.upload).props.disabled, false);
    assert.equal(h.refreshed(), 0);
  }
  for (const [code, message] of [["open", paperCopy.blocked], ["signed", "此租約已簽署。"]]) {
    const refused = harness({ stageFile: async () => ({ ok: false, reason: code }) });
    refused.choose(); await flush();
    assert.ok(refused.html().includes(`role="alert">${message}</p>`), code);
  }
});
