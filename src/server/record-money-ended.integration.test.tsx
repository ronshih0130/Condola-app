// MGT-157-AC14: 「記錄收到的錢」 also has the leases that are over while a balance is open. The real nightly run, the page's own list and form,
// and the unchanged recordPayment, on a cloned disposable database. Synthetic data only; nothing leaves.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { Client } from "pg";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RecordMoneyForm } from "../components/v3/m/record-money/form";
import { recordMoneyChoices } from "./b074-record-money";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { moneyMonthBills, moneyMonthReports } from "./b3-money-month";
import { confirmPayment, recordPayment } from "./domain";
import { USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const LABEL = "已退租・待收", org = randomUUID(), other = randomUUID(), runtime = globalThis as typeof globalThis & { React?: typeof React }, react = runtime.React;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, today: string;
const staff = {} as Record<"admin" | "manager" | "accountant" | "maintenance", Session>;
const q = async <T extends object = { id: string }>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const days = (by: number) => new Date(Date.parse(`${today}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10);

test.before(async () => {
  clone = await cloneTestDatabase(); runtime.React = React;
  db = new Client({ connectionString: clone.url }); await db.connect();
  for (const id of [org, other]) await q("INSERT INTO organizations(id,name,country_code,default_currency,timezone,environment,feature_flags) VALUES($1,'Synthetic','TW','TWD','Asia/Taipei','live','{\"brand_v2\":true,\"brand_v3\":true,\"payment_results_v2\":true,\"notification_center_v2\":true}')", [id]);
  for (const key of ["payment_results_v2", "notification_center_v2"]) await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text,$3::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, org, other]);
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) {
    await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3,'active')", [org, USERS[role], role]);
    staff[role] = await decisionSession(db, USERS[role], "staff", role, org);
  }
  today = (await q<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date::text d"))[0].d;
});
test.after(async () => { runtime.React = react; try { await db?.end(); } finally { await clone?.cleanup(); } });

type Home = { org: string; name: string; property: string; unit: string };
async function home(of = org, name = `Synthetic ${randomUUID().slice(0, 8)}`): Promise<Home> {
  const property = (await q("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [of, name]))[0].id;
  return { org: of, name, property, unit: (await q("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'3F') RETURNING id::text", [of, property]))[0].id };
}
/** A lease with one bill of NT$1,000 for the month before this one. */
async function lease(at: Home, tenant: string, start: string, end: string, bill = "open") {
  const user = randomUUID();
  await q("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.invalid`]);
  const contact = (await q("INSERT INTO contacts(org_id,display_name,is_tenant,user_id) VALUES($1,$2,true,$3) RETURNING id::text", [at.org, tenant, user]))[0].id;
  const id = (await q("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported',$4,$5,'TWD',100000) RETURNING id::text", [at.org, at.property, at.unit, start, end]))[0].id;
  await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [at.org, id, contact]);
  const invoice = (await q("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,period_start,due_date,status) VALUES($1,$2,$3,$4,'TWD',(date_trunc('month',$5::date)-interval '1 month')::date,$5::date-20,'open') RETURNING id::text", [at.org, at.property, id, randomUUID(), today]))[0].id;
  await q("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',100000,100000)", [at.org, invoice]);
  if (bill !== "open") { // The state only: a bill is stopped or paid by its own steps, which aren't tested here.
    await q("ALTER TABLE invoices DISABLE TRIGGER USER");
    try { await q(`UPDATE invoices SET status=$2::invoice_status${bill === "paid" ? ",paid_minor=total_minor" : bill === "void" ? ",voided_at=now(),void_reason='Synthetic'" : ""} WHERE id=$1`, [invoice, bill]); }
    finally { await q("ALTER TABLE invoices ENABLE TRIGGER USER"); }
  }
  return { id, contact, user, invoice };
}
const old = (at: Home, tenant: string, bill?: string) => lease(at, tenant, "2025-01-01", days(-5), bill);
const become = (id: string, status: string) => q("UPDATE leases SET status=$2::lease_status WHERE id=$1", [id, status]);
const bill = async (id: string) => (await q<{ s: string; paid: number; left: number }>("SELECT status::text s,paid_minor::int paid,balance_minor::int \"left\" FROM invoices WHERE id=$1", [id])).map((row) => [row.s, row.paid, row.left])[0];
async function listed(session = staff.manager) {
  const list = await recordMoneyChoices(session);
  assert.ok(list.state === "ready", list.state);
  return list.choices;
}
const pay = (leaseId: string, amountMajor: number, session = staff.manager) => recordPayment(session, { leaseId, amountMajor, paidOn: today, method: "cash", last5: "", reference: "", requestId: randomUUID() });
/** What the form offers, in words. */
const options = (choices: Awaited<ReturnType<typeof listed>>) => [...renderToStaticMarkup(<AppRouterContext.Provider value={{ refresh() {} } as never}>
  <RecordMoneyForm choices={choices} today={today} cancelHref="/m/payments" endpoint="/api/flows/recordPayment" /></AppRouterContext.Provider>).matchAll(/<option[^>]*>([^<]*)<\/option>/g)].map((m) => m[1]);

test("MGT-157-AC14: a tenant has left with the last bill open; after the nightly run the lease is still listed, with 「已退租・待收」, and the money can be recorded", async () => {
  const at = await home(), left = await old(at, "Former tenant");
  await q("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [left.id, days(-3)]);
  const mine = async () => (await listed()).filter((row) => row.leaseId === left.id);
  const words = `Former tenant・3F・${at.name}`, before = await mine();
  assert.deepEqual([before.map((row) => row.ended), options(before)], [[undefined], [words]], "in force: as it was");
  await q("SELECT public.expire_formed_leases()");
  assert.deepEqual(await q("SELECT status::text FROM leases WHERE id=$1", [left.id]), [{ status: "ended" }]);
  const after = await mine();
  assert.equal(after.length, 1, "the lease that ended in the night is still listed");
  assert.deepEqual(after, [{ ...before[0], ended: true }]);
  assert.deepEqual(options(after), [`${words}・${LABEL}`]);
  // 收款 lists it only with lease_end_invoices; this list doesn't depend on that switch.
  const month = new Date(Date.parse(`${today.slice(0, 7)}-01T00:00:00Z`) - 86_400_000).toISOString().slice(0, 7);
  for (const on of [false, true]) {
    const page = await moneyMonthBills(staff.manager, { month }, { v3: async () => true, leaseEnd: async () => on });
    assert.equal(page.state, "ready"); assert.equal(JSON.stringify(page).includes(left.id), on, `收款 with the switch ${on ? "on" : "off"}`);
  }
  await assert.rejects(pay(left.id, 1001), { key: "errors.amountTooHigh" });
  await pay(left.id, 400);
  assert.deepEqual(await bill(left.invoice), ["partially_paid", 40000, 60000]);
  assert.deepEqual((await mine()).map((row) => [row.balanceMinor, row.paidMinor, row.ended]), [[60000, 40000, true]]);
  await pay(left.id, 600);
  assert.deepEqual(await bill(left.invoice), ["paid", 100000, 0]);
  assert.deepEqual(await mine(), [], "nothing owed: not listed any more");
});

test("MGT-157-AC14: ended and terminated leases with an open balance only; no paid or written-off, cancelled or never formed one, and nobody else's", async () => {
  const wanted: string[] = [], add = async (status: string, invoice?: string, at?: Home) => { const one = await old(at ?? await home(), `${status} ${invoice ?? "open"}`, invoice); await become(one.id, status); return one.id; };
  wanted.push(await add("ended"), await add("terminated"));
  const not = [await add("ended", "paid"), await add("ended", "written_off"), await add("terminated", "void"), await add("cancelled"), await add("draft"), await add("pending_signature"), await add("ended", "open", await home(other))];
  const owners = await add("ended"); // The owner collects this rent: recordPayment refuses it, so it isn't offered.
  const owner = (await q("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true) RETURNING id::text", [org]))[0].id;
  await q("INSERT INTO app.b010_lease_collectors(org_id,lease_id,collector,owner_contact_id) VALUES($1,$2,'owner',$3)", [org, owners, owner]);
  await assert.rejects(pay(owners, 100), { key: "errors.proxyOwnerConfirmRequired" });
  for (const role of ["admin", "manager", "accountant"] as const) {
    const list = await listed(staff[role]);
    assert.deepEqual(wanted.map((id) => list.find((row) => row.leaseId === id)?.ended), [true, true], role);
    assert.deepEqual(list.filter((row) => [...not, owners].includes(row.leaseId)), [], role);
  }
  assert.deepEqual(await recordMoneyChoices(staff.maintenance), { state: "forbidden" });
});

test("MGT-157-AC14: a new tenant in the same home stands first, only the former one has the words, and money for one never reaches the other's bill of the same month", async () => {
  // Several homes, so that the order can't come out right by the ids alone.
  for (let n = 0; n < 6; n++) {
    const at = await home(), former = await old(at, "Former tenant"); await become(former.id, n % 2 ? "ended" : "terminated");
    const next = await lease(at, "New tenant", days(-4), "2032-12-31"), here = (await listed()).filter((row) => row.propertyName === at.name);
    assert.deepEqual(here.map((row) => row.leaseId), [next.id, former.id]);
    assert.deepEqual(options(here), [`New tenant・3F・${at.name}`, `Former tenant・3F・${at.name}・${LABEL}`]);
    if (n > 1) continue;
    const [first, second] = n ? [former, next] : [next, former];
    await assert.rejects(pay(first.id, 1500), { key: "errors.amountTooHigh" }); // Both bills together would hold it.
    await pay(first.id, 300);
    assert.deepEqual([await bill(first.invoice), await bill(second.invoice)], [["partially_paid", 30000, 70000], ["open", 0, 100000]]);
    await pay(second.id, 1000);
    assert.deepEqual([await bill(first.invoice), await bill(second.invoice)], [["partially_paid", 30000, 70000], ["paid", 100000, 0]]);
    assert.deepEqual((await q<{ lease_id: string; n: number }>("SELECT i.lease_id::text,sum(a.amount_minor)::int n FROM payment_allocations a JOIN payments p ON p.id=a.payment_id JOIN invoices i ON i.id=a.invoice_id WHERE p.lease_id=i.lease_id AND i.lease_id=ANY($1::uuid[]) GROUP BY 1", [[first.id, second.id]])).map((row) => [row.lease_id, row.n]).sort(), [[first.id, 30000], [second.id, 100000]].sort());
  }
});

test("MGT-157-AC14: a payment for an ended lease leaves the same records as for one in force, and its result goes to its own payer", async (t) => {
  const tables = (await q<{ t: string }>("SELECT c.oid::regclass::text t FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND n.nspname IN ('app','public') ORDER BY 1")).map((row) => row.t);
  const counts = async () => (await q<{ t: string; n: number }>(tables.map((name) => `SELECT '${name.replaceAll("'", "''")}' t,count(*)::int n FROM ${name}`).join(" UNION ALL ")));
  const recorded: unknown[] = [];
  for (const status of ["active", "ended", "terminated"]) {
    const one = await old(await home(), "Synthetic tenant"); if (status !== "active") await become(one.id, status);
    const before = new Map((await counts()).map((row) => [row.t, row.n])), saved = await pay(one.id, 1000);
    const added = (await counts()).filter((row) => row.n !== before.get(row.t)).map((row) => [row.t, row.n - before.get(row.t)!]);
    const payment = await q("SELECT status::text,source::text,method::text,amount_minor::int,to_char(report_month,'YYYY-MM') report,payer_contact_id::text=$2 AS payer FROM payments WHERE id=$1", [saved.paymentId, one.contact]);
    const ledger = await q("SELECT t.kind::text,e.account::text,e.amount_minor::int amount FROM ledger_transactions t JOIN ledger_entries e ON e.transaction_id=t.id WHERE t.source_table='payments' AND t.source_id=$1 ORDER BY 2,3", [saved.paymentId]);
    const told = await q<{ kind: string; contact: string; person: string }>("SELECT o.kind,r.contact_id::text contact,r.principal_user_id::text person FROM app.b017_occurrences o JOIN app.b028_center_events e ON e.neutral_source_id=o.id JOIN app.b028_center_recipients r ON r.event_id=e.id WHERE o.payment_id=$1", [saved.paymentId]);
    assert.deepEqual(told, [{ kind: "payment_confirmed", contact: one.contact, person: one.user }], status);
    assert.ok(ledger.length > 1, status);
    recorded.push({ added, payment, ledger, bill: await bill(one.invoice) });
  }
  t.diagnostic(JSON.stringify(recorded[1]));
  assert.deepEqual(recorded[1], recorded[0], "ended"); assert.deepEqual(recorded[2], recorded[0], "terminated");
});

test("MGT-157-AC14, MGT-226: a tenant's report on an ended lease that waits is shown with its lease, asked about before recording, and can be confirmed", async () => {
  const one = await old(await home(), "Synthetic tenant"); await become(one.id, "ended");
  const report = (await q("INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by) SELECT org_id,property_id,id,$2,currency,100000,$4::date-1,'bank_transfer','12345','submitted','tenant_portal',$3 FROM leases WHERE id=$1 RETURNING id::text", [one.id, one.contact, one.user, today]))[0].id;
  assert.deepEqual((await listed()).find((row) => row.leaseId === one.id)?.reports?.map((row) => row.id), [report]);
  const page = await moneyMonthReports(staff.manager, { month: today.slice(0, 7) }, { v3: async () => true, leaseEnd: async () => false });
  assert.ok(page.state === "ready" && JSON.stringify(page).includes(report), "收款 lists the report with lease_end_invoices off");
  await assert.rejects(pay(one.id, 1000), { key: "errors.paymentReportWaiting" });
  await confirmPayment(staff.manager, report);
  assert.deepEqual(await bill(one.invoice), ["paid", 100000, 0]);
  assert.ok(!(await listed()).some((row) => row.leaseId === one.id));
});
