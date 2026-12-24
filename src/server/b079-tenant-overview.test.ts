import assert from "node:assert/strict";
import test from "node:test";
import {
  OVERVIEW_ADMISSION_SQL, OVERVIEW_CONTACT_SQL, OVERVIEW_MESSAGE_SQL, OVERVIEW_REPAIRS_SQL, tenantContext, tenantOverview,
} from "./b3-tenant-one";
import { TENANT_MONTHS_SQL_FOR_TEST } from "./b3-money-month";
import { MONEY_MONTH_BEFORE } from "./fixtures/money-month-before";
import { TENANTS_ADMISSION_SQL } from "./b3-tenants";
import type { Session } from "./types";

// B-079 S1 (MGT-140-AC1, AC2, AC5, AC6; MGT-145-AC1, AC6; design note r2): flag first, role gates before any
// transaction, the shared money-month population, and contact data selected only for contact-reading viewers. Synthetic only.
const ORG = "00000000-0000-4000-8000-000000000001", C = "00000000-0000-4000-8000-0000000000c1";
const base: Session = { kind: "staff", role: "manager", orgId: ORG, liveOrgId: ORG, userId: "00000000-0000-4000-8000-000000000002",
  sessionId: "00000000-0000-4000-8000-000000000003", name: "Synthetic", email: "", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
const as = (role: Session["role"], extra: Partial<Session> = {}): Session => ({ ...base, role, ...extra });
const never = (async () => { throw new Error("no transaction expected"); }) as never;
const on = async () => true, off = async () => false;

test("flag first: OFF answers off before the guard or any transaction, for every role and both readers", async () => {
  for (const role of ["admin", "manager", "accountant", "maintenance", null] as const) {
    assert.deepEqual(await tenantOverview(as(role), C, { enabled: off, transaction: never }), { state: "off" });
    assert.deepEqual(await tenantContext(as(role), C, { enabled: off, transaction: never }), { state: "off" });
  }
});

test("before any transaction: maintenance has no tenant page; 訊息 context is admin/manager only; portals and bad sessions refused", async () => {
  assert.deepEqual(await tenantOverview(as("maintenance"), C, { enabled: on, transaction: never }), { state: "forbidden" });
  for (const role of ["accountant", "maintenance"] as const)
    assert.deepEqual(await tenantContext(as(role), C, { enabled: on, transaction: never }), { state: "forbidden" }, role);
  for (const kind of ["tenant", "owner"] as const) {
    assert.deepEqual(await tenantOverview(as(null, { kind }), C, { enabled: on, transaction: never }), { state: "forbidden" }, kind);
    assert.deepEqual(await tenantContext(as(null, { kind }), C, { enabled: on, transaction: never }), { state: "forbidden" }, kind);
  }
  for (const extra of [{ needsSandbox: true }, { sessionId: "nope" }, { liveOrgId: "nope" }, { environment: "x" as never }])
    assert.deepEqual(await tenantOverview(as("admin", extra), C, { enabled: on, transaction: never }), { state: "forbidden" }, JSON.stringify(extra));
  assert.deepEqual(await tenantOverview(as("admin"), "not-a-uuid", { enabled: on, transaction: never }), { state: "not_found" });
  assert.deepEqual(await tenantContext(as("admin"), "not-a-uuid", { enabled: on, transaction: never }), { state: "not_found" });
});

test("MGT-140-AC6: the 繳款 months use the money month page's own population text", () => {
  // Spec-Change: the month page reads this same population step by step. money-month-once.integration.test.ts compares that form with the plain
  // one below, statement by statement; the tenant's months still use the plain one, word for word.
  // Spec-Change: MGT-157-AC15 (stories.md, 2026-12-24). Without lease_end_invoices the page's bills also count what was received on leases that are over;
  // the tenant's months keep the population that the pending reports use, so it is read from there.
  const plain = MONEY_MONTH_BEFORE.off.reportSums, population = plain.slice(0, plain.indexOf("\nSELECT c.today::text"));
  assert.ok(population.length > 2000);
  assert.ok(TENANT_MONTHS_SQL_FOR_TEST.startsWith(population));
  assert.match(TENANT_MONTHS_SQL_FOR_TEST, /WHERE b\.lease_id = ANY\(\$4::uuid\[\]\)/);
});

test("admission is the tenant page's plus the pause-aware membership; contact data only for contact readers", () => {
  assert.ok(OVERVIEW_ADMISSION_SQL.startsWith(TENANTS_ADMISSION_SQL));
  assert.match(OVERVIEW_ADMISSION_SQL, /AND app\.is_member\(o\.id\)$/);
  for (const column of ["phone_e164", "c.email", "line_account_links"])
    assert.match(OVERVIEW_CONTACT_SQL, new RegExp(`CASE WHEN \\$3::boolean THEN[^\\n]*${column.replace(".", "\\.")}`), column);
  assert.match(OVERVIEW_REPAIRS_SQL, /status NOT IN \('resolved','closed','cancelled'\)/);
  assert.match(OVERVIEW_MESSAGE_SQL, /m\.deleted_at IS NULL/);
});

test("MGT-140 loading cannot reveal section titles until the target is admitted", async () => {
  const announced: unknown[] = [];
  const onReach = (reach: unknown) => announced.push(reach);
  const disabled = await tenantOverview(as("manager"), C, { enabled: off, transaction: never, onReach });
  assert.deepEqual(disabled, { state: "off" });
  const denied = await tenantOverview(as("maintenance"), C, { enabled: on, transaction: never, onReach });
  assert.deepEqual(denied, { state: "forbidden" });
  const missing = await tenantOverview(as("manager"), "invalid", { enabled: on, transaction: never, onReach });
  assert.deepEqual(missing, { state: "not_found" });
  assert.deepEqual(announced, []);
});
