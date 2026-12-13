import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PropertyView } from "../components/v3/m/properties/property";
import { StaffInvitePanel } from "../components/staff-invite/panel";
import { RoomInviteList } from "../components/staff-invite/room-invites";
import { unitInviteGuidance } from "../i18n/lanes/unit-invite-guidance";
import { brandV3RoomInvitesCopy } from "../i18n/lanes/brand-v3-room-invites";
import { staffRoomInviteApiPath, staffRoomInvitePath } from "../lib/staff-invite";
import { propertyRoomState, propertyTotals } from "./b3-property-rules";
import type { PropertyReady } from "./b3-property";
Object.assign(globalThis, { React });

// B-102 INV-ROOM / FE-ROOMINV (MGT-147-AC1/AC2). Synthetic data only.
const read = (p: string) => readFileSync(p, "utf8");
const room = (id: string, label: string) => propertyRoomState({ id, unitId: "u", kind: "room", label, unitLabel: "3F", roomType: null, addressReady: true, ownerReady: true, moneyReady: true, tenantReady: false, leaseStatus: null });
const rows = [room("ra", "A"), room("rb", "B")];
const data: PropertyReady = { state: "ready", id: "p", name: "Sample", archived: false, canInvite: true, rows, ...propertyTotals(rows) };
const invites = [{ rowId: "ra", href: staffRoomInvitePath("ra") }, { rowId: "rb", href: staffRoomInvitePath("rb") }];

test("FE-ROOMINV copy: the approved strings (P52 2026-11-16) and never 收款", () => {
  const zh = brandV3RoomInvitesCopy("zh-TW");
  assert.deepEqual([zh.title, zh.copy, zh.print], ["一次邀請全部房間", "複製連結", "列印 QR"]);
  assert.doesNotMatch(JSON.stringify(zh), /收款|入帳/);
  assert.deepEqual(Object.keys(brandV3RoomInvitesCopy("en")), Object.keys(zh));
});

test("MGT-147-AC1/AC2: each room row opens its own invite; no all-room entry", () => {
  const html = renderToStaticMarkup(<PropertyView data={data} locale="zh-TW" id="p" invites={invites} />);
  assert.ok(html.includes(`href="/m/rooms/ra/invite"`) && html.includes(`href="/m/rooms/rb/invite"`));
  assert.doesNotMatch(html, /room-invite-all|一次邀請全部房間|room-invites/);
  for (const variant of [{ ...data, archived: true }, { ...data, canInvite: false }])
    assert.doesNotMatch(renderToStaticMarkup(<PropertyView data={variant} locale="zh-TW" id="p" invites={invites} />), /room-invite-all/);
  assert.doesNotMatch(renderToStaticMarkup(<PropertyView data={data} locale="zh-TW" id="p" />), /room-invite-all|\/m\/rooms\//, "no entries → today's markup");
});

test("FE-ROOMINV list: legacy URL guidance per room without count or dead card", () => {
  const html = renderToStaticMarkup(<RoomInviteList locale="zh-TW" place="3F" rooms={[
    { roomId: "ra", label: "A", bound: 1, currentLeaseId: "lease-a" }, { roomId: "rb", label: "B", bound: 0, currentLeaseId: null }]} />);
  assert.equal((html.match(/class="si-room-line"/g) ?? []).length, 2);
  assert.doesNotMatch(html, /已加入 \d+／4|data-status|一次邀請全部房間/);
  assert.match(html, /href="\/m\/leases\/lease-a"/);
  assert.ok(html.includes(unitInviteGuidance["zh-TW"].noRoomLease));
  // Spec-Change: UX review 12/07 (e), MGT-171-AC3 room-scoped wizard handoff.
  assert.match(html, /href="\/m\/leases\/new\?roomId=rb"[^>]*>建立租約/);
  assert.doesNotMatch(html, /\/join\/|複製連結|列印 QR|<svg|<button/);
  assert.doesNotMatch(html, /<form|method="post"/i, "nothing is sent by the system");
});

test("wiring: room paths, the room routes reuse the M4 screens, invite headers cover the new pages", () => {
  assert.equal(staffRoomInvitePath("r 1"), "/m/rooms/r%201/invite");
  assert.equal(staffRoomInviteApiPath("r1"), "/api/m/rooms/r1/staff-invite");
  assert.match(read("src/app/m/rooms/[roomId]/invite/[[...view]]/page.tsx"), /page = await staffRoomInvitePage\(session, roomId, view\);/);
  assert.match(read("src/app/api/m/rooms/[roomId]/staff-invite/[[...view]]/route.ts"), /return serveStaffRoomInvite\(session, roomId, view \?\? \[\], request\);/);
  assert.match(read("src/components/staff-invite/panel.tsx"), /const base = data\.roomId \? staffRoomInvitePath\(data\.roomId\) : staffInvitePath\(data\.unitId\)/);
  const config = read("next.config.ts");
  for (const source of ["/m/rooms/:roomId/invite/:path*", "/m/units/:unitId/room-invites"]) assert.ok(config.includes(`{ source: "${source}", headers: INVITE_HEADERS }`), source);
  const page = read("src/components/v3/m/properties/page.tsx");
  assert.match(page, /const rooms=await staffRoomInviteEntries\(session,roomRows\);/);
  assert.match(page, /href:staffRoomInvitePath\(entry\.roomId\)/);
});


test("UX 12/07 MGT-171: room invite panel opens the wizard for that room without changing its message", () => {
  const panel = renderToStaticMarkup(<StaffInvitePanel screen="panel" data={{ unitId: "unit", roomId: "room A", firm: "Synthetic", place: "3F A", locale: "zh-TW", invite: null, currentLeaseId: null, bindings: [], leases: [] }} />);
  assert.ok(panel.includes(unitInviteGuidance["zh-TW"].noRoomLease));
  assert.match(panel, /href="\/m\/leases\/new\?roomId=room%20A"[^>]*>建立租約/);
});
