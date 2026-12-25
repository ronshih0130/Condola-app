import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import ts from "typescript";
import { LEASE_HOME_RANK } from "./lease-last-day";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StaffInvitePanel } from "../components/staff-invite/panel";
import { RoomInviteList } from "../components/staff-invite/room-invites";
import { FlowError } from "./errors";
import type { Session } from "./types";
Object.assign(globalThis, { React });

function compile<T>(file: string, deps: Record<string, unknown>): T {
  const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  const exports = {};
  const require = createRequire(resolve(file));
  new Function("require", "exports", code)((name: string) => name in deps ? deps[name] : require(name), exports);
  return exports as T;
}
const unitId = "10000000-1111-4000-8000-000000000001";
const roomId = "10000000-1111-4000-8000-000000000002";
const leaseId = "10000000-1111-4000-8000-000000000003";
const session = { kind: "staff", role: "admin", locale: "zh-TW", orgId: "fixture" } as Session;
// Literal Design acceptance text: independently fails on the previous implementation.
const pointer = "邀請租客請到租約頁，每位租客各有自己的加入連結。";
const noLease = (room: boolean) => room
  ? "此房間尚未建立租約。建立租約後，即可在租約頁邀請租客。"
  : "此單位尚未建立租約。建立租約後，即可在租約頁邀請租客。";
const wizard = "/m/leases/new";
const roomWizard = `${wizard}?roomId=${roomId}`;
const noCount = /已加入\s*\d+／\d+|已加入的租客（\d+／\d+）|data-status/;
function fixture(flag = true, room = false, hasLease = true, brand = true, existing = true, wrongTarget = false) {
  let issued = 0;
  const token = "A".repeat(43);
  const invite = { token, path: "/join/" + token, bound: 1, cap: 4, expires_at: new Date("2030-01-01") };
  const ancestry = { unitId, propertyId: "p", mode: "by_room" };
  const deps = {
    "./b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => s, withEffectiveAuthority: async (_c: unknown, _s: unknown, _p: unknown, fn: () => unknown) => fn() },
    "./db": { tx: async (_u: unknown, fn: (c: object) => unknown) => fn({ query: async (sql: string, args: unknown[]) => {
      if (sql.includes("FROM public.units")) return { rowCount: 1, rows: [{ label: "3F" }] };
      if (sql.includes("FROM public.leases")) {
        assert.deepEqual(args, [session.orgId, unitId, room ? roomId : null]);
        assert.match(sql, /status IN \('draft', 'pending_signature', 'active'\)/);
        // Spec-Change: MGT-202-AC5c. Who lives there today comes first, then the next lease; before: the latest start.
        assert.ok(sql.includes(`ORDER BY ${LEASE_HOME_RANK}, `));
        return { rows: hasLease ? [{ id: leaseId }, { id: "10000000-1111-4000-8000-000000000004" }] : [] };
      }
      return { rows: [{ id: roomId, label: "A" }] };
    } }) },
    "./brand-v3": { brandV3ReadForOrg: async () => brand },
    "./record-archive-admission": { archiveAncestry: async () => ancestry, admitLeaseArchiveAncestry: async () => ({ unit_id: unitId, target_room_id: wrongTarget ? "other-room" : room ? roomId : null }) },
    "./queries": { propertyDetail: async () => ({ property: { name: "P" }, wholes: [{ id: unitId, label: "3F" }], rooms: [{ id: roomId, label: "A" }] }), listLeases: async () => hasLease ? [{ id: leaseId, status: "active", place: "P", start_date: "2026-01-01" }] : [] },
    "./id-docs": { loadFirmNoticeContact: async () => ({ name: "F" }) },
    "./unit-line-invite": {
      staffCanManage: () => true, unitLineInviteOn: async () => flag, currentInvite: async () => existing ? invite : null, currentRoomInvite: async () => existing ? invite : null,
      listBindings: async () => [{ id: "binding", status: "pending", room_id: room ? roomId : null, bound_at: new Date("2026-01-01") }],
      existingLoginHash: () => "existing", hashInviteToken: () => "fingerprint",
      issueInvite: async () => { issued++; return invite; }, rotateInvite: async () => { issued++; return invite; },
      ensureRoomInvite: async () => { issued++; }, issueRoomInvite: async () => { issued++; return invite; },
    },
  };
  const service = compile<typeof import("./b040-staff-ui")>("src/server/b040-staff-ui.ts", deps);
  const api = compile<typeof import("./unit-line-invite-api")>("src/server/unit-line-invite-api.ts", { ...deps, "./b040-staff-ui": service });
  const http = compile<typeof import("./b040-staff-ui-http")>("src/server/b040-staff-ui-http.ts", { ...deps, "./b040-staff-ui": service });
  const all = compile<typeof import("./b102-room-invites")>("src/server/b102-room-invites.ts", { ...deps, "./b040-staff-ui": service });
  return { service, api, http, all, issued: () => issued };
}
for (const room of [false, true]) {
  test(`Bug 1 ${room ? "room" : "unit"}: admitted invite views show only lease guidance, never dead card`, async () => {
    for (const hasLease of [true, false]) for (const existing of [true, false]) {
      const f = fixture(true, room, hasLease, true, existing);
      for (const view of [[], ["qr"], ["print"], ["rotate"], ["rotated"], ["tenants"]]) {
        const page = room ? await f.service.staffRoomInvitePage(session, roomId, view) : await f.service.staffInvitePage(session, unitId, view);
        const out = renderToStaticMarkup(React.createElement(StaffInvitePanel, { ...page, origin: "https://example.test" }));
        assert.ok(out.includes(hasLease ? pointer : noLease(room)), "BUG1_DEAD_JOIN_POINTER");
        assert.doesNotMatch(out, noCount);
        assert.doesNotMatch(out, /\/join\/|<svg|data-qr|複製連結|列印邀請卡|作廢並重發/);
        assert.equal(out.includes(`href="/m/leases/${leaseId}"`), hasLease);
        // Spec-Change: UX review 12/07 item (e) (MGT-171 room carried into the wizard)
        const expectedWizard = room ? roomWizard : wizard;
        assert.match(out, new RegExp(`class="si-button si-primary"[^>]*href="${hasLease ? "/m/leases/" + leaseId : expectedWizard.replace("?", "\\?")}"[^>]*>${hasLease ? "查看租約" : "建立租約"}<`));
        assert.equal(out.includes(`href="${expectedWizard}"`), !hasLease);
        assert.doesNotMatch(JSON.stringify(page.data), /\/join\//);
      }
      assert.equal(f.issued(), 0);
    }
  });
}
test("Bug 1: unit and room issue/rotate endpoints refuse, including existing secrets", async () => {
  for (const room of [false, true]) for (const existing of [true, false]) {
    const f = fixture(true, room, true, true, existing);
    for (const action of ["issue", "rotate"]) {
      const request = new Request("https://example.test/api", { method: "POST", headers: { origin: "https://example.test", host: "example.test", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ action }) });
      const response = room ? await f.http.serveStaffRoomInvite(session, roomId, [], request) : await f.http.serveStaffInvite(session, unitId, [], request);
      assert.equal(response.status, 409, "BUG1_DEAD_JOIN_ISSUE");
    }
    if (!room) for (const handler of [f.api.handleStaffIssue, f.api.handleStaffRotate]) {
      const response = await handler(session, unitId);
      assert.equal(response.status, 409, "BUG1_DEAD_JOIN_ISSUE");
      assert.doesNotMatch(await response.text(), /\/join\/|token|result/);
    }
    assert.equal(f.issued(), 0);
  }
});
test("Bug 1: all-room list does not create or disclose cards", async () => {
  for (const hasLease of [true, false]) {
    const f = fixture(true, true, hasLease);
    const list = await f.all.staffAllRoomInvites(session, unitId);
    const out = renderToStaticMarkup(React.createElement(RoomInviteList, { locale: "zh-TW", place: list.unitLabel, origin: "https://example.test", rooms: list.rooms }));
    assert.ok(out.includes(hasLease ? pointer : noLease(true)), "BUG1_DEAD_JOIN_ROOM_LIST");
    assert.doesNotMatch(out, noCount);
    assert.equal(out.includes(`href="/m/leases/${leaseId}"`), hasLease);
    assert.doesNotMatch(out, /\/join\/|複製連結|列印 QR|<svg|一次邀請全部房間/);
    // Spec-Change: UX review 12/07 item (e) (MGT-171 room carried into the wizard)
    assert.equal(out.includes(`href="${roomWizard}"`), !hasLease);
    assert.doesNotMatch(JSON.stringify(list), /\/join\//);
    assert.equal(f.issued(), 0);
  }
});
test("Bug 1: a different room's lease is not used for guidance", async () => {
  const f = fixture(true, true, true, true, true, true);
  const page = await f.service.staffRoomInvitePage(session, roomId, []);
  const out = renderToStaticMarkup(React.createElement(StaffInvitePanel, { ...page, origin: "https://example.test" }));
  assert.ok(out.includes(noLease(true)), "BUG1_DEAD_JOIN_POINTER");
  // Spec-Change: UX review 12/07 item (e) (MGT-171 room carried into the wizard)
  assert.ok(out.includes(`href="${roomWizard}"`));
});
test("Bug 1: existing flag-OFF admission unchanged", async () => {
  for (const [flag, brand] of [[false, true], [true, false]]) {
    const f = fixture(flag, true, true, brand);
    const notFound = (e: unknown) => e instanceof FlowError && e.key === "errors.notFound";
    await assert.rejects(f.service.staffRoomInvitePage(session, roomId, []), notFound);
    await assert.rejects(f.all.staffAllRoomInvites(session, unitId), notFound);
    const request = () => new Request("https://example.test/api", { method: "POST", body: new URLSearchParams({ action: "issue" }) });
    const roomRequest = request();
    assert.equal((await f.http.serveStaffRoomInvite(session, roomId, [], roomRequest)).status, 404);
    assert.equal(roomRequest.bodyUsed, false);
    if (!flag) {
      const unitRequest = request();
      assert.equal((await f.http.serveStaffInvite(session, unitId, [], unitRequest)).status, 404);
      assert.equal(unitRequest.bodyUsed, false);
      await assert.rejects(f.service.staffInvitePage(session, unitId, []), notFound);
      assert.equal((await f.api.handleStaffIssue(session, unitId)).status, 404);
      assert.equal((await f.api.handleStaffRotate(session, unitId)).status, 404);
    }
    assert.equal(f.issued(), 0);
  }
});

test("Bug 1: internal legacy entry records remain token-free; count is not rendered", async () => {
  for (const room of [false, true]) {
    const f = fixture(true, room, true, true, false);
    const rows = [{ id: room ? roomId : unitId, kind: room ? "room" as const : "whole_unit" as const }];
    const entries = room ? await f.service.staffRoomInviteEntries(session, rows) : await f.service.staffInviteEntries(session, rows);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].bound, 1);
    assert.equal(entries[0].expiresAt, null);
    assert.doesNotMatch(JSON.stringify(entries), /\/join\/|token/);
    assert.equal(f.issued(), 0);
  }
});

test("Bug 1: onboarding step 3 ignores unit joins and opens latest current lease or plain wizard; OFF routing unchanged", async () => {
  const onboarding = compile<typeof import("./onboarding-progress")>("src/server/onboarding-progress.ts", {
    "@/server/b017-custom-role-governance": {
      resolveCustomRoleSession: async (s: Session) => s,
      guardEffectiveSession: async (s: Session) => s,
      customAuthorityAllowsOn: async () => true,
    },
    "./db": {}, "./audit": {},
  });
  for (const [flag, current, all, unjoined, expectedMode, expectedHref] of [
    [true, [leaseId], 2, [leaseId, "draft"], "lease", `/m/leases/${leaseId}`],
    [true, [], 1, ["ended"], "no_lease", wizard],
    [true, [leaseId, "other"], 2, [leaseId], "lease", `/m/leases/${leaseId}`],
    [false, [leaseId], 2, [leaseId, "draft"], "lease", "/m/leases"],
    [false, [], 0, [], "no_lease", "/m/leases/new"],
    [false, [leaseId], 1, [leaseId], "lease", `/m/leases/${leaseId}`],
  ] as const) {
    const client = { query: async (sql: string) => {
      if (sql.includes("FROM organizations o")) return { rows: [{ company: true, checklist_on: true, invite_on: flag }] };
      if (sql.includes("WITH props AS")) {
        assert.match(sql, /l.status IN \('draft','pending_signature','active'\)[\s\S]*ORDER BY l.start_date DESC/);
        return { rows: [{ units: 1, only_unit: unitId, has_units: true, invitations: 0, bindings: 1, bound_tenants: 1, tenant_ready: 0, leases: all, unjoined_leases: unjoined, current_leases: current }] };
      }
      assert.match(sql, /^(BEGIN|COMMIT|ROLLBACK)/);
      return { rows: [] };
    } } as unknown as Parameters<typeof onboarding.readSetupStepOn>[0];
    const progress = await onboarding.readSetupStepOn(client, { ...session, liveOrgId: session.orgId, environment: "live" });
    assert.equal(progress.checklist?.steps.find(step => step.id === "invite")?.done, false);
    assert.equal(progress.checklist?.completedAt, null);
    assert.equal(progress.step, 2, "BUG1_DEAD_JOIN_ONBOARDING_QR_NOT_DONE");
    assert.equal(progress.inviteMode, expectedMode, "BUG1_DEAD_JOIN_ONBOARDING");
    assert.equal(progress.inviteHref, expectedHref, "BUG1_DEAD_JOIN_ONBOARDING");
  }
});

test("Bug 1: property entry retains individual room invites, not all-room invite or onsite QR", () => {
  const property = readFileSync("src/components/v3/m/properties/property.tsx", "utf8");
  assert.doesNotMatch(property, /room-invite-all|roomInviteAll|一次邀請全部房間/);
  const unit = readFileSync("src/app/m/units/whole/[id]/page.tsx", "utf8");
  assert.doesNotMatch(unit, /現場邀請（QR）|unitQr|UnitQr/);
  const units = readFileSync("src/app/m/units/page.tsx", "utf8");
  assert.doesNotMatch(units, /inviteCopy.text\("status"/);
});

test("Bug 1: the old all-room URL renders only per-room lease guidance", async () => {
  const f = fixture(true, true, false);
  const page = compile<typeof import("../app/m/units/[unitId]/room-invites/page")>("src/app/m/units/[unitId]/room-invites/page.tsx", {
    "@/components/staff-invite/panel.css": {},
    "@/components/staff-invite/room-invites": { RoomInviteList },
    "@/server/b102-room-invites": f.all,
    "@/server/consent-gate": { requireCurrentConsent: async () => null },
    "@/server/session": { getSession: async () => session },
  }).default;
  const html = renderToStaticMarkup(await page({ params: Promise.resolve({ unitId }) }));
  assert.ok(html.includes(noLease(true)));
  // Spec-Change: UX review 12/07 item (e) (MGT-171 room carried into the wizard)
  assert.ok(html.includes(`href="${roomWizard}"`));
  assert.doesNotMatch(html, /一次邀請全部房間|現場邀請（QR）|\/join\/|<svg|data-status|已加入\s*\d+／\d+/);
  assert.equal(f.issued(), 0);
});
