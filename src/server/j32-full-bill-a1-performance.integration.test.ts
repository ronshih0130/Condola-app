import assert from "node:assert/strict";
import test from "node:test";
import { asApiRole } from "./esign/line-source-guard.test";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { scheduleHarness, ORG_ID, USERS } from "./r34-handover-schedule-fixtures";

// MGT-169-AC6 A1. Keep imports and setup available at e86e9f88 for red-on-base.
const MONTH = "2032-02-01";
const PREVIEW = "SELECT app.j32_full_bill_preview($1,$1,'live',$2,$3) AS result";
let h: Awaited<ReturnType<typeof scheduleHarness>>;
let property: string;
let proofProperty: string;
let batchInstalled: boolean;

test.before(async () => {
  h = await scheduleHarness();
  const { rows } = await h.db.query<{ id: string }>(`INSERT INTO properties(org_id,name,country_code,currency,timezone)
    VALUES($1,'A1 benchmark','TW','TWD','Asia/Taipei'), ($1,'A1 call proof','TW','TWD','Asia/Taipei') RETURNING id`, [ORG_ID]);
  [property, proofProperty] = rows.map(r => r.id);
  batchInstalled = (await h.db.query<{ installed: boolean }>(`
    SELECT to_regprocedure('app.j32_full_bill_plans(uuid,uuid[],date,date)') IS NOT NULL AS installed`)).rows[0].installed;
  await enableFullBillForTest(h.db, ORG_ID);
  await h.db.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))
    WHERE key='billing_previews'`, [ORG_ID]);
  await h.db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"billing_previews\":true}' WHERE id=$1", [ORG_ID]);
});
test.after(async () => { await h?.cleanup(); });

async function seed(count: number, offset = 0, propertyId = property) {
  const result = await h.db.query<{ lease_id: string }>(`
    WITH units_added AS (
      INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method)
      SELECT $1,$2,'A1 ' || n,'whole_unit','by_reading'
      FROM generate_series($3::integer + 1,$3::integer + $4::integer) n RETURNING org_id,id
    ), leases_added AS (
      INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor)
      SELECT org_id,$2,id,id,'active','imported',DATE '2032-01-01','TWD',3000000 FROM units_added RETURNING org_id,id
    )
    INSERT INTO lease_parties(org_id,lease_id,contact_id,role)
    SELECT l.org_id,l.id,c.id,'primary'
    FROM leases_added l JOIN contacts c ON c.org_id=l.org_id AND c.user_id=$5 AND c.is_tenant
    RETURNING lease_id`, [ORG_ID, propertyId, offset, count, USERS.tenant]);
  assert.equal(result.rowCount, count);
  return result.rows[0].lease_id;
}

async function readSnapshot<T>(run: () => Promise<T>, track = false) {
  const { db } = h;
  await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await db.query(track ? "SET LOCAL track_functions = 'all'" : "SET LOCAL track_functions = 'none'");
    await db.query("SET LOCAL statement_timeout = '15s'");
    await db.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','service_role',true),
      set_config('app.active_org_id',$2,true),set_config('app.env','live',true)`, [USERS.accountant, ORG_ID]);
    await asApiRole(db, "service_role");
    return await run();
  } finally {
    await db.query("ROLLBACK");
  }
}

async function preview() {
  const { rows } = await h.db.query<{ result: {
    status: string; rows: { state: string; propertyId: string; parts: { kind: string; state: string }[] }[];
  } }>(
    PREVIEW, [ORG_ID, h.sessions.accountant, MONTH]);
  assert.equal(rows[0].result.status, "ready");
  return rows[0].result.rows;
}

async function calls(signature: string) {
  const { rows } = await h.db.query<{ calls: number }>(`SELECT coalesce(sum(calls),0)::integer AS calls
    FROM pg_stat_xact_user_functions WHERE funcid=$1::regprocedure`, [signature]);
  return rows[0].calls;
}

test("A1 preview evaluates zero scalar planners with transaction-local function tracking", async () => {
  const signature = "app.j32_full_bill_plan(uuid,uuid,date,date)";
  const lease = await seed(1, 0, proofProperty);
  await readSnapshot(async () => {
    const rows = await preview();
    assert.equal(rows.filter(r => r.propertyId === proofProperty && r.state === "ready").length, 1, "the gateway planned the fixture");
    await h.db.query("RESET ROLE");
    const gatewayCalls = await calls(signature);
    // Calibrate the same counter on both revisions without changing or wrapping the production function.
    await h.db.query("SELECT app.j32_full_bill_plan($1,$2,$3,$3)", [ORG_ID, lease, MONTH]);
    assert.equal(await calls(signature), gatewayCalls + 1, "positive control: one direct scalar call is tracked");
    assert.equal(gatewayCalls, 0, `A1 preview invoked scalar planner ${gatewayCalls} times`);
  }, true);
});

test("A1 100/200/400/800 candidate scaling and 400-candidate warm median", async t => {
  if (!batchInstalled) return t.skip("timing applies to the A1 migration; the scalar call-count proof runs on both revisions");
  const baseline = (await h.db.query<{ n: number }>(`SELECT count(*)::int n FROM leases l
    JOIN properties p ON p.org_id=l.org_id AND p.id=l.property_id
    WHERE l.org_id=$1 AND p.archived_at IS NULL AND l.status IN ('active','ended','terminated')
      AND l.start_date < ($2::date + interval '1 month')::date`, [ORG_ID, MONTH])).rows[0].n;
  let candidates = baseline;
  for (const count of [100, 200, 400, 800]) {
    await seed(count - candidates, candidates - baseline);
    candidates = count;
    for (const table of ["properties", "units", "leases", "lease_parties", "contacts"]) await h.db.query(`ANALYZE public.${table}`);
    await readSnapshot(async () => {
      const expectedRows = count - baseline;
      const times: number[] = [];
      let returned = 0;
      for (let i = 0; i < 6; i++) {
        const start = performance.now();
        const rows = await preview();
        times.push(performance.now() - start);
        returned = rows.length;
        assert.equal(rows.filter(r => r.propertyId === property && r.state === "ready").length, expectedRows);
      }
      const [firstMs, ...warm] = times;
      const warmMedianMs = warm.sort((a, b) => a - b)[2];
      if (count === 400) assert.ok(warmMedianMs < 2000, `400-candidate warm median: ${warmMedianMs} ms`);
      const { rows } = await h.db.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${PREVIEW}`, [ORG_ID, h.sessions.accountant, MONTH]);
      const plan = rows[0]["QUERY PLAN"][0].Plan;
      t.diagnostic(JSON.stringify({ candidates: count, returned, firstMs, warmMedianMs,
        sharedHitBlocks: plan["Shared Hit Blocks"], sharedReadBlocks: plan["Shared Read Blocks"] }));
    });
  }
});

test("A1 registration-heavy preview batches deductions and exposes nested buffer plans", async t => {
  if (!batchInstalled) return t.skip("nested batch plans require the A1 migration");
  const { db } = h;
  const { rows: meters } = await db.query<{ id: string }>(`
    INSERT INTO meters(org_id,property_id,unit_id,utility,payer,split_method,rate_source,rate_minor_per_unit)
    SELECT org_id,property_id,unit_id,'electricity','tenant','none','fixed_rate',8.61
    FROM leases WHERE org_id=$1 AND property_id=$2 ORDER BY id LIMIT 100 RETURNING id`, [ORG_ID, property]);
  assert.equal(meters.length, 100);
  const { rows: bills } = await db.query<{ id: string }>(`
    INSERT INTO utility_bills(org_id,meter_id,period_start,period_end,currency,total_usage,total_amount_minor)
    SELECT org_id,id,'2032-01-01','2032-01-31','TWD',100,861 FROM meters WHERE org_id=$1 AND id=ANY($2::uuid[]) RETURNING id`,
  [ORG_ID, meters.map(m => m.id)]);
  const { rows: runs } = await db.query<{ id: string }>(`
    INSERT INTO utility_allocation_runs(org_id,meter_id,unit_id,utility_bill_id,period_start,period_end,split_method,
      rate_source,currency,total_usage,rate_minor_per_unit,total_amount_minor,status,approved_by,approved_at)
    SELECT b.org_id,b.meter_id,m.unit_id,b.id,b.period_start,b.period_end,'none','fixed_rate','TWD',100,8.61,861,'approved',$3,now()
    FROM utility_bills b JOIN meters m ON m.org_id=b.org_id AND m.id=b.meter_id WHERE b.org_id=$1 AND b.id=ANY($2::uuid[]) RETURNING id`,
  [ORG_ID, bills.map(b => b.id), USERS.admin]);
  const { rows: lines } = await db.query<{ id: string }>(`
    INSERT INTO utility_allocation_lines(org_id,run_id,lease_id,share_ratio,allocated_usage,amount_minor,bearer)
    SELECT r.org_id,r.id,l.id,1,100,861,'tenant' FROM utility_allocation_runs r JOIN leases l ON l.org_id=r.org_id AND l.unit_id=r.unit_id
    WHERE r.org_id=$1 AND r.id=ANY($2::uuid[]) RETURNING id`, [ORG_ID, runs.map(r => r.id)]);
  const registrations = await db.query(`
    INSERT INTO app.j32_electricity_registrations(org_id,lease_id,run_id,allocation_line_id,period_start,period_end,
      amount_minor,currency,calculation,registered_by)
    SELECT a.org_id,a.lease_id,a.run_id,a.id,'2032-01-01','2032-01-31',861,'TWD','{"kwh":"100"}',$3
    FROM utility_allocation_lines a WHERE a.org_id=$1 AND a.id=ANY($2::uuid[])`, [ORG_ID, lines.map(l => l.id), USERS.admin]);
  assert.equal(registrations.rowCount, 100);
  for (const table of ["public.meters", "public.utility_allocation_runs", "public.utility_allocation_lines", "app.j32_electricity_registrations"])
    await db.query(`ANALYZE ${table}`);

  await readSnapshot(async () => {
    const rows = await preview();
    assert.equal(rows.filter(r => r.propertyId === property &&
      r.parts.some(p => p.kind === "electricity" && p.state === "ready")).length, 100);
    await db.query("RESET ROLE");
    assert.equal(await calls("app.j32_allocation_deducted(uuid,uuid)"), 0, "no per-allocation organization-wide scan");

    // Same diagnostics pattern as B104. Instrumentation runs after all wall-clock samples.
    await db.query("LOAD 'auto_explain'");
    await db.query(`SET LOCAL auto_explain.log_analyze=on;
      SET LOCAL auto_explain.log_buffers=on;
      SET LOCAL auto_explain.log_nested_statements=on;
      SET LOCAL auto_explain.log_level='notice';
      SET LOCAL auto_explain.log_format='text';
      SET LOCAL auto_explain.log_min_duration=0`);
    await asApiRole(db, "service_role");
    const plans: string[] = [];
    const notice = (event: { message?: string }) => {
      if (event.message?.includes("Query Text:")) plans.push(event.message);
    };
    db.on("notice", notice);
    try {
      await preview();
      assert.ok(plans.some(p => p.includes("sent_deductions AS MATERIALIZED") && p.includes("Buffers:")), "capture the batch's nested plan and buffers");
      t.diagnostic(`100 registrations: captured ${plans.length} statement plans, with buffers for the batch planner`);
    } finally { db.removeListener("notice", notice); }
  }, true);
});
