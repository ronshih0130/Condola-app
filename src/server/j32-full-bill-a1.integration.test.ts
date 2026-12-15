import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { asApiRole } from "./esign/line-source-guard.test";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { ORG2_ID } from "./ids";
import { scheduleHarness, ORG_ID, USERS, type Who } from "./r34-handover-schedule-fixtures";

// MGT-169-AC6/AC7 amended and MGT-170: the immutable S1 gateway and the live MGT-170
// scalar are the reference. Compare PostgreSQL's canonical JSON bytes in the same snapshot.
const MONTH = "2032-02-01";
const LAST = "2032-02-29";
const OLD = "a1_reference.j32_full_bill_preview";
const NEW = "app.j32_full_bill_preview";
const BATCH = "app.j32_full_bill_plans(uuid,uuid[],date,date)";
const args = "$1,$2,$3,$4,$5";
type PreviewRow = {
  leaseId: string; state: string; reason: string | null; digest: string | null; totalMinor: string | null;
  parts: { kind: string; state: string; amountMinor: string | null; reasonCode: string | null }[];
};
type Preview = { status: string; today?: string; rows?: PreviewRow[] };
type Fixture = { org: string; property: string; unit: string; lease: string; payer: string; room: string | null };
let h: Awaited<ReturnType<typeof scheduleHarness>>;

async function flag(key: string, on: boolean) {
  const orgs = [ORG_ID, ORG2_ID];
  await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',to_jsonb($3::text[])) WHERE key=$1",
    [key, on, orgs]);
  await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=ANY($1::uuid[])",
    [orgs, key, on]);
}

test.before(async () => {
  h = await scheduleHarness();
  const source = readFileSync(new URL("../../supabase/migrations/20261212090000_j32_full_bill_plan.sql", import.meta.url), "utf8");
  const gateway = source.match(/CREATE FUNCTION app\.j32_full_bill_preview[\s\S]*?END \$\$;/)?.[0];
  assert.ok(gateway, "extract the original gateway from the immutable migration");
  await h.db.query("CREATE SCHEMA a1_reference");
  await h.db.query(gateway.replace("CREATE FUNCTION " + NEW, "CREATE FUNCTION " + OLD));
  await h.db.query(`REVOKE EXECUTE ON FUNCTION ${OLD}(uuid,uuid,text,uuid,date) FROM PUBLIC, anon, authenticated;
    GRANT USAGE ON SCHEMA a1_reference TO service_role;
    GRANT EXECUTE ON FUNCTION ${OLD}(uuid,uuid,text,uuid,date) TO service_role`);
  await enableFullBillForTest(h.db, ORG_ID, [ORG2_ID]);
  await flag("billing_previews", true);
  await flag("monthly_rent_posting", true);
});
test.after(async () => { await h?.cleanup(); });

async function snapshot<T>(who: Who, org: string, work: () => Promise<T>, role: Parameters<typeof asApiRole>[1] = "service_role") {
  const { db } = h;
  await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await db.query("SET LOCAL statement_timeout='15s'");
    await db.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),
      set_config('app.env','live',true)`, [USERS[who], org]);
    await asApiRole(db, role);
    return await work();
  } finally { await db.query("ROLLBACK"); }
}

async function compare(month: string, who: Who = "admin", org = ORG_ID,
  { planIds, referenceTimeout }: { planIds?: string[]; referenceTimeout?: string } = {}) {
  return snapshot(who, org, async () => {
    const values = [org, org, "live", h.sessions[who], month];
    const readGateway = async (fn: string) => (await h.db.query<{ result: Preview; bytes: Buffer }>(`
      WITH preview AS MATERIALIZED (SELECT ${fn}(${args}) AS result)
      SELECT result, convert_to(result::text,'UTF8') AS bytes FROM preview`, values)).rows[0];
    const { result, bytes } = await readGateway(NEW);
    if (referenceTimeout) await h.db.query("SELECT set_config('statement_timeout',$1,true)", [referenceTimeout]);
    const expected = await readGateway(OLD);
    if (planIds) {
      if (referenceTimeout) await h.db.query("SET LOCAL statement_timeout='15s'");
      assert.equal(result.status, "ready");
      await h.db.query("RESET ROLE");
      const diff = await h.db.query<{ lease_id: string; reason: string | null; copies: number }>(`
        WITH ids AS MATERIALIZED (
          SELECT id FROM leases WHERE org_id=$1 UNION SELECT unnest($4::uuid[])
        ), batch AS MATERIALIZED (
          SELECT * FROM app.j32_full_bill_plans($1,ARRAY(SELECT id FROM ids),$2,$3)
        ), scalar AS MATERIALIZED (
          SELECT id, app.j32_full_bill_plan($1,id,$2,$3) plan FROM ids
        )
        SELECT coalesce(s.id,b.lease_id) AS lease_id, s.plan->>'reason' AS reason, count(*)::integer AS copies
        FROM scalar s FULL JOIN batch b ON b.lease_id=s.id
        GROUP BY 1,2
        HAVING count(*) <> 1 OR bool_or(convert_to(s.plan::text,'UTF8') IS DISTINCT FROM convert_to(b.plan::text,'UTF8')
          OR (b.lease_id IS NOT NULL AND (s.id IS NULL OR s.plan IS NULL)))`, [org, month, result.today, planIds]);
      assert.deepEqual(diff.rows, [], "every candidate must match the live scalar, including omitted rows");
    }
    assert.equal(bytes.equals(expected.bytes), true, "gateway envelopes, row ordering and digests must be byte-identical");
    return result;
  });
}

async function fixture(opts: {
  org?: string; start?: string; end?: string; moved?: string; status?: string; rent?: string;
  currency?: string; deposit?: string; target?: Fixture; byRoom?: boolean; sameRoom?: boolean;
} = {}): Promise<Fixture> {
  const org = opts.org ?? ORG_ID;
  const property = opts.target?.property ?? (await h.db.query(`INSERT INTO properties(org_id,name,country_code,currency,timezone)
    VALUES($1,'A1 synthetic','TW',$2,'Asia/Taipei') RETURNING id`, [org, opts.currency ?? "TWD"])).rows[0].id as string;
  const unit = opts.target?.unit ?? (await h.db.query(`INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method)
    VALUES($1,$2,'A',$3,'by_reading') RETURNING id`, [org, property, opts.byRoom ? "by_room" : "whole_unit"])).rows[0].id as string;
  const room = opts.sameRoom ? opts.target!.room : opts.byRoom ? (await h.db.query(`INSERT INTO rooms(org_id,unit_id,label,electricity_method)
    VALUES($1,$2,$3,'by_reading') RETURNING id`, [org, unit, randomUUID()])).rows[0].id as string : null;
  const lease = (await h.db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,
      start_date,end_date,moved_out_on,currency,rent_amount_minor,deposit_amount_minor)
    VALUES($1,$2,$3,CASE WHEN $4::uuid IS NULL THEN $3::uuid END,$4,$5,'imported',$6,$7,$8,$9,$10,$11) RETURNING id`,
  [org, property, unit, room, opts.status ?? "active", opts.start ?? "2032-01-01", opts.end ?? null, opts.moved ?? null,
    opts.currency ?? "TWD", opts.rent ?? "3000000", opts.deposit ?? "0"])).rows[0].id as string;
  const payer = (await h.db.query(`INSERT INTO contacts(org_id,display_name,is_tenant)
    VALUES($1,'A1 payer',true) RETURNING id`, [org])).rows[0].id as string;
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, lease, payer]);
  return { org, property, unit, lease, payer, room };
}

async function updateLease(f: Fixture, set: string) {
  await h.db.query(`UPDATE leases SET ${set} WHERE org_id=$1 AND id=$2`, [f.org, f.lease]);
}

async function notice(f: Fixture, planned: string) {
  await h.db.query("BEGIN");
  try {
    await h.db.query("INSERT INTO app.lease_move_out_notices(org_id,lease_id,current_revision) VALUES($1,$2,1)", [f.org, f.lease]);
    await h.db.query(`INSERT INTO app.lease_move_out_notice_versions(org_id,lease_id,revision,status,planned_move_out_on,source,notice_on,recorder_user_id)
      VALUES($1,$2,1,'active',$3,'staff',$3::date-10,$4)`, [f.org, f.lease, planned, USERS.admin]);
    await h.db.query("COMMIT");
  } catch (error) {
    await h.db.query("ROLLBACK");
    throw error;
  }
}

async function invoice(f: Fixture, options: {
  status?: string; source?: string; begin?: string | null; end?: string | null; currency?: string; kind?: string;
  allocation?: string; charge?: string; amount?: number;
} = {}) {
  const begin = options.begin === undefined ? MONTH : options.begin;
  const end = options.end === undefined ? LAST : options.end;
  const id = (await h.db.query(`INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,
      due_date,period_start,period_end,status,source,void_reason)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`, [f.org, f.property, f.lease, f.payer, randomUUID(),
    options.currency ?? "TWD", MONTH, begin, begin === null ? null : end, options.status ?? "open", options.source ?? "recurring",
    options.status === "void" ? "Synthetic void" : null])).rows[0].id as string;
  const line = (await h.db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,
      unit_amount_minor,amount_minor,service_period,allocation_line_id,lease_charge_id)
    VALUES($1,$2,1,$3,'Synthetic',$4::bigint,$4::bigint,CASE WHEN $5::date IS NOT NULL THEN daterange($5::date,$6::date,'[]') END,$7,$8)
    RETURNING id`, [f.org, id, options.kind ?? "rent", options.amount ?? 3000000, begin, end, options.allocation ?? null,
    options.charge ?? null])).rows[0].id as string;
  return { id, line };
}

async function charge(f: Fixture, frequency = "monthly", kind = "fixed") {
  const rule = (await h.db.query(`INSERT INTO fee_rules(org_id,name,purpose,kind,currency,fixed_amount_minor,percent_bp)
    VALUES($1,'Synthetic rule','add_on',$2,'TWD',$3,$4) RETURNING id`,
  [f.org, kind, kind === "fixed" ? 150000 : null, kind === "percent" ? 100 : null])).rows[0].id as string;
  return (await h.db.query(`INSERT INTO lease_charges(org_id,lease_id,charge_type,fee_rule_id,frequency,start_date)
    VALUES($1,$2,'add_on',$3,$4,'2032-01-01') RETURNING id`, [f.org, f.lease, rule, frequency])).rows[0].id as string;
}

async function receipt(f: Fixture, amount: number, correction?: "receipt" | "void", currency = "TWD") {
  const original = randomUUID();
  const current = correction ? randomUUID() : original;
  for (const [id, revision, event] of [[original, 1, "receipt"], ...(correction ? [[current, 2, correction]] : [])] as const) {
    await h.db.query(`INSERT INTO app.deposit_receipts(id,org_id,lease_id,receipt_id,revision_no,received_on,amount_minor,
        currency,minor_unit,created_by,actor_role,request_id,event_type,supersedes_id,void_reason)
      VALUES($1,$2,$3,$4,$5,'2032-01-01',$6,$7,2,$8,'admin',$9,$10,$11,$12)`, [
      id, f.org, f.lease, original, revision, revision === 1 && correction === "receipt" ? 100 : amount, currency, USERS.admin,
      randomUUID(), event, revision === 1 ? null : original, event === "void" ? "Synthetic correction" : null]);
  }
  await h.db.query("INSERT INTO app.deposit_receipt_heads(org_id,lease_id,receipt_id,current_revision_id) VALUES($1,$2,$3,$4)",
    [f.org, f.lease, original, current]);
  await h.db.query("INSERT INTO app.deposit_receipt_state(org_id,lease_id,source_revision) VALUES($1,$2,$3)", [f.org, f.lease, correction ? 2 : 1]);
}

async function registration(f: Fixture, amount: number, begin = "2032-01-01", end = "2032-01-31", existingRun?: string, currency = "TWD") {
  let run = existingRun;
  if (!run) {
    const rate = amount / 100;
    const meter = (await h.db.query("SELECT id FROM meters WHERE org_id=$1 AND unit_id=$2 AND utility='electricity'", [f.org, f.unit])).rows[0]?.id ??
      (await h.db.query(`INSERT INTO meters(org_id,property_id,unit_id,utility,payer,split_method,rate_source,rate_minor_per_unit)
        VALUES($1,$2,$3,'electricity','tenant','none','fixed_rate',$4) RETURNING id`, [f.org, f.property, f.unit, rate])).rows[0].id as string;
    const bill = (await h.db.query(`INSERT INTO utility_bills(org_id,meter_id,period_start,period_end,currency,total_usage,total_amount_minor)
      VALUES($1,$2,$3,$4,$5,100,$6) RETURNING id`, [f.org, meter, begin, end, currency, amount])).rows[0].id as string;
    run = (await h.db.query(`INSERT INTO utility_allocation_runs(org_id,meter_id,unit_id,utility_bill_id,period_start,period_end,
        split_method,rate_source,currency,total_usage,rate_minor_per_unit,total_amount_minor,status,approved_by,approved_at)
      VALUES($1,$2,$3,$4,$5,$6,'none','fixed_rate',$7,100,$8,$9,'approved',$10,now()) RETURNING id`,
    [f.org, meter, f.unit, bill, begin, end, currency, rate, amount, USERS.admin])).rows[0].id as string;
  }
  const line = (await h.db.query(`INSERT INTO utility_allocation_lines(org_id,run_id,lease_id,room_id,share_ratio,allocated_usage,amount_minor,bearer)
    VALUES($1,$2,$3,$4,1,100,$5,'tenant') RETURNING id`, [f.org, run, f.lease, f.room, amount])).rows[0].id as string;
  const id = (await h.db.query(`INSERT INTO app.j32_electricity_registrations(org_id,lease_id,run_id,allocation_line_id,
      period_start,period_end,amount_minor,currency,calculation,registered_by)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'{"kwh":"100","method":"by_reading"}',$9) RETURNING id`,
  [f.org, f.lease, run, line, begin, end, amount, currency, USERS.admin])).rows[0].id as string;
  return { id, run, line };
}

async function command(name: string, values: unknown[], who: Who = "admin") {
  const client = await h.begin(who);
  try {
    const result = await h.call(client, name, values, who);
    await client.query("COMMIT");
    return result;
  } finally { await h.close(client); }
}

function row(preview: Preview, f: Fixture) {
  const result = preview.rows?.find(r => r.leaseId === f.lease);
  assert.ok(result, "the named lease should be visible");
  return result;
}

function part(r: PreviewRow, kind: string) {
  const result = r.parts.find(p => p.kind === kind);
  assert.ok(result, kind);
  return result;
}

test("A1 private ACL and old/new admission, including revoked and paused sessions before the flags", async () => {
  const { rows } = await h.db.query(`SELECT n.prosecdef, n.provolatile, n.proconfig, n.proowner=o.proowner AS same_owner,
    pg_get_userbyid(n.proowner)=CURRENT_USER AS migration_role_owner,
    NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(n.proacl,acldefault('f',n.proowner))) acl WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE') AS private
    FROM pg_proc n CROSS JOIN pg_proc o WHERE n.oid=$1::regprocedure AND o.oid='app.j32_full_bill_plan(uuid,uuid,date,date)'::regprocedure`, [BATCH]);
  assert.deepEqual(rows, [{ prosecdef: true, provolatile: "s", proconfig: ["search_path=pg_catalog, pg_temp"],
    same_owner: true, migration_role_owner: true, private: true }]);

  for (const role of ["anon", "authenticated", "service_role"] as const) {
    await assert.rejects(snapshot("admin", ORG_ID, () =>
      h.db.query("SELECT * FROM app.j32_full_bill_plans($1,ARRAY[]::uuid[],$2,$2)", [ORG_ID, MONTH]), role), { code: "42501" });
    if (role !== "service_role")
      await assert.rejects(snapshot("admin", ORG_ID, () =>
        h.db.query(`SELECT ${NEW}(${args})`, [ORG_ID, ORG_ID, "live", h.sessions.admin, MONTH]), role), { code: "42501" });
  }
  await flag("full_bill_v1", false);
  assert.deepEqual(await compare(MONTH), { status: "disabled" });
  await enableFullBillForTest(h.db, ORG_ID, [ORG2_ID]);
  await flag("billing_previews", false);
  assert.deepEqual(await compare(MONTH), { status: "disabled" });

  for (const fn of [OLD, NEW]) {
    for (const who of ["manager", "maintenance", "tenant"] as const)
      await assert.rejects(snapshot(who, ORG_ID, () =>
        h.db.query(`SELECT ${fn}(${args})`, [ORG_ID, ORG_ID, "live", h.sessions[who], MONTH])), { code: "42501" });
    for (const values of [
      [ORG2_ID, ORG2_ID, "live", h.sessions.admin, MONTH],
      [ORG_ID, ORG_ID, "invalid", h.sessions.admin, MONTH],
      [ORG_ID, ORG_ID, "live", h.sessions.accountant, MONTH],
    ]) await assert.rejects(snapshot("admin", ORG_ID, () => h.db.query(`SELECT ${fn}(${args})`, values)), { code: "42501" });
  }

  const revoked = h.sessions.accountant;
  const accountantPreview = (fn: string) => snapshot("accountant", ORG_ID, () =>
    h.db.query(`SELECT ${fn}(${args})`, [ORG_ID, ORG_ID, "live", revoked, MONTH]));
  await h.db.query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1", [revoked]);
  for (const fn of [OLD, NEW]) await assert.rejects(accountantPreview(fn), { code: "42501" });
  await h.db.query("UPDATE auth_sessions SET revoked_at=NULL WHERE id=$1", [revoked]);
  await h.db.query(`INSERT INTO platform_settings(key,value)
    VALUES('pricing_trial',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`, [ORG_ID]);
  await h.db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"pricing_trial\":true}' WHERE id=$1", [ORG_ID]);
  await h.db.query(`INSERT INTO app.b056_org_trials(org_id,trial_plan,trial_source,trial_started_at,trial_ends_at,kept_member_id)
    SELECT org_id,'standard','settings',now()-interval '15 days',now()-interval '1 hour',id
    FROM org_members WHERE org_id=$1 AND user_id=$2`, [ORG_ID, USERS.admin]);
  for (const fn of [OLD, NEW]) await assert.rejects(accountantPreview(fn), { code: "42501" });
  await h.db.query("DELETE FROM app.b056_org_trials WHERE org_id=$1", [ORG_ID]);
  await flag("billing_previews", true);
  assert.deepEqual(await compare("2032-02-02", "accountant"), { status: "invalid" });
  assert.deepEqual((await compare("2000-02-01")).rows, []);
});

test("A1 byte equivalence across occupancy, billing history, receipts, and charge validation", async () => {
  const foreign = await fixture({ org: ORG2_ID });
  const archived = await fixture();
  await h.db.query("UPDATE properties SET archived_at=now() WHERE org_id=$1 AND id=$2", [archived.org, archived.property]);
  const future = await fixture({ start: "2032-03-01" });
  const draft = await fixture({ status: "draft" });
  const gone = await fixture({ status: "ended", end: "2032-01-31" });
  const holdover = await fixture({ end: "2032-01-31" });
  const unresolved = await fixture();
  await notice(unresolved, "2032-01-25");
  const noticed = await fixture({ status: "terminated", end: "2032-01-31" });
  await notice(noticed, "2032-02-28");
  const precedence = await fixture({ status: "terminated", moved: "2032-02-15", rent: "3000100" });
  await notice(precedence, "2032-02-25");
  await updateLease(precedence, "terminated_on='2032-02-20'");
  const terminated = await fixture({ status: "terminated", end: "2032-01-31" });
  const conflicting = await fixture({ status: "terminated" });
  await updateLease(conflicting, "terminated_on='2031-12-31'");
  const firstFull = await fixture({ start: LAST });
  await updateLease(firstFull, "prorate_first_period=false, due_day=31");
  const stale = await fixture({ start: LAST });
  await updateLease(stale, "first_period_basis='{\"version\":\"monthly-30-v1\"}'");
  const quarterly = await fixture();
  await updateLease(quarterly, "rent_frequency='quarterly'");
  const usd = await fixture({ currency: "USD" });
  const wrongPropertyCurrency = await fixture();
  // Insert a valid lease first. The lease trigger checks lease writes, while the planner detects later property drift.
  await h.db.query("UPDATE properties SET currency='USD' WHERE org_id=$1 AND id=$2", [wrongPropertyCurrency.org, wrongPropertyCurrency.property]);
  const invalidRent = await fixture({ rent: "101" });
  const zeroRent = await fixture({ rent: "0" });
  const noDue = await fixture();
  await updateLease(noDue, "due_day=30");
  const overflow = await fixture({ rent: "9223372036854775800", deposit: "100" });
  const noPayer = await fixture();
  await h.db.query("DELETE FROM lease_parties WHERE org_id=$1 AND lease_id=$2", [noPayer.org, noPayer.lease]);
  const unusable = await fixture();
  await h.db.query("UPDATE contacts SET archived_at=now() WHERE org_id=$1 AND id=$2", [unusable.org, unusable.payer]);
  const ambiguous = await fixture();
  await h.db.query(`WITH extra AS (INSERT INTO contacts(org_id,display_name,is_tenant)
      VALUES($1,'A1 second primary',true) RETURNING org_id,id)
    INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT org_id,$2,id,'primary' FROM extra`,
  [ambiguous.org, ambiguous.lease]);

  const stored = await fixture();
  const { id: storedId } = await invoice(stored, { amount: 2345600, end: "2032-02-14" });
  await h.db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor,service_period)
    VALUES($1,$2,2,'rent','Synthetic',100,100,daterange('2032-02-15','2032-02-29','[]')),
          ($1,$2,3,'add_on','Synthetic',200,200,NULL)`, [stored.org, storedId]);
  const multi = await fixture();
  await invoice(multi, { end: "2032-02-14" });
  await invoice(multi, { begin: "2032-02-15" });
  const moveIn = await fixture({ start: "2032-02-15" });
  await invoice(moveIn, { begin: null, source: "move_in" });
  const historical = await fixture();
  await invoice(historical, { begin: null });
  const wrongInvoiceCurrency = await fixture();
  await invoice(wrongInvoiceCurrency, { currency: "USD" });
  for (const status of ["void", "written_off"]) await invoice(await fixture(), { status });
  const stopped = await fixture();
  const stoppedBills = [];
  for (const status of ["void", "written_off"])
    stoppedBills.push((await invoice(stopped, { status, kind: "add_on", amount: 150000 })).id);
  const stopRequest = randomUUID();
  await h.db.query(`INSERT INTO app.b124_stop_commands(org_id,actor_id,request_id,lease_id,bill_month,kind,reason_digest,invoice_ids,outcome)
    VALUES($1,$2,$3,$4,$5,'void',repeat('a',64),$6,'stopped')`, [stopped.org, USERS.admin, stopRequest, stopped.lease, MONTH, stoppedBills]);
  await h.db.query(`INSERT INTO app.b124_invoice_stops(org_id,lease_id,invoice_id,bill_month,actor_id,request_id,kind,reason,amount_minor,currency,tx_id)
    SELECT org_id,lease_id,id,$3,$4,$5,status::text,'Synthetic stop',total_minor,currency,txid_current()
    FROM invoices WHERE org_id=$1 AND id=ANY($2::uuid[])`, [stopped.org, stoppedBills, MONTH, USERS.admin, stopRequest]);

  const newDeposit = await fixture({ deposit: "6000000" });
  await updateLease(newDeposit, "deposit_months=2");
  const fullReceipt = await fixture({ deposit: "3000000" });
  await receipt(fullReceipt, 3000000, "receipt");
  const partialReceipt = await fixture({ deposit: "3000000" });
  await receipt(partialReceipt, 100);
  const voidReceipt = await fixture({ deposit: "3000000" });
  await receipt(voidReceipt, 3000000, "void");
  const foreignReceipt = await fixture({ deposit: "3000000" });
  await receipt(foreignReceipt, 3000000, undefined, "USD");

  const voidFirst = await fixture({ deposit: "6000000" });
  const oldMonth = "2032-01-01";
  const old = await invoice(voidFirst, { status: "void", begin: oldMonth, end: "2032-01-31" });
  const ledgerTransactionId = randomUUID();
  const planVersion = "monthly-rent-operation-v1";
  const planDigest = "a".repeat(64);
  const snap = {
    version: "b008-monthly-issuance-v1", orgId: voidFirst.org, leaseId: voidFirst.lease, monthStart: oldMonth,
    amountMinor: "3000000", currency: "TWD", planVersion, planDigest, issuerUserId: USERS.admin, invoiceId: old.id,
    rentLineId: old.line, ledgerTransactionId, source: { leaseId: voidFirst.lease }, invoice: { id: old.id },
    rentLine: { id: old.line }, ledgerTransaction: { id: ledgerTransactionId },
    ledgerEntries: [{ amountMinor: "3000000" }, { amountMinor: "-3000000" }],
  };
  await h.db.query(`INSERT INTO app.b008_monthly_rent_occurrences(id,org_id,lease_id,month_start,kind,amount_minor,currency,plan_version,
      plan_digest,original_issuer_user_id,original_invoice_id,original_rent_line_id,original_ledger_transaction_id,issuance_snapshot)
    VALUES(gen_random_uuid(),$1,$2,$3,'rent',3000000,'TWD',$4,$5,$6,$7,$8,$9,$10)`, [
    voidFirst.org, voidFirst.lease, oldMonth, planVersion, planDigest, USERS.admin, old.id, old.line, ledgerTransactionId, snap,
  ]);
  const charges = await fixture();
  await charge(charges);
  await charge(charges, "one_time");
  await charge(charges, "quarterly");
  await charge(charges, "monthly", "percent");
  const consumed = await charge(charges, "one_time");
  await invoice(charges, { kind: "add_on", charge: consumed, begin: oldMonth, end: "2032-01-31", amount: 150000 });
  const unknown = await charge(charges);
  await invoice(charges, { kind: "add_on", charge: unknown, begin: null, amount: 150000 });

  const p = await compare(MONTH, "accountant", ORG_ID, { planIds: [foreign.lease, randomUUID()] });
  for (const f of [foreign, archived, future, draft, gone]) assert.ok(!p.rows?.some(r => r.leaseId === f.lease));
  assert.equal(row(p, holdover).state, "ready");
  assert.equal(row(p, noticed).state, "ready");
  assert.equal(row(p, unresolved).reason, "move_out_unconfirmed");
  assert.equal(row(p, terminated).reason, "end_unknown");
  assert.equal(row(p, conflicting).reason, "date_conflict");
  assert.equal(part(row(p, firstFull), "rent").amountMinor, "3000000");
  assert.equal(part(row(p, precedence), "rent").amountMinor, "1500100");
  for (const [f, reason] of [[stale, "stale_basis"], [quarterly, "unsupported_frequency"], [usd, "unsupported_currency"],
    [wrongPropertyCurrency, "currency_mismatch"], [ambiguous, "payer_ambiguous"], [stopped, "voided_month"],
    [invalidRent, "invalid_rent"], [zeroRent, "zero_rent"], [noDue, "due_day_unavailable"], [overflow, "amount_out_of_range"],
    [noPayer, "payer_missing"], [unusable, "payer_unusable"], [multi, "coverage_conflict"], [historical, "historical_period_unknown"],
    [wrongInvoiceCurrency, "currency_mismatch"]] as const) assert.equal(row(p, f).reason, reason);
  assert.deepEqual(row(p, stored).parts.map(x => x.kind), ["rent", "other", "electricity", "deposit"]);
  assert.equal(row(p, moveIn).state, "generated");
  assert.equal(part(row(p, newDeposit), "deposit").amountMinor, "6000000");
  assert.equal(part(row(p, fullReceipt), "deposit").reasonCode, "deposit_received");
  for (const f of [partialReceipt, voidReceipt, foreignReceipt])
    assert.equal(part(row(p, f), "deposit").reasonCode, "deposit_receipts_exist");
  assert.equal(part(row(p, voidFirst), "deposit").reasonCode, "first_bill_voided");
  assert.deepEqual(row(p, charges).parts.filter(x => x.kind === "other").map(x => x.state).sort(),
    ["pending_confirmation", "pending_confirmation", "pending_confirmation", "ready", "ready"]);
  const across = await compare(MONTH, "coastAdmin", ORG2_ID, { planIds: [stored.lease] });
  assert.equal(row(across, foreign).state, "ready");
  assert.ok(!across.rows?.some(r => r.leaseId === stored.lease));
  const nonLeap = await compare("2033-02-01", "accountant", ORG_ID, { planIds: [] });
  assert.equal(part(row(nonLeap, holdover), "rent").amountMinor, "3000000");
  const config = (await h.db.query("SELECT display_decimals FROM currencies WHERE code='TWD'")).rows[0].display_decimals;
  try {
    await h.db.query("UPDATE currencies SET display_decimals=2 WHERE code='TWD'");
    assert.equal(row(await compare(MONTH, "admin", ORG_ID, { planIds: [] }), holdover).reason, "invalid_currency_config");
  } finally {
    await h.db.query("UPDATE currencies SET display_decimals=$1 WHERE code='TWD'", [config]);
  }
});

test("A1 electricity ordering, eligibility, post-lease visibility and equivalent deductions", async () => {
  const mixed = await fixture({ start: "2031-01-01" });
  await registration(mixed, 123457);
  await registration(mixed, 0, "2031-12-01", "2031-12-31");
  await registration(mixed, 700, MONTH, LAST);
  const changed = await registration(mixed, 300, "2031-11-01", "2031-11-30");
  await h.db.query("UPDATE utility_allocation_lines SET amount_minor=301 WHERE org_id=$1 AND id=$2", [mixed.org, changed.line]);
  const withdrawn = await registration(mixed, 400, "2031-10-01", "2031-10-31");
  await h.db.query("SELECT app.j32_electricity_withdraw($1,'released',$2)", [withdrawn.id, USERS.admin]);
  const consumed = await registration(mixed, 500, "2031-09-01", "2031-09-30");
  await invoice(mixed, { kind: "utility", source: "utility", allocation: consumed.line, status: "void",
    begin: "2031-09-01", end: "2031-09-30", amount: 500 });
  const ownerMeter = await fixture();
  await h.db.query(`INSERT INTO meters(org_id,property_id,unit_id,utility,payer,split_method,rate_source,rate_minor_per_unit)
    VALUES($1,$2,$3,'electricity','owner','none','fixed_rate',1)`, [ownerMeter.org, ownerMeter.property, ownerMeter.unit]);
  const mismatched = await fixture();
  await registration(mismatched, 600, "2032-01-01", "2032-01-31", undefined, "USD");
  const offerable = await fixture({ status: "ended", end: "2032-01-15" });
  await registration(offerable, 861);
  const whole = await fixture({ status: "ended", end: "2032-01-15" });
  await registration(whole, 861);
  await fixture({ target: whole, start: "2032-01-16" });
  const room = await fixture({ status: "ended", end: "2032-01-15", byRoom: true });
  await registration(room, 861);
  await fixture({ target: room, byRoom: true, start: "2032-01-16" });
  const invoiced = await fixture({ status: "ended", end: "2032-01-15" });
  const prior = await registration(invoiced, 861);
  const succeeding = await fixture({ target: invoiced, start: MONTH });
  const billed = await registration(succeeding, 861, "2032-01-01", "2032-01-31", prior.run);
  await invoice(succeeding, { kind: "utility", source: "utility", allocation: billed.line, amount: 861 });
  const old = await fixture({ status: "ended", end: "2032-01-15", byRoom: true });
  const deduct = await registration(old, 861);
  const opened = await command("b011_open", [randomUUID(), old.lease, null]);
  assert.equal(opened.status, "saved");
  const added = await command("b011_edit_draft", [randomUUID(), old.lease, opened.settlementId, opened.revision,
    "add_electricity", deduct.id, null, null, null, null, null]);
  assert.equal(added.status, "saved");
  const sent = await command("b011_send", [randomUUID(), old.lease, opened.settlementId, added.revision, "0", "861", 1, "0"]);
  assert.equal(sent.status, "saved");
  const successor = await fixture({ target: old, sameRoom: true, start: "2032-01-16" });
  await registration(successor, 861, "2032-01-01", "2032-01-31", deduct.run);
  const separate = await fixture({ target: old, byRoom: true, start: "2032-01-16" });
  await registration(separate, 861, "2032-01-01", "2032-01-31", deduct.run);
  const corrected = await command("b011_edit_draft", [randomUUID(), old.lease, opened.settlementId, sent.revision,
    "begin_correction", null, null, null, null, null, null]);
  assert.equal(corrected.status, "saved");

  const p = await compare(MONTH, "admin", ORG_ID, { planIds: [] });
  assert.deepEqual(row(p, mixed).parts.filter(x => x.kind === "electricity").map(x => [x.state, x.amountMinor]),
    [["pending_confirmation", null], ["ready", "0"], ["ready", "123457"]]);
  assert.equal(part(row(p, ownerMeter), "electricity").reasonCode, "not_tenant_metered");
  assert.equal(part(row(p, mismatched), "electricity").reasonCode, "electricity_changed");
  for (const f of [offerable, room]) assert.equal(row(p, f).reason, "electricity_after_lease_end");
  for (const f of [whole, invoiced]) assert.equal(row(p, f).reason, "electricity_changed");
  assert.equal(row(p, old).reason, "deducted_from_deposit");
  assert.equal(part(row(p, successor), "electricity").state, "deducted_from_deposit");
  assert.equal(part(row(p, separate), "electricity").state, "ready");
  const subset = await h.db.query(`SELECT b.lease_id,
    convert_to(b.plan::text,'UTF8') = convert_to(app.j32_full_bill_plan($1,$2,$3,$4)::text,'UTF8') AS identical
    FROM app.j32_full_bill_plans($1,ARRAY[$2::uuid],$3,$4) b`, [successor.org, successor.lease, MONTH, p.today]);
  assert.deepEqual(subset.rows, [{ lease_id: successor.lease, identical: true }], "the sent deduction's lease is outside this batch");

  // The existing void fixture pattern exercises historical records with the normal trigger restored before preview.
  await h.db.query("BEGIN");
  try {
    await h.db.query("ALTER TABLE app.deposit_settlement_records DISABLE TRIGGER b011_write_guard");
    await h.db.query("UPDATE app.deposit_settlement_records SET status='void' WHERE org_id=$1 AND id=$2", [old.org, opened.settlementId]);
    await h.db.query("ALTER TABLE app.deposit_settlement_records ENABLE TRIGGER b011_write_guard");
    await h.db.query("COMMIT");
  } catch (error) {
    await h.db.query("ROLLBACK");
    throw error;
  }
  assert.equal(part(row(await compare(MONTH, "admin", ORG_ID, { planIds: [] }), successor), "electricity").state, "ready");
});

test("A1 new-preview digest is accepted by the scalar issuer and a changed digest fails closed", async () => {
  const f = await fixture();
  const g = await registration(f, 123457);
  await charge(f);
  const initial = row(await compare(MONTH), f);
  assert.match(initial.digest ?? "", /^[0-9a-f]{64}$/);
  await updateLease(f, "rent_amount_minor=3100000");
  const stale = await command("j32_full_bill_issue", [randomUUID(), f.lease, MONTH, initial.digest], "accountant");
  assert.deepEqual(stale, { status: "rejected_conflict" });
  const ready = row(await compare(MONTH), f);
  const request = randomUUID();
  const before = await h.db.query(`SELECT
    (SELECT count(*)::int FROM invoices WHERE org_id=$1 AND lease_id=$2) AS invoices,
    (SELECT count(*)::int FROM ledger_transactions WHERE org_id=$1 AND lease_id=$2) AS ledger,
    (SELECT count(*)::int FROM app.j32_full_bill_occurrences WHERE org_id=$1 AND lease_id=$2) AS occurrences`, [f.org, f.lease]);
  assert.deepEqual(before.rows, [{ invoices: 0, ledger: 0, occurrences: 0 }]);
  const result = await command("j32_full_bill_issue", [request, f.lease, MONTH, ready.digest], "accountant");
  assert.equal(result.status, "created");
  assert.equal(result.planDigest, ready.digest);
  assert.equal(result.amountMinor, "3373457");
  assert.deepEqual(await command("j32_full_bill_issue", [request, f.lease, MONTH, ready.digest], "accountant"), { ...result, replay: true });

  const { rows } = await h.db.query(`SELECT i.total_minor::text AS total, o.plan_digest, o.snapshot->'plan'->>'digest' AS snapshot_digest,
      (SELECT sum(e.amount_minor)::text FROM ledger_entries e WHERE e.org_id=i.org_id AND e.invoice_id=i.id) AS ledger_net,
      (SELECT count(*)::int FROM invoice_lines il WHERE il.org_id=i.org_id AND il.invoice_id=i.id AND il.allocation_line_id=$3) AS electricity
    FROM invoices i JOIN app.j32_full_bill_occurrences o ON o.org_id=i.org_id AND o.invoice_id=i.id
    WHERE i.org_id=$1 AND i.id=$2`, [f.org, result.invoiceId, g.line]);
  assert.deepEqual(rows, [{ total: ready.totalMinor, plan_digest: ready.digest, snapshot_digest: ready.digest, ledger_net: "0", electricity: 1 }]);
  assert.equal(row(await compare(MONTH), f).state, "generated");
});

test("A1 applies the 2000-candidate cap before excluding historical leases", async () => {
  const base = await compare(MONTH);
  const property = (await fixture()).property;
  await h.db.query(`WITH units_added AS (
    INSERT INTO units(org_id,property_id,label,rental_mode)
    SELECT $1,$2,'Cap '||n,'whole_unit'
    FROM generate_series(1,2000-(
      SELECT count(*)::int FROM leases l JOIN properties p ON p.org_id=l.org_id AND p.id=l.property_id
      WHERE l.org_id=$1 AND p.archived_at IS NULL AND l.status IN ('active','ended','terminated') AND l.start_date < '2032-03-01'
    )) n RETURNING org_id,id
  ) INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    SELECT org_id,$2,id,id,'ended','imported','2030-01-01','2030-12-31','TWD',3000000 FROM units_added`, [ORG_ID, property]);
  // The old gateway invokes the scalar once or more for each candidate, even when the row is omitted.
  const atCap = await compare(MONTH, "admin", ORG_ID, { referenceTimeout: "60s" });
  assert.equal(atCap.status, "ready");
  assert.equal(atCap.rows?.length, (base.rows?.length ?? 0) + 1);
  await fixture({ status: "ended", end: "2032-01-15" });
  assert.deepEqual(await compare(MONTH), { status: "unavailable" });
});
