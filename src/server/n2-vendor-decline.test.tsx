import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Client } from "pg";
import { DispatchDrawer, RepairsView } from "../components/v3/m/tickets/ops";
import { brandRepairList, brandRepairPanel, REPAIR_LIST_SQL, REPAIR_TICKET_SQL } from "./b057-repairs";
import { staffRepairDeclines } from "./b3-repair-turns";
import type { svc, tx } from "./db";
import type { Session } from "./types";

const orgId = randomUUID();
const manager: Session = { kind: "staff", role: "manager", orgId, liveOrgId: orgId, environment: "live",
  userId: randomUUID(), sessionId: randomUUID(), locale: "zh-TW", calendar: "gregorian", name: "", email: "", leaseId: null };
const ticket = { id: randomUUID(), number: "1", title: "Repair", place: "Test", status: "assigned",
  memberId: null, handler: "Old handler", vendorJob: true, jobId: randomUUID() };
const transaction: typeof tx = async (_user, fn) => fn({ query: async (sql: string) =>
  ({ rows: [REPAIR_LIST_SQL, REPAIR_TICKET_SQL].includes(sql) ? [ticket] : [] }) } as unknown as Client);
const deps = { transaction, estimate: async () => false, maintNotice: async () => false,
  approvalPolicy: async () => ({ approvals: false, estimates: false }),
  declines: async () => new Map([[ticket.id, ticket.jobId]]) };

// MGT-116 / MGT-112, MGT-150-AC1/AC3
test("N2 current decline moves both list layouts and counts to dispatch before filtering", async () => {
  const list = await brandRepairList(manager, { filter: "dispatch" }, deps);
  assert.ok(list.state === "ready");
  assert.equal(list.rows[0].bucket, "dispatch");
  assert.equal(list.rows[0].handler, null);
  assert.deepEqual(list.filterCounts, { all: 1, dispatch: 1, progress: 0, cancelled: 0 });
  assert.deepEqual(list.rows, list.wideRows);
  const html = renderToStaticMarkup(<RepairsView data={list} locale="zh-TW" params={{ filter: "dispatch" }} />);
  assert.equal(html.split("廠商未接此案。").length - 1, 2);
  assert.match(html, /panel=dispatch/);
  assert.doesNotMatch(html, /Old handler|已派工|panel=progress/);
  assert.ok(!JSON.stringify(list).includes(ticket.jobId));
});

test("N2 stale progress and dispatch URLs offer vendor dispatch only", async () => {
  for (const kind of ["progress", "dispatch"] as const) {
    const panel = await brandRepairPanel(manager, ticket.id, kind, deps);
    assert.ok(panel.state === "ready");
    assert.equal(panel.kind, "dispatch");
    assert.equal(panel.dispatchable, true);
    assert.equal(panel.handler, null);
    const html = renderToStaticMarkup(<DispatchDrawer panel={panel} locale="zh-TW" params={{}} closeHref="/m/tickets"
      vendors={[{ id: randomUUID(), name: "Choice" }]} action={() => {}} />);
    assert.match(html, /廠商未接此案。/);
    assert.match(html, /name="handler" value="vendor"/);
    assert.match(html, /name="vendorId"/);
    assert.doesNotMatch(html, /name="memberId"|Old handler/);
  }
});

test("N2 mismatched job and maintenance leave the original projection alone", async () => {
  for (const role of ["maintenance", "manager"] as const) {
    let calls = 0;
    const mock = { ...deps, declines: async () => { calls++; return new Map([[ticket.id, randomUUID()]]); } };
    const list = await brandRepairList({ ...manager, role }, {}, mock);
    assert.ok(list.state === "ready");
    assert.equal(list.rows[0].bucket, "progress");
    assert.equal(list.rows[0].handler, ticket.handler);
    const panel = await brandRepairPanel({ ...manager, role }, ticket.id, "progress", mock);
    assert.ok(panel.state === "ready" && panel.kind === "progress" && !panel.dispatchable);
    assert.equal(calls, role === "manager" ? 2 : 0);
  }
});

test("N2 bulk reads page past 50 and match only visible actionable jobs in one snapshot", async () => {
  const other = randomUUID();
  const first = Array.from({ length: 50 }, () => ({ ticketId: randomUUID(), holder: "manager", step: "dispatch", viewerCanAct: true }));
  const cursor = { since: null, ticketId: first[49].ticketId };
  let clients = 0, pages = 0;
  const gateway: typeof svc = async (_user, fn, options) => {
    clients++;
    assert.deepEqual(options, { isolation: "repeatable read" });
    return fn({ query: async (sql: string, args: unknown[]) => {
      if (sql.includes("b3_staff_repair_turns")) {
        assert.equal(args[6], "mine");
        assert.deepEqual(args[7], pages ? cursor : null);
        pages++;
        const mine = pages === 1 ? first : [
          { ...first[0], ticketId: ticket.id, jobDeclined: true },
          { ...first[0], ticketId: other, jobDeclined: true, viewerCanAct: false },
          { ...first[0], ticketId: randomUUID(), jobDeclined: true },
        ];
        return { rows: [{ result: { state: "ready", yourTurn: 53, mine, next: { mine: pages === 1 ? cursor : null } } }] };
      }
      if (sql.includes("repair_vendor_jobs")) {
        assert.match(sql, /active AND revoked_at IS NULL/);
        assert.deepEqual(args, [orgId, [ticket.id]]);
        return { rows: [{ ticket_id: ticket.id, id: ticket.jobId }] };
      }
      return { rows: [] };
    } } as unknown as Client);
  };
  const read = (v3: boolean) => staffRepairDeclines(manager, [ticket.id, other], { transaction: gateway, v3: async () => v3 });
  assert.equal((await read(false)).size, 0);
  assert.deepEqual(await read(true), new Map([[ticket.id, ticket.jobId]]));
  assert.deepEqual([clients, pages], [1, 2]);
});

test("N2 single-ticket reads require a current actionable decline and its job key", async () => {
  const detail = { ticketId: ticket.id, rule: "R8-blocked", holder: "manager", step: "dispatch", viewerCanAct: true,
    jobDeclined: true, declinedJobId: ticket.jobId };
  const read = (patch: Partial<typeof detail>) => staffRepairDeclines(manager, [ticket.id], {
    v3: async () => true, transaction: async (_user, fn) => fn({ query: async () => ({
      rows: [{ result: { state: "ready", detail: { ...detail, ...patch } } }],
    }) } as unknown as Client),
  });
  assert.deepEqual(await read({}), new Map([[ticket.id, ticket.jobId]]));
  for (const patch of [{ viewerCanAct: false }, { jobDeclined: false }, { declinedJobId: undefined }, { ticketId: randomUUID() }])
    assert.equal((await read(patch)).size, 0);
});

test("N2 a failed decline read keeps the list and drawer exactly as they were, and logs once each", async () => {
  const errors = mock.method(console, "error", () => {});
  try {
    const plain = { ...deps, declines: async () => new Map<string, string>() };
    const broken = { ...deps, declines: async () => { throw Object.assign(new Error("lock race"), { code: "40001" }); } };
    assert.deepEqual(await brandRepairList(manager, {}, broken), await brandRepairList(manager, {}, plain));
    assert.equal(errors.mock.callCount(), 1);
    assert.deepEqual(await brandRepairPanel(manager, ticket.id, "progress", broken), await brandRepairPanel(manager, ticket.id, "progress", plain));
    assert.equal(errors.mock.callCount(), 2);
  } finally { errors.mock.restore(); }
});

test("N2 the bulk walk stops at its total time bound", async () => {
  const started = Date.now();
  let clock = started, pages = 0;
  const now = mock.method(Date, "now", () => clock);
  const gateway: typeof svc = async (_user, fn) => fn({ query: async (sql: string) => {
    if (!sql.includes("b3_staff_repair_turns")) return { rows: [] };
    pages++; clock += 1000;
    const mine = Array.from({ length: 50 }, () => ({ ticketId: randomUUID() }));
    return { rows: [{ result: { state: "ready", yourTurn: 900, mine, next: { mine: { since: null, ticketId: mine[49].ticketId } } } }] };
  } } as unknown as Client);
  try {
    await assert.rejects(staffRepairDeclines(manager, [ticket.id, randomUUID()], { transaction: gateway, v3: async () => true }), /time bound/);
    assert.equal(pages, 2);
  } finally { now.mock.restore(); }
});
