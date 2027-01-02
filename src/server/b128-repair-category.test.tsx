import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as category from "../lib/repair-category";
import * as rules from "./b128-repair-category";
import * as visits from "./b088-visit-rules";
import { FlowError } from "./errors";
import { RepairCategoryField } from "../components/v3/tenant/repair-category";
import { NewRepairVisitForm } from "../components/v3/tenant/repair-new-visit";
import { newRepairLabels } from "../components/v3/tenant/repair-route";
import { makeT } from "../i18n";

const BASE = "184fedf5c4333778026282bbedf9a5338e1cdbbf";
const expected = [
  ["漏水", "請先關閉附近的水源開關，並移開怕濕的物品。"],
  ["電力", "跳電時請先檢查總開關。"],
  ["冷氣", "冷氣不冷時，請先確認遙控器為冷氣模式，並清洗濾網。"],
  ["熱水器", "熱水器不熱時，請先確認瓦斯開關已打開；電熱水器請確認電源。"],
  ["門鎖", "電子鎖沒有反應時，請先更換電池。"],
  ["其他", null],
] as const;
const requireHere = createRequire(import.meta.url);
function compile(source: string, mocks: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, (...args: any[]) => any> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  new Function("require", "exports", ...Object.keys(globals), code)((name: string) => {
    if (name in mocks) return mocks[name];
    if (name === "react/jsx-runtime") return requireHere(name);
    return {}; // unrelated imports are inert; every dependency used by these actions is supplied below
  }, exports, ...Object.values(globals));
  return exports;
}
const source = (path: string) => readFileSync(path, "utf8");

test("TEN-56-AC11 / PR-087 a: all six repair categories map to the approved legacy ticket categories", () => {
  assert.deepEqual(category.REPAIR_CATEGORY_TICKET_CATEGORY, {
    漏水: "plumbing", 電力: "electrical", 冷氣: "hvac", 熱水器: "appliance", 門鎖: "other", 其他: "other",
  });
  assert.deepEqual(Object.keys(category.REPAIR_CATEGORY_TICKET_CATEGORY), [...category.REPAIR_CATEGORIES]);
});

test("TEN-56-AC11: six options and five tips match the approved R25 frame verbatim; no selection and 其他 have no tip", () => {
  assert.deepEqual(category.REPAIR_CATEGORIES, expected.map(([name]) => name));
  for (const [value, tip] of [...expected, ["", null] as const]) {
    const html = renderToStaticMarkup(<RepairCategoryField initial={value} />);
    assert.match(html, /<legend class="f">類別（選填）<\/legend>/);
    assert.deepEqual([...html.matchAll(/class="t-rp-category-chip" aria-pressed="(?:true|false)">([^<]+)</g)].map(m => m[1]), expected.map(([name]) => name));
    assert.equal((html.match(/aria-pressed="true"/g) ?? []).length, value ? 1 : 0);
    assert.match(html, new RegExp(`name="repairCategory" value="${value}"`));
    if (tip) assert.ok(html.includes(`data-testid="repair-category-tip">${tip}</p>`));
    else assert.doesNotMatch(html, /repair-category-tip/);
    assert.doesNotMatch(html, /required|disabled|type="submit"/);
  }
});

test("TEN-56-AC11: clicking switches the actual chip state/tip; clicking again clears without any acknowledgement", () => {
  let selection = "";
  const { RepairCategoryField: Field } = compile(source("src/components/v3/tenant/repair-category.tsx"), {
    react: { ...React, useState: () => [selection, (value: string) => { selection = value; }] },
    "../../../lib/repair-category": category,
  });
  const buttons = (tree: React.ReactNode): React.ReactElement<{ onClick(): void; children: string }>[] => {
    if (!React.isValidElement<{ children?: React.ReactNode }>(tree)) return [];
    if (tree.type === "button") return [tree as React.ReactElement<{ onClick(): void; children: string }>];
    return React.Children.toArray(tree.props.children).flatMap(buttons);
  };
  for (const [label, tip] of expected) {
    buttons(Field({})).find(b => b.props.children === label)!.props.onClick();
    const html = renderToStaticMarkup(Field({}));
    assert.equal(selection, label);
    if (tip) assert.ok(html.includes(tip));
    else assert.doesNotMatch(html, /repair-category-tip/);
  }
  buttons(Field({})).find(b => b.props.children === "其他")!.props.onClick();
  assert.equal(selection, "");
  assert.doesNotMatch(renderToStaticMarkup(Field({})), /aria-pressed="true"|repair-category-tip/);
});

const form = (value?: string) => {
  const f = new FormData();
  for (const [key, text] of Object.entries({ leaseId: "lease", title: "Synthetic repair", description: "", visit: "home", requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" })) f.set(key, text);
  // Spec-Change: MGT-205-AC9 (CoS 2026-12-22): the tenant's form offers 在家 only, with its times.
  f.set("slots", "weekend");
  if (value !== undefined) f.set("repairCategory", value);
  return f;
};
function actionHarness(visit: boolean, fail = false) {
  const created: Record<string, unknown>[] = [];
  const actions = compile(source(visit ? "src/server/b088-visit-actions.ts" : "src/server/actions.ts"), {
    "./b128-repair-category": rules, "./b088-visit-rules": visits, "./errors": { FlowError },
    "./repair-rules": { isUuid: () => true },
    "./brand-v3": { brandV3EnabledForOrg: async () => true },
    "./b088-visit": { tenantVisitEnabledForOrg: async () => true },
    "./consent-gate": { requireCurrentConsent: async () => {} },
    "./session": { getSession: async () => ({ kind: "tenant", orgId: "org", userId: "user" }) },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => s },
    "./domain": { createTicket: async (_s: unknown, input: Record<string, unknown>) => {
      created.push(input); if (fail) throw new FlowError("errors.required"); return "ticket";
    } },
    "next/navigation": { redirect: (url: string) => { throw Object.assign(new Error(url), { digest: `NEXT_REDIRECT;${url}` }); } },
  });
  return { created, call: (f: FormData) => visit ? actions.actionTenantRepairV3(null, f) : actions.actionTicket(f) };
}

test("TEN-56-AC11: both real server actions allow no category, persist every allowed value and refuse hostile fields before creating", async () => {
  const quiet = console.error; console.error = () => {};
  try {
    for (const visit of [false, true]) {
      for (const value of [undefined, "", ...expected.map(([name]) => name)]) {
        const { created, call } = actionHarness(visit);
        await assert.rejects(call(form(value)), /done=1&id=ticket/);
        assert.equal(created.length, 1);
        assert.equal(created[0].repairCategory, value === "" ? null : value);
        assert.equal(created[0].category, "other", "legacy enum remains valid");
      }
      for (const bad of ["plumbing", "gas", "漏水 ", "__proto__", "<script>"]) {
        const { created, call } = actionHarness(visit);
        if (visit) assert.equal((await call(form(bad))).error, "errors.generic");
        else await assert.rejects(call(form(bad)), /errors.generic/);
        assert.equal(created.length, 0);
      }
      for (const mode of ["file", "duplicate"]) {
        const f = form("漏水");
        if (mode === "file") f.set("repairCategory", new Blob(["漏水"]), "category.txt");
        else f.append("repairCategory", "電力");
        const { created, call } = actionHarness(visit);
        if (visit) assert.equal((await call(f)).error, "errors.generic");
        else await assert.rejects(call(f), /errors.generic/);
        assert.equal(created.length, 0);
      }
    }
  } finally { console.error = quiet; }
});

test("TEN-56-AC11 / GS-02: a failed visit save retains the category, selection and tip", async () => {
  const { call } = actionHarness(true, true);
  const state = await call(form("熱水器"));
  assert.equal(state.draft.repairCategory, "熱水器");
  const html = renderToStaticMarkup(<NewRepairVisitForm leaseId="lease" requestId="request" action={async () => null}
    labels={newRepairLabels(makeT("zh-TW"), "zh-TW", "安居物業")} initial={state} />);
  assert.ok(html.includes(expected[3][1]));
  assert.match(html, /name="repairCategory" value="熱水器"/);
  assert.match(html, /aria-pressed="true">熱水器/);
});

function createBody(text: string) {
  return text.slice(text.indexOf("export async function createTicket("), text.indexOf("\nexport async function updateTicket("));
}
/** MGT-204-AC10: asked once in the tenant's half, right after the insert: did staff take this person off the lease meanwhile? */
const STILL_TENANT = "SELECT app.is_lease_tenant($1) AS ok";
function domainHarness(text: string, on = true, helperOpen = false, draftOpen = true, livesThere = true, stillTenant = true, lived = true) {
  const statements: { sql: string; args: unknown[] }[] = [];
  let reads = 0, transactions = 0, asked = 0;
  const lease = { property_id: "property", unit_id: "unit", target_room_id: null, org_id: "org" };
  const client = { query: async (sql: string, args: unknown[] = []) => { statements.push({ sql, args }); } };
  const deps = {
    FlowError, parseRepairCategory: rules.parseRepairCategory,
    REPAIR_CATEGORY_TICKET_CATEGORY: category.REPAIR_CATEGORY_TICKET_CATEGORY,
    brandV3EnabledForOrg: async () => { reads++; return on; },
    guardEffectiveSession: async (s: unknown) => s,
    tx: async (_u: unknown, fn: (c: typeof client) => unknown) => { transactions++; return fn(client); },
    withEffectiveAuthority: async (_c: unknown, _s: unknown, _p: unknown, fn: () => unknown) => fn(),
    assertCustomAuthorityOn: async () => {}, assertPerm: () => {}, assertCurrentArchiveCaller: async () => {},
    one: async (_c: unknown, sql: string, args: unknown[] = []) => sql.includes("helper_form_sent") ? (statements.push({ sql, args }), { open: draftOpen })
      : sql === "SELECT app.tenant_lives_there($1) AS ok" ? (asked++, assert.deepEqual(args, ["lease"]), { ok: livesThere })
      : sql === STILL_TENANT ? (statements.push({ sql, args }), { ok: stillTenant })
      : sql.includes("lp.role IN ('primary','co_tenant','occupant')") ? (assert.deepEqual(args, ["lease", "user"]), { lived }) : sql.includes("FROM leases") ? lease : { id: "ticket" },
    maybe: async () => ({ id: "contact" }), admitLeaseArchiveAncestry: async () => lease,
    nextTicketNumber: async () => 1001, requireOrgScope: () => "org", markTryout: async () => {},
    isUuid: (value: string) => /^[0-9a-f-]{36}$/.test(value),
    helperWindow: () => helperOpen ? new Date() : null,
    recordInitialVisitOn: async () => { statements.push({ sql: "VISIT", args: [] }); },
  };
  return { create: compile(createBody(text), {}, deps).createTicket, statements, counts: () => ({ reads, transactions, asked }) };
}
const tenant = { kind: "tenant", orgId: "org", userId: "user" };
const input = { leaseId: "lease", category: "other", title: "Synthetic", description: "" };

test("TEN-56-AC11: domain writes the category in the same tenant INSERT, before the visit; v2 SQL stays identical", async () => {
  const head = source("src/server/domain.ts");
  const before = execFileSync("git", ["show", `${BASE}:src/server/domain.ts`], { encoding: "utf8" });
  for (const value of [null, "", ...expected.map(([name]) => name)]) {
    const h = domainHarness(head);
    assert.equal(await h.create(tenant, { ...input, repairCategory: value }, { choice: "authorised_entry" }), "ticket");
    const insert = h.statements.find(s => s.sql.includes("INSERT INTO maintenance_tickets"))!;
    assert.match(insert.sql, /reported_by_contact_id, repair_category/);
    assert.match(insert.sql, /\$12,\$13\)/);
    assert.equal(insert.args[12], value || null);
    assert.equal(insert.args[6], value ? category.REPAIR_CATEGORY_TICKET_CATEGORY[value as category.RepairCategory] : "other");
    assert.equal(insert.args[0], tenant.orgId);
    assert.equal(h.counts().transactions, 1);
    assert.ok(h.statements.indexOf(insert) < h.statements.findIndex(s => s.sql === "VISIT"));
  }
  for (const legacyCategory of ["plumbing", ""]) {
    for (const repairCategory of [null, ""]) {
      const h = domainHarness(head);
      await h.create(tenant, { ...input, category: legacyCategory, repairCategory });
      assert.equal(h.statements.find(s => s.sql.includes("INSERT INTO maintenance_tickets"))!.args[6], legacyCategory || "other");
    }
    const old = domainHarness(before), current = domainHarness(head, false);
    const legacyInput = { ...input, category: legacyCategory };
    await old.create(tenant, legacyInput); await current.create(tenant, legacyInput);
    // Spec-Change: MGT-204-AC10 (CoS 2026-12-23). One question more, also on 2.0: right after the insert, about this lease. Everything else is the same.
    const asked = current.statements.findIndex(s => s.sql === STILL_TENANT);
    assert.deepEqual(current.statements[asked].args, ["lease"]);
    assert.match(current.statements[asked - 1].sql, /INSERT INTO maintenance_tickets/);
    assert.deepEqual(current.statements.filter((_, i) => i !== asked), old.statements);
    assert.equal(current.counts().reads, 0, "legacy callers do not gain a brand lookup");
  }
  for (const [actor, value, flag] of [[tenant, "bogus", true], [tenant, "漏水", false], [{ ...tenant, kind: "staff" }, "漏水", true]] as const) {
    const h = domainHarness(head, flag);
    await assert.rejects(h.create(actor, { ...input, repairCategory: value }), FlowError);
    assert.equal(h.counts().transactions, 0);
  }
});

test("a tenant who has moved out reports nothing new, on 2.0 and 3.0; staff are never asked that question", async () => {
  const head = source("src/server/domain.ts");
  for (const on of [true, false]) {
    const gone = domainHarness(head, on, true, true, false);
    await assert.rejects(gone.create(tenant, input), /errors\.repairMovedOut/);
    const never = domainHarness(head, on, true, true, false, true, false);
    await assert.rejects(never.create(tenant, input), /errors\.repairNotLiving/, "a guarantor");
    for (const h of [gone, never])
      assert.ok(!h.statements.some(s => /INSERT INTO|helper_/.test(s.sql)), "nothing is written, and the open LINE draft stays as it is");
  }
  const staff = domainHarness(head, true, false, true, false);
  await staff.create({ ...tenant, kind: "staff" }, input);
  assert.equal(staff.counts().asked, 0);
});

test("MGT-204-AC10: a tenant who was taken off the lease while the repair was being saved is refused, on 2.0 and 3.0; staff are never asked", async () => {
  const head = source("src/server/domain.ts");
  for (const on of [true, false]) {
    const gone = domainHarness(head, on, false, true, true, false);
    await assert.rejects(gone.create(tenant, input, on ? { choice: "authorised_entry" } : undefined), /errors\.forbidden/);
    assert.equal(gone.statements.at(-1)!.sql, STILL_TENANT, "nothing is written after the no; the transaction takes the insert back");
  }
  const staff = domainHarness(head, true, false, true, true, false);
  await staff.create({ ...tenant, kind: "staff" }, input);
  assert.ok(!staff.statements.some(s => s.sql === STILL_TENANT));
});

test("PLT-60: outside the staging window createTicket runs no helper statement; inside it, one more, before the repair", async () => {
  const head = source("src/server/domain.ts");
  const off = domainHarness(head), on = domainHarness(head, true, true);
  await off.create(tenant, input); await on.create(tenant, input);
  assert.ok(!off.statements.some(s => s.sql.includes("helper_")));
  const at = on.statements.findIndex(s => s.sql === "SELECT app.helper_form_sent($1,$2) AS open");
  assert.deepEqual(on.statements[at].args, ["lease", null]);
  assert.ok(at < on.statements.findIndex(s => s.sql.includes("INSERT INTO maintenance_tickets")));
  assert.deepEqual(on.statements.filter((_, i) => i !== at), off.statements);
  // A form opened from a draft always asks about that draft, also after the window closed, and a closed one writes nothing.
  const helperDraft = "11111111-1111-4111-8111-111111111111";
  const late = domainHarness(head, true, false), closed = domainHarness(head, true, true, false);
  await late.create(tenant, { ...input, helperDraft });
  assert.deepEqual(late.statements.find(s => s.sql.includes("helper_form_sent"))!.args, ["lease", helperDraft]);
  await assert.rejects(closed.create(tenant, { ...input, helperDraft }), /errors\.helperDraftChanged/);
  assert.ok(!closed.statements.some(s => s.sql.includes("INSERT INTO")));
  await assert.rejects(domainHarness(head).create(tenant, { ...input, helperDraft: "x" }), /errors\.notFound/);
});

test("TEN-56-AC11: migration is transactional, bounded, nullable and constrained without privileges/functions/backfill; v2 page unchanged", () => {
  const sql = source("supabase/migrations/20261124180000_b128_repair_category.sql");
  assert.match(sql, /BEGIN;\s*SET LOCAL lock_timeout = '5s';/);
  assert.match(sql, /ADD COLUMN repair_category text/);
  assert.match(sql, /CHECK \(repair_category IS NULL OR repair_category IN \('漏水', '電力', '冷氣', '熱水器', '門鎖', '其他'\)\)/);
  assert.match(sql, /COMMIT;\s*$/);
  assert.doesNotMatch(sql, /\b(?:UPDATE|GRANT|REVOKE|FUNCTION|NOT NULL|DEFAULT|DISABLE)\b/i);
  const page = "src/app/t/repair/page.tsx";
  // Spec-Change: TEN-64-AC7 — a Brand 3.0 page opens the company of the lease it shows; the page is otherwise the one below.
  const added = ['import { openLeaseCompany } from "@/lib/lease-open";\n', '    if (!helper?.lease) openLeaseCompany(session, lease, "/t/repair");\n'];
  // Spec-Change: PLT-55 / G4 — a LINE message about a repair on another of the tenant's leases opens that lease first, under brand_v3 only.
  added.push('openRepairLease, ', '  if (scope?.state === "none" && !helper) await openRepairLease(current, asked.id);\n');
  // Spec-Change: PLT-60: the button under an answer in LINE opens the empty form, `new=1`, also when the lease's company has to be opened first. Under brand_v3 only.
  added.push(', v3 && asked.new === "1" ? "/t/repair?new=1" : undefined', '    if (!helper?.lease && asked.new === "1") openLeaseCompany(session, lease, "/t/repair?new=1");\n');
  for (const line of added) assert.equal(source(page).split(line).length, 2, line);
  assert.equal(added.reduce((text, line) => text.replace(line, ""), source(page)), execFileSync("git", ["show", `${BASE}:${page}`], { encoding: "utf8" }).replace('import Link from "next/link";', 'import Link from "@/components/link";')
    // Spec-Change: PLT-78-AC4 under brand_v3 only, a link from the LINE group opens the group's lease; the v2 page below is unchanged.
    .replace('import { TenantRepairV3Route }', 'import { helperLink, type RepairParams, TenantRepairV3Route }')
    .replace("  const { session, lease } = scope?.state === \"ok\" ? { session: current, lease: scope.lease } : await", `  // PLT-78-AC4: a link from the LINE group is about that group's lease, also for a tenant with several. It never uses the picker's.
  const asked: RepairParams = scope?.state === "none" ? await searchParams : {};
  const helper = asked.new === "helper" || asked.view === "list" || asked.id ? await helperLink(current, asked) : null;
  const { session, lease } = scope?.state === "ok" ? { session: current, lease: scope.lease }
    : helper?.lease ? { session: current, lease: helper.lease } : await`)
    .replace("company={lease.firm_name} params={params}\n", "company={lease.firm_name} params={params} {...(helper ? { helper } : {})}\n"));
});
