import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { scheduleHarness, ORG_ID, USERS, type Who } from "./r34-handover-schedule-fixtures";
import { ORG2_ID } from "./ids";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { invoiceRecordHistory, billHistoryMarks, type RecordHistory } from "./b076-record-history";
import { buildStoredConsent } from "./consent";
import { confirmPayment } from "./domain";
import { moneyMonthBills } from "./b3-money-month";
import type { Session } from "./types";

// MGT-136-AC1 (hub #336). Real gateway and wrappers on a disposable clone; never runs against the template.
const MONTH = "2030-12-01";
const TOTAL = 6080000;
let h: Awaited<ReturnType<typeof scheduleHarness>>;
const session = (who: Who, role: Session["role"], kind: Session["kind"] = "staff", org = ORG_ID): Session => ({
  userId: USERS[who], sessionId: h.sessions[who], email: "", name: "Synthetic", kind, role, orgId: org, liveOrgId: org,
  environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("signup"),
});
const admin = () => session("admin", "admin");
const ready = (r: RecordHistory) => { if (r.state !== "ready") assert.fail(r.state); return r; };
async function flag(key: string, on: boolean, global = true) {
  if (global) await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($3::text)) WHERE key=$1", [key, on, ORG_ID]);
  await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG_ID, key, on]);
}
async function issue() {
  const property = (await h.db.query("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'J32 history synthetic','TW','TWD','Asia/Taipei') RETURNING id", [ORG_ID])).rows[0].id;
  const unit = (await h.db.query("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'A','whole_unit','by_reading') RETURNING id", [ORG_ID, property])).rows[0].id;
  const lease = (await h.db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor,deposit_amount_minor,deposit_months)
    VALUES($1,$2,$3,$3,'active','imported','2030-12-16','TWD',2400000,4800000,2) RETURNING id`, [ORG_ID, property, unit])).rows[0].id;
  const payer = (await h.db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant LIMIT 1", [ORG_ID, USERS.tenant])).rows[0].id;
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, payer]);
  await h.db.query("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,'company',$3,$4)", [ORG_ID, property, USERS.admin, randomUUID()]);
  const c = await h.begin("admin");
  try {
    const preview = await h.call(c, "j32_full_bill_preview", [MONTH]) as unknown as { rows: { leaseId: string; state: string; digest: string }[] };
    const row = preview.rows.find(row => row.leaseId === lease);
    assert.equal(row?.state, "ready");
    const result = await h.call(c, "j32_full_bill_issue", [randomUUID(), lease, MONTH, row?.digest]) as unknown as { status: string; invoiceId: string };
    assert.equal(result.status, "created"); await c.query("COMMIT");
    return { invoice: result.invoiceId, property, lease, payer };
  } finally { await h.close(c); }
}
let fresh: Awaited<ReturnType<typeof issue>>, ambiguous: Awaited<ReturnType<typeof issue>>, stopped: Awaited<ReturnType<typeof issue>>;
test.before(async () => {
  h = await scheduleHarness();
  await flag("billing_previews", true); await flag("monthly_rent_posting", true);
  await flag("deposit_settlement", true);
  // Before the fixture attests MGT-170, bill history is shipped-ready and activation is blocked by J3213 only.
  assert.equal((await h.db.query("SELECT app.j32_bill_audit_ready() ready")).rows[0].ready, true);
  assert.equal((await h.db.query("SELECT app.j32_mgt170_ready() ready")).rows[0].ready, false);
  for (const { id } of (await h.db.query("SELECT DISTINCT property_id AS id FROM leases WHERE org_id=$1 AND status='active'", [ORG_ID])).rows) {
    await h.db.query("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,'company',$3,$4)", [ORG_ID, id, USERS.admin, randomUUID()]);
  }
  await assert.rejects(flag("full_bill_v1", true), { code: "J3213" });
  await enableFullBillForTest(h.db, ORG_ID);
  fresh = await issue(); ambiguous = await issue(); stopped = await issue();
  // A prior mismatching receipt makes the actual C payment decision ambiguous.
  const c = await h.begin("admin");
  try {
    const r = await h.call(c, "b011_receipt_write", [randomUUID(), ambiguous.lease, null, null, "2026-12-05", "2400000", "bank_transfer", null, false, null, null, null]);
    assert.equal(r.status, "saved"); await c.query("COMMIT");
  } finally { await h.close(c); }
  const payment = (await h.db.query(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,payer_account_last5)
    VALUES($1,$2,$3,$4,'TWD',$5,'2026-12-06','bank_transfer','submitted','tenant_portal',$6,'12345') RETURNING id`, [ORG_ID, ambiguous.property, ambiguous.lease, ambiguous.payer, TOTAL, USERS.tenant])).rows[0].id;
  await confirmPayment(admin(), payment);
  await flag("lease_end_invoices", true);
  await h.db.query("UPDATE leases SET status='ended',end_date='2030-12-31',moved_out_on=NULL WHERE id=$1", [stopped.lease]);
  const writer = await h.begin("admin");
  try {
    const r = await h.call(writer, "b124_stop_bill", [randomUUID(), stopped.lease, MONTH, "void", "Synthetic correction 0912345678", [stopped.invoice]]);
    assert.equal(r.status, "stopped"); await writer.query("COMMIT");
  } finally { await h.close(writer); }
});
test.after(async () => { await h?.cleanup(); });

// Spec-Change: MGT-136-AC1 bill 看紀錄 (hub #336): exclude routine creation-transaction entries.
test("invoice history: staff and accountant, routine creation excluded, paid change and ambiguous event are bill-specific", async () => {
  for (const role of ["admin", "manager", "accountant"] as const) {
    const s = session(role, role);
    assert.deepEqual(ready(await invoiceRecordHistory(s, fresh.invoice)).rows, []);
    const paid = ready(await invoiceRecordHistory(s, ambiguous.invoice));
    assert.ok(paid.rows.some(row => row.changes.some(change => change.field === "invoices.status" && change.to === "paid")));
    assert.ok(paid.rows.some(row => row.event === "j32_first_bill_deposit_ambiguous"));
    const voided = ready(await invoiceRecordHistory(s, stopped.invoice));
    assert.ok(voided.rows.some(row => row.reason?.includes("Synthetic correction") && !row.reason.includes("0912345678")));
    assert.ok(!voided.rows.some(row => row.event === "j32_first_bill_deposit_ambiguous"));
    assert.deepEqual(await billHistoryMarks(s, [fresh.invoice, ambiguous.invoice, stopped.invoice]), new Set([ambiguous.invoice, stopped.invoice]));
  }

  // Issue committed in issue(); make two real allowlisted changes in later, separate transactions.
  let due = (await h.db.query("SELECT due_date::text FROM invoices WHERE org_id=$1 AND id=$2", [ORG_ID, fresh.invoice])).rows[0].due_date as string;
  const changes: { field: string; from: string; to: string }[] = [];
  for (let i = 0; i < 2; i++) {
    const c = await h.begin("admin");
    try {
      await c.query("SELECT set_config('app.change_reason',$1,true)", ["Synthetic correction 0912345678"]);
      const next = (await c.query("UPDATE invoices SET due_date=due_date+1 WHERE org_id=$1 AND id=$2 RETURNING due_date::text", [ORG_ID, fresh.invoice])).rows[0].due_date as string;
      await c.query("COMMIT");
      changes.unshift({ field: "invoices.due_date", from: due, to: next });
      due = next;
    } finally { await h.close(c); }
  }
  for (const role of ["admin", "manager", "accountant"] as const) {
    const s = session(role, role);
    const history = ready(await invoiceRecordHistory(s, fresh.invoice));
    assert.equal(history.projection, role === "accountant" ? "accountant" : "staff");
    assert.deepEqual(history.rows.map(row => row.changes), changes.map(change => [change]));
    assert.ok(BigInt(history.rows[0].id) > BigInt(history.rows[1].id));
    assert.ok(history.rows.every(row => row.action === "update" && row.event === null && row.reason?.includes("Synthetic correction") && !row.reason.includes("0912345678")));
    assert.deepEqual(await billHistoryMarks(s, [fresh.invoice, ambiguous.invoice, stopped.invoice]), new Set([fresh.invoice, ambiguous.invoice, stopped.invoice]));
  }
});
test("invoice history: absent creation insert keeps later generic update; named creation event stays", async () => {
  // scheduleHarness uses a disposable clone. Bare historical invoices avoid issuance-time line updates.
  async function fixture(named: boolean) {
    await h.db.query("BEGIN");
    try {
      // Pre-audit data: audit_log is append-only, so the legacy invoice is written without row triggers (no insert entry).
      if (!named) await h.db.query("SET LOCAL session_replication_role = replica");
      const id = (await h.db.query(`INSERT INTO public.invoices
        (org_id, property_id, lease_id, invoice_number, currency, due_date, period_start, status, source)
        VALUES ($1,$2,$3,$4,'TWD','2031-02-01','2031-02-01','open','one_off') RETURNING id::text`,
        [ORG_ID, fresh.property, fresh.lease, randomUUID()])).rows[0].id as string;
      if (named) {
        // DEFAULT now() gives the named event the exact creation transaction timestamp.
        await h.db.query(`INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type)
          VALUES($1,$2,'admin','invoices',$3,'update','j32_first_bill_deposit_ambiguous')`, [ORG_ID, USERS.admin, id]);
        assert.deepEqual((await h.db.query(`SELECT count(DISTINCT occurred_at)::int n, count(*) FILTER (WHERE action='insert')::int inserts,
          count(*) FILTER (WHERE event_type='j32_first_bill_deposit_ambiguous')::int named FROM public.audit_log
          WHERE org_id=$1 AND table_name='invoices' AND row_id=$2`, [ORG_ID, id])).rows[0], { n: 1, inserts: 1, named: 1 });
      }
      await h.db.query("COMMIT");
      return id;
    } catch (error) { await h.db.query("ROLLBACK"); throw error; }
  }
  const legacy = await fixture(false), named = await fixture(true);
  assert.equal((await h.db.query(`SELECT count(*)::int n FROM public.audit_log
    WHERE org_id=$1 AND table_name='invoices' AND row_id=$2`, [ORG_ID, legacy])).rows[0].n, 0);
  assert.deepEqual(ready(await invoiceRecordHistory(admin(), legacy)).rows, []);
  assert.deepEqual(await billHistoryMarks(admin(), [legacy, named]), new Set([named]));
  const creation = ready(await invoiceRecordHistory(admin(), named));
  assert.deepEqual(creation.rows.map(row => row.event), ["j32_first_bill_deposit_ambiguous"]);
  await h.db.query("UPDATE public.invoices SET due_date='2031-02-02' WHERE org_id=$1 AND id=$2", [ORG_ID, legacy]);
  const later = ready(await invoiceRecordHistory(admin(), legacy));
  assert.ok(later.rows.some(row => row.event === null && row.action === "update" &&
    row.changes.some(change => change.field === "invoices.due_date" && change.from === "2031-02-01" && change.to === "2031-02-02")));
  assert.deepEqual(await billHistoryMarks(admin(), [legacy, named]), new Set([legacy, named]));
});

test("invoice history: requires brand_v3 but not record_history", async () => {
  await flag("record_history", false);
  assert.equal(ready(await invoiceRecordHistory(admin(), ambiguous.invoice)).kind, "invoice");
  assert.deepEqual(await billHistoryMarks(admin(), [ambiguous.invoice]), new Set([ambiguous.invoice]));
  await flag("brand_v3", false, false);
  try {
    assert.equal((await h.db.query("SELECT app.j32_flag_on($1,'full_bill_v1') AS on", [ORG_ID])).rows[0].on, true);
    assert.deepEqual(await invoiceRecordHistory(admin(), ambiguous.invoice), { state: "off" });
    assert.deepEqual(await billHistoryMarks(admin(), [ambiguous.invoice]), new Set());
  } finally { await flag("brand_v3", true, false); }
});

test("invoice history: same-org IDs of other record kinds are not invoices", async () => {
  const payment = (await h.db.query("SELECT id::text FROM public.payments WHERE org_id=$1 AND lease_id=$2 LIMIT 1", [ORG_ID, ambiguous.lease])).rows[0].id as string;
  for (const id of [payment, ambiguous.lease]) {
    assert.deepEqual(await invoiceRecordHistory(admin(), id), { state: "forbidden" });
    assert.deepEqual(await billHistoryMarks(admin(), [id]), new Set());
  }
});

// MGT-136-AC1 (hub #336; row rule agreed by Design 12/06): exercise the actual read-only TS reader (both existing SQL variants).
test("money month billInvoiceId: unique recurring invoice, void predecessor ignored, multiple or none is null", async () => {
  async function fixtureInvoice(lease: typeof fresh, source: "recurring" | "one_off", month = MONTH) {
    const invoice = (await h.db.query(`INSERT INTO public.invoices
      (org_id, property_id, lease_id, invoice_number, currency, due_date, period_start, status, source)
      VALUES ($1,$2,$3,$4,'TWD',$5,$5,'open',$6) RETURNING id::text`,
      [ORG_ID, lease.property, lease.lease, randomUUID(), month, source])).rows[0].id as string;
    await h.db.query(`INSERT INTO public.invoice_lines
      (org_id, invoice_id, line_no, charge_type, description, quantity, unit_amount_minor, amount_minor)
      VALUES ($1,$2,1,'rent','Synthetic rent',1,1000,1000)`, [ORG_ID, invoice]);
    return invoice;
  }
  const reissued = await fixtureInvoice(stopped, "recurring");
  // These fixtures test the projection of historical/manual rows, not a new issuance workflow.
  await fixtureInvoice(ambiguous, "recurring");
  await fixtureInvoice(fresh, "one_off", "2031-01-01");
  for (const leaseEnd of [true, false]) {
    const read = async (month: string) => {
      const result = await moneyMonthBills(admin(), { month }, { leaseEnd: async () => leaseEnd });
      if (result.state !== "ready") assert.fail(result.state);
      return new Map(result.rows.map(row => [row.leaseId, row.billInvoiceId]));
    };
    const dec = await read("2030-12");
    assert.equal(dec.get(fresh.lease), fresh.invoice);
    // The stopped lease is visible only through the B-124 population.
    if (leaseEnd) assert.equal(dec.get(stopped.lease), reissued);
    assert.equal(dec.get(ambiguous.lease), null);
    assert.equal((await read("2031-01")).get(fresh.lease), null);
  }
});

test("invoice history: denied roles and another company; marks contain no foreign IDs", async () => {
  for (const { id } of (await h.db.query("SELECT DISTINCT property_id AS id FROM leases WHERE org_id=$1 AND status='active'", [ORG2_ID])).rows) {
    await h.db.query("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,'company',$3,$4)", [ORG2_ID, id, USERS.coastAdmin, randomUUID()]);
  }
  for (const key of ["deposit_settlement", "full_bill_v1"]) {
    await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text,$3::text)) WHERE key=$1", [key, ORG_ID, ORG2_ID]);
  }
  await h.db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v2\":true,\"brand_v3\":true}'::jsonb WHERE id=$1", [ORG2_ID]);
  await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('deposit_settlement',true) WHERE id=$1", [ORG2_ID]);
  await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('full_bill_v1',true) WHERE id=$1", [ORG2_ID]);
  for (const s of [session("tenant", null, "tenant"), session("owner", null, "owner"), session("maintenance", "maintenance"), session("coastAdmin", "admin", "staff", ORG2_ID)]) {
    const history = await invoiceRecordHistory(s, ambiguous.invoice);
    assert.equal(history.state, "forbidden");
    assert.deepEqual(await billHistoryMarks(s, [ambiguous.invoice]), new Set());
  }
  assert.deepEqual(await invoiceRecordHistory(admin(), randomUUID()), { state: "forbidden" });
  // A genuinely marked invoice in each org: prove the mixed batch filters only by the caller's org.
  const foreign = (await h.db.query("SELECT id::text FROM public.invoices WHERE org_id=$1 LIMIT 1", [ORG2_ID])).rows[0].id as string;
  await h.db.query("UPDATE public.invoices SET due_date=due_date+1 WHERE org_id=$1 AND id=$2", [ORG2_ID, foreign]);
  const coast = session("coastAdmin", "admin", "staff", ORG2_ID);
  assert.deepEqual(await billHistoryMarks(coast, [foreign, ambiguous.invoice]), new Set([foreign]));
  assert.deepEqual(await billHistoryMarks(admin(), [foreign, ambiguous.invoice]), new Set([ambiguous.invoice]));
});
test("invoice history: SQL enforces membership and custom stmt.view for reader and marks", async () => {
  const denied = async (who: Who) => {
    for (const [name, args] of [["b076_record_history", ["invoice", ambiguous.invoice, null, 25]], ["j32_bill_history_marks", [[ambiguous.invoice]]]] as const) {
      const c = await h.begin(who);
      try { await assert.rejects(h.call(c, name, [...args], who), { code: "42501" }); }
      finally { await h.close(c); }
    }
  };
  await denied("tenant"); await denied("owner"); await denied("maintenance");
  // A vendor portal identity has no active staff membership. The gateway checks the authentic session, not a role claim.
  const vendor = randomUUID(), sid = randomUUID();
  await h.db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [vendor, `${vendor}@example.test`]);
  await h.db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [sid, vendor, randomUUID()]);
  await h.db.query("UPDATE contacts SET user_id=$2 WHERE org_id=$1 AND is_vendor AND user_id IS NULL", [ORG_ID, vendor]);
  for (const [name, args] of [["b076_record_history", ["invoice", ambiguous.invoice, null, 25]], ["j32_bill_history_marks", [[ambiguous.invoice]]]] as const) {
    const c = await h.begin("admin");
    try {
      await c.query("SELECT set_config('request.jwt.claim.sub',$1,true)", [vendor]);
      const values = [ORG_ID, ORG_ID, "live", sid, ...args];
      await assert.rejects(c.query(`SELECT app.${name}(${values.map((_, i) => '$' + (i + 1)).join(',')})`, values), { code: "42501" });
    } finally { await h.close(c); }
  }
  const role = randomUUID(), saved = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
  try {
    process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID]);
    await h.db.query("INSERT INTO platform_settings(key,value) VALUES('custom_roles',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [ORG_ID]);
    await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('custom_roles',true) WHERE id=$1", [ORG_ID]);
    await h.db.query("BEGIN");
    try {
      await h.db.query("INSERT INTO app.b017_roles(org_id,id,current_revision) VALUES($1,$2,1)", [ORG_ID, role]);
      await h.db.query("INSERT INTO app.b017_role_revisions(org_id,role_id,revision,grants,created_by) VALUES($1,$2,1,$3::text[],$4)", [ORG_ID, role, ["dash.view", "props.view", "props.edit", "leases.edit", "tenants.contact", "pay.record", "exp.add", "tickets.update", "messages.send", "reports.export"], USERS.admin]);
      await h.db.query("INSERT INTO app.b017_assignments(org_id,user_id,role_id,revision) VALUES($1,$2,$3,1) ON CONFLICT(org_id,user_id) DO UPDATE SET role_id=excluded.role_id,revision=excluded.revision", [ORG_ID, USERS.manager, role]);
      await h.db.query("COMMIT");
    } catch (error) { await h.db.query("ROLLBACK"); throw error; }
    await denied("manager");
    assert.deepEqual(await invoiceRecordHistory(session("manager", "manager"), ambiguous.invoice), { state: "forbidden" });
    assert.deepEqual(await billHistoryMarks(session("manager", "manager"), [ambiguous.invoice]), new Set());
  } finally {
    if (saved === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = saved;
    await h.db.query("UPDATE app.b017_assignments SET role_id=NULL,revision=NULL WHERE org_id=$1 AND role_id=$2", [ORG_ID, role]);
    await h.db.query("UPDATE app.b017_roles SET retired=true WHERE org_id=$1 AND id=$2", [ORG_ID, role]);
    await h.db.query("UPDATE organizations SET feature_flags=feature_flags-'custom_roles' WHERE id=$1", [ORG_ID]);
    await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',false,'allowed_org_ids','[]'::jsonb) WHERE key='custom_roles'");
  }
});

test("invoice marks: service-only ACL, pinned search_path and no public EXECUTE", async () => {
  const sig = "app.j32_bill_history_marks(uuid,uuid,text,uuid,uuid[])";
  for (const role of ["anon", "authenticated", "service_role"])
    assert.equal((await h.db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, sig])).rows[0].ok, role === "service_role");
  assert.deepEqual((await h.db.query("SELECT prosecdef,provolatile,proconfig FROM pg_proc WHERE oid=$1::regprocedure", [sig])).rows[0],
    { prosecdef: true, provolatile: "v", proconfig: ["search_path=pg_catalog, pg_temp"] });
  assert.equal((await h.db.query("SELECT count(*)::int n FROM pg_proc p, aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE p.oid=$1::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE'", [sig])).rows[0].n, 0);
});
test("invoice history keyset: descending ids, no overlap; OFF ignores all marks and reads", async () => {
  const all = ready(await invoiceRecordHistory(admin(), ambiguous.invoice));
  assert.ok(all.rows.length > 1);
  assert.deepEqual(all.rows.map(row => BigInt(row.id)), all.rows.map(row => BigInt(row.id)).sort((a,b) => a > b ? -1 : a < b ? 1 : 0));
  const rest = ready(await invoiceRecordHistory(admin(), ambiguous.invoice, { after: all.rows[0].id }));
  assert.deepEqual(rest.rows.map(row => row.id), all.rows.slice(1).map(row => row.id));
  await flag("full_bill_v1", false, false);
  assert.deepEqual(await invoiceRecordHistory(admin(), ambiguous.invoice), { state: "off" });
  assert.deepEqual(await billHistoryMarks(admin(), [ambiguous.invoice]), new Set());
});

// Existing b076-record-history.integration.test.ts regressions:
// "payment history, staff: newest first, named fields only, other flagged, reason present for the server mask"
// "lease history: admin and manager only; the accountant is 403 (decision 2)".
