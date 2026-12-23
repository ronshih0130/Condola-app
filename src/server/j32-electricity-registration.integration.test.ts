import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createProperty } from "./domain";
import { FlowError } from "./errors";
import { createLeaseFromForm } from "./lease-form";
import { monthBounds } from "./money";
import { scheduleHarness, ORG_ID, USERS, type Who } from "./r34-handover-schedule-fixtures";
import type { Session } from "./types";
import { confirmUtilityRun, currentUtilityPeriod, prepareUtilityRun, voidUtilityRun } from "./utility-posting";

// J3 step 2 S2b (Q7, Q13): disposable database. The real 確認登記電費 / correction / void actions drive the
// service-only registration gateway; the S1 planner and the S2a writer consume what it registers.
const GATEWAY = "app.j32_electricity_sync(uuid,uuid,text,uuid,uuid,text)";
const PRIVATE = [
  "app.j32_withdrawal_append_only()",
  "app.j32_registration_append_only()",
  "app.j32_electricity_withdraw(uuid,text,uuid)",
];
const WITHDRAWALS = "app.j32_electricity_withdrawals";
let h: Awaited<ReturnType<typeof scheduleHarness>>;
const code = (expected: string) => (e: unknown) => (e as { code?: string }).code === expected;
const flow = (key: string) => (e: unknown) => e instanceof FlowError && e.key === key;

function staff(who: Who, role: string): Session {
  return {
    userId: USERS[who], sessionId: h.sessions[who], email: `${who}@songxin.demo`, name: who, kind: "staff",
    role, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null,
  } as Session;
}
async function flags(full: boolean) {
  for (const [key, on] of [["full_bill_v1", full], ["billing_previews", true], ["monthly_rent_posting", true]] as const) {
    if (key === "full_bill_v1" && on) {
      await enableFullBillForTest(h.db, ORG_ID);
      continue;
    }
    await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($3::text)) WHERE key=$1", [key, on, ORG_ID]);
    await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG_ID, key, on]);
  }
}
function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.set(k, v);
  return data;
}
type Fixture = { lease: string; room: string; vacant: string; unit: string; property: string; payer: string };
const brand = (on: boolean) => h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('brand_v3',$2::boolean) WHERE id=$1", [ORG_ID, on]);
/** What this property's owner pays for electricity: the empty room's 5 kWh at NT$4, or nothing. */
const ownerExpenses = async (f: Fixture) => (await h.db.query("SELECT description, amount_minor::int amount FROM expenses WHERE property_id=$1 AND status<>'void' ORDER BY description", [f.property])).rows;
async function fixture(admin: Session, payer: "company" | "owner" | null = "owner"): Promise<Fixture> {
  const stamp = randomUUID().slice(0, 8);
  const period = currentUtilityPeriod();
  const created = await createProperty(admin, {
    name: `S2b 電費 ${stamp}`, city: "台北市", district: "信義區", street: `登記路${stamp}`, currency: "TWD",
    ownerMode: "new", ownerName: "測試屋主", ownerPhone: "0912000333", ownerEmail: `owner.s2b.${stamp}@example.com`,
    canViewTenantPhone: false, unitLabel: "5F", floor: "5", rentalMode: "by_room",
    rooms: [{ label: "A", roomType: "suite", baseRentMajor: 10000 }, { label: "B", roomType: "suite", baseRentMajor: 8000 }],
  });
  const [room, vacant] = created.roomIds;
  // MGT-198-AC1: under 3.0 the first registration asks who pays 台電. Answered here; these cases are about the tenant's side.
  if (payer) await h.db.query(`INSERT INTO app.property_taipower_payers(org_id,property_id,payer,set_by)
    SELECT u.org_id,u.property_id,$3,$2 FROM rooms r JOIN units u ON u.id=r.unit_id WHERE r.id=$1`, [room, USERS.admin, payer]);
  const lease = await createLeaseFromForm(admin, form({
    tenantPhone: "0912345678", tenantEmail: `t.s2b.${stamp}@example.com`, lineUserId: "", startDate: period.start,
    months: "12", rent: "10000", depositMonths: "2", depositReason: "", dueDay: "5", splitMethod: "even", billTotal: "",
    usage: "", rate: "", overrideReason: "", roomId: room, tenantName: "登記租客",
  }));
  await h.db.query("UPDATE leases SET status='active', esign_status='fully_signed', signed_at=coalesce(signed_at,now()) WHERE id=$1", [lease.leaseId]);
  await h.db.query("UPDATE rooms SET electricity_method='by_reading', rate_per_kwh=4 WHERE id=ANY($1::uuid[])", [[room, vacant]]);
  const row = (await h.db.query(`SELECT r.unit_id::text unit, l.property_id::text property, lp.contact_id::text payer
      FROM rooms r JOIN leases l ON l.id=$2 JOIN lease_parties lp ON lp.lease_id=l.id AND lp.role='primary' WHERE r.id=$1`, [room, lease.leaseId])).rows[0];
  return { lease: lease.leaseId, room, vacant, unit: row.unit, property: row.property, payer: row.payer };
}
function input(f: Fixture, kwh: number, vacantKwh = 5) {
  const period = currentUtilityPeriod();
  return {
    unitId: f.unit, periodStart: period.start, periodEnd: period.end, rateMajor: 4, totalKwh: null as number | null,
    billTotalMajor: null as number | null, overrideReason: "",
    readings: [{ spaceId: f.room, kwh }, { spaceId: f.vacant, kwh: vacantKwh }],
  };
}
// The legacy path appends 電費 to a bill covering the period (as the utility-posting tests do).
async function coveringInvoice(f: Fixture) {
  const period = currentUtilityPeriod();
  const id = (await h.db.query(`INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,issue_date,due_date,period_start,period_end,status,source,created_by)
    VALUES($1,$2,$3,$4,$5,'TWD',$6::date,$7::date,$6::date,$7::date,'open','recurring',$8) RETURNING id::text`,
    [ORG_ID, f.property, f.lease, f.payer, `INV-S2B-${randomUUID().slice(0, 8)}`, period.start, period.end, USERS.admin])).rows[0].id as string;
  await h.db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','rent',1,1000000,1000000)", [ORG_ID, id]);
  return id;
}
type Registration = { id: string; run_id: string; allocation_line_id: string; amount_minor: string; period_start: string; period_end: string; calculation: Record<string, unknown> };
async function registrations(f: Fixture): Promise<Registration[]> {
  return (await h.db.query(`SELECT id::text, run_id::text, allocation_line_id::text, amount_minor::text, period_start::text, period_end::text, calculation
    FROM app.j32_electricity_registrations WHERE lease_id=$1 ORDER BY registered_at, id`, [f.lease])).rows;
}
async function withdrawals(f: Fixture) {
  return (await h.db.query(`SELECT registration_id::text, reason, (registration->>'amount_minor')::text amount, withdrawn_by::text
    FROM app.j32_electricity_withdrawals WHERE lease_id=$1 ORDER BY withdrawn_at, id`, [f.lease])).rows as { registration_id: string; reason: string; amount: string; withdrawn_by: string }[];
}
async function utilityBillLines(f: Fixture) {
  return Number((await h.db.query(`SELECT count(*)::int n FROM invoice_lines il JOIN invoices i ON i.id=il.invoice_id
    WHERE i.lease_id=$1 AND il.allocation_line_id IS NOT NULL`, [f.lease])).rows[0].n);
}
async function postedPointers(runId: string) {
  return Number((await h.db.query("SELECT count(*)::int n FROM utility_allocation_lines WHERE run_id=$1 AND posted_invoice_line_id IS NOT NULL", [runId])).rows[0].n);
}
async function runStatus(runId: string) {
  return (await h.db.query("SELECT status::text s FROM utility_allocation_runs WHERE id=$1", [runId])).rows[0].s as string;
}
function nextMonth() {
  const [y, m] = currentUtilityPeriod().start.split("-").map(Number);
  return monthBounds(m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`).start;
}
async function previewRow(f: Fixture, month: string) {
  const c = await h.begin("admin");
  try {
    const p = await h.call(c, "j32_full_bill_preview", [month]) as unknown as { status: string; rows?: { leaseId: string; state: string; digest: string | null; parts: { kind: string; state: string; amountMinor: string | null; sourceId: string | null }[] }[] };
    assert.equal(p.status, "ready");
    const r = p.rows?.find(r => r.leaseId === f.lease);
    assert.ok(r, f.lease);
    return r;
  } finally { await h.close(c); }
}
async function sync(who: Who, runId: string, mode: string, commit = false) {
  const c = await h.begin(who);
  try {
    const result = await h.call(c, "j32_electricity_sync", [runId, mode], who);
    if (commit) await c.query("COMMIT");
    return result;
  }
  finally { await h.close(c); }
}

test.before(async () => { h = await scheduleHarness(); });
test.after(async () => { await h?.cleanup(); });

test("J3.2 S2b: service-only gateway, private helpers, withdrawals RLS without grants", async () => {
  for (const fn of [GATEWAY, ...PRIVATE]) {
    for (const role of ["anon", "authenticated", "service_role"])
      assert.equal((await h.db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, fn])).rows[0].ok, role === "service_role" && fn === GATEWAY, `${role} ${fn}`);
    const p = (await h.db.query("SELECT prosecdef,proconfig FROM pg_proc WHERE oid=$1::regprocedure", [fn])).rows[0];
    assert.deepEqual(p.proconfig, ["search_path=pg_catalog, pg_temp"], fn);
  }
  assert.equal((await h.db.query("SELECT relrowsecurity FROM pg_class WHERE oid=$1::regclass", [WITHDRAWALS])).rows[0].relrowsecurity, true);
  for (const role of ["anon", "authenticated", "service_role"])
    for (const priv of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"])
      assert.equal((await h.db.query("SELECT has_table_privilege($1,$2,$3) ok", [role, WITHDRAWALS, priv])).rows[0].ok, false, `${role} ${priv}`);
});

// Spec-Change: MGT-198-AC4. Companies outside 3.0 see no change; the 3.0 case, where nobody splits 台電 into the owner's
// expenses any more, follows below.
test("J3.2 S2b: outside 3.0, full_bill_v1 OFF posts 電費 exactly as today and registers nothing", async () => {
  await flags(false);
  await brand(false);
  try {
    const admin = staff("admin", "admin");
    const f = await fixture(admin, null);
    const bill = await coveringInvoice(f);
    const run = await prepareUtilityRun(admin, input(f, 10, 5));
    const done = await confirmUtilityRun(admin, run.runId);
    assert.ok(done.changed > 0);
    assert.equal(await runStatus(run.runId), "posted");
    assert.equal(await postedPointers(run.runId), 1);
    assert.equal(Number((await h.db.query("SELECT count(*)::int n FROM invoice_lines WHERE invoice_id=$1 AND allocation_line_id IS NOT NULL AND amount_minor=4000", [bill])).rows[0].n), 1);
    assert.deepEqual(await registrations(f), []);
    const share = [{ description: "電費（空房／未簽約）", amount: 2000 }];
    assert.deepEqual(await ownerExpenses(f), share);
    // Correction and void of an OFF run keep today's behaviour and write no withdrawal.
    await prepareUtilityRun(admin, input(f, 12, 5));
    await confirmUtilityRun(admin, run.runId);
    assert.deepEqual(await ownerExpenses(f), share);
    await voidUtilityRun(admin, run.runId, "S2b OFF");
    assert.deepEqual(await ownerExpenses(f), []);
    assert.equal(await runStatus(run.runId), "void");
    assert.deepEqual(await registrations(f), []);
    assert.deepEqual(await withdrawals(f), []);
  } finally { await brand(true); }
});

for (const [payer, expected] of [["owner", []], ["company", [{ description: "台電帳單", amount: 60000 }]]] as const)
  test(`J3.2 S2b: in 3.0, full_bill_v1 OFF bills the tenant the same; 台電 paid by the ${payer} (MGT-198-AC4)`, async () => {
    await flags(false);
    const admin = staff("admin", "admin");
    const f = await fixture(admin, payer);
    const bill = await coveringInvoice(f);
    const run = await prepareUtilityRun(admin, { ...input(f, 10, 5), billTotalMajor: 600, overrideReason: "S2b synthetic bill" });
    await confirmUtilityRun(admin, run.runId);
    assert.equal(await runStatus(run.runId), "posted");
    assert.equal(Number((await h.db.query("SELECT count(*)::int n FROM invoice_lines WHERE invoice_id=$1 AND allocation_line_id IS NOT NULL AND amount_minor=4000", [bill])).rows[0].n), 1);
    assert.deepEqual(await registrations(f), []);
    assert.deepEqual(await ownerExpenses(f), expected);
    await voidUtilityRun(admin, run.runId, "S2b 3.0 OFF");
    assert.deepEqual(await ownerExpenses(f), []);
  });

test("J3.2 S2b: ON, confirm registers the tenant line for the complete bill; correction and void withdraw it", async () => {
  await flags(true);
  try {
    const admin = staff("admin", "admin");
    const f = await fixture(admin);
    const period = currentUtilityPeriod();
    const run = await prepareUtilityRun(admin, input(f, 10, 5));
    const done = await confirmUtilityRun(admin, run.runId);
    assert.equal(done.changed, 1, "one registration; the owner pays 台電, so the vacant room's share is no expense (MGT-198-AC4)");
    assert.deepEqual(await ownerExpenses(f), []);
    assert.equal(await runStatus(run.runId), "posted");
    assert.equal(await postedPointers(run.runId), 0, "nothing invoiced at confirm");
    assert.equal(await utilityBillLines(f), 0);
    const [g] = await registrations(f);
    assert.equal((await registrations(f)).length, 1, "the vacant room is landlord-borne: not registered");
    assert.equal(g.run_id, run.runId);
    assert.equal(g.amount_minor, "4000");
    assert.deepEqual([g.period_start, g.period_end], [period.start, period.end]);
    assert.deepEqual(g.calculation, { kwh: "10", method: "by_reading", shared: false, unitPriceMinor: "400" });
    const line = (await h.db.query("SELECT amount_minor::text a, lease_id::text l FROM utility_allocation_lines WHERE id=$1", [g.allocation_line_id])).rows[0];
    assert.deepEqual(line, { a: "4000", l: f.lease });

    // The registration is immutable; it leaves only through an audited withdrawal.
    await assert.rejects(h.db.query("UPDATE app.j32_electricity_registrations SET amount_minor=1 WHERE id=$1", [g.id]), code("42501"));
    await assert.rejects(h.db.query("DELETE FROM app.j32_electricity_registrations WHERE id=$1", [g.id]), code("42501"));

    // A second confirm of the same lines keeps the registration.
    assert.equal((await sync("admin", run.runId, "confirm") as unknown as { status: string; kept: number }).kept, 1);
    assert.equal((await registrations(f))[0].id, g.id);

    // The S1 planner shows it ready on next month's bill.
    const month = nextMonth();
    const row = await previewRow(f, month);
    const part = row.parts.find(p => p.kind === "electricity");
    assert.deepEqual([part?.state, part?.amountMinor], ["ready", "4000"], JSON.stringify(row));

    // Spec-Change: MGT-220-AC1 — in 3.0 a registered month is corrected only by a 試算 that names the registration. No amount changes.
    // Correction (prepare again): the unbilled registration is withdrawn; confirm registers the corrected amount.
    await prepareUtilityRun(admin, { ...input(f, 12, 5), sourceRunId: run.runId });
    assert.deepEqual(await registrations(f), []);
    assert.deepEqual(await withdrawals(f), [{ registration_id: g.id, reason: "released", amount: "4000", withdrawn_by: USERS.admin }]);
    await confirmUtilityRun(admin, run.runId);
    const [g2] = await registrations(f);
    assert.equal(g2.amount_minor, "4800");
    assert.notEqual(g2.id, g.id);
    assert.equal(await postedPointers(run.runId), 0);
    const w = (await h.db.query(`SELECT id FROM ${WITHDRAWALS} WHERE registration_id=$1`, [g.id])).rows[0].id;
    await assert.rejects(h.db.query(`UPDATE ${WITHDRAWALS} SET reason='corrected' WHERE id=$1`, [w]), code("42501"));
    await assert.rejects(h.db.query(`DELETE FROM ${WITHDRAWALS} WHERE id=$1`, [w]), code("42501"));

    // Void: the unbilled registration is withdrawn as run_void.
    await voidUtilityRun(admin, run.runId, "S2b void");
    assert.equal(await runStatus(run.runId), "void");
    assert.deepEqual(await registrations(f), []);
    assert.deepEqual((await withdrawals(f)).map(w => [w.registration_id, w.reason]), [[g.id, "released"], [g2.id, "run_void"]]);
  } finally { await flags(false); }
});

test("J3.2 S2b: ON, billed 電費 cannot change or be voided; an unchanged correction confirms", async () => {
  await flags(true);
  try {
    const admin = staff("admin", "admin");
    const f = await fixture(admin);
    const run = await prepareUtilityRun(admin, input(f, 10));
    await confirmUtilityRun(admin, run.runId);
    const [g] = await registrations(f);
    const month = nextMonth();
    const row = await previewRow(f, month);
    assert.equal(row.state, "ready", JSON.stringify(row));
    const c = await h.begin("admin");
    let issued: { status: string; invoiceId?: string };
    try {
      issued = await h.call(c, "j32_full_bill_issue", [randomUUID(), f.lease, month, row.digest]) as unknown as { status: string; invoiceId?: string };
      await c.query("COMMIT");
    } finally { await h.close(c); }
    assert.equal(issued.status, "created", JSON.stringify(issued));
    assert.equal(Number((await h.db.query("SELECT count(*)::int n FROM invoice_lines WHERE invoice_id=$1 AND allocation_line_id=$2 AND amount_minor=4000", [issued.invoiceId, g.allocation_line_id])).rows[0].n), 1);
    assert.equal(await postedPointers(run.runId), 1);
    const before = (await h.db.query("SELECT (SELECT count(*) FROM invoice_lines)::int lines, (SELECT count(*) FROM ledger_transactions)::int tx")).rows[0];

    const counts = async () => (await h.db.query("SELECT (SELECT count(*) FROM invoice_lines)::int lines, (SELECT count(*) FROM ledger_transactions)::int tx")).rows[0];

    // Spec-Change: under 3.0 the same refusal says that the 電費 is already billed, not that the run is void (utility-last-reading.ts).
    await assert.rejects(voidUtilityRun(admin, run.runId, "S2b billed"), flow("errors.utilityBilled"));
    assert.equal(await runStatus(run.runId), "posted");
    // A correction that changes billed money is refused at prepare (Q13): the run stays posted, never pending_repost.
    await assert.rejects(prepareUtilityRun(admin, { ...input(f, 12), sourceRunId: run.runId }), flow("errors.utilityBilled"));
    assert.equal(await runStatus(run.runId), "posted");
    assert.equal((await h.db.query("SELECT amount_minor::text a FROM utility_allocation_lines WHERE id=$1", [g.allocation_line_id])).rows[0].a, "4000");
    // The same readings again: prepare and confirm keep the billed registration and change nothing.
    await prepareUtilityRun(admin, { ...input(f, 10), sourceRunId: run.runId });
    await confirmUtilityRun(admin, run.runId);
    assert.equal(await runStatus(run.runId), "posted");
    assert.deepEqual((await registrations(f)).map(r => r.id), [g.id]);
    assert.deepEqual(await withdrawals(f), []);
    assert.deepEqual(await counts(), before);
    await assert.rejects(h.db.query("DELETE FROM app.j32_electricity_registrations WHERE id=$1", [g.id]), code("42501"));

    // A billed line that no longer belongs to the registered tenant, or is no longer the tenant's 電費, is refused even
    // at the same amount (owner-side fixture on the line, restored).
    const other = (await h.db.query("SELECT id FROM leases WHERE org_id=$1 AND id<>$2 AND status='active' LIMIT 1", [ORG_ID, f.lease])).rows[0].id as string;
    for (const [set, args] of [["lease_id=$2", [other]], ["lease_id=NULL, bearer='owner'", []]] as const) {
      await h.db.query(`UPDATE utility_allocation_lines SET ${set} WHERE id=$1`, [g.allocation_line_id, ...args]);
      try {
        await assert.rejects(confirmUtilityRun(admin, run.runId), flow("errors.utilityBilled"), set);
        await flags(false);
        await assert.rejects(confirmUtilityRun(admin, run.runId), flow("errors.utilityBilled"), `OFF ${set}`);
      } finally {
        await flags(true);
        await h.db.query("UPDATE utility_allocation_lines SET lease_id=$2, bearer='tenant' WHERE id=$1", [g.allocation_line_id, f.lease]);
      }
    }
    assert.deepEqual(await counts(), before);

    // Kill switch: full_bill_v1 OFF again. The billed registered 電費 still cannot change or be voided (no silent
    // reverse and repost); unchanged readings confirm as before and leave the billed line alone.
    await flags(false);
    await assert.rejects(prepareUtilityRun(admin, { ...input(f, 12), sourceRunId: run.runId }), flow("errors.utilityBilled"));
    await assert.rejects(voidUtilityRun(admin, run.runId, "S2b billed OFF"), flow("errors.utilityBilled"));
    await prepareUtilityRun(admin, { ...input(f, 10), sourceRunId: run.runId });
    await confirmUtilityRun(admin, run.runId);
    assert.equal(await runStatus(run.runId), "posted");
    assert.deepEqual((await registrations(f)).map(r => r.id), [g.id]);
    assert.deepEqual(await counts(), before);
  } finally { await flags(false); }
});

test("J3.2 S2b: kill switch refuses unbilled registration; reconciliation permits legacy posting and void", async () => {
  await flags(true);
  try {
    const admin = staff("admin", "admin");
    const f = await fixture(admin);
    const run = await prepareUtilityRun(admin, input(f, 10));
    await confirmUtilityRun(admin, run.runId);
    const [g] = await registrations(f);
    assert.ok(g);
    await assert.rejects(flags(false), code("J3214"));
    assert.deepEqual((await registrations(f)).map(r => r.id), [g.id]);
    // Commit the withdrawal: sync probes normally roll back on close.
    // Spec-Change: MGT-169-AC6 amended / MGT-170-AC6 (hub #335), OFF preflight.
    assert.equal((await sync("admin", run.runId, "release", true)).status, "release");
    assert.deepEqual(await registrations(f), []);
    assert.deepEqual((await withdrawals(f)).map(w => [w.registration_id, w.reason]), [[g.id, "released"]]);
    await flags(false);
    const bill = await coveringInvoice(f);
    await confirmUtilityRun(admin, run.runId);
    assert.deepEqual(await registrations(f), []);
    assert.deepEqual((await withdrawals(f)).map(w => [w.registration_id, w.reason]), [[g.id, "released"]]);
    assert.equal(Number((await h.db.query("SELECT count(*)::int n FROM invoice_lines WHERE invoice_id=$1 AND allocation_line_id=$2 AND amount_minor=4000", [bill, g.allocation_line_id])).rows[0].n), 1);
    assert.equal(await postedPointers(run.runId), 1);
    await voidUtilityRun(admin, run.runId, "S2b OFF void");
    assert.equal(await runStatus(run.runId), "void");
    // Turned ON again: the voided run's line is not registered and not billed by the complete bill.
    await flags(true);
    const row = await previewRow(f, nextMonth());
    assert.equal(row.parts.find(p => p.kind === "electricity" && p.state === "ready"), undefined, JSON.stringify(row));
    await assert.rejects(sync("admin", run.runId, "confirm"), code("P0001"));
    await assert.rejects(sync("admin", run.runId, "release"), code("P0001"));
  } finally { await flags(false); }
});

test("J3.2 S2b: gateway authority, mode and run checks", async () => {
  await flags(true);
  try {
    const admin = staff("admin", "admin");
    const f = await fixture(admin);
    const run = await prepareUtilityRun(admin, input(f, 10));
    for (const who of ["accountant", "maintenance", "tenant", "owner"] as Who[])
      await assert.rejects(sync(who, run.runId, "confirm"), code("42501"), who);
    await assert.rejects(confirmUtilityRun(staff("accountant", "accountant"), run.runId), flow("errors.forbidden"));
    await assert.rejects(sync("admin", run.runId, "post"), code("22023"));
    await assert.rejects(sync("admin", randomUUID(), "confirm"), code("P0002"));
    assert.equal((await sync("manager", run.runId, "release") as unknown as { status: string }).status, "release");
    // A paused member (B-056 trial ended, the admin kept) is refused. Owner-side fixture, restored exactly afterwards.
    const before = {
      setting: (await h.db.query("SELECT value FROM platform_settings WHERE key='pricing_trial'")).rows[0]?.value ?? null,
      flag: (await h.db.query("SELECT feature_flags->'pricing_trial' v FROM organizations WHERE id=$1", [ORG_ID])).rows[0].v,
    };
    assert.equal((await h.db.query("SELECT count(*)::int n FROM app.b056_org_trials WHERE org_id=$1", [ORG_ID])).rows[0].n, 0, "fixture: no trial row");
    try {
      await h.db.query("INSERT INTO platform_settings(key,value) VALUES('pricing_trial',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [ORG_ID]);
      await h.db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"pricing_trial":true}'::jsonb WHERE id=$1`, [ORG_ID]);
      const kept = (await h.db.query("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, USERS.admin])).rows[0].id;
      await h.db.query(`INSERT INTO app.b056_org_trials(org_id,trial_plan,trial_source,trial_started_at,trial_ends_at,kept_member_id)
        VALUES($1,'standard','settings',now()-interval '15 days',clock_timestamp()-interval '1 hour',$2)`, [ORG_ID, kept]);
      assert.equal((await h.db.query("SELECT app.b056_member_paused($1,$2) p", [ORG_ID, USERS.manager])).rows[0].p, true, "fixture: the manager is paused");
      await assert.rejects(sync("manager", run.runId, "release"), code("42501"));
    } finally {
      await h.db.query("DELETE FROM app.b056_org_trials WHERE org_id=$1", [ORG_ID]);
      if (before.setting === null) await h.db.query("DELETE FROM platform_settings WHERE key='pricing_trial'");
      else await h.db.query("UPDATE platform_settings SET value=$1 WHERE key='pricing_trial'", [before.setting]);
      if (before.flag === null) await h.db.query("UPDATE organizations SET feature_flags=feature_flags-'pricing_trial' WHERE id=$1", [ORG_ID]);
      else await h.db.query("UPDATE organizations SET feature_flags=jsonb_set(feature_flags,'{pricing_trial}',$2::jsonb) WHERE id=$1", [ORG_ID, JSON.stringify(before.flag)]);
    }
    assert.deepEqual(await registrations(f), []);
    assert.equal(await runStatus(run.runId), "draft");
    // The preceding kill-switch test must also have committed its reconciliation.
    assert.equal((await h.db.query(`SELECT count(*)::int n FROM app.j32_electricity_registrations g WHERE g.org_id=$1
      AND NOT EXISTS (SELECT 1 FROM invoice_lines il WHERE il.org_id=g.org_id AND il.allocation_line_id=g.allocation_line_id)
      AND NOT EXISTS (SELECT 1 FROM app.j32_electricity_withdrawals w WHERE w.org_id=g.org_id AND w.registration_id=g.id)`, [ORG_ID])).rows[0].n, 0);
  } finally { await flags(false); }
});
