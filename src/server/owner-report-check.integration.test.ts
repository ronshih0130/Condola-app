// MGT-182a on a disposable clone, with the real writers: which owner reports hold up 月結, and that everybody who is held up can go on.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { buildStoredConsent } from "./consent";
import { tx } from "./db";
import { governCustomRole } from "./b017-custom-role-governance";
import { closeStatus, monthCloseReadiness, type CloseChecks } from "./b3-month-close";
import { closeMonth, generateStatement, recordPayment, reversePayment } from "./domain";
import { createExpense, updateExpense } from "./expenses";
import { FlowError } from "./errors";
import { canRecoverStatement, ownerNetLedgerView, recordStatementVersion } from "./owner-net-ledger";
import { recordOwnerTransfer, reverseOwnerTransfer } from "./owner-transfers";
import { calculateStatement } from "./statement-calculation";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
// Three months that have ended, whatever day the test runs on.
let nov: string, dec: string, jan: string;
const insert = async (sql: string, args: unknown[]) => (await db.query<{ id: string }>(`${sql} RETURNING id::text`, args)).rows[0].id;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  delete process.env.BRAND_V2;
  const back = async (n: number) => (await db.query<{ v: string }>(
    "SELECT to_char(date_trunc('month', clock_timestamp() AT TIME ZONE 'Asia/Taipei') - make_interval(months => $1), 'YYYY-MM') AS v", [n])).rows[0].v;
  [nov, dec, jan] = [await back(3), await back(2), await back(1)];
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

/** Loaded when used, so that the other cases also run on a version without it. */
const previewEarlier = async (session: Session, owner: string, month: string) =>
  (await import("./owner-report-check").catch(() => assert.fail("nothing says which earlier report comes first"))).previewEarlierReport(session, owner, month);
const unreadKey = ({ ownerId, month }: { ownerId: string; month: string }) => `${ownerId}:${month}`;

type Flag = "statement_money_check" | "owner_net_ledger" | "monthly_report_delivery" | "owner_transfers" | "custom_roles";
async function turn(org: string, flag: Flag, on: boolean) {
  await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [org, flag, on]);
  await db.query(`INSERT INTO platform_settings(key,value) VALUES($2,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT (key) DO UPDATE SET value=jsonb_build_object('enabled',true,'allowed_org_ids',coalesce(platform_settings.value->'allowed_org_ids','[]'::jsonb)||jsonb_build_array($1::text))`, [org, flag]);
}
async function member(orgId: string, role: "admin" | "accountant"): Promise<Session> {
  const userId = randomUUID(), sessionId = randomUUID(), consent = buildStoredConsent("signup");
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [userId, `${userId}@example.test`]);
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, userId, randomUUID()]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3::org_role,'active')", [orgId, userId, role]);
  return { userId, sessionId, email: "", name: "Synthetic", kind: "staff", role, orgId, liveOrgId: orgId, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent };
}
/** A company under 3.0 with the check on, corrections on and report delivery off, as planned for the first partner. */
async function company() {
  const org = await insert("INSERT INTO organizations(name,country_code,default_currency,timezone,feature_flags) VALUES('Synthetic reports','TW','TWD','Asia/Taipei',$1::jsonb)",
    [JSON.stringify({ brand_v2: true, brand_v3: true })]);
  await turn(org, "statement_money_check", true);
  await turn(org, "owner_net_ledger", true);
  const admin = await member(org, "admin"), accountant = await member(org, "accountant");
  const owner = async (from: string, { fee = true, currency = "TWD" } = {}) => {
    const id = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,$2,true)", [org, `Synthetic owner ${randomUUID().slice(0, 8)}`]);
    if (fee) await setFee(id);
    return { id, ...(await home(id, from, currency)) };
  };
  const setFee = async (ownerId: string) => {
    const rule = await insert("INSERT INTO fee_rules(org_id,name,purpose,kind,currency,percent_bp) VALUES($1,'Synthetic fee','management_fee','percent','TWD',1000)", [org]);
    await db.query("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [org, ownerId, rule]);
  };
  /** A property with one lease and a rent bill of 10,000 for each of the three months. */
  const home = async (ownerId: string, from: string, currency = "TWD") => {
    const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW',$3,'Asia/Taipei')", [org, `Synthetic ${randomUUID().slice(0, 8)}`, currency]);
    const unit = await insert("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'A')", [org, property]);
    const tenant = await insert("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'Synthetic tenant')", [org]);
    const lease = await insert("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2025-01-01',$4,0)", [org, property, unit, currency]);
    await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, lease, tenant]);
    for (const month of [nov, dec, jan]) {
      const invoice = await insert(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,status,period_start,period_end)
        VALUES($1,$2,$3,$4,$6,$5::date,'open',$5::date,($5::date+interval '1 month - 1 day')::date)`, [org, property, lease, randomUUID(), `${month}-01`, currency]);
      await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',1000000,1000000)", [org, invoice]);
    }
    await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,$4)", [org, property, ownerId, from]);
    return { property, unit, lease };
  };
  const pay = async (lease: string, amountMajor: number, paidOn: string) =>
    (await recordPayment(accountant, { leaseId: lease, amountMajor, paidOn, last5: "12345", reference: "", requestId: randomUUID() })).paymentId;
  /** What the preview would show is what the report is made from, as on the page. */
  const issue = async (ownerId: string, month: string, by = accountant) => (await generateStatement(by, { ownerContactId: ownerId, month })).statementId;
  const correct = (statementId: string, by = accountant) => recordStatementVersion(by, { statementId, requestId: randomUUID(), reason: "Synthetic correction" });
  const close = (month: string, by = accountant, confirmed: string[] = []) => closeMonth(by, month, "", confirmed);
  const checks = async (month: string, by = accountant) => (await monthCloseReadiness(by, month))!;
  /** What 月結 says about the reports: how many aren't made, and [what, who can put it right, month] for each owner. */
  const says = async (month: string, by = accountant) => {
    const read = await checks(month, by);
    assert.equal(read.closedAt, null, `${month} is closed`);
    return { missing: read.statements, problems: read.reportProblems?.map((x) => [x.kind, x.why ? `${x.by}: ${x.why}` : x.by, x.month]), closes: closeStatus(read).enabled };
  };
  const closed = async () => (await db.query<{ m: string }>("SELECT to_char(period_month,'YYYY-MM') AS m FROM month_closes WHERE org_id=$1 ORDER BY 1", [org])).rows.map((r) => r.m);
  const amounts = (ownerId: string, month: string) => tx(accountant.userId, (client) => calculateStatement(client, org, ownerId, month), { orgId: org, environment: "live" });
  /** 屋主報表: [owner, the earlier month] of the reports nobody can make. */
  const blocked = async (month: string) => (await (await import("./owner-report-check")).blockedReports(accountant, month)).map((x) => [x.ownerId, x.before]);
  return { org, admin, accountant, blocked, owner, setFee, home, pay, issue, correct, close, checks, says, closed, amounts };
}

const refused = (key: string) => (error: unknown) => error instanceof FlowError && error.key === key;
const PENDING = refused("errors.monthClosePending"), FREE = { missing: 0, problems: [], closes: true };
/** Every amount and report of the company, to show that looking and closing change none of them. */
const books = async (org: string) => (await db.query<{ v: string }>(`SELECT md5(string_agg(x, '|' ORDER BY x)) AS v FROM (
  SELECT row_to_json(t)::text AS x FROM owner_statements t WHERE org_id=$1 UNION ALL SELECT row_to_json(t)::text FROM app.b014_statement_versions t WHERE org_id=$1
  UNION ALL SELECT row_to_json(t)::text FROM app.owner_statement_details t WHERE org_id=$1 UNION ALL SELECT row_to_json(t)::text FROM ledger_transactions t WHERE org_id=$1
  UNION ALL SELECT row_to_json(t)::text FROM ledger_entries t WHERE org_id=$1 UNION ALL SELECT row_to_json(t)::text FROM invoices t WHERE org_id=$1
  UNION ALL SELECT row_to_json(t)::text FROM payments t WHERE org_id=$1) rows`, [org])).rows[0].v;
/** A stored report whose figures no longer match it: nobody can read it. Only a repair of the data mends that. */
const spoil = (statement: string) => db.query(`BEGIN; ALTER TABLE app.owner_statement_details DISABLE TRIGGER USER;
  UPDATE app.owner_statement_details SET detail=jsonb_set(detail,'{owner_contact_id}','"unknown"') WHERE statement_id='${statement}';
  ALTER TABLE app.owner_statement_details ENABLE TRIGGER USER; COMMIT`);

test("AC1: a report that wasn't made holds the month, also with report delivery off, until it is made", async () => {
  const c = await company(), o = await c.owner(`${nov}-01`);
  await c.pay(o.lease, 10000, `${nov}-05`);
  assert.deepEqual(await c.says(nov), { missing: 1, problems: [], closes: false }, "月結 doesn't say that a report was never made");
  await assert.rejects(c.close(nov), PENDING);
  await c.issue(o.id, nov);
  assert.deepEqual(await c.says(nov), FREE);
  await c.close(nov);
  assert.deepEqual(await c.closed(), [nov]);
});

test("AC1: the fee setting that is missing is named; the administrator sets it, the report is made, the month closes", async () => {
  const c = await company(), o = await c.owner(`${nov}-01`, { fee: false });
  await c.pay(o.lease, 10000, `${nov}-05`);
  assert.deepEqual(await c.says(nov), { missing: 1, problems: [["fee", "admin", nov]], closes: false });
  assert.deepEqual((await c.says(nov, c.admin)).problems, [["fee", "me", nov]]);
  await assert.rejects(c.close(nov), PENDING);
  await c.setFee(o.id);
  await c.issue(o.id, nov);
  await c.close(nov);
});

test("AC6: an earlier month without its report comes first, and the next report starts from it", async () => {
  const c = await company(), o = await c.owner(`${nov}-01`);
  await c.pay(o.lease, 10000, `${nov}-05`);
  await c.pay(o.lease, 10000, `${dec}-05`);
  assert.deepEqual(await previewEarlier(c.accountant, o.id, dec), { month: nov, unreadable: null });
  assert.equal(await previewEarlier(c.accountant, o.id, nov), null);
  assert.deepEqual((await c.says(dec)).problems, [["earlier", "me", nov]]);
  await assert.rejects(c.issue(o.id, dec), refused("errors.earlierReportMissing"));
  await c.issue(o.id, nov);
  await c.close(nov);
  assert.equal(await previewEarlier(c.accountant, o.id, dec), null);
  assert.equal((await c.amounts(o.id, dec)).opening, "900000");
  await c.issue(o.id, dec);
  await c.close(dec);
  assert.deepEqual(await c.closed(), [nov, dec]);
});

test("AC6: a company that starts with imported leases and closed its months without reports can still finish: month by month, nothing is opened again", async () => {
  const c = await company(), o = await c.owner(`${nov}-01`);
  await turn(c.org, "statement_money_check", false);
  await c.pay(o.lease, 10000, `${nov}-05`);
  await c.pay(o.lease, 10000, `${dec}-05`);
  await c.close(nov);
  await c.close(dec);
  await turn(c.org, "statement_money_check", true);
  assert.deepEqual(await c.says(jan), { missing: 1, problems: [["earlier", "me", nov]], closes: false });
  await c.issue(o.id, nov);
  assert.deepEqual((await c.says(jan)).problems, [["earlier", "me", dec]], "the next one is named only now");
  await c.issue(o.id, dec);
  assert.deepEqual(await c.says(jan), { missing: 1, problems: [], closes: false });
  assert.equal((await c.amounts(o.id, jan)).opening, "1800000");
  await c.issue(o.id, jan);
  await c.close(jan);
  // The two older months were closed one after the other before; the last one is new.
  assert.deepEqual(await c.closed(), [nov, dec, jan]);
});

test("AC6: an owner without any money in the earlier months isn't asked for those reports", async () => {
  const c = await company(), o = await c.owner(`${nov}-01`);
  await c.pay(o.lease, 10000, `${jan}-05`);
  assert.deepEqual((await c.says(jan)).problems, []);
  await c.issue(o.id, jan);
});

test("AC9: a payment reversed after its report holds the month until the report is corrected, also when the page was open before", async () => {
  const c = await company(), o = await c.owner(`${nov}-01`), paid = await c.pay(o.lease, 10000, `${nov}-05`);
  const report = await c.issue(o.id, nov);
  assert.deepEqual(await c.says(nov), FREE, "the page as the person sees it");
  await reversePayment(c.accountant, paid, "Synthetic: bounced");
  const before = await books(c.org);
  await assert.rejects(c.close(nov), PENDING, "the old page can't close it");
  assert.deepEqual(await c.says(nov), { missing: 0, problems: [["payment", "me", nov]], closes: false });
  assert.equal(await books(c.org), before);
  // Corrected in another tab; then the page that is still open closes the month.
  await c.correct(report);
  await c.close(nov);
  assert.deepEqual(await c.closed(), [nov]);
});

test("AC9: only the earliest report is named; correcting it shows the next one, which starts from it", async () => {
  const c = await company(), o = await c.owner(`${nov}-01`), paid = await c.pay(o.lease, 10000, `${nov}-05`);
  await c.pay(o.lease, 10000, `${dec}-05`);
  const [first, second] = [await c.issue(o.id, nov), await c.issue(o.id, dec)];
  await c.close(nov);
  await reversePayment(c.accountant, paid, "Synthetic: bounced");
  assert.deepEqual((await c.says(dec)).problems, [["payment", "me", nov]], "the closed month's report first");
  assert.equal((await c.checks(dec)).reportProblems?.[0].statementId, first, "「去更正」 opens that report");
  await c.correct(first);
  assert.deepEqual((await c.says(dec)).problems, [["opening", "me", dec]]);
  await assert.rejects(c.close(dec), PENDING);
  await c.correct(second);
  assert.deepEqual(await c.says(dec), FREE);
  await c.close(dec);
  assert.equal((await c.amounts(o.id, jan)).opening, "900000", "only December's money is left");
  assert.deepEqual(await c.closed(), [nov, dec]);
});

test("AC9: a transfer to the owner recorded or reversed after the report holds the month until the report is corrected", async () => {
  const c = await company(), o = await c.owner(`${nov}-01`);
  await turn(c.org, "owner_transfers", true);
  await c.pay(o.lease, 10000, `${nov}-05`);
  const report = await c.issue(o.id, nov), scope = { userId: c.accountant.userId, orgId: c.org, liveOrgId: c.org, environment: "live" as const }, transfer = randomUUID();
  assert.equal((await recordOwnerTransfer(c.accountant, { requestId: transfer, propertyId: o.property, ownerId: o.id, effectiveDate: `${nov}-20`, amount: "3000", reference: "", expectedCurrency: "TWD", expectedMinorUnit: 2 }, scope)).state, "recorded");
  assert.deepEqual(await c.says(nov), { missing: 0, problems: [["transfer", "me", nov]], closes: false });
  await assert.rejects(c.close(nov), PENDING);
  await c.correct(report);
  assert.deepEqual(await c.says(nov), FREE);
  assert.equal((await c.amounts(o.id, dec)).opening, "600000");
  assert.equal((await reverseOwnerTransfer(c.accountant, { requestId: randomUUID(), originalId: transfer, effectiveDate: `${nov}-25`, reason: "Synthetic: returned" }, scope)).state, "reversed");
  assert.deepEqual((await c.says(nov)).problems, [["transfer", "me", nov]]);
  await c.correct(report);
  await c.close(nov);
  assert.equal((await c.amounts(o.id, dec)).opening, "900000");
});

test("case 10: a person whose role may not make reports is told who does it, and the month waits for that person", async () => {
  const c = await company(), [made, unmade] = [await c.owner(`${nov}-01`), await c.owner(`${nov}-01`)], paid = await c.pay(made.lease, 10000, `${nov}-05`);
  const report = await c.issue(made.id, nov), before = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([c.org]);
  try {
    await turn(c.org, "custom_roles", true);
    const closer = await member(c.org, "accountant");
    const { roleId } = await governCustomRole(c.admin, { operation: "create", grants: ["month.close", "stmt.view", "bank.reconcile", "exp.add", "pay.record"], requestId: randomUUID() });
    const memberId = (await db.query<{ id: string }>("SELECT id::text FROM org_members WHERE org_id=$1 AND user_id=$2", [c.org, closer.userId])).rows[0].id;
    await governCustomRole(c.admin, { operation: "assign", roleId: roleId!, memberId, requestId: randomUUID() });
    await reversePayment(c.accountant, paid, "Synthetic: bounced");
    const says = await c.says(nov, closer);
    assert.deepEqual([says.missing, says.problems?.sort(), says.closes], [1, [["missing", "colleague", nov], ["payment", "colleague", nov]], false]);
    await assert.rejects(c.close(nov, closer), PENDING);
    await c.correct(report);
    await c.issue(unmade.id, nov, c.admin);
    assert.deepEqual(await c.says(nov, closer), FREE);
    await c.close(nov, closer);
  } finally { if (before === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = before; }
});

test("cases 9 and 11: what nobody in the company can put right only warns, and the month closes", async () => {
  const c = await company(), mixed = await c.owner(`${nov}-01`), o = await c.owner(`${nov}-01`), paid = await c.pay(o.lease, 10000, `${nov}-05`);
  await c.home(mixed.id, `${nov}-01`, "USD");
  await c.issue(o.id, nov);
  await turn(c.org, "owner_net_ledger", false);
  await reversePayment(c.accountant, paid, "Synthetic: bounced");
  const says = await c.says(nov);
  assert.deepEqual([says.missing, says.problems?.sort(), says.closes], [0, [["mixed", "nobody", nov], ["payment", "nobody: off", nov]], true]);
  await c.close(nov);
  // Corrections come back: the next month asks for that report first.
  await turn(c.org, "owner_net_ledger", true);
  assert.deepEqual((await c.says(dec)).problems?.filter(([kind]) => kind !== "mixed"), [["payment", "me", nov]]);
});

test("case 13: a report nobody can read is confirmed by the person who closes the month, for exactly the owners they saw", async () => {
  const c = await company(), [first, second] = [await c.owner(`${nov}-01`), await c.owner(`${nov}-01`)];
  const reports = [await c.issue(first.id, nov), await c.issue(second.id, nov)], keys = [first, second].map((o) => unreadKey({ ownerId: o.id, month: nov }));
  await spoil(reports[0]);
  assert.deepEqual(await c.says(nov), { missing: 0, problems: [["unreadable", "nobody", nov]], closes: true });
  const UNREAD = refused("errors.reportsUnread");
  await assert.rejects(c.close(nov), UNREAD, "without the tick");
  await assert.rejects(c.close(nov, c.accountant, [keys[1]]), UNREAD, "a tick for somebody else");
  await spoil(reports[1]);
  await assert.rejects(c.close(nov, c.accountant, [keys[0]]), UNREAD, "the second one became unreadable after the page was opened");
  assert.deepEqual(await c.closed(), [], "a refusal leaves nothing behind");
  await c.close(nov, c.accountant, keys);
  const kept = (await db.query("SELECT closed_by::text AS who, created_at IS NOT NULL AS at, unread_reports AS reports FROM month_closes WHERE org_id=$1", [c.org])).rows[0];
  assert.deepEqual([kept.who, kept.at], [c.accountant.userId, true]);
  assert.deepEqual(kept.reports.map((x: { owner: string }) => x.owner).sort(), [first.id, second.id].sort());
  assert.ok(kept.reports.every((x: { month: string }) => x.month === nov));
});

test("case 13: a corrected report nobody can read holds the month while it can be corrected again; when it can't, nobody is asked for the reports after it", async () => {
  const c = await company(), o = await c.owner(`${nov}-01`), key = unreadKey({ ownerId: o.id, month: nov });
  await c.pay(o.lease, 10000, `${nov}-05`);
  await c.pay(o.lease, 10000, `${dec}-05`);
  const report = await c.issue(o.id, nov);
  await c.correct(report);
  await spoil(report);
  assert.equal(await canRecoverStatement(c.accountant, report), true, "its page offers the correction");
  assert.deepEqual(await c.says(nov), { missing: 0, problems: [["unreadable", "me", nov]], closes: false });
  await assert.rejects(c.close(nov, c.accountant, [key]), PENDING, "a tick is no way around it");
  assert.deepEqual((await c.says(dec)).problems, [["unreadable", "me", nov]]);
  const first = { month: nov, unreadable: { statementId: report, fixable: true } };
  for (const month of [dec, jan]) assert.deepEqual(await previewEarlier(c.accountant, o.id, month), first);
  await assert.rejects(c.issue(o.id, dec), refused("errors.earlierReportMissing"));
  // Corrections off: nobody can put it right, nor make December's report, which starts from it. Both months close with the tick.
  await turn(c.org, "owner_net_ledger", false);
  assert.equal(await canRecoverStatement(c.accountant, report), false);
  const warned = { missing: 0, problems: [["unreadable", "nobody", nov]], closes: true }, UNREAD = refused("errors.reportsUnread");
  assert.deepEqual(await c.says(nov), warned);
  await assert.rejects(c.close(nov), UNREAD);
  await c.close(nov, c.accountant, [key]);
  assert.deepEqual([await c.says(dec), (await c.checks(dec)).reportProblems?.map((x) => x.missing)], [warned, [dec]]);
  assert.deepEqual([await c.blocked(nov), await c.blocked(dec)], [[], [[o.id, nov]]]);
  // Every other report that is missing still holds the month, and only for this owner is it a warning.
  const other = await c.owner(`${dec}-01`);
  await c.pay(other.lease, 10000, `${dec}-06`);
  assert.deepEqual([(await c.says(dec)).missing, (await c.says(dec)).closes, await c.blocked(dec)], [1, false, [[o.id, nov]]]);
  await assert.rejects(c.close(dec, c.accountant, [key, `${key}:${dec}`]), PENDING);
  await c.issue(other.id, dec);
  // Each of the two has a tick of its own.
  await assert.rejects(c.close(dec, c.accountant, [key]), UNREAD);
  await assert.rejects(c.close(dec, c.accountant, [`${key}:${dec}`]), UNREAD);
  // The page is open; November can be corrected again before the button is pressed. Then December's report holds the month as before.
  await turn(c.org, "owner_net_ledger", true);
  await assert.rejects(c.close(dec, c.accountant, [key, `${key}:${dec}`]), PENDING, "decided again at the close");
  assert.deepEqual([await c.says(dec), await c.blocked(dec)], [{ missing: 1, problems: [["unreadable", "me", nov]], closes: false }, []]);
  await turn(c.org, "owner_net_ledger", false);
  await c.close(dec, c.accountant, [key, `${key}:${dec}`]);
  const name = (await db.query<{ v: string }>("SELECT display_name AS v FROM contacts WHERE id=$1", [o.id])).rows[0].v;
  assert.deepEqual((await db.query("SELECT closed_by::text AS who, unread_reports AS unread, missing_reports AS missing FROM month_closes WHERE org_id=$1 ORDER BY period_month", [c.org])).rows, [
    { who: c.accountant.userId, unread: [{ owner: o.id, month: nov }], missing: null },
    { who: c.accountant.userId, unread: [{ owner: o.id, month: nov }], missing: [{ owner: o.id, name, month: dec, before: nov }] }]);
  assert.deepEqual((await c.says(jan)).problems, [["unreadable", "nobody", nov]], "December's report isn't asked for in January either");
  for (const month of [dec, jan]) {
    assert.deepEqual(await previewEarlier(c.accountant, o.id, month), { ...first, unreadable: { statementId: report, fixable: false } });
    await assert.rejects(c.issue(o.id, month), refused("errors.earlierReportMissing"));
  }
  // Corrections back on: November first, then December, then January.
  await turn(c.org, "owner_net_ledger", true);
  assert.equal((await c.correct(report)).state, "recorded");
  assert.deepEqual((await c.says(jan)).problems, [["earlier", "me", dec]]);
  await c.issue(o.id, dec);
  await c.issue(o.id, jan);
  await c.issue(other.id, jan);
  await c.close(jan);
});

test("case 13: an original report nobody can read doesn't stop the next one, whose opening balance is stored by itself", async () => {
  const c = await company(), o = await c.owner(`${nov}-01`);
  await c.pay(o.lease, 10000, `${nov}-05`);
  await c.pay(o.lease, 10000, `${dec}-05`);
  const report = await c.issue(o.id, nov);
  await c.close(nov);
  await spoil(report);
  assert.equal(await previewEarlier(c.accountant, o.id, dec), null);
  assert.deepEqual(await c.says(dec), { missing: 1, problems: [["unreadable", "nobody", nov]], closes: false });
  await c.issue(o.id, dec);
  await c.close(dec, c.accountant, [unreadKey({ ownerId: o.id, month: nov })]);
});

test("AC9: after a payment is reversed, another payment on the bill may pay for the rent instead of the deposit: that report is named too", async () => {
  const c = await company(), [o, same] = [await c.owner(`${nov}-01`), await c.owner(`${nov}-01`)];
  // One bill of 10,000 rent and 10,000 deposit, and one of 20,000 rent. Two payments each; a repair of 15,000 keeps November's closing balance.
  const bill = async (lease: string, type: string) => db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
    SELECT org_id,id,2,$2,'Synthetic',1000000,1000000 FROM invoices WHERE lease_id=$1 AND period_start=$3::date`, [lease, type, `${nov}-01`]);
  await bill(o.lease, "deposit");
  await bill(same.lease, "rent");
  const made: Record<string, { first: string; nov: string; dec: string }> = {};
  for (const { id, lease, property } of [o, same]) {
    const first = await c.pay(lease, 10000, `${nov}-05`);
    await createExpense(c.accountant, { propertyId: property, category: "repair", amountText: "15000", incurredOn: `${nov}-10`, requestId: randomUUID() });
    await c.pay(lease, 10000, `${dec}-05`);
    made[id] = { first, nov: await c.issue(id, nov), dec: await c.issue(id, dec) };
  }
  await c.close(nov);
  assert.deepEqual(await c.says(dec), FREE);
  const before = (await c.amounts(o.id, jan)).opening;
  for (const { id } of [o, same]) {
    await reversePayment(c.accountant, made[id].first, "Synthetic: bounced");
    await c.correct(made[id].nov);
  }
  const { problems } = await c.checks(dec).then((read) => ({ problems: read.reportProblems! }));
  assert.deepEqual(problems.map((x) => [x.ownerId, x.kind, x.by, x.month]), [[o.id, "payment", "me", dec]], "December's report counts a deposit that is rent now, and nothing says so");
  await assert.rejects(c.close(dec), PENDING);
  // Corrections off: it is found all the same, and only warns.
  await turn(c.org, "owner_net_ledger", false);
  assert.deepEqual((await c.says(dec)).problems, [["payment", "nobody: off", dec]]);
  await turn(c.org, "owner_net_ledger", true);
  await c.correct(made[o.id].dec);
  assert.deepEqual(await c.says(dec), FREE, "the reversed payment is still on the bill, and the report fits");
  assert.equal(BigInt((await c.amounts(o.id, jan)).opening) - BigInt(before), BigInt(900000), "10,000 rent less 10% fee");
  await c.close(dec);
});

test("cases 9 and 11: amounts that can't be worked out only warn, and two currencies are named once, for the earliest month", async () => {
  const c = await company(), o = await c.owner(`${nov}-01`), paid = await c.pay(o.lease, 10000, `${dec}-05`);
  await c.issue(o.id, dec);
  await c.issue(o.id, nov).then(() => c.close(nov));
  // From December on this owner has a property in another currency as well, so December's report can't be calculated again.
  const usd = await c.home(o.id, `${dec}-01`, "USD");
  await c.pay(usd.lease, 100, `${dec}-06`);
  await reversePayment(c.accountant, paid, "Synthetic: bounced");
  const found = [["mixed", "nobody", dec], ["payment", "nobody: amounts", dec]];
  assert.deepEqual(await c.says(dec).then((x) => [x.missing, x.problems?.sort(), x.closes]), [0, found, true]);
  assert.deepEqual((await c.says(jan)).problems?.sort(), found, "January has two currencies too");
  await c.close(dec);
});

test("AC1: an earlier month without its report and without a fee setting names the administrator", async () => {
  const c = await company(), o = await c.owner(`${nov}-01`, { fee: false });
  await c.pay(o.lease, 10000, `${nov}-05`);
  assert.deepEqual((await c.says(dec)).problems, [["fee", "admin", nov]]);
  assert.deepEqual((await c.says(dec, c.admin)).problems, [["fee", "me", nov]]);
  await c.setFee(o.id);
  assert.deepEqual((await c.says(dec)).problems, [["earlier", "me", nov]]);
});

test("an expense in a report can't be moved into or out of the utilities, which are paid from other money; another category is only a name", async () => {
  const c = await company(), o = await c.owner(`${nov}-01`), draft = { propertyId: o.property, amountText: "1000", incurredOn: `${nov}-10` };
  const [repair, utility] = await Promise.all(["repair", "utility"].map((category) => createExpense(c.accountant, { ...draft, category, requestId: randomUUID() })));
  await updateExpense(c.accountant, repair.expenseId, { ...draft, category: "utility" });
  await updateExpense(c.accountant, repair.expenseId, { ...draft, category: "repair" });
  await c.issue(o.id, nov);
  const before = await books(c.org), LOCKED = refused("errors.expenseLocked");
  await assert.rejects(updateExpense(c.accountant, repair.expenseId, { ...draft, category: "utility" }), LOCKED);
  await assert.rejects(updateExpense(c.accountant, utility.expenseId, { ...draft, category: "repair" }), LOCKED);
  await updateExpense(c.accountant, repair.expenseId, { ...draft, category: "cleaning" });
  assert.equal(await books(c.org), before);
  assert.deepEqual((await db.query("SELECT category FROM expenses WHERE org_id=$1 ORDER BY category", [c.org])).rows.map((row) => row.category), ["cleaning", "utility"]);
});

test("a tick for a report that can be read after all isn't kept", async () => {
  const c = await company(), o = await c.owner(`${nov}-01`);
  await c.issue(o.id, nov);
  await c.close(nov, c.accountant, [unreadKey({ ownerId: o.id, month: nov })]);
  assert.deepEqual((await db.query("SELECT unread_reports, missing_reports FROM month_closes WHERE org_id=$1", [c.org])).rows, [{ unread_reports: null, missing_reports: null }]);
});

test("looking and closing change no amount, no balance and no existing report", async () => {
  const c = await company(), o = await c.owner(`${nov}-01`);
  await c.pay(o.lease, 10000, `${nov}-05`);
  await c.issue(o.id, nov);
  const before = await books(c.org), opening = await c.amounts(o.id, dec);
  await c.says(nov);
  await previewEarlier(c.accountant, o.id, dec);
  await c.close(nov);
  assert.equal(await books(c.org), before);
  assert.deepEqual(await c.amounts(o.id, dec), opening);
});

test("with the switch off everything is as before: no question, no refusal, and it can be turned off at any time", async () => {
  const c = await company(), o = await c.owner(`${nov}-01`), paid = await c.pay(o.lease, 10000, `${nov}-05`);
  const report = await c.issue(o.id, nov);
  await c.pay(o.lease, 10000, `${jan}-05`);
  await reversePayment(c.accountant, paid, "Synthetic: bounced");
  await spoil(report);
  await assert.rejects(c.close(nov));
  await turn(c.org, "statement_money_check", false);
  const read: CloseChecks = await c.checks(nov);
  assert.deepEqual([read.statements, read.reportProblems, read.undelivered, closeStatus(read).enabled], ["off", undefined, undefined, true]);
  await c.close(nov);
  assert.deepEqual((await db.query("SELECT unread_reports, missing_reports FROM month_closes WHERE org_id=$1", [c.org])).rows, [{ unread_reports: null, missing_reports: null }]);
  const other = await c.owner(`${nov}-01`);
  await c.pay(other.lease, 10000, `${dec}-05`);
  await c.issue(other.id, jan);
});

test("one company never sees another's reports, and only signed-in staff may ask", async () => {
  const c = await company(), theirs = await company(), o = await theirs.owner(`${nov}-01`), paid = await theirs.pay(o.lease, 10000, `${nov}-05`);
  await theirs.issue(o.id, nov);
  await reversePayment(theirs.accountant, paid, "Synthetic: bounced");
  assert.deepEqual(await c.says(nov), FREE);
  await assert.rejects(tx(c.accountant.userId, (client) => client.query("SELECT * FROM app.owner_report_changes($1,$2::date)", [theirs.org, `${nov}-01`]), { orgId: c.org, environment: "live" }));
  const { rows } = await db.query(`SELECT p.prosecdef AS definer, array_to_string(p.proconfig,' ') AS config,
    ARRAY(SELECT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END FROM aclexplode(p.proacl) a WHERE a.grantee<>p.proowner) AS runs
    FROM pg_proc p WHERE p.oid='app.owner_report_changes(uuid,date)'::regprocedure`);
  assert.deepEqual(rows, [{ definer: true, config: "search_path=pg_catalog, pg_temp", runs: ["authenticated"] }]);
});

test("the report of a closed month can be corrected in the app, start to end, and the month stays closed", async () => {
  const c = await company(), o = await c.owner(`${nov}-01`), paid = await c.pay(o.lease, 10000, `${nov}-05`);
  const report = await c.issue(o.id, nov);
  await c.close(nov);
  assert.deepEqual(await c.closed(), [nov]);
  assert.equal((await c.amounts(o.id, dec)).opening, "900000", "10,000 rent less 10% fee");
  await reversePayment(c.accountant, paid, "Synthetic: bounced");
  const before = await ownerNetLedgerView(c.accountant, report);
  assert.equal(before?.canRecord, true, "the report's page offers the correction");
  assert.equal((await c.correct(report)).state, "recorded");
  const after = await ownerNetLedgerView(c.accountant, report);
  assert.deepEqual([after?.latest?.version_no, after?.latest?.snapshot.closing_minor], [2, "0"]);
  assert.equal((await c.amounts(o.id, dec)).opening, "0", "the next report starts from the corrected one");
  assert.deepEqual(await c.closed(), [nov], "nothing was opened again");
});
