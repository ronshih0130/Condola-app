import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { ORG2_ID } from "./ids";
import { scheduleHarness, ORG_ID, USERS } from "./r34-handover-schedule-fixtures";

// MGT-170-AC8 changes the electricity part of the batch planner and nothing else. Its text before the change is the reference: the undo
// script puts it back inside a transaction that is rolled back.
const MONTH = "2032-02-01", TODAY = "2032-02-03";
// Later migrations changed some of the same functions (MGT-157-AC9, MGT-208, Spec-Change: and MGT-236 with its later correction), so they are undone first.
// Spec-Change: B-014 moved a condition out of a function MGT-236 also changed, so it goes before all of them.
// Spec-Change: MGT-169 item 9 changed both planners, and MGT-241 two other functions last, so they go before all of them.
const before = ["20261231235980_one_report_reader.sql", "20261231235960_ownership_company_day.sql", "20261231235920_rate_per_room.sql", "20261231235910_report_fee_parts.sql", "20261231235905_next_lease_and_short_months.sql", "20261231235890_deposit_share_after_correction.sql", "20261231235870_void_deposit_topup.sql", "20261231235860_deposit_in_owner_report.sql", "20261231235855_even_split_by_days.sql", "20261231235850_deposit_settles_bills.sql", "20261231235845_settlement_electricity_by_hand.sql"].map(name => readFileSync(`scripts/rollback/${name}`, "utf8")).join("\n").replace(/^(BEGIN|COMMIT);$/gm, "");
let h: Awaited<ReturnType<typeof scheduleHarness>>;
test.before(async () => {
  h = await scheduleHarness();
  // Before the first row of any test: statistics the database takes by itself in between change its plans, and with them the rows it reads for one lease.
  for (const { t: table } of (await h.db.query<{ t: string }>("SELECT c.oid::regclass::text t FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND n.nspname IN ('app','public')")).rows) {
    await h.db.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
  }
  await enableFullBillForTest(h.db, ORG_ID, [ORG2_ID]);
});
test.after(async () => { await h?.cleanup(); });

type Kind = "none" | "split" | "whole" | "stays";
/** One unit: `stays` has one lease, the others a former tenant who left on 1/20 and a next one from 1/28. January's electricity is on both, on the former, or absent. */
type Place = { org: string; kind: Kind; rent: number; deposit: number; amount: number; share: number; billed: boolean };
type Made = Place & { unit: string; former: string; next: string | null; line: string | null; part: string | null };

async function seed(places: Place[]): Promise<Made[]> {
  // One statement after another: the tables fill in what the caller left out from the rows they belong to.
  await h.db.query("DROP TABLE IF EXISTS seed_places,seed_props");
  await h.db.query(`CREATE TEMP TABLE seed_places AS SELECT x.*, gen_random_uuid() AS unit, gen_random_uuid() AS former, CASE WHEN kind<>'stays' THEN gen_random_uuid() END AS next,
        gen_random_uuid() AS meter, gen_random_uuid() AS bill, gen_random_uuid() AS run,
        CASE WHEN kind<>'none' THEN gen_random_uuid() END AS line, CASE WHEN kind='split' THEN gen_random_uuid() END AS part
      FROM ROWS FROM (jsonb_to_recordset($1::jsonb) AS (org uuid,kind text,rent bigint,deposit bigint,amount bigint,share bigint,billed boolean)) WITH ORDINALITY x(org,kind,rent,deposit,amount,share,billed,n)`.replace("$1", () => `'${JSON.stringify(places)}'`));
  await h.db.query(`CREATE TEMP TABLE seed_props AS SELECT org,gen_random_uuid() AS id,gen_random_uuid() AS payer FROM (SELECT DISTINCT org FROM seed_places) o`);
  for (const sql of [
    `INSERT INTO properties(id,org_id,name,country_code,currency,timezone) SELECT id,org,'Synthetic','TW','TWD','Asia/Taipei' FROM seed_props`,
    `INSERT INTO contacts(id,org_id,display_name,is_tenant) SELECT payer,org,'Synthetic payer',true FROM seed_props`,
    `INSERT INTO units(id,org_id,property_id,label,rental_mode,electricity_method) SELECT unit,org,props.id,'U'||n,'whole_unit','by_reading' FROM seed_places p JOIN seed_props props USING(org)`,
    `INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor,deposit_amount_minor)
      SELECT former,org,props.id,unit,unit,CASE WHEN kind='stays' THEN 'active' ELSE 'ended' END::lease_status,'imported'::esign_status,'2031-01-01'::date,CASE WHEN kind<>'stays' THEN date '2032-01-20' END,CASE WHEN kind<>'stays' THEN date '2032-01-20' END,'TWD',rent,deposit FROM seed_places p JOIN seed_props props USING(org)
      UNION ALL SELECT next,org,props.id,unit,unit,'active'::lease_status,'imported'::esign_status,'2032-01-28'::date,NULL,NULL,'TWD',rent+100,deposit FROM seed_places p JOIN seed_props props USING(org) WHERE next IS NOT NULL`,
    `INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT org,x.id,props.payer,'primary' FROM seed_places p JOIN seed_props props USING(org) CROSS JOIN LATERAL (VALUES (p.former),(p.next)) x(id) WHERE x.id IS NOT NULL`,
    `INSERT INTO meters(id,org_id,property_id,unit_id,utility,payer,split_method,rate_source,rate_minor_per_unit) SELECT meter,org,props.id,unit,'electricity','tenant','none','fixed_rate',(amount+share)/100.0 FROM seed_places p JOIN seed_props props USING(org) WHERE line IS NOT NULL`,
    `INSERT INTO utility_bills(id,org_id,meter_id,period_start,period_end,currency,total_usage,total_amount_minor) SELECT bill,org,meter,'2032-01-01','2032-01-31','TWD',100,amount+CASE WHEN part IS NULL THEN 0 ELSE share END FROM seed_places p WHERE line IS NOT NULL`,
    `INSERT INTO utility_allocation_runs(id,org_id,meter_id,unit_id,utility_bill_id,period_start,period_end,split_method,rate_source,currency,total_usage,rate_minor_per_unit,total_amount_minor,status,approved_by,approved_at)
      SELECT run,org,meter,unit,bill,'2032-01-01','2032-01-31','none','fixed_rate','TWD',100,(amount+CASE WHEN part IS NULL THEN 0 ELSE share END)/100.0,amount+CASE WHEN part IS NULL THEN 0 ELSE share END,'approved','${USERS.admin}',now() FROM seed_places p WHERE line IS NOT NULL`,
    `INSERT INTO utility_allocation_lines(id,org_id,run_id,lease_id,share_ratio,allocated_usage,amount_minor,bearer)
      SELECT line,org,run,former,CASE WHEN part IS NULL THEN 1 ELSE 0.5 END,CASE WHEN part IS NULL THEN 100 ELSE 50 END,amount,'tenant'::utility_payer FROM seed_places p WHERE line IS NOT NULL UNION ALL SELECT part,org,run,next,0.5,50,share,'tenant'::utility_payer FROM seed_places p WHERE part IS NOT NULL`,
    `INSERT INTO app.j32_electricity_registrations(org_id,lease_id,run_id,allocation_line_id,period_start,period_end,amount_minor,currency,calculation,registered_by)
      SELECT org,former,run,line,'2032-01-01'::date,'2032-01-31'::date,amount,'TWD','{"kwh":"100","method":"by_reading"}'::jsonb,'${USERS.admin}'::uuid FROM seed_places p WHERE line IS NOT NULL
      UNION ALL SELECT org,next,run,part,'2032-01-01'::date,'2032-01-31'::date,share,'TWD','{"kwh":"50","method":"by_reading"}'::jsonb,'${USERS.admin}'::uuid FROM seed_places p WHERE part IS NOT NULL`,
    `INSERT INTO invoices(id,org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,status,source) SELECT part,org,props.id,next,props.payer,part::text,'TWD','2032-02-05','open','utility' FROM seed_places p JOIN seed_props props USING(org)  WHERE billed AND part IS NOT NULL`,
    `INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor,allocation_line_id) SELECT org,part,1,'utility','Synthetic',share,share,part FROM seed_places p WHERE billed AND part IS NOT NULL`,
  ]) await h.db.query(sql);
  const { rows } = await h.db.query<Made>(`SELECT org::text,kind,rent::int,deposit::int,amount::int,share::int,billed,unit::text,former::text,next::text,line::text,part::text FROM seed_places ORDER BY n`);
  return rows;
}
/** Sent settlements that took the former tenants' shares. */
async function settle(made: Made[]) {
  const call = async (name: string, values: unknown[]) => {
    const client = await h.begin("admin");
    try { const result = await h.call(client, name, values, "admin"); await client.query("COMMIT"); return result; } finally { await h.close(client); }
  };
  for (const m of made) {
    const g = (await h.db.query<{ id: string }>("SELECT id::text FROM app.j32_electricity_registrations WHERE allocation_line_id=$1", [m.line])).rows[0].id;
    const opened = await call("b011_open", [randomUUID(), m.former, null]);
    const added = await call("b011_edit_draft", [randomUUID(), m.former, opened.settlementId, opened.revision, "add_electricity", g, null, null, null, null, null]);
    const sent = await call("b011_send", [randomUUID(), m.former, opened.settlementId, added.revision, "0", String(m.amount), 1, "0"]);
    assert.equal(sent.status, "saved");
  }
}
type Plan = { state: string; reason: string | null; digest: string | null; parts: { kind: string }[] } & Record<string, unknown>;
const plansOf = async (org: string, ids: string[]) => new Map((await h.db.query<{ id: string; plan: Plan }>("SELECT lease_id::text AS id,plan FROM app.j32_full_bill_plans($1,$2::uuid[],$3,$4)", [org, ids, MONTH, TODAY])).rows.map(r => [r.id, r.plan]));
async function asBefore<T>(run: () => Promise<T>) {
  await h.db.query("BEGIN");
  try { await h.db.query(before); return await run(); } finally { await h.db.query("ROLLBACK"); }
}
// A fixed row of numbers that look random, so a failure can be repeated.
function numbers(start: number) { let n = start; return (below: number) => (n = (n * 48271) % 2147483647) % below; }

test("MGT-170-AC8 companies without a deduction: rent, deposit, dates and totals are the same as before, row by row", async t => {
  const next = numbers(170), kinds: Kind[] = ["none", "split", "whole", "stays"];
  const made = await seed(Array.from({ length: 240 }, () => ({ org: next(2) ? ORG_ID : ORG2_ID, kind: kinds[next(4)], rent: 500000 + next(4000000), deposit: next(3) ? next(1000000) : 0,
    amount: 100 + next(200000), share: 100 + next(90000), billed: next(2) === 0 })));
  let changed = 0, rows = 0;
  for (const org of [ORG_ID, ORG2_ID]) {
    const here = made.filter(m => m.org === org), ids = here.flatMap(m => m.next ? [m.former, m.next] : [m.former]);
    const now = await plansOf(org, ids), old = await asBefore(() => plansOf(org, ids));
    // The single planner, which issuing asks, gives the same answer to the byte, before and after.
    const single = async () => new Map((await h.db.query<{ id: string; plan: Plan }>("SELECT x::text AS id,app.j32_full_bill_plan($1,x,$3,$4) AS plan FROM unnest($2::uuid[]) x", [org, ids, MONTH, TODAY])).rows.filter(r => r.plan).map(r => [r.id, r.plan]));
    assert.deepEqual(await single(), now); assert.deepEqual(await asBefore(single), old);
    // A lease with nothing to bill has no row: the same leases as before.
    assert.deepEqual([...now.keys()].sort(), [...old.keys()].sort());
    // Only what waits for 退租結算 after a move-out has another reason now. No amount, date or total of it changes, and it is held as before.
    const own = new Set(here.filter(m => m.kind === "split" || m.kind === "whole").map(m => m.former));
    for (const id of now.keys()) {
      rows++;
      const plan = now.get(id)!, was = old.get(id)!;
      if (!own.has(id)) { assert.deepEqual(plan, was); continue; }
      changed++; assert.deepEqual({ ...plan, reason: null }, { ...was, reason: null }); assert.notEqual(plan.state, "ready");
      assert.deepEqual([plan.reason, was.reason], ["electricity_after_lease_end", "electricity_changed"]);
    }
  }
  assert.ok(changed > 20 && rows - changed > 200, `${changed} of ${rows}`);
  t.diagnostic(`${rows} rows, ${changed} of them wait for 退租結算`);
});

test("MGT-170-AC8 work: fewer rows are read than before, for one lease and for a company of 600 leases in one call without statistics", async t => {
  const place = (n: number): Place => ({ org: ORG_ID, kind: n % 2 ? "split" : "whole", rent: 3000000, deposit: 0, amount: 100000, share: 20000, billed: n % 4 === 1 });
  const read = async (org: string, ids: string[], old: boolean) => {
    const run = async () => {
      await h.db.query("SET LOCAL statement_timeout='15s'"); await h.db.query("SET LOCAL jit=off");
      const count = async () => Number((await h.db.query<{ n: string }>("SELECT coalesce(sum(coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0)),0)::text n FROM pg_stat_xact_user_tables")).rows[0].n);
      const from = await count(), start = performance.now();
      await plansOf(org, ids);
      return { ms: performance.now() - start, rows: await count() - from };
    };
    if (old) return asBefore(run);
    await h.db.query("BEGIN"); try { return await run(); } finally { await h.db.query("ROLLBACK"); }
  };
  let made: Made[] = [];
  // Homes with a former and a next lease each: 200 and 600 leases.
  for (const size of [100, 300]) {
    const more = await seed(Array.from({ length: size - made.length }, (_, n) => place(n)));
    await settle(more.filter((m, n) => m.kind === "split" && n % 3 === 0)); made = [...made, ...more];
    const single = [made[1].former], all = made.flatMap(m => m.next ? [m.former, m.next] : [m.former]);
    const at = { size, one: await read(ORG_ID, single, false), oneBefore: await read(ORG_ID, single, true), all: await read(ORG_ID, all, false), allBefore: await read(ORG_ID, all, true) };
    t.diagnostic(JSON.stringify(at));
    assert.ok(at.one.rows < at.oneBefore.rows, "one lease"); assert.ok(at.all.rows < at.allBefore.rows, "the whole company"); assert.ok(at.all.ms < 5000, `${at.all.ms} ms`);
  }
});
