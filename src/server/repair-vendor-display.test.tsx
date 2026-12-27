import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React, { createElement, Suspense, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { prerenderToNodeStream } from "react-dom/static";
import ts from "typescript";
import * as i18n from "../i18n";
import * as repairsOps from "../i18n/lanes/brand-v3-repairs-ops";
import * as repairLabels from "../lib/repair-labels";
import * as sampleName from "../sample-name";
import * as perms from "./perms";
import * as repairCostRules from "./repair-cost-rules";
import * as repairRules from "./repair-rules";
import * as repairSeen from "../components/repair-seen";
import * as listSearch from "./list-search";
import type { Session } from "./types";

const requireHere = createRequire(import.meta.url);
(globalThis as { React?: typeof React }).React = React;
const pageSource = readFileSync(new URL("../app/m/tickets/[id]/page.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(pageSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const ticketId = "00000000-0000-4000-8000-0000000000c1";
const session: Session = {
  kind: "staff", role: "manager", orgId: ticketId, liveOrgId: ticketId, userId: ticketId, sessionId: ticketId,
  environment: "live", name: "Fixture", email: "", locale: "zh-TW", calendar: "gregorian", leaseId: null,
};
const stale = "Stale Vendor Text";
const omit = () => null;

function pageMocks(brandV3: boolean, assignedVendorName: string | null, onDispatch: () => void): Record<string, unknown> {
  return {
    "@/server/consent-gate": { requireCurrentConsent: async () => {} },
    "next/headers": { headers: async () => new Headers() },
    "next/navigation": { notFound: () => assert.fail("ticket should exist") },
    "@/components/link": { __esModule: true, default: omit },
    "@/i18n": i18n,
    "@/i18n/lanes/brand-v3-repairs-ops": repairsOps,
    "@/lib/repair-labels": repairLabels,
    "@/server/repair-rules": repairRules,
    "@/server/perms": perms,
    "@/server/actions": { actionSaveRepair: async () => {} },
    "@/server/queries": { ticketDetail: async () => ({
      ticket: {
        id: ticketId, number: "1", title: "Repair", place: "Fixture", property_name: "Fixture",
        property_id: ticketId, category: "other", property_currency: "TWD", status: "open",
        vendor_name: stale, assigned_vendor_name: assignedVendorName, cost_bearer: "undecided",
      },
      comments: [], photos: [], hiddenPhotoCount: 0,
    }) },
    "@/server/sandbox-data": sampleName,
    "@/server/session": { getSession: async () => session },
    "@/server/brand-v3": { brandV3EnabledForOrg: async () => brandV3 },
    "@/server/brand-v4": { pageBrandV4: async () => false },
    "@/components/v4/staff-repair-route": { StaffRepairRouteV4: omit },
    "@/server/vendor-repair": { loadVendorDispatch: async () => { onDispatch(); return null; } },
    "@/server/upload-recovery": { ticketPhotoRecovery: async () => null },
    "@/server/b3-ticket-relay": { loadTicketRelay: async () => ({ state: "unavailable" }) },
    "@/server/b097-vendor-close": { loadStaffReopenOffer: async () => null },
    "@/server/line/staff-note": { visitLineNote: async () => undefined },
    "@/server/b095-vendor-visit": { loadStaffVisit: async () => null },
    "@/server/join-card": { joinVisitNotice: async () => null, joinEstimateAnswer: async () => null },
    "@/server/gs32-vendor-docs": { loadTicketDocuments: async () => null },
    "@/server/b066-estimate-versions": { loadTicketEstimatesV3: async () => null },
    "@/server/b119-vendor-acceptance": { loadProxyAcceptanceContext: async () => null },
    "@/i18n/lanes/brand-v3-vendor-visit": {},
    "@/components/repair-thread": { RepairThread: omit },
    "@/components/repair-post-expense": { RepairPostExpense: omit, RepairPayerNote: omit },
    "@/components/repair-saved": { RepairSaved: omit },
    "@/components/repair-seen": repairSeen,
    "@/components/repair-cost-booked": { RepairCostBooked: omit }, "@/lib/repair-cost-words": { bookedCostLine: () => "" }, "@/server/repair-cost-rules": repairCostRules,
    "@/server/format": { moneyLabel: omit },
    "@/components/vendor-dispatch": { VendorDispatch: omit },
    "@/components/ui": { ErrorBanner: omit, PageHeader: omit, statusKey: () => "i_status" },
    "./approval-panel": { ApprovalPanel: omit },
    "@/components/v3/m/tickets/ticket-relay": { TicketRelayV3: omit },
    "@/components/v3/m/tickets/ticket-reopen": { TicketReopenV3: omit },
    "@/components/v3/m/tickets/ticket-documents": { TicketDocumentsV3: omit },
    "@/components/v3/m/tickets/ticket-estimates": { TicketEstimatesV3: omit, EstimateApproverRemoved: omit },
    "@/components/v3/m/tickets/ticket-visit": { TicketVisitCard: omit },
    "@/components/v3/m/tickets/visit-again": { VisitAgainCard: omit },
    "@/components/v3/m/tickets/agreement-words": { agreementStop: () => null },
    "@/components/v3/m/tickets/visit-answer": { VisitAnswer: omit, VisitAnswerCard: omit },
    "@/components/v3/m/tickets/vendor-acceptance-host": { VendorAcceptanceHost: omit },
    "@/components/v3/kit/skeleton": requireHere("../components/v3/kit/skeleton"),
  };
}

function loadPage(mocks: Record<string, unknown>) {
  const exports = {} as { default: typeof import("../app/m/tickets/[id]/page").default };
  new Function("require", "exports", compiled)((name: string) => {
    if (name === "react" || name === "react/jsx-runtime") return requireHere(name);
    assert.ok(name in mocks, `Missing mock for ${name}`);
    return mocks[name];
  }, exports);
  return exports.default;
}

async function renderPage(brandV3: boolean, assignedVendorName: string | null) {
  let dispatchReads = 0;
  const page: ReactElement = await loadPage(pageMocks(brandV3, assignedVendorName, () => { dispatchReads++; }))({
    params: Promise.resolve({ id: ticketId }), searchParams: Promise.resolve({}),
  });
  assert.equal(page.type === Suspense, brandV3);
  assert.equal(dispatchReads, brandV3 ? 0 : 1);
  if (brandV3) {
    const { fallback } = page.props as { fallback: ReactNode };
    const html = renderToStaticMarkup(fallback);
    assert.match(html, /aria-busy="true"/);
    assert.match(html, /href="\/brand\/v3\/components.css"/);
    for (const shape of ["line", "block", "rows"]) assert.match(html, new RegExp('data-skeleton="' + shape + '"'));
    assert.match(html, /<div class="[^"]* v3k-skel-delay">/);
    assert.equal(html.replace(/<[^>]*>/g, ""), "");
  }
  const { prelude } = await prerenderToNodeStream(page);
  let html = "";
  for await (const chunk of prelude) html += chunk.toString();
  assert.equal(dispatchReads, 1);
  const form = html.match(/<form[^>]*data-testid="repair-record"[^>]*>[\s\S]*?<\/form>/)?.[0];
  assert.ok(form, "expected the repair record form");
  return form;
}

test("MGT-150: v3 shows the assigned name or dash and submits no vendorName", async () => {
  for (const vendor of ["Assigned Vendor", null]) {
    const form = await renderPage(true, vendor);
    assert.match(form, /目前處理人/);
    assert.ok(form.includes(`>${vendor ?? "—"}</output>`));
    assert.doesNotMatch(form, /Stale Vendor Text|name="vendorName"|data-testid="repair-vendor"/);
  }
});

test("MGT-215-AC4: the page passes on the cost that the vendor reported and staff can still confirm", async () => {
  const waits = async (job: Record<string, unknown> | null, ticket: Record<string, unknown> = {}) => {
    const seen: unknown[] = [], mocks = pageMocks(false, null, () => {}), { ticketDetail } = mocks["@/server/queries"] as { ticketDetail(): Promise<{ ticket: object }> };
    const page = await loadPage({ ...mocks,
      "@/server/queries": { ticketDetail: async () => { const detail = await ticketDetail(); return { ...detail, ticket: { ...detail.ticket, ...ticket } }; } },
      "@/server/vendor-repair": { loadVendorDispatch: async () => ({ job, vendors: [] }) },
      "@/components/repair-post-expense": { RepairPayerNote: omit, RepairPostExpense: (props: { waitingCost: unknown }) => { seen.push(props.waitingCost); return null; } },
    })({ params: Promise.resolve({ id: ticketId }), searchParams: Promise.resolve({}) });
    for await (const chunk of (await prerenderToNodeStream(page)).prelude) void chunk;
    return seen;
  };
  // Spec-Change: MGT-218-AC4, the job says whether its cost still waits ("check"), also after it was confirmed and that expense voided.
  const job = { reported: true, reportedCost: "120000", confirmed: false, revoked: false, cost: "check" };
  assert.deepEqual(await waits(null), [0]);
  assert.deepEqual(await waits({ ...job, reported: false, reportedCost: null, cost: "done" }), [0]);
  assert.deepEqual(await waits(job), [120000]);
  assert.deepEqual(await waits(job, { status: "closed" }), [120000]);
  assert.deepEqual(await waits({ ...job, confirmed: true, cost: "done" }), [0]);
  assert.deepEqual(await waits({ ...job, confirmed: true }), [120000]);
  assert.deepEqual(await waits({ ...job, revoked: true }), [0]);
  assert.deepEqual(await waits({ ...job, cost: "done" }, { status: "cancelled" }), [0]);
});

test("MGT-215-AC4: the vendor card offers its confirmation only while the repair has no expense", async () => {
  for (const [ticket, offered] of [[{}, true], [{ expense_id: ticketId, expense_status: "void" }, true],
    [{ expense_id: ticketId, expense_status: "draft" }, false], [{ expense_id: ticketId, expense_status: "posted" }, false]] as const) {
    const seen: unknown[] = [], mocks = pageMocks(false, null, () => {}), { ticketDetail } = mocks["@/server/queries"] as { ticketDetail(): Promise<{ ticket: object }> };
    const page = await loadPage({ ...mocks,
      "@/server/queries": { ticketDetail: async () => { const detail = await ticketDetail(); return { ...detail, ticket: { ...detail.ticket, ...ticket } }; } },
      "@/server/vendor-repair": { loadVendorDispatch: async () => ({ job: { reported: true, reportedCost: "120000", confirmed: false, revoked: false }, vendors: [] }) },
      "@/components/vendor-dispatch": { VendorDispatch: (props: { canConfirm: unknown }) => { seen.push(props.canConfirm); return null; } },
    })({ params: Promise.resolve({ id: ticketId }), searchParams: Promise.resolve({}) });
    for await (const chunk of (await prerenderToNodeStream(page)).prelude) void chunk;
    assert.deepEqual(seen, [offered]);
  }
});

test("MGT-150: v2 still posts the editable free-text value", async () => {
  const form = await renderPage(false, "Assigned Vendor");
  const input = form.match(/<input[^>]*name="vendorName"[^>]*>/)?.[0];
  assert.ok(input);
  assert.match(input, /data-testid="repair-vendor"/);
  assert.match(input, /value="Stale Vendor Text"/);
  assert.doesNotMatch(input, /disabled|readonly/);
  assert.doesNotMatch(form, /Assigned Vendor|目前處理人/);
});

function loadSource<T>(file: string, mocks: Record<string, unknown>): T {
  const source = readFileSync(file, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  new Function("require", "exports", outputText)((name: string) => {
    if (name === "react/jsx-runtime") return requireHere(name);
    assert.ok(name in mocks, `Missing mock for ${name}`);
    return mocks[name];
  }, exports);
  return exports as T;
}

test("repair list and history readers project the contact only on v3 and scope the join to the ticket org", async () => {
  const statements: { sql: string; args: unknown[] }[] = [];
  const scope = {
    guardEffectiveSession: async (session: Session) => session,
    effectiveReadOptions: () => ({}),
    withEffectiveReadAuthority: async (_client: unknown, _session: Session, _permission: string, read: () => unknown) => read(),
    customRolesAdmitted: () => false,
  };
  const queries = loadSource<typeof import("./queries")>("src/server/queries.ts", {
    "./property-electricity": requireHere("./property-electricity"), "./property-occupancy": { propertyOccupancySql: () => "" }, "./owner-fee-rules": {}, "./payment-report-month": { reportStartSql: () => "" }, "./owner-scope": {}, "./perms": perms, "./signed-pdf-http": {},
    "./statement-current": {}, "./owner-rent-payments": {},
    "./tenant-lease-due": {},
    "./list-search": listSearch, "./money": {}, "./errors": {}, "./tenant-signed-pdf-rules": {},
    "./b017-custom-role-governance": scope, "@/server/b017-custom-role-governance": scope,
    "./org-guard": { requireOrgScope: () => ({ orgId: session.orgId }) },
    "./db": {
      tx: async (_user: string, read: (client: unknown) => unknown) => read({}),
      maybe: async (_client: unknown, sql: string, args: unknown[]) => {
        if (sql.includes("FROM maintenance_tickets t")) statements.push({ sql, args });
        return sql.includes("FROM properties WHERE") ? { id: ticketId } : null;
      },
      many: async (_client: unknown, sql: string, args: unknown[]) => {
        if (sql.includes("FROM maintenance_tickets t")) statements.push({ sql, args });
        return [];
      },
    },
  });
  for (const brandV3 of [false, true]) {
    statements.length = 0;
    await queries.propertyDetail(session, ticketId, brandV3);
    await queries.listTickets(session, { propertyId: ticketId }, brandV3);
    await queries.spaceRepairs(session, { roomId: ticketId }, brandV3);
    await queries.spaceRepairs(session, { unitId: ticketId }, brandV3);
    assert.equal(statements.length, 4);
    assert.deepEqual(statements.map(({ args }) => args), [
      brandV3 ? [ticketId, session.orgId] : [ticketId],
      [session.orgId, ticketId, null, null], [session.orgId, ticketId, null], [session.orgId, null, ticketId],
    ]);
    for (const { sql } of statements) {
      if (brandV3) {
        assert.match(sql, /vc\.display_name AS vendor_name/);
        assert.match(sql, /LEFT JOIN contacts vc ON vc\.org_id = t\.org_id AND vc\.id = t\.assigned_vendor_contact_id/);
        assert.doesNotMatch(sql, /t\.vendor_name/);
      } else {
        assert.match(sql, /t\.vendor_name/);
        assert.doesNotMatch(sql, /assigned_vendor_contact_id/);
      }
    }
    if (brandV3) assert.match(statements[0].sql, /WHERE t\.property_id = \$1 AND t\.org_id = \$2/);
  }

  statements.length = 0;
  // Spec-Change: MGT-218-AC5, the statement a tenant's page sends stays the baseline's; staff's own also asks for the repair's booked expense.
  await queries.ticketDetail({ ...session, kind: "tenant", role: null }, ticketId);
  await queries.ticketDetail(session, ticketId, true);
  await queries.ticketDetail(session, ticketId);
  const baseline: { "ticket-detail": string[] } = JSON.parse(readFileSync(new URL("./fixtures/b031-upload-off-sql.json", import.meta.url), "utf8"));
  assert.equal(statements[0].sql, baseline["ticket-detail"].find(sql => sql.includes("FROM maintenance_tickets t")));
  assert.doesNotMatch(statements[0].sql, /expense_(payer|amount|day|month|start)/);
  assert.equal(statements[2].sql.replace(/, e\.bill_to::text AS expense_payer[\s\S]*? AS expense_start/, ""), statements[0].sql);
  assert.notEqual(statements[2].sql, statements[0].sql);
  assert.match(statements[1].sql, /vc\.display_name AS assigned_vendor_name/);
  assert.match(statements[1].sql, /vc\.org_id = t\.org_id AND vc\.id = t\.assigned_vendor_contact_id/);
  assert.doesNotMatch(statements[1].sql, /t\.vendor_name/);
});

test("room and whole-unit repair histories show the assigned contact or dash only on v3", async () => {
  const link = { __esModule: true, default: ({ href, children }: { href: string; children: React.ReactNode }) => createElement("a", { href }, children) };
  const format = { moneyLabel: () => "NT$100" };
  const history = loadSource<typeof import("../components/space-repairs")>("src/components/space-repairs.tsx", {
    "@/components/link": link, "@/server/format": format, "@/sample-name": sampleName,
  });
  for (const [kind, target] of [["room", { roomId: ticketId }], ["whole", { unitId: ticketId }]] as const) {
    for (const [v3, assigned] of [[false, "Assigned contact"], [true, "Assigned contact"], [true, null]] as const) {
      const route = loadSource<typeof import("../app/m/units/room/[id]/page")>(`src/app/m/units/${kind}/[id]/page.tsx`, {
        "@/server/room-invite": { roomInviteEnabledForOrg: async () => false },
        // MGT-178: with the room-invite flag OFF the room page keeps this host body.
        "@/components/v3/m/properties/room-host": { mgt178RoomPage: async () => null },
        "@/server/b3-property": {}, "@/server/mgt172-room-rows": {}, "@/components/v3/m/properties/room-rows": {},
        "@/server/brand-v3": { brandV3EnabledForOrg: async () => v3 },
        "@/components/v3/m/archive/controls": { ArchiveEntryV3: omit },
        "@/server/record-archive": { archiveScope: omit, archiveView: async () => ({ state: "ready", observed: { inherited: [] } }) },
        "@/server/consent-gate": { requireCurrentConsent: async () => {} },
        "next/navigation": { notFound: () => assert.fail("expected a space"), redirect: () => assert.fail("unexpected redirect") },
        "@/components/record-archive-entry": { ArchiveEntry: omit },
        "@/i18n": i18n, "@/components/space-form": { SpaceForm: omit }, "@/components/space-repairs": history,
        "@/components/ui": { ErrorBanner: omit, PageHeader: omit }, "@/server/actions": {}, "@/server/portfolio": { majorField: omit },
        "@/server/session": { getSession: async () => session },
        "@/server/queries": {
          spaceEditor: async () => ({ id: ticketId, propertyId: ticketId }), listOwners: async () => [], listProperties: async () => [],
          spaceRepairs: async (_session: Session, actualTarget: unknown, useAssignedVendor = false) => {
            assert.deepEqual(actualTarget, target);
            return [{ id: ticketId, number: "1", title: "Repair", vendor_name: useAssignedVendor ? assigned : stale, final_cost: "100", currency: "TWD" }];
          },
        },
      });
      const page = await route.default({ params: Promise.resolve({ id: ticketId }), searchParams: Promise.resolve({}) });
      const html = renderToStaticMarkup(page);
      assert.ok(html.includes(`>${v3 ? assigned ?? "—" : stale} · NT$100</div>`));
      if (v3) assert.doesNotMatch(html, /Stale Vendor Text/);
    }
  }
});

test("MGT-116-AC7 consent: without current consent the ticket page streams no shell, skeleton or data", async () => {
  for (const brandV3 of [true, false]) {
    const reads: string[] = [];
    const mocks = pageMocks(brandV3, null, () => reads.push("dispatch"));
    const denied = new Error("NEXT_REDIRECT consent");
    mocks["@/server/consent-gate"] = { requireCurrentConsent: async (_scope: unknown, kind: string) => { reads.push(`consent:${kind}`); throw denied; } };
    mocks["@/server/session"] = { getSession: async () => { reads.push("session"); return session; } };
    mocks["@/server/brand-v3"] = { brandV3EnabledForOrg: async () => { reads.push("brand"); return brandV3; } };
    mocks["@/server/queries"] = { ticketDetail: async () => { reads.push("ticket"); return null; } };
    await assert.rejects(loadPage(mocks)({ params: Promise.resolve({ id: ticketId }), searchParams: Promise.resolve({}) }), denied);
    // The guard dominates the wrapper: nothing is read and no Suspense element is returned before it.
    assert.deepEqual(reads, ["consent:page"], `brandV3=${brandV3}`);
  }
});
