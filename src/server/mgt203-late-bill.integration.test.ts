import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { lockAllocationInvoices } from "./domain";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { ORG_ID, scheduleHarness, USERS } from "./r34-handover-schedule-fixtures";

// MGT-203-AC1 on a disposable database: both planners, the preview and the real issue command.
type Plan = { state: string; dueDate: string | null; digest: string | null; periodStart: string; totalMinor: string | null };
let h: Awaited<ReturnType<typeof scheduleHarness>>;
const value = async <T,>(sql: string, args: unknown[] = []) => (await h.db.query(sql, args)).rows[0]?.v as T;

async function lease(dueDay: number, start = "2026-01-01") {
  const property = await value<string>("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Late bill synthetic','TW','TWD','Asia/Taipei') RETURNING id AS v", [ORG_ID]);
  const unit = await value<string>("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'A','whole_unit','tenant_direct') RETURNING id AS v", [ORG_ID, property]);
  const id = await value<string>(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor,deposit_amount_minor,due_day)
    VALUES($1,$2,$3,$3,'active','imported',$4,'TWD',3000000,0,$5) RETURNING id AS v`, [ORG_ID, property, unit, start, dueDay]);
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,$2,id,'primary' FROM contacts WHERE org_id=$1 AND user_id=$3 AND is_tenant LIMIT 1", [ORG_ID, id, USERS.tenant]);
  return id;
}
/** The same plan from the scalar and the set-based planner. */
async function plan(id: string, month: string, today: string) {
  const one = await value<Plan>("SELECT app.j32_full_bill_plan($1,$2,$3::date,$4::date) AS v", [ORG_ID, id, month, today]);
  const many = await value<Plan>("SELECT plan AS v FROM app.j32_full_bill_plans($1,ARRAY[$2::uuid],$3::date,$4::date)", [ORG_ID, id, month, today]);
  assert.deepEqual(many, one, `both planners agree on ${today}`);
  return one;
}
async function call<T>(fn: string, args: unknown[]) {
  const c = await h.begin("admin");
  try { const r = await h.call(c, fn, args, "admin") as unknown as T; await c.query("COMMIT"); return r; }
  finally { await h.close(c); }
}

test.before(async () => {
  h = await scheduleHarness();
  for (const key of ["billing_previews", "monthly_rent_posting"]) {
    await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)) WHERE key=$1", [key, ORG_ID]);
    await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
  }
  await enableFullBillForTest(h.db, ORG_ID);
});
test.after(async () => { await h?.cleanup(); });

test("MGT-203-AC1: only a bill planned after its payment day moves, to 7 days after that day", async () => {
  const fifth = await lease(5), last = await lease(31);
  for (const [today, due] of [["2030-11-20", "2030-12-05"], ["2030-12-04", "2030-12-05"], ["2030-12-05", "2030-12-05"],
    ["2030-12-06", "2030-12-13"], ["2030-12-30", "2031-01-06"], ["2031-02-10", "2031-02-17"]]) {
    const p = await plan(fifth, "2030-12-01", today);
    assert.deepEqual([p.state, p.dueDate, p.periodStart, p.totalMinor], ["ready", due, "2030-12-01", "3000000"], today);
  }
  for (const [month, today, due] of [["2030-12-01", "2030-12-31", "2030-12-31"], ["2030-12-01", "2031-01-01", "2031-01-08"],
    ["2031-02-01", "2031-02-28", "2031-02-28"], ["2031-02-01", "2031-03-01", "2031-03-08"]])
    assert.equal((await plan(last, month, today)).dueDate, due, `day 31, ${today}`);
  assert.notEqual((await plan(fifth, "2030-12-01", "2030-12-06")).digest, (await plan(fifth, "2030-12-01", "2030-12-07")).digest, "a preview from another day is not the same bill");
  assert.equal((await plan(fifth, "2030-12-01", "2030-12-01")).digest, (await plan(fifth, "2030-12-01", "2030-12-05")).digest, "up to the payment day nothing changes");
});

test("MGT-203-AC1: the issued bill keeps its rent month and its date, and issuing again changes nothing", async () => {
  const id = await lease(1);
  const day = await value<{ today: string; due: string; month: string; monthEnd: string; yesterday: string }>(`SELECT jsonb_build_object('today',d,'due',d+7,'yesterday',d-1,
      'month',(date_trunc('month',d)-interval '1 month')::date,'monthEnd',date_trunc('month',d)::date-1) AS v
    FROM (SELECT (now() AT TIME ZONE timezone)::date AS d FROM organizations WHERE id=$1) x`, [ORG_ID]);
  const preview = await call<{ status: string; rows: (Plan & { leaseId: string })[] }>("j32_full_bill_preview", [day.month]);
  assert.equal(preview.status, "ready");
  const row = preview.rows.find(r => r.leaseId === id)!;
  assert.deepEqual([row.state, row.dueDate], ["ready", day.due]);
  const older = await plan(id, day.month, day.yesterday);
  const issue = (digest: string | null) => call<{ status: string; invoiceId?: string; replay?: boolean }>("j32_full_bill_issue", [randomUUID(), id, day.month, digest]);
  assert.equal((await issue(older.digest)).status, "rejected_conflict", "a preview made yesterday shows another date");
  const made = await issue(row.digest);
  assert.equal(made.status, "created");
  const stored = () => h.db.query(`SELECT i.due_date::text due, i.issue_date::text issued, i.period_start::text ps, i.period_end::text pe, count(*) OVER ()::int n,
      (SELECT string_agg(t.effective_date::text, ',') FROM ledger_transactions t WHERE t.id=i.ledger_transaction_id) posted FROM invoices i WHERE i.lease_id=$1`, [id]).then(r => r.rows);
  const first = await stored();
  assert.deepEqual(first, [{ due: day.due, issued: day.today, ps: day.month, pe: day.monthEnd, n: 1, posted: day.today }]);
  assert.equal((await issue(row.digest)).status, "already_issued");
  assert.deepEqual(await stored(), first);
  const later = await plan(id, day.month, "2040-01-01");
  assert.deepEqual([later.state, later.dueDate], ["generated", day.due], "an issued bill keeps its date");
});

test("MGT-203-AC1: two late bills made on one day share a due date, and a payment settles the older rent month first", async () => {
  const id = await lease(1);
  const months = await value<string[]>(`SELECT jsonb_build_array((date_trunc('month',d)-interval '1 month')::date,(date_trunc('month',d)-interval '2 months')::date) AS v
    FROM (SELECT (now() AT TIME ZONE timezone)::date AS d FROM organizations WHERE id=$1) x`, [ORG_ID]);
  for (const month of months) {
    const shown = (await call<{ rows: (Plan & { leaseId: string })[] }>("j32_full_bill_preview", [month])).rows.find(r => r.leaseId === id)!;
    assert.equal((await call<{ status: string }>("j32_full_bill_issue", [randomUUID(), id, month, shown.digest])).status, "created");
  }
  const bills = (await h.db.query("SELECT due_date::text due, period_start::text ps FROM invoices WHERE lease_id=$1", [id])).rows;
  assert.equal(new Set(bills.map(b => b.due)).size, 1, "same due date");
  const order = await lockAllocationInvoices(h.db as never, ORG_ID, id, true) as { period_start?: string }[];
  assert.deepEqual(order.map(b => b.period_start), [months[1], months[0]], "the newer month was issued first and is settled last");
  assert.match(await value<string>("SELECT prosrc AS v FROM pg_proc WHERE oid='app.owner_payment_reminder_line_context(uuid,uuid,uuid,uuid)'::regprocedure"), /i\.due_date,i\.period_start,i\.created_at/);
});

test("MGT-203-AC1: the planners keep their owner, privileges and search path", async () => {
  const rows = (await h.db.query(`SELECT p.proname, p.prosecdef, p.proconfig, p.proowner=c.relowner AS same_owner,
      has_function_privilege('anon',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE') OR has_function_privilege('service_role',p.oid,'EXECUTE') AS open
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace, pg_class c
    WHERE n.nspname='app' AND p.proname IN ('j32_full_bill_plan','j32_full_bill_plans') AND c.oid='public.leases'::regclass ORDER BY 1`)).rows;
  assert.deepEqual(rows, ["j32_full_bill_plan", "j32_full_bill_plans"].map(proname => ({ proname, prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp"], same_owner: true, open: false })));
});
