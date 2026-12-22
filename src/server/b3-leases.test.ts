import { withoutMgt172HostEdits } from "./mgt172-reviewed-edits";
import { withoutCopyC2Edits } from "./copy-limits-reviewed-edits";
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { Client } from "pg";
import { brandLeases, leasesListSql, leasesSearchTerms, leasesSummarySql, LEASE_ENDING_SOON_DAYS } from "./b3-leases";
import { TENANTS_ADMISSION_SQL as ADMIT } from "./b3-tenants";
import { leaseSearchSql } from "./list-search";
import type { tx } from "./db";
import { FlowError } from "./errors";
import type { Session } from "./types";
import { withoutB124LeasePageEdits } from "./b124-reviewed-edits";
import { withoutPaperLeaseUi, withoutEsignLeaseUi, withoutSigningLayoutUi } from "./b001-s3-paper-ui-reviewed-edits";
import { withoutB005S2aLeasePageEdits } from "./b005-s2a-reviewed-edits";
import { withoutB011DepositEntryEdits, withoutB011R3moEntryEdits } from "./b011-deposit-reviewed-edits";
import { withoutB071HostEdits } from "./b071-renewal-reviewed-edits";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const session: Session = { userId: id(1), sessionId: id(2), orgId: id(3), liveOrgId: id(3), environment: "live", kind: "staff", role: "manager",
  locale: "en", calendar: "gregorian", leaseId: null, name: "Synthetic", email: "" };
const on = { v3: async () => true, now: () => new Date("2026-11-15T08:00:00.000Z") };
const saved = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
test.before(() => { process.env.CUSTOM_ROLES_ORG_ALLOWLIST = ""; });
test.after(() => { if (saved === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = saved; });
const denied = (e: unknown) => e instanceof FlowError && e.key === "errors.forbidden";
const never: typeof tx = async () => { assert.fail("Unexpected transaction"); };
function mock(handler: (sql: string, args: unknown[]) => unknown[], role: string | null = "manager"): typeof tx {
  return async (user, fn, scope, options) => {
    assert.equal(user, session.userId); assert.deepEqual(scope, { orgId: session.orgId, environment: "live" });
    assert.deepEqual(options, { isolation: "repeatable read", readOnly: true });
    let first = true;
    return fn({ query: async (sql: string, args: unknown[] = []) => {
      if (first) { first = false; assert.equal(sql, "SET LOCAL statement_timeout = '2s'"); return { rows: [] }; }
      if (sql === ADMIT) return { rows: role ? [{ role, directory: false, mobileRequired: false }] : [] };
      return { rows: handler(sql, args) };
    } } as unknown as Client);
  };
}
const row = (n: number) => ({ id: id(n), tenant: `Person ${n}`, place: "Unit", status: "active", endDate: "2027-01-01", endingSoon: n === 10, phone: "+19995550123" });
const LIST = leasesListSql(true), SUMMARY = leasesSummarySql(true);

test("OFF avoids data and permission work; flag lookup error becomes unavailable", async () => {
  assert.deepEqual(await brandLeases({ ...session, kind: "tenant" }, {}, { v3: async () => false, transaction: never }), { state: "off" });
  assert.deepEqual(await brandLeases(session, {}, { v3: async () => { throw Error("synthetic"); }, transaction: never }), { state: "unavailable" });
});
test("R3-LIST admits admin and manager only: accountant, maintenance, portals and sandbox gates are 403 before data", async () => {
  for (const s of [{ ...session, role: "accountant" as const }, { ...session, role: "maintenance" as const }, { ...session, role: null },
    { ...session, kind: "tenant" as const }, { ...session, kind: "owner" as const }, { ...session, needsSandbox: true }])
    await assert.rejects(brandLeases(s, {}, { ...on, transaction: never }), denied);
  // The current membership decides, never the session's role.
  await assert.rejects(brandLeases(session, {}, { ...on, transaction: mock(() => assert.fail("no data"), "accountant") }), denied);
  await assert.rejects(brandLeases(session, {}, { ...on, transaction: mock(() => assert.fail("no data"), null) }), denied);
});
test("list: counts, 50-row pages by offset, literal search, captured instant and DTO without contact fields", async () => {
  const first = await brandLeases(session, { q: "%_\\", page: "2" }, { ...on, transaction: mock((sql, args) => {
    if (sql === SUMMARY) { assert.deepEqual(args, [session.orgId, "%\\%\\_\\\\%"]); return [{ total: 120, filteredCount: 70 }]; }
    assert.equal(sql, LIST); assert.deepEqual(args, [session.orgId, "%\\%\\_\\\\%", "2026-11-15T08:00:00.000Z", 51, 50]);
    return Array.from({ length: 51 }, (_, n) => row(n + 10));
  }) });
  assert.equal(first.state, "ready"); if (first.state !== "ready") assert.fail();
  assert.equal(first.total, 120); assert.equal(first.filteredCount, 70); assert.equal(first.lastPage, 2); assert.equal(first.page, 2); assert.equal(first.hasNext, true);
  assert.equal(first.rows.length, 50); assert.equal(first.rows[0].endingSoon, true); assert.equal(first.rows[1].endingSoon, false);
  assert.equal("phone" in first.rows[0], false);
  const last = await brandLeases(session, {}, { ...on, transaction: mock((sql, args) => sql === SUMMARY ? [{ total: 1, filteredCount: 1 }] : (assert.equal(args[4], 0), [row(1)])) });
  if (last.state !== "ready") assert.fail(); assert.equal(last.hasNext, false); assert.equal(last.q, ""); assert.equal(last.lastPage, 1);
  const none = await brandLeases(session, { q: "x" }, { ...on, transaction: mock(sql => sql === SUMMARY ? [{ total: 3, filteredCount: 0 }] : []) });
  if (none.state !== "ready") assert.fail(); assert.equal(none.lastPage, 1); assert.equal(none.filteredCount, 0);
});
test("data errors become unavailable, not a zero or an empty list", async () => {
  assert.deepEqual(await brandLeases(session, {}, { ...on, transaction: mock(() => { throw new Error("timeout"); }) }), { state: "unavailable" });
  assert.deepEqual(await brandLeases(session, {}, { ...on, transaction: mock(sql => sql === SUMMARY ? [] : []) }), { state: "unavailable" });
});
test("search matches the legacy list; contact terms only with tenants.contact authority", () => {
  assert.equal(`AND ($2::text IS NULL OR ${leasesSearchTerms(true)})`, leaseSearchSql());
  assert.doesNotMatch(leasesSearchTerms(false), /phone|email|has_role/);
  assert.match(leasesSearchTerms(false), /c\.display_name/);
  assert.doesNotMatch(leasesListSql(false), /phone_e164|email/);
  assert.match(SUMMARY, /count\(\*\)::int AS total/); assert.match(SUMMARY, /FILTER \(WHERE \$2::text IS NULL OR/);
});
test("即將到期 = active and ending within 60 days of the property's own calendar; legacy population and order", () => {
  assert.equal(LEASE_ENDING_SOON_DAYS, 60);
  assert.match(LIST, /l\.status='active' AND l\.end_date IS NOT NULL/);
  assert.match(LIST, /BETWEEN \(\$3::timestamptz AT TIME ZONE p\.timezone\)::date\s+AND \(\$3::timestamptz AT TIME ZONE p\.timezone\)::date \+ 60/);
  assert.doesNotMatch(LIST, /Asia\/Taipei/);
  assert.match(LIST, /JOIN lease_parties lp ON lp\.lease_id=l\.id AND lp\.org_id=l\.org_id AND lp\.role='primary'/);
  assert.match(LIST, /ORDER BY l\.created_at DESC, l\.id LIMIT \$4 OFFSET \$5/);
  assert.doesNotMatch(LIST, /rent_amount_minor|deposit_amount_minor/);
});

const stripImports = (source: string, lines: string[]) => lines.reduce((s, line) => {
  assert.ok(s.startsWith(`${line}\n`), line); return s.slice(line.length + 1);
}, source);
test("OFF parity: /m/leases legacy branch is byte-identical once the v3 gate is removed", () => {
  const current = readFileSync("src/app/m/leases/page.tsx", "utf8");
  const stripped = stripImports(current, ['import { Suspense } from "react";', 'import { brandV3EnabledForOrg } from "@/server/brand-v3";',
    'import { LeasesV3Page } from "@/components/v3/m/leases/page";', 'import { LeasesLoading } from "@/components/v3/m/leases/leases";'])
    .replace(/  if \(await brandV3EnabledForOrg\(session\.orgId\)\) \{\n[\s\S]*?\n  \}\n/, "");
  // Frozen legacy page with LinkedRows (docs/DESIGN_SYSTEM.md).
  assert.equal(createHash("sha256").update(stripped).digest("hex"), "9255fe40d51a1803a9eda48497874c2a5c8cca8078fbe16092b3a6bad87de433");
});
test("/m/leases/[id] OFF parity after approved paper and invite UI deltas: byte-identical to origin/main", () => {
  // Spec-Change: copy audit Ruling 3, Z2, Z9
  const current = withoutCopyC2Edits("src/app/m/leases/[id]/page.tsx", withoutMgt172HostEdits("src/app/m/leases/[id]/page.tsx",readFileSync("src/app/m/leases/[id]/page.tsx", "utf8")));
  // origin/main 578cdfd, frozen independently of HEAD.
  // Spec-Change: MGT-158-AC7/AC14 and 20-build/specs/B-001-s3-esign-review-edges.md; remove only exact approved composition edits.
  // B-124 S2a (MGT-157-AC7): minus exactly the flag-gated 「已退租・待收」 chip edits (withoutB124LeasePageEdits).
  // B-005 S2a (MGT-160-AC2, AC7…AC9): minus exactly the brand_v3 invite-card edits (withoutB005S2aLeasePageEdits).
  // B-011 MGT-110 S-b (MGT-110-AC1, Round 33): minus exactly the flag-gated 押金 entry edits (withoutB011DepositEntryEdits).
  // B-011 R3-MO (MGT-168, Round 30): minus exactly the self-gated settlement entry lines (withoutB011R3moEntryEdits).
  // Spec-Change: Round 33 / MGT-110-AC1 (Ron 2026-11-26/28).
  // B-071 S2 (MGT-130, design r2 §6): minus exactly the lane-selected 續約 entry edits (withoutB071HostEdits).
  const reviewed = withoutB005S2aLeasePageEdits(withoutB124LeasePageEdits(withoutPaperLeaseUi(withoutEsignLeaseUi(withoutB011R3moEntryEdits(withoutB011DepositEntryEdits(withoutB071HostEdits("src/app/m/leases/[id]/page.tsx", current)))))));
  assert.equal(createHash("sha256").update(reviewed).digest("hex"), "ff56e26d9462ef2142c5fb7e048d8c9995a6b3ba54055a402c882dcf1a1a6766");
  assert.doesNotMatch(reviewed, /brand-v3|brandV3|components\/v3/);
  assert.equal(existsSync("src/components/v3/m/leases/lease.tsx"), false);
});
test("handover page stays untouched; lease layout includes reviewed paper admission; list reader is read-only and B-017 pinned", () => {
  const registry = JSON.parse(readFileSync("src/server/b017-entry-permissions.json", "utf8"));
  assert.equal(registry["src/server/b3-leases.ts#brandLeases"], "leases.edit");
  assert.equal("src/server/b3-leases.ts#brandLease" in registry, false);
  const source = readFileSync("src/server/b3-leases.ts", "utf8");
  assert.doesNotMatch(source, /\b(INSERT|UPDATE|DELETE|svc\(|withEffectiveAuthority)\b/);
  assert.doesNotMatch(source, /export async function brandLease\b|LEASE_ONE_SQL/);
  for (const file of ["src/app/m/handover/[leaseId]/page.tsx", "src/app/m/leases/[id]/layout.tsx"])
    assert.doesNotMatch(file.endsWith("layout.tsx") ? withoutSigningLayoutUi(readFileSync(file, "utf8")) : readFileSync(file, "utf8"), /brand-v3|v3\/m\/leases/, file);
});
