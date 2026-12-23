// MGT-218-AC6: a cost in an issued owner's report stays in or out of 水電, because utilities are paid from other money first. Real writers, disposable database, synthetic data.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { Client } from "pg";
import { generateStatement, recordPayment } from "./domain";
import { FlowError } from "./errors";
import { createExpense, updateExpense } from "./expenses";
import { ORG_ID, USERS } from "./ids";
import { recordStatementVersion } from "./owner-net-ledger";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client, admin: Session, month: string;
const text = async (sql: string, values: unknown[] = []) => (await db.query<{ v: string }>(sql, values)).rows[0].v;
const flags = (value: Record<string, boolean>) => db.query("UPDATE organizations SET feature_flags = feature_flags || $2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify(value)]);
const refusedWith = (key: string) => (error: unknown) => error instanceof FlowError && error.key === key;
const LOCKED = refusedWith("errors.expenseCategoryLocked");

/** An owner whose tenant paid 1,000 of utilities and no rent: a cost of 1,000 is deducted in full as a utility and not at all as anything else. */
async function owner() {
  const contact = await text("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,$2,true) RETURNING id::text AS v", [ORG_ID, `Synthetic owner ${randomUUID()}`]);
  const property = await text("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text AS v", [ORG_ID, `Category ${randomUUID()}`]);
  const unit = await text("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'A') RETURNING id::text AS v", [ORG_ID, property]);
  const tenant = await text("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'Synthetic tenant') RETURNING id::text AS v", [ORG_ID]);
  const lease = await text("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2026-01-01','TWD',0) RETURNING id::text AS v", [ORG_ID, property, unit]);
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, tenant]);
  await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, property, contact]);
  const rule = await text("INSERT INTO fee_rules(org_id,name,purpose,kind,currency,percent_bp) VALUES($1,$2,'management_fee','percent','TWD',1000) RETURNING id::text AS v", [ORG_ID, `Synthetic ${randomUUID()}`]);
  await db.query("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, contact, rule]);
  const invoice = await text(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,status,period_start,period_end)
    VALUES($1,$2,$3,$4,'TWD',$5,'open',$5::date,($5::date+interval '1 month - 1 day')::date) RETURNING id::text AS v`, [ORG_ID, property, lease, randomUUID(), `${month}-01`]);
  await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'utility','Synthetic electricity',100000,100000)", [ORG_ID, invoice]);
  const paid = await recordPayment(admin, { leaseId: lease, amountMajor: 1000, paidOn: `${month}-10`, last5: "12345", reference: "", requestId: randomUUID() });
  assert.equal(paid.status, "confirmed");
  return { contact, property };
}
const cost = (propertyId: string, category: string) => ({ propertyId, category, amountText: "1000", incurredOn: `${month}-12`, description: "Synthetic cost" });
const add = async (propertyId: string, category: string) => (await createExpense(admin, { ...cost(propertyId, category), requestId: randomUUID() })).expenseId;
const issue = (contact: string) => generateStatement(admin, { ownerContactId: contact, month });
const categoryOf = (id: string) => text("SELECT category AS v FROM expenses WHERE id=$1", [id]);
/** What the issued report deducted for costs, in dollars. */
const deducted = async (contact: string) => Number(await text("SELECT expenses_minor::text AS v FROM owner_statements WHERE owner_contact_id=$1", [contact])) / 100;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  await flags({ brand_v2: true, brand_v3: false, billing_previews: false, payment_results_v2: true, notification_events_v2: false, notification_center_v2: false });
  await db.query("INSERT INTO platform_settings(key,value) VALUES('payment_results_v2',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [ORG_ID]);
  await db.query("INSERT INTO platform_settings(key,value) VALUES('owner_net_ledger',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [ORG_ID]);
  const sessionId = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, USERS.admin, randomUUID()]);
  admin = { userId: USERS.admin, sessionId, email: "", name: "admin", kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
  month = await text("SELECT to_char(date_trunc('month', clock_timestamp() AT TIME ZONE 'Asia/Taipei') - interval '1 month', 'YYYY-MM') AS v");
  await db.query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]);
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

for (const v3 of [false, true]) test(`3.0 ${v3 ? "on" : "off"}: in an issued report a cost stays in or out of utilities; any other change of category is fine`, async () => {
  await flags({ brand_v3: v3 });
  try {
    const { contact, property } = await owner(), repair = await add(property, "repair");
    // Not issued yet: both ways are allowed.
    await updateExpense(admin, repair, cost(property, "utility"));
    await updateExpense(admin, repair, cost(property, "repair"));
    const utility = await add(property, "utility");
    await issue(contact);
    assert.equal(await deducted(contact), 1000, "only the utility is paid from the money for utilities");

    await assert.rejects(updateExpense(admin, repair, { ...cost(property, "utility"), description: "Synthetic, renamed" }), LOCKED);
    await assert.rejects(updateExpense(admin, utility, cost(property, "other")), LOCKED);
    assert.equal(await text("SELECT string_agg(category || ' ' || description, ', ' ORDER BY category) AS v FROM expenses WHERE property_id=$1", [property]), "repair Synthetic cost, utility Synthetic cost", "a refusal changes nothing");
    // The sentence about the amount, the date and the property comes first when those change too.
    await assert.rejects(updateExpense(admin, repair, { ...cost(property, "utility"), amountText: "900" }), refusedWith("errors.expenseLocked"));
    await updateExpense(admin, repair, { ...cost(property, "cleaning"), description: "Synthetic, renamed" });
    await updateExpense(admin, utility, { ...cost(property, "utility"), description: "Synthetic, renamed" });
    assert.deepEqual([await categoryOf(repair), await categoryOf(utility)], ["cleaning", "utility"]);
  } finally { await flags({ brand_v3: false }); }
});

for (const v3 of [false, true]) test(`3.0 ${v3 ? "on" : "off"}: the same for a corrected report, also for a cost only the correction holds`, async () => {
  await flags({ brand_v3: v3, owner_net_ledger: true });
  try {
    const { contact, property } = await owner(), first = await add(property, "repair");
    const { statementId } = await issue(contact);
    // Dated in the reported month with no later month, as costs from before MGT-200 are.
    const late = await text(`INSERT INTO expenses(org_id,property_id,category,description,currency,amount_minor,incurred_on,paid_by,bill_to,status,created_by)
      VALUES($1,$2,'utility','Synthetic cost','TWD',100000,$3,'manager_firm','owner','posted',$4) RETURNING id::text AS v`, [ORG_ID, property, `${month}-12`, USERS.admin]);
    await updateExpense(admin, late, cost(property, "repair"));
    await updateExpense(admin, late, cost(property, "utility"));
    assert.equal((await recordStatementVersion(admin, { statementId, requestId: randomUUID(), reason: "Synthetic correction" })).state, "recorded");
    await assert.rejects(updateExpense(admin, first, cost(property, "utility")), LOCKED);
    await assert.rejects(updateExpense(admin, late, cost(property, "repair")), LOCKED);
    await updateExpense(admin, first, cost(property, "tax"));
    assert.deepEqual([await categoryOf(first), await categoryOf(late)], ["tax", "utility"]);
  } finally { await flags({ brand_v3: false, owner_net_ledger: false }); }
});

/** Starts both while the company's months are held, in this order, and lets them go. */
async function inTurn(first: () => Promise<unknown>, second: () => Promise<unknown>) {
  const holder = new Client({ connectionString: process.env.DATABASE_URL });
  await holder.connect();
  const waiting = async (n: number) => {
    for (let i = 0; i < 300; i++) {
      if (Number(await text("SELECT count(*)::text AS v FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")) === n) return;
      await sleep(10);
    }
    assert.fail(`${n} waiting for the months`);
  };
  const started: Promise<unknown>[] = [];
  try {
    await holder.query("BEGIN");
    assert.equal((await holder.query("SELECT 1 FROM app.owner_month_guards WHERE org_id=$1 FOR UPDATE", [ORG_ID])).rowCount, 1);
    started.push(Promise.allSettled([first()]));
    await waiting(1);
    started.push(Promise.allSettled([second()]));
    await waiting(2);
    await holder.query("COMMIT");
  } finally { await holder.end(); await Promise.all(started); }
  return (await Promise.all(started) as PromiseSettledResult<unknown>[][]).map(([result]) => result);
}

test("whoever comes first decides: the report waits for the change, or the change waits for the report", async () => {
  const a = await owner(), ahead = await add(a.property, "repair");
  const [changed] = await inTurn(() => updateExpense(admin, ahead, cost(a.property, "utility")), () => issue(a.contact));
  assert.equal(changed.status, "fulfilled");
  assert.deepEqual([await categoryOf(ahead), await deducted(a.contact)], ["utility", 1000]);

  const b = await owner(), behind = await add(b.property, "repair");
  const [issued, refused] = await inTurn(() => issue(b.contact), () => updateExpense(admin, behind, cost(b.property, "utility")));
  assert.equal(issued.status, "fulfilled");
  assert.ok(refused.status === "rejected" && LOCKED(refused.reason));
  assert.deepEqual([await categoryOf(behind), await deducted(b.contact)], ["repair", 0]);
});

test("at the same moment, 24 times: the report always counts the category the cost has afterwards", async (t) => {
  const seen = { changed: 0, refused: 0 };
  for (let round = 0; round < 24; round++) {
    const from = round % 4 < 2 ? "repair" : "utility", to = from === "repair" ? "utility" : "repair";
    const { contact, property } = await owner(), id = await add(property, from);
    const change = () => updateExpense(admin, id, cost(property, to)), report = () => issue(contact);
    const [first, second] = round % 2 ? [change, report] : [report, change];
    const running = [first()]; await sleep(round % 3 * 4); running.push(second() as never);
    const results = await Promise.allSettled(running), change_ = results[round % 2 ? 0 : 1], report_ = results[round % 2 ? 1 : 0];
    assert.equal(report_.status, "fulfilled");
    if (change_.status === "rejected") assert.ok(LOCKED(change_.reason), String(change_.reason));
    seen[change_.status === "fulfilled" ? "changed" : "refused"]++;
    const now = await categoryOf(id);
    assert.equal(now, change_.status === "fulfilled" ? to : from);
    assert.equal(await deducted(contact), now === "utility" ? 1000 : 0, `round ${round}`);
  }
  t.diagnostic(JSON.stringify(seen));
});
