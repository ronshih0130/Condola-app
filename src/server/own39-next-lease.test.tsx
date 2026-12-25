import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { OwnerSignedFile3 } from "../components/esign-signer-v3-route";
import { OwnerOverviewView } from "../components/v3/owner/overview";
import { OwnerUnitView } from "../components/v3/owner/unit";
import { OwnerUnitsView, statusText } from "../components/v3/owner/units";
import { ownerUnit, type OwnerUnitDetail } from "./b092-owner-unit";
import { ownerUnits, type OwnerUnitRow } from "./b092-owner-units";
import { nextLeases, type NextLease } from "./own39-next-lease";
import type { Session } from "./types";
Object.assign(globalThis, { React });

// OWN-39 (stories.md, adopted 2026-12-22). Synthetic data only.
const P = "00000000-0000-4000-8000-0000000000a1", U = "00000000-0000-4000-8000-0000000000b1", R = "00000000-0000-4000-8000-0000000000c1", L = "00000000-0000-4000-8000-0000000000d1";
const vacant: OwnerUnitRow = { propertyId: P, property: "信義路", unitId: U, roomId: null, space: "2 樓", tenant: null, rentMinor: null, currency: null, status: "vacant", remainingMinor: null, vacantDays: 0 };
const signed: NextLease = { leaseId: L, state: "signed", waitingFor: null, current: false, tenant: "陳怡君", startDate: "2027-01-05", endDate: "2028-01-04", rentMinor: "1850000", currency: "TWD" };
const waiting: NextLease = { ...signed, state: "waiting", waitingFor: { who: "tenant", name: "陳怡君" } };
const detail: OwnerUnitDetail = { property: "信義路", space: "2 樓", vacant: true, tenant: null, phone: null, startDate: null, endDate: null, rentMinor: null, currency: null, months: [], repairs: [] };
const owner: Session = { kind: "owner", role: null, orgId: P, liveOrgId: P, userId: U, sessionId: R, name: "", email: "", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
const list = (...rows: OwnerUnitRow[]) => renderToStaticMarkup(<OwnerUnitsView locale="zh-TW" result={{ state: "ready", rows }} />);

test("OWN-39 strings, word for word, in both languages", () => {
  const text = (next: NextLease | undefined, locale: "zh-TW" | "en", days = 0) => statusText({ ...vacant, vacantDays: days, next }, locale);
  assert.deepEqual([text(waiting, "zh-TW"), text(signed, "zh-TW"), text(undefined, "zh-TW"), text(undefined, "zh-TW", 1)],
    ["你已簽署，等待陳怡君簽署", "已簽約・2027年1月5日起租", "待出租", "空租 1 天"]);
  assert.deepEqual([text(waiting, "en"), text(signed, "en"), text(undefined, "en")], ["You've signed. Waiting for 陳怡君 to sign", "Signed, starts Jan 5, 2027", "Available"]);
  assert.equal(text({ ...waiting, waitingFor: { who: "tenant", name: null } }, "zh-TW"), "你已簽署，等待租客簽署");
  assert.equal(text({ ...waiting, waitingFor: { who: "others" } }, "zh-TW"), "你已簽署，等待其他簽署人簽署");
  assert.equal(statusText({ ...vacant, next: signed }, "zh-TW", "roc"), "已簽約・民國 116 年 1 月 5 日起租");
});

test("OWN-39-AC1/AC2: the row reads and opens like a running lease; an empty space stays plain", () => {
  const html = list({ ...vacant, next: signed });
  assert.match(html, /<li [^>]*owner-units-linked owner-units-next"><a class="owner-units-link" href="\/o\/units\/[^"]+">/);
  assert.match(html, /陳怡君・NT\$18,500/); assert.match(html, /已簽約・/);
  assert.match(list({ ...vacant, next: { ...signed, tenant: null } }), /租客・NT\$18,500/);
  const empty = list(vacant);
  assert.match(empty, />—<.*待出租/); assert.doesNotMatch(empty, /<a |owner-units-next/);
});

test("OWN-39-AC1: beside a running lease the row keeps its payment status; a lease that began unsigned shows the signing", () => {
  const running: OwnerUnitRow = { ...vacant, tenant: "林現租", rentMinor: "2000000", currency: "TWD", status: "paid", vacantDays: null };
  assert.equal(list({ ...running, next: signed }), list(running));
  assert.equal(list({ ...running, status: "none", next: signed }), list({ ...running, status: "none" }));
  assert.match(list({ ...running, status: "none", next: { ...waiting, current: true } }), /林現租・NT\$20,000.*你已簽署，等待陳怡君簽署/);
});

test("OWN-39-AC2: the unit's page shows the next lease, below a running one under 「下一份租約」, and every signed file", () => {
  const page = (unit: OwnerUnitDetail) => renderToStaticMarkup(<OwnerUnitView locale="zh-TW" calendar="gregorian" unit={unit} />);
  const files = [{ href: "/api/paper-contract/l/1", name: "a.pdf" }, { href: "/api/paper-contract/l/2", name: "b.pdf" }];
  const alone = page({ ...detail, next: { ...signed, files: [{ href: "/api/esign/c/v?final=1&lease=l", name: null }] } });
  assert.match(alone, /已簽約・2027年1月5日起租.*陳怡君.*2027年1月5日～2028年1月4日.*NT\$18,500.*href="\/api\/esign\/c\/v\?final=1&amp;lease=l"[^>]*>下載已簽署的租約<\/a>/);
  assert.doesNotMatch(alone, /下一份租約/);
  assert.doesNotMatch(page({ ...detail, next: { ...waiting, files: [] } }), /下載/);
  const both = page({ ...detail, vacant: false, tenant: "林現租", phone: "0900", startDate: "2026-01-01", endDate: "2027-01-04", rentMinor: "2000000", currency: "TWD", next: { ...signed, files } });
  assert.match(both, /林現租.*0900.*<h3>下一份租約<\/h3>.*已簽約・.*陳怡君.*a\.pdf.*b\.pdf/);
  assert.equal((both.match(/data-testid="owner-unit-phone"/g) ?? []).length, 1, "no phone before the lease starts");
  const current = page({ ...detail, vacant: false, tenant: "陳怡君", startDate: "2026-01-01", rentMinor: "1850000", currency: "TWD", next: { ...waiting, current: true } });
  assert.match(current, /你已簽署，等待陳怡君簽署/); assert.doesNotMatch(current, /下一份租約/);
  assert.equal((current.match(/data-testid="owner-unit-tenant"/g) ?? []).length, 1);
});

test("OWN-39-AC3: 「等待簽署」 with a way home while others still have to sign, 「目前租約」 otherwise", () => {
  const lease = { leaseId: L, caseId: L, versionId: L, completed: false, v3: true, waiting: true, tenantName: "陳怡君", startDate: "2027-01-05", endDate: "2028-01-04", signedDate: null, signedOn: null, place: "測試公寓 4B", pages: null };
  const html = renderToStaticMarkup(<OwnerSignedFile3 lease={lease} />);
  assert.match(html, /<h2>等待簽署<\/h2>/); assert.match(html, /href="\/o"[^>]*>回到首頁</); assert.doesNotMatch(html, /目前租約|下載/);
  const other = renderToStaticMarkup(<OwnerSignedFile3 lease={{ ...lease, waiting: false }} />);
  assert.match(other, /<h2>目前租約<\/h2>/); assert.doesNotMatch(other, /等待簽署|href=/);
});

test("OWN-39-AC4: a space with a signed next lease isn't counted as empty; one still being signed is", () => {
  const card = (...units: OwnerUnitRow[]) => renderToStaticMarkup(<OwnerOverviewView locale="zh-TW" units={units} money={{ month: "2027-01", currencies: ["TWD"], confirmed: [], receipts: [], overdue: [] }} />);
  assert.doesNotMatch(card({ ...vacant, next: signed }), /信義路|已簽約/);
  assert.match(card({ ...vacant, next: waiting }), /信義路 2 樓.*你已簽署，等待陳怡君簽署/);
  assert.match(card(vacant), /信義路 2 樓.*待出租/);
});

test("OWN-39-AC5: the reader adds a lease only to a space the owner's gateway returned", async () => {
  const other = "00000000-0000-4000-8000-0000000000b9";
  const row = (unitId: string) => ({ unitId, roomId: null, leaseId: L, signed: true, current: false, tenants: 0, others: 0, missing: null, tenant: null, startDate: "2027-01-05", endDate: null, rentMinor: "1", currency: "TWD" });
  const gateway = { property: "信義路", space: "2 樓", vacant: true, tenant: null, phone: null, startDate: null, endDate: null, rentMinor: null, currency: null, months: [], repairs: [] };
  const calls: unknown[][] = [];
  const query = async (sql: string, values: unknown[] = []) => ({ rows: sql.includes("app.b092_owner_units(") ? [{ result: { rows: [vacant] } }]
    : sql.includes("app.b092_owner_unit(") ? [{ result: gateway }] : sql.startsWith("WITH org") ? (calls.push(values), [row(U), row(other)]) : [] });
  const transaction = (async (_user: string, work: (c: unknown) => Promise<unknown>) => work({ query })) as never, v3 = async () => true;
  const units = await ownerUnits(owner, { v3, transaction });
  assert.ok(units.state === "ready" && units.rows.length === 1 && units.rows[0].next?.leaseId === L);
  const one = await ownerUnit(owner, U, null, { v3, transaction });
  assert.ok(one.state === "ready" && one.unit.next?.state === "signed", JSON.stringify(one));
  assert.deepEqual(calls.map(values => values.slice(0, 3)), [[P, U, null], [P, U, U]], "the reader's own organization and login");
  assert.equal((await nextLeases({ query: async () => ({ rows: [] }) } as never, owner)).size, 0);
});
