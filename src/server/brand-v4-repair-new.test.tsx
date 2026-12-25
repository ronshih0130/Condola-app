// Brand 4.0, 代租客新增報修 on a page of its own (hub wave6 `d-new*`). The fields and rules are MGT-205's. Synthetic names only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { StaffRepairForm } from "../components/v3/m/tickets/new-repair-form";
import * as four from "../components/v4/staff-repair-new";
import type { StaffRepairState } from "./staff-visit-actions";
Object.assign(globalThis, { React });

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`, never = (async () => null) as never;
const one = { contactId: id(1), name: "第一位租客" }, two = { contactId: id(2), name: "第二位租客" };
const leases = [{ id: id(3), label: "第一位租客 · 示範大樓 3F", tenants: [one, two] }, { id: id(4), label: "第二位租客 · 示範大樓 4F", tenants: [two] }, { id: id(5), label: " · 示範大樓 5F", tenants: [] }];
const typed = { requestId: id(6), leaseId: id(3), category: "plumbing", title: "漏水", description: "水槽下方", answer: "home", slots: ["weekend"], tenant: id(2) };
const failed = (over: Partial<typeof typed> = {}): StaffRepairState => ({ error: "errors.required", attempt: 1, draft: { ...typed, ...over } });
const states: StaffRepairState[] = [null, failed(), failed({ slots: [] }), failed({ leaseId: id(4), tenant: "" }), failed({ leaseId: id(5), tenant: "", answer: "", slots: [] }), failed({ answer: "not_asked", slots: [] })];
const draw = (initial: StaffRepairState, locale: "zh-TW" | "en" = "zh-TW") => renderToStaticMarkup(<four.StaffRepairNewV4 leases={leases} requestId={id(7)} locale={locale} action={never} initial={initial} />);
/** Every field with its name, value, whether it's asked for and whether it's chosen. */
const fields = (html: string) => [...html.matchAll(/<(input|select|textarea|option|button)\b([^>]*)>(?:([^<]*)<\/(?:textarea|option|button)>)?/g)].map(([, tag, raw, inner]) =>
  [tag, ...["type", "name", "value", "placeholder"].map(a => raw.match(new RegExp(`\\b${a}="([^"]*)"`))?.[1] ?? ""), /\brequired=""/.test(raw), /\b(checked|selected)=""/.test(raw), inner ?? ""]);

test("the same fields as 3.0's form in the same order, empty, refused and in English", () => {
  for (const locale of ["zh-TW", "en"] as const) for (const state of states) {
    const now = fields(draw(state, locale));
    assert.ok(now.length > 10);
    assert.deepEqual(now, fields(renderToStaticMarkup(<StaffRepairForm leases={leases} requestId={id(7)} locale={locale} action={never} initial={state} />)));
  }
});

test("nothing is chosen in advance; a refusal stands above the fields and keeps them", () => {
  assert.doesNotMatch(draw(null), /checked=""|name="tenant"|name="slots"|role="alert"|授權進入/);
  assert.match(draw(null), /<label class="b4-f">租約<select/); assert.doesNotMatch(draw(null), /選擇要查看的租約/);
  const html = draw(failed());
  assert.ok(html.indexOf('role="alert"') < html.indexOf('name="leaseId"')); assert.match(html, /還有必填欄位沒有填。請補齊後再送出。/);
  assert.match(html, /value="漏水"/); assert.match(html, />水槽下方<\/textarea>/);
  assert.equal((html.match(/b4-btn pri/g) ?? []).length, 1);
});

const requireHere = createRequire(import.meta.url);
async function route(opts: { v4: boolean; can?: boolean; form?: boolean; query?: Record<string, string> }) {
  const reads: string[] = [], read = (name: string, value: unknown) => async () => { reads.push(name); return value; };
  const code = ts.transpileModule(readFileSync("src/app/m/tickets/page.tsx", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText, exports: Record<string, unknown> = {};
  const mocks: Record<string, unknown> = {
    "@/components/management-empty-state": { ManagementEmptyState: () => null }, "@/server/consent-gate": { requireCurrentConsent: read("consent", null) }, "@/components/link": { default: "a" },
    "@/i18n": requireHere("../i18n"), "@/components/ui": { ErrorBanner: () => null, PageHeader: () => <h1>old page</h1>, statusClass: String, statusKey: String }, "@/lib/repair-labels": requireHere("../lib/repair-labels"),
    "@/server/actions": {}, "@/server/format": {}, "@/server/perms": { can: () => opts.can ?? true }, "@/server/repair-rules": { isUuid: () => false },
    "@/server/queries": { listLeases: read("leases", [{ id: id(3), tenant: "第一位租客", place: "示範大樓 3F" }]), listTicketProperties: read("properties", []), listTicketFilters: read("filters", { units: [], rooms: [] }), listTickets: read("tickets", []) },
    "@/server/sandbox-data": { displaySampleName: (v: string) => v }, "@/server/session": { getSession: async () => ({ orgId: "o", locale: "zh-TW" }) },
    "@/server/brand-v3": { brandV3EnabledForOrg: async () => true }, "@/server/b057-daily-ops-flags": { dailyOpsPanelEnabledForOrg: async () => true },
    "@/components/v3/m/tickets/ops-page": { RepairsV3Page: () => <i>the list</i> }, "@/components/v3/m/tickets/ops": { RepairsLoading: () => null }, "@/components/v3/m/tickets/new-repair-form": { StaffRepairForm },
    "@/server/staff-visit-actions": { actionStaffRepair: never }, "@/server/staff-visit-answer": { staffAnswerFormOn: async () => opts.form ?? true, leaseTenants: read("tenants", { [id(3)]: [one, two] }) },
    "@/server/brand-v4": { pageBrandV4: async () => opts.v4 }, "@/components/v4/staff-repair-new": four,
  };
  new Function("require", "exports", code)((name: string) => name in mocks ? mocks[name] : name.startsWith("react") ? requireHere(name) : assert.fail(`Unmocked dependency: ${name}`), exports);
  const page = await (exports.default as (p: unknown) => Promise<React.ReactElement>)({ searchParams: Promise.resolve(opts.query ?? { new: "1" }) });
  return { html: renderToStaticMarkup(page), reads };
}

test("in 4.0 新增報修 opens the form alone, without reading the old list; 3.0 keeps its page", async () => {
  const on = await route({ v4: true });
  assert.deepEqual(on.reads, ["consent", "leases", "tenants"]);
  assert.match(on.html, /staff-repair-new-v4.*href="\/m\/tickets".*維修.*新增報修.*第一位租客 · 示範大樓 3F/); assert.doesNotMatch(on.html, /old page/);
  const off = await route({ v4: false });
  assert.deepEqual(off.reads, ["consent", "leases", "properties", "filters", "tickets", "tenants"]);
  assert.match(off.html, /old page/); assert.doesNotMatch(off.html, /class="[^"]*\bb4\b/);
  assert.match((await route({ v4: true, query: {} })).html, /the list/);
});

test("a role that may only look reads why and gets no field; without the visit question the page stays 3.0's", async () => {
  const look = await route({ v4: true, can: false });
  assert.deepEqual(look.reads, ["consent"]); assert.match(look.html, /你的角色只能查看報修/); assert.doesNotMatch(look.html, /<form|<input|<select/);
  assert.match((await route({ v4: true, form: false })).html, /old page/);
});
