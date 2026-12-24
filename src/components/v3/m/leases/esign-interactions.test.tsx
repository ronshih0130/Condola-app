// AC24/AC10: execute the real controller with isolated React hooks and injected actions; no network.
import React from "react";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import * as model from "./esign-model";
import * as copy from "../../../../i18n/lanes/brand-v3-esign";
import * as inviteCopy from "../../../../i18n/lanes/brand-v3-invite-card";
import type { EsignCardProps } from "./esign-card";

type Node = React.ReactElement<Record<string, unknown>>;
const requireHere = createRequire(import.meta.url);
const data: model.SendForm = { onlineSendBlocked: false, organization: { name: "安居物業", timezone: "Asia/Taipei", firm_kind: "self", created_by: "admin", today: "2026-11-24", maximum: "2026-12-24" },
  tenants: [{ contactId: "tenant", name: "租客", joined: true }], owners: [], ownerOption: false, companySigners: [{ id: "admin", name: "王怡君" }], defaultCompanySigner: "admin" };
function harness(input: Partial<EsignCardProps> = {}) {
  const cells: unknown[] = []; let cursor = 0, refreshes = 0;
  const hooks = { ...React, useEffect() {}, useState(value: unknown) { const i = cursor++; if (!(i in cells)) cells[i] = value;
    return [cells[i], (value: unknown) => { cells[i] = typeof value === "function" ? value(cells[i]) : value; }]; },
    useRef(value: unknown) { const i = cursor++; if (!(i in cells)) cells[i] = { current: value }; return cells[i]; } };
  const mocks: Record<string, unknown> = { react: hooks, "./esign-model": model, "../../../../i18n/lanes/brand-v3-esign": copy, "../../../../i18n/lanes/brand-v3-invite-card": inviteCopy,
    "next/navigation": { useRouter: () => ({ refresh() { refreshes++; } }) },
    "../../../v4/send-sheet": { SendSheet: "SendSheet" },
    "./esign-views": Object.fromEntries(["SigningSendForm", "SigningStatus", "SigningVoidForm", "SigningDocumentForm", "SigningLogContent"].map(name => [name, name])),
  };
  const code = ts.transpileModule(readFileSync("src/components/v3/m/leases/esign-card.tsx", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  const api = {} as { EsignCardV3: (p: EsignCardProps) => React.ReactNode };
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name]; if (name === "react/jsx-runtime") return requireHere(name); throw Error(name);
  }, api);
  const props: EsignCardProps = { leaseId: "lease", role: "admin", view: { mode: "none", canVoid: false }, data, log: [],
    send: async () => ({ ok: false, reason: "generic" }), step: async () => ({ ok: false, reason: "generic" }), ...input };
  function walk(value: React.ReactNode): Node[] {
    if (Array.isArray(value)) return value.flatMap(walk);
    if (!React.isValidElement(value)) return [];
    const n = value as Node;
    if (typeof n.type === "function") return walk((n.type as (p: unknown) => React.ReactNode)(n.props));
    return [n, ...walk(n.props.children as React.ReactNode)];
  }
  function node(name: string) { cursor = 0; const n = walk(api.EsignCardV3(props)).find(n => n.type === name); assert.ok(n); return n; }
  return { node, refreshes: () => refreshes };
}
test("AC24 send refusals render their sentence and permit retry; thrown failures use GS-02", async () => {
  for (const reason of ["open", "tenant", "owner", "company", "deadline", "resend_too_soon", "resend_limit", "generic", "throw"] as const) {
    let calls = 0;
    const h = harness({ send: async () => { calls++; if (reason === "throw") throw Error("private"); return { ok: false, reason, retryAfterSeconds: 12 }; } });
    const submit = () => (h.node("SigningSendForm").props.onSubmit as (e: unknown) => Promise<void>)({ preventDefault() {}, currentTarget: undefined });
    await submit();
    const form = h.node("SigningSendForm");
    assert.equal(form.props.error, model.refusalSentence(reason, "王怡君", "安居物業", 12));
    assert.equal(form.props.busy, false); assert.equal(h.refreshes(), 0);
    await submit(); assert.equal(calls, 2);
  }
});
test("MGT-160-AC9 / MGT-158-AC24 an open invitation for another lease is named under 送出簽署, with the way to it; the next try clears it", async () => {
  for (const [locale, line, label] of [
    ["zh-TW", "租客乙已有一份待接受的邀請（租客・信義路 2 樓）。該邀請接受或失效後，即可送出簽署。", "前往該邀請"],
    ["en", "租客乙 already has a pending invitation (Tenant · 信義路 2 樓). You can send this for signing once it is accepted or expires.", "Go to that invitation"],
  ] as const) {
    let first = true;
    const h = harness({ locale, send: async () => {
      if (!first) return { ok: false, reason: "generic" };
      first = false;
      return { ok: false, error: "errors.forbidden", reason: "invitation", elsewhere: { name: "租客乙", role: "tenant", place: "信義路 2 樓", href: "/m/leases/other" } };
    } });
    const submit = () => (h.node("SigningSendForm").props.onSubmit as (e: unknown) => Promise<void>)({ preventDefault() {}, currentTarget: undefined });
    await submit();
    assert.deepEqual([h.node("SigningSendForm").props.error, h.node("SigningSendForm").props.errorLink, h.node("SigningSendForm").props.busy], [line, { href: "/m/leases/other", label }, false]);
    await submit();
    assert.deepEqual([h.node("SigningSendForm").props.error, h.node("SigningSendForm").props.errorLink], [copy.esignCopy(locale).saveFailure, undefined]);
  }
});
test("AC10 halted paper handoff prefills the verbatim approved reason and opens paper only after successful void", async () => {
  const oldDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: { activeElement: { focus() {} } } });
  try {
    let paper = 0, success = false;
    const view: model.OnlineSigning = { mode: "online", caseId: "case", versionId: "version", v3: true, state: "halted", halted: "objection", pair: "company_tenant", signBy: "2026-12-24T16:00:00Z", selfSign: false, canVoid: true, resend: null,
      signers: [{ name: "陳怡君", role: "tenant", userId: "tenant", contactId: "contact", represents: null, status: "pending", signedAt: null, foreign: false, documentCheckPending: false, haltedBy: true }] };
    const h = harness({ view, onPaper: () => paper++, step: async form => {
      assert.equal(form.get("caseId"), "case"); assert.equal(form.get("step"), "void");
      return success ? { ok: true, leaseId: "lease" } : { ok: false, reason: "generic" };
    } });
    (h.node("SigningStatus").props.onVoid as (paper: boolean) => void)(true);
    assert.equal(h.node("SigningVoidForm").props.reason, "租客不同意以電子方式簽署");
    const failedIdentity = harness({ view: { ...view, halted: "identity_failed" }, onPaper: () => paper++ });
    (failedIdentity.node("SigningStatus").props.onVoid as (paper: boolean) => void)(true);
    assert.equal(failedIdentity.node("SigningVoidForm").props.reason, ""); // AC10 supplies no identity-failed prefill.
    const submit = () => (h.node("SigningVoidForm").props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault() {}, currentTarget: undefined });
    await submit(); assert.equal(paper, 0); assert.equal(h.node("SigningVoidForm").props.error, copy.esignCopy().saveFailure);
    success = true; await submit(); assert.equal(paper, 1); assert.equal(h.refreshes(), 1);
  } finally { if (oldDocument) Object.defineProperty(globalThis, "document", oldDocument); else Reflect.deleteProperty(globalThis, "document"); }
});
