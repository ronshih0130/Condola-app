import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { nextMonth, termsApplyFrom, type ImportedLeaseFacts, type ImportedLeaseForm } from "@/lib/imported-lease-terms";
import { readBillPreview } from "./b169-bills";
import { buildStoredConsent } from "./consent";
import { tx } from "./db";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { ORG2_ID } from "./ids";
import { commitImportBatch } from "./import-batch";
import { correctImportedLease, importedLeaseFormOn } from "./imported-lease-terms";
import { readMgt180Lease } from "./mgt180-lease-page";
import { readFullBillPreview } from "./j32-full-bill-preview";
import { writeMonthlyRent } from "./monthly-rent-writer";
import { centerSessionOpen, centerSessionPage } from "./notification-center";
import { sessionLanding } from "./b064-notification-landing";
import { requireOrgScope } from "./org-guard";
import { ORG_ID, USERS, scheduleHarness } from "./r34-handover-schedule-fixtures";
import type { Session } from "./types";

let h: Awaited<ReturnType<typeof scheduleHarness>>, admin: Session;
const phone = () => "09" + Math.floor(1e7 + Math.random() * 8e7);
const START = "2025-05-01", END = "2032-12-31";

test.before(async () => {
  h = await scheduleHarness();
  admin = { userId: USERS.admin, sessionId: h.sessions.admin, email: "staff@example.com", name: "Synthetic", kind: "staff",
    role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian",
    leaseId: null, consent: buildStoredConsent("signup") };
  for (const key of ["billing_previews", "monthly_rent_posting", "deposit_settlement"]) {
    await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)) WHERE key=$1", [key, ORG_ID]);
    await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
  }
});
test.after(async () => { await h?.cleanup(); });

const one = async (sql: string, args: unknown[]) => (await h.db.query(sql, args)).rows[0];
const saved = (id: string) => one(`SELECT rent_amount_minor::text rent, deposit_amount_minor::text deposit, deposit_months::text months, start_date::text AS start,
  end_date::text AS "end", due_day::int due, deposit_hold hold, status::text, esign_status::text esign, deposit_override_reason why FROM leases WHERE id=$1`, [id]);
const bills = async (id: string) => (await h.db.query(`SELECT i.total_minor::text total, i.due_date::text due, i.period_start::text AS start, i.status::text
  FROM invoices i WHERE i.lease_id=$1 ORDER BY i.period_start`, [id])).rows;
async function lease(over: Record<string, string> = {}, not: string = randomUUID()) {
  const name = "Import " + randomUUID();
  const result = await commitImportBatch(admin, { fileName: "existing.xlsx", rows: [{ line: 2, propertyName: name,
    address: "台北市大安區測試路" + name, ownerName: "屋主" + name, ownerEmail: "", rentalMode: "整層", unitLabel: "5F", rent: "10000",
    tenantName: "合成租客", tenantPhone: phone(), startDate: START, endDate: END, deposit: "20000", dueDay: "5", ...over }] });
  assert.deepEqual(result.errors, []);
  return (await one("SELECT l.id FROM leases l JOIN properties p ON p.id=l.property_id WHERE p.name=$1 AND l.id<>$2", [over.propertyName ?? name, not])).id as string;
}
async function form(id: string): Promise<ImportedLeaseForm> {
  const read = await tx(admin.userId, client => importedLeaseFormOn(client, ORG_ID, id), requireOrgScope(admin), { isolation: "repeatable read", readOnly: true });
  assert.ok(read);
  return read;
}
const facts = async (id: string): Promise<ImportedLeaseFacts> => (await form(id)).facts;
function change(id: string, f: ImportedLeaseFacts, over: Partial<Parameters<typeof correctImportedLease>[1]> = {}) {
  return { leaseId: id, version: f.version, reason: "匯入時填錯", depositReason: "", idempotencyKey: randomUUID(),
    rentMinor: f.rentMinor, depositMinor: f.depositMinor, startDate: f.startDate, endDate: f.endDate, dueDay: f.dueDay, ...over };
}
async function bill(id: string, month: string) {
  const preview = await readBillPreview(admin, month);
  assert.equal(preview.state, "ready");
  const row = preview.rows.find(x => x.leaseId === id);
  assert.ok(row && row.state === "ready" && row.digest);
  return writeMonthlyRent(admin, { leaseId: id, requestId: randomUUID(), expectedDigest: row.digest, month });
}

test("MGT-201-AC2/3/5: every term is saved at once, with who, old, new and the reason, and no bill is made", async () => {
  const id = await lease(), { facts: f, ...rest } = await form(id);
  assert.deepEqual([rest.paper, rest.fullBill, rest.joined, rest.policy.regionalEnabled], [false, false, { tenant: false, owner: false }, false]);
  assert.deepEqual([f.billed, f.billedMonth, f.rentMonths, f.blocked, f.depositHeld, f.depositDecides], [false, null, [], null, true, true]);
  const input = change(id, f, { rentMinor: 1350000, depositMinor: 2000000, startDate: "2025-06-01", endDate: "2033-05-31", dueDay: 28 });
  assert.deepEqual(await correctImportedLease(admin, input), { state: "saved", depositWarn: false });
  const after = await saved(id);
  assert.deepEqual(after, { rent: "1350000", deposit: "2000000", months: null, start: "2025-06-01", end: "2033-05-31", due: 28,
    hold: "pending", status: "active", esign: "imported", why: null });
  assert.deepEqual(await bills(id), []);
  const audit = () => h.db.query(`SELECT actor_user_id AS who, reason, old_row->>'rent_amount_minor' AS was, new_row->>'rent_amount_minor' AS now
    FROM audit_log WHERE table_name='leases' AND row_id=$1 AND action='update' AND request_id LIKE 'mgt201:%'`, [id]);
  assert.deepEqual((await audit()).rows, [{ who: USERS.admin, reason: "匯入時填錯", was: "1000000", now: "1350000" }]);
  // A second press with the same key answers the same and writes nothing; other values under that key are refused.
  assert.deepEqual(await correctImportedLease(admin, input), { state: "saved", depositWarn: false });
  assert.deepEqual(await correctImportedLease(admin, { ...input, rentMinor: 1400000 }), { state: "stale" });
  assert.deepEqual(await correctImportedLease(admin, { ...input, leaseId: id.toUpperCase() }), { state: "saved", depositWarn: false });
  assert.equal((await audit()).rowCount, 1);
  assert.deepEqual(await saved(id), after);
});

test("MGT-201-AC2/4: after bills, the start is locked, the end is bounded, and the new rent and day reach only later bills", async () => {
  const id = await lease(), first = (await facts(id)).entryMonth, second = nextMonth(first), third = nextMonth(second), fourth = nextMonth(third);
  assert.equal((await bill(id, second)).status, "created");
  const before = await bills(id), f = await facts(id);
  assert.deepEqual(f.rentMonths, [second]);
  assert.deepEqual(termsApplyFrom(f, f.startDate), { applies: "from", month: third, gaps: [first] });
  assert.deepEqual(await correctImportedLease(admin, change(id, f, { startDate: "2025-06-01" })), { state: "fields", problems: [{ field: "startDate", why: "billed" }] });
  assert.equal(f.billedMonth, second);
  assert.deepEqual(await correctImportedLease(admin, change(id, f, { endDate: `${first}-28` })),
    { state: "fields", problems: [{ field: "endDate", why: "beforeBilled", month: second }] });
  assert.deepEqual(await correctImportedLease(admin, change(id, f, { rentMinor: 1100000, dueDay: 10 })), { state: "saved", depositWarn: false });
  assert.deepEqual(await bills(id), before);
  for (const month of [first, third]) assert.equal((await bill(id, month)).status, "created");
  assert.deepEqual((await bills(id)).map(b => [b.start, b.total, b.due]), [
    [`${first}-01`, "1100000", `${first}-10`], [`${second}-01`, "1000000", `${second}-05`], [`${third}-01`, "1100000", `${third}-10`]]);
  assert.deepEqual(termsApplyFrom(await facts(id), START), { applies: "from", month: fourth, gaps: [] });
});

test("MGT-201-AC7: a bill made after the form was opened, or a second person, refuses the save", async () => {
  const id = await lease(), f = await facts(id);
  assert.equal((await bill(id, f.entryMonth)).status, "created");
  assert.deepEqual(await correctImportedLease(admin, change(id, f, { rentMinor: 1100000 })), { state: "stale" });
  const now = await facts(id);
  const both = await Promise.all([1100000, 1200000].map(rentMinor => correctImportedLease(admin, change(id, now, { rentMinor }))));
  assert.deepEqual(both.map(r => r.state).sort(), ["saved", "stale"]);
});

test("MGT-201-AC7: a bill and a correction at the same moment never leave a bill the person didn't see", async () => {
  for (let i = 0; i < 4; i++) {
    const id = await lease(), f = await facts(id);
    const preview = await readBillPreview(admin, f.entryMonth);
    assert.equal(preview.state, "ready");
    const row = preview.rows.find(x => x.leaseId === id);
    assert.ok(row && row.state === "ready" && row.digest);
    const [made, corrected] = await Promise.all([
      writeMonthlyRent(admin, { leaseId: id, requestId: randomUUID(), expectedDigest: row.digest, month: f.entryMonth }),
      correctImportedLease(admin, change(id, f, { rentMinor: 1100000 }))]);
    const outcome = [made.status, corrected.state, (await saved(id)).rent, (await bills(id)).map(b => b.total).join()].join(" ");
    assert.ok(["created stale 1000000 1000000", "rejected_conflict saved 1100000 "].includes(outcome), outcome);
  }
});

test("MGT-201-AC8: a corrected start date decides the deposit again; a recorded deposit, a renewal or earlier evidence keeps the answer", async () => {
  const move = async (id: string, startDate: string) => {
    assert.deepEqual(await correctImportedLease(admin, change(id, await facts(id), { startDate })), { state: "saved", depositWarn: false });
    return (await saved(id)).hold;
  };
  const id = await lease({ startDate: "2031-01-01" });
  assert.equal((await saved(id)).hold, null);
  assert.equal(await move(id, "2031-02-01"), null);
  assert.equal(await move(id, START), "pending");
  assert.equal(await move(id, "2031-01-01"), null);
  assert.equal(await move(id, START), "pending", "back to a past date asks again");

  // A deposit that was recorded: the first answer stays.
  const recorded = await lease(), c = await h.begin();
  try {
    assert.equal((await h.call(c, "b011_receipt_write", [randomUUID(), recorded, null, null, "2026-12-05", "2000000", null, null, false, null, null, "0"])).status, "saved");
    await c.query("COMMIT");
  } finally { await h.close(c); }
  assert.equal((await facts(recorded)).depositDecides, false);
  assert.equal(await move(recorded, "2031-01-01"), "covered");

  // An earlier lease of the same tenant in the same room: held although it starts later, and it stays held.
  const tel = phone(), shared = { propertyName: "Import " + randomUUID(), ownerName: "屋主" + randomUUID(), tenantPhone: tel, tenantName: "合成租客" };
  const earlier = await lease({ ...shared, address: "台北市大安區舊約路" + tel, startDate: START, endDate: "2030-12-31" });
  const next = await lease({ ...shared, address: "台北市大安區舊約路" + tel, startDate: "2031-01-01" }, earlier);
  assert.equal((await saved(next)).hold, "pending");
  assert.deepEqual([(await facts(next)).depositDecides, (await facts(next)).otherLease, (await facts(recorded)).otherLease], [false, true, false]);
  assert.equal(await move(next, "2031-01-15"), "pending");

  const fns = (await h.db.query(`SELECT proname, prosecdef, proconfig::text AS config, has_function_privilege('authenticated', oid, 'EXECUTE') a,
    has_function_privilege('anon', oid, 'EXECUTE') b, has_function_privilege('service_role', oid, 'EXECUTE') c FROM pg_proc
    WHERE oid IN ('app.mgt185a_stamp()'::regprocedure,'app.mgt201_deposit_decides(uuid,uuid)'::regprocedure,'app.mgt201_lease_facts(uuid,uuid)'::regprocedure) ORDER BY 1`)).rows;
  const locked = { prosecdef: true, config: '{"search_path=pg_catalog, pg_temp"}', a: false, b: false };
  assert.deepEqual(fns, [{ proname: "mgt185a_stamp", ...locked, c: false }, { proname: "mgt201_deposit_decides", ...locked, c: false },
    { proname: "mgt201_lease_facts", ...locked, c: true }]);
});

test("MGT-201-AC3: the deposit is an amount; above two months it needs a reason, also when only the rent went down", async () => {
  const id = await lease(), f = await facts(id);
  for (const over of [{ rentMinor: 900000 }, { depositMinor: 2000100 }]) assert.equal((await correctImportedLease(admin, change(id, f, over))).state, "deposit");
  assert.equal((await saved(id)).rent, "1000000");
  assert.deepEqual(await correctImportedLease(admin, change(id, f, { rentMinor: 900000, depositReason: "屋主同意" })), { state: "saved", depositWarn: false });
  assert.deepEqual([(await saved(id)).deposit, (await saved(id)).why], ["2000000", "屋主同意"]);
  // Other terms of that lease can still be corrected without explaining the deposit again.
  assert.deepEqual(await correctImportedLease(admin, change(id, await facts(id), { dueDay: 9 })), { state: "saved", depositWarn: false });
  assert.deepEqual([(await saved(id)).due, (await saved(id)).why], [9, "屋主同意"]);
});

/** A state that takes a whole signing or settlement to reach, written into this private copy with the tables' own triggers off. */
async function withoutTriggers(tables: string[], write: () => Promise<void>) {
  await h.db.query("BEGIN");
  try {
    for (const table of tables) await h.db.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
    await write();
    for (const table of tables) await h.db.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
    await h.db.query("COMMIT");
  } catch (error) { await h.db.query("ROLLBACK"); throw error; }
}

test("MGT-201-AC7: refused for an open or finished signing, a linked renewal and overlapping dates", async () => {
  for (const status of ["sent", "fully_signed"]) {
    const id = await lease(), caseId = randomUUID(), pdf = Buffer.from("%PDF-1.4\nfixture\n%%EOF\n"), digest = createHash("sha256").update(pdf).digest("hex");
    await withoutTriggers(["public.esign_cases", "public.esign_versions"], async () => {
      await h.db.query("INSERT INTO esign_cases(id,org_id,lease_id,created_by,retention_until) VALUES($1,$2,$3,$4,'infinity')", [caseId, ORG_ID, id, USERS.admin]);
      await h.db.query(`INSERT INTO esign_versions(id,case_id,status,body,pdf_bytes,content_digest,state,retention_until,sign_by,final_pdf_bytes,final_digest,completed_at)
        VALUES($1,$2,$3,'fixture',$4,$5,'{}','infinity',now()+interval '1 day',CASE WHEN $6 THEN $4::bytea END,CASE WHEN $6 THEN $5::text END,CASE WHEN $6 THEN now() END)`,
      [randomUUID(), caseId, status, pdf, digest, status === "fully_signed"]);
    });
    const state = status === "sent" ? "signing" : "signed", f = await facts(id);
    assert.deepEqual(f.blocked, { by: state });
    assert.deepEqual(await correctImportedLease(admin, change(id, f, { rentMinor: 1100000 })), { state });
  }
  const id = await lease({ startDate: "2029-01-01" });
  const { property_id, unit_id } = await one("SELECT property_id, unit_id FROM leases WHERE id=$1", [id]);
  const other = (await one(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$3,'active','imported','2028-01-01','2028-12-31','TWD',1000000) RETURNING id`, [ORG_ID, property_id, unit_id])).id;
  assert.deepEqual(await correctImportedLease(admin, change(id, await facts(id), { startDate: "2028-06-01" })),
    { state: "overlap", leaseId: other, startDate: "2028-01-01", endDate: "2028-12-31" });
  // MGT-202: once ended, the other lease keeps the days up to its recorded move-out day, and only those.
  await h.db.query("UPDATE leases SET status='ended', moved_out_on='2028-09-30' WHERE id=$1", [other]);
  assert.deepEqual(await correctImportedLease(admin, change(id, await facts(id), { startDate: "2028-09-30" })),
    { state: "overlap", leaseId: other, startDate: "2028-01-01", endDate: "2028-09-30" });
  await h.db.query("UPDATE leases SET status='active', moved_out_on='2028-12-31' WHERE id=$1", [other]);
  await h.db.query("UPDATE leases SET previous_lease_id=$2 WHERE id=$1", [id, other]);
  assert.deepEqual(await correctImportedLease(admin, change(other, await facts(other), { rentMinor: 1100000 })), { state: "renewal", leaseId: id });
  assert.equal((await saved(id)).start, "2029-01-01");
});

test("MGT-201-AC2/7: a sent settlement refuses every change; the end date can't pass a planned move-out", async () => {
  const planned = await lease();
  await h.db.query("BEGIN");
  await h.db.query("INSERT INTO app.lease_move_out_notices(org_id,lease_id,current_revision) VALUES($1,$2,1)", [ORG_ID, planned]);
  await h.db.query(`INSERT INTO app.lease_move_out_notice_versions(org_id,lease_id,revision,status,planned_move_out_on,source,giver_side,giver_party_key,notice_on,recorder_user_id)
    VALUES($1,$2,1,'active','2032-03-15','staff','tenant','tenant',current_date,$3)`, [ORG_ID, planned, USERS.admin]);
  await h.db.query("COMMIT");
  let f = await facts(planned);
  assert.equal(f.plannedMoveOut, "2032-03-15");
  assert.deepEqual(await correctImportedLease(admin, change(planned, f, { endDate: "2032-03-14" })),
    { state: "fields", problems: [{ field: "endDate", why: "beforeMoveOut", on: "2032-03-15" }] });
  assert.deepEqual(await correctImportedLease(admin, change(planned, f, { endDate: "2032-03-15" })), { state: "saved", depositWarn: false });

  const settled = await lease(), record = randomUUID();
  await withoutTriggers(["app.deposit_settlement_records", "app.deposit_settlement_versions"], async () => {
    await h.db.query(`INSERT INTO app.deposit_settlement_records(id,org_id,lease_id,basis,status,deposit_held_minor,currency,created_by,document_revision,
      sent_version,minor_unit,confirmed_total_deduction_minor,confirmed_at) VALUES($1,$2,$3,'move_out','confirmed',2000000,'TWD',$4,1,1,2,0,now())`, [record, ORG_ID, settled, USERS.admin]);
    await h.db.query(`INSERT INTO app.deposit_settlement_versions(org_id,lease_id,settlement_id,version_no,deposit_held_minor,total_deduction_minor,
      refund_due_minor,topup_due_minor,currency,minor_unit,line_count,lines,request_id,sent_by) VALUES($1,$2,$3,1,2000000,0,2000000,0,'TWD',2,0,'[]',$4,$5)`,
    [ORG_ID, settled, record, randomUUID(), USERS.admin]);
  });
  f = await facts(settled);
  assert.deepEqual(f.blocked, { by: "settlement" });
  assert.deepEqual(await correctImportedLease(admin, change(settled, f, { rentMinor: 1100000 })), { state: "settlement" });
});

test("MGT-201-AC1: only a company admin, only an active imported lease, and never without a reason", async () => {
  const id = await lease(), f = await facts(id), input = change(id, f, { rentMinor: 1100000 });
  await assert.rejects(correctImportedLease({ ...admin, role: "manager", userId: USERS.manager, sessionId: h.sessions.manager }, input), { key: "errors.forbidden" });
  await assert.rejects(correctImportedLease({ ...admin, role: null, kind: "tenant", userId: USERS.tenant, sessionId: h.sessions.tenant }, input), { key: "errors.forbidden" });
  // The lease page offers it to the same person only.
  const manager: Session = { ...admin, role: "manager", userId: USERS.manager, sessionId: h.sessions.manager };
  for (const [who, offered] of [[admin, true], [manager, false]] as const) {
    const page = await readMgt180Lease(who, id);
    assert.equal(page.state, "ready");
    assert.equal(page.lease.correction !== undefined, offered);
    if (offered) assert.deepEqual(page.lease.correction, await form(id));
  }
  await assert.rejects(correctImportedLease(admin, { ...input, reason: "  " }), { key: "errors.required" });
  await assert.rejects(correctImportedLease(admin, change(id, f)), { key: "errors.required" });
  await assert.rejects(correctImportedLease(admin, { ...input, leaseId: randomUUID() }), { key: "errors.notFound" });
  await h.db.query("UPDATE leases SET status='ended' WHERE id=$1", [id]);
  const ended = await readMgt180Lease(admin, id);
  assert.ok(ended.state === "ready" && ended.lease.correction === undefined);
  assert.deepEqual(await correctImportedLease(admin, input), { state: "stale" });
  assert.equal((await saved(id)).rent, "1000000");
});

test("MGT-201-AC6: the correction and its notice are saved together, for each joined tenant and, once started, the owner", async () => {
  await h.db.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='notification_center_v2'`, [ORG_ID]);
  await h.db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"notification_center_v2":true,"brand_v2":true,"brand_v3":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  const company = (await one("SELECT name FROM organizations WHERE id=$1", [ORG_ID])).name as string;
  async function join(contact: string, kind: "tenant" | "owner"): Promise<Session> {
    const userId = randomUUID(), sessionId = randomUUID();
    await h.db.query("INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud) VALUES($1,$2,'{}'::jsonb,now(),'authenticated','authenticated')", [userId, `mgt201.${userId}@example.test`]);
    await h.db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, userId, createHash("sha256").update(sessionId).digest("hex")]);
    await h.db.query("UPDATE contacts SET user_id=$2 WHERE id=$1", [contact, userId]);
    return { ...admin, userId, sessionId, kind, role: null };
  }
  const people = async (id: string) => ({
    tenant: (await one("SELECT contact_id AS id FROM lease_parties WHERE lease_id=$1 AND role='primary'", [id])).id as string,
    owner: (await one("SELECT po.owner_contact_id AS id FROM property_owners po JOIN leases l ON l.property_id=po.property_id WHERE l.id=$1", [id])).id as string });
  const rows = async (who: Session) => (await centerSessionPage(who)).items.filter(i => i.kind === "lease_terms_corrected");
  const count = async (id: string) => Number((await one("SELECT count(*) AS n FROM app.b028_center_events e JOIN app.mgt201_corrections c ON c.id=e.mgt201_correction_id WHERE c.lease_id=$1", [id])).n);

  const id = await lease(), who = await people(id), place = (await one("SELECT p.name||' '||u.label AS x FROM leases l JOIN properties p ON p.id=l.property_id JOIN units u ON u.id=l.unit_id WHERE l.id=$1", [id])).x;
  // Nobody has joined yet: the correction is saved and nobody is told.
  assert.equal((await correctImportedLease(admin, change(id, await facts(id), { dueDay: 6 }))).state, "saved");
  assert.equal(await count(id), 0);
  assert.deepEqual([(await form(id)).joined, (await form(id)).notices], [{ tenant: false, owner: false }, true]);
  const tenant = await join(who.tenant, "tenant"), owner = await join(who.owner, "owner");
  const co = (await one("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'合成同住人',true) RETURNING id", [ORG_ID])).id as string;
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, id, co]);
  const coTenant = await join(co, "tenant");
  assert.deepEqual(await rows(tenant), []);
  assert.deepEqual((await form(id)).joined, { tenant: true, owner: true });

  const input = change(id, await facts(id), { rentMinor: 1350000, depositMinor: 2400000, endDate: "2033-05-31", dueDay: 10, reason: "只給公司看的原因" });
  assert.equal((await correctImportedLease(admin, input)).state, "saved");
  assert.equal((await correctImportedLease(admin, input)).state, "saved", "the same press again");
  assert.equal(await count(id), 1);
  for (const person of [tenant, coTenant]) {
    const [row, ...more] = await rows(person);
    assert.deepEqual(more, []);
    assert.equal(row.title, "租約內容已更正");
    assert.deepEqual(row.lines, [`${company}更正了${place}的租約：`, "月租由 NT$10,000 改為 NT$13,500", "押金由 NT$20,000 改為 NT$24,000",
      "到期日由 2032-12-31 改為 2033-05-31", "每月繳租日由 6 日 改為 10 日", "新租金和繳租日從第一張帳單開始適用。", `如與你簽署的租約不同，請聯絡${company}。`]);
    const opened = await centerSessionOpen(person, row.recipient_id!), landing = await sessionLanding(person, opened, { billCursor: async () => ({ found: false }) });
    assert.match(landing.location, new RegExp(`^/t/lease\\?.*lease=${id}`));
    assert.equal(landing.leaseCookie, id);
    assert.ok((await rows(person))[0].read_at);
  }
  const [row] = await rows(owner);
  assert.deepEqual(row.lines, [`${company}更正了${place}的租約：`, "月租由 NT$10,000 改為 NT$13,500", "到期日由 2032-12-31 改為 2033-05-31", `如有疑問，請聯絡${company}。`]);
  assert.match((await sessionLanding(owner, await centerSessionOpen(owner, row.recipient_id!), { billCursor: async () => ({ found: false }) })).location, /^\/o\/units\/[0-9a-f-]{36}\?via=n/);
  assert.equal(await centerSessionOpen(coTenant, row.recipient_id!), null, "someone else's notice");
  assert.deepEqual((await h.db.query("SELECT 1 FROM app.mgt201_corrections c WHERE to_jsonb(c)::text LIKE '%只給公司看的原因%'")).rows, []);

  // The owner isn't told about the deposit or the due day alone.
  assert.equal((await correctImportedLease(admin, change(id, await facts(id), { dueDay: 12 }))).state, "saved");
  assert.deepEqual([(await rows(owner)).length, (await rows(tenant)).length], [1, 2]);
  // A tenant who left the lease no longer sees it.
  await h.db.query("DELETE FROM lease_parties WHERE lease_id=$1 AND contact_id=$2", [id, co]);
  assert.deepEqual(await rows(coTenant), []);

  // A former owner loses it, and the center being off means nobody is told, now or later.
  await h.db.query("UPDATE property_owners SET effective_from=current_date-10, effective_to=current_date-1 WHERE owner_contact_id=$1", [who.owner]);
  assert.deepEqual(await rows(owner), []);
  await h.db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"notification_center_v2":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  assert.equal((await form(id)).notices, false);
  assert.equal((await correctImportedLease(admin, change(id, await facts(id), { dueDay: 13 }))).state, "saved");
  assert.equal(await count(id), 2);
  await h.db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"notification_center_v2":true}'::jsonb WHERE id=$1`, [ORG_ID]);

  // A lease that hasn't started: the tenant only.
  const later = await lease({ startDate: "2031-01-01" }), them = await people(later);
  const laterTenant = await join(them.tenant, "tenant"), laterOwner = await join(them.owner, "owner");
  assert.equal((await correctImportedLease(admin, change(later, await facts(later), { rentMinor: 1100000 }))).state, "saved");
  assert.deepEqual([(await rows(laterTenant)).length, (await rows(laterOwner)).length], [1, 0]);

  // If the notice can't be written, the correction isn't saved either.
  const before = await saved(later), now = await facts(later);
  await h.db.query("ALTER TABLE app.mgt201_corrections ADD CONSTRAINT mgt201_test_refuse CHECK (false) NOT VALID");
  try { await assert.rejects(correctImportedLease(admin, change(later, now, { rentMinor: 1200000 }))); }
  finally { await h.db.query("ALTER TABLE app.mgt201_corrections DROP CONSTRAINT mgt201_test_refuse"); }
  assert.deepEqual(await saved(later), before);

  const fns = (await h.db.query(`SELECT proname, prosecdef d, has_function_privilege('anon', oid, 'EXECUTE') a, has_function_privilege('authenticated', oid, 'EXECUTE') b,
    has_function_privilege('service_role', oid, 'EXECUTE') c FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname LIKE 'mgt201\\_not%' ORDER BY 1`)).rows;
  assert.deepEqual(fns, [{ proname: "mgt201_notice_content", d: true, a: false, b: false, c: true }, { proname: "mgt201_notice_current", d: true, a: false, b: false, c: false },
    { proname: "mgt201_notify", d: true, a: false, b: false, c: true }]);
  for (const role of ["anon", "authenticated", "service_role"]) assert.equal((await one("SELECT has_table_privilege($1,'app.mgt201_corrections','SELECT,INSERT,UPDATE,DELETE') AS x", [role])).x, false);
});

// Last: turning complete bills on changes what the tests above bill.
test("MGT-201-AC7: a complete bill planned before the correction is refused, and the next one uses the new terms", async () => {
  await enableFullBillForTest(h.db, ORG_ID, [ORG2_ID]);
  const id = await lease(), f = await facts(id);
  const plan = async () => {
    const view = await readFullBillPreview(admin, f.entryMonth);
    assert.equal(view.state, "ready");
    const digest = view.rows.find(x => x.leaseId === id)?.digest;
    assert.ok(digest);
    return digest;
  };
  const issue = async (digest: string) => {
    const c = await h.begin();
    try {
      const out = await h.call(c, "j32_full_bill_issue", [randomUUID(), id, f.entryMonth + "-01", digest]);
      await c.query("COMMIT");
      return out.status;
    } finally { await h.close(c); }
  };
  const old = await plan();
  assert.deepEqual(await correctImportedLease(admin, change(id, f, { rentMinor: 1100000, depositMinor: 1500000 })), { state: "saved", depositWarn: false });
  assert.notEqual(await issue(old), "created");
  assert.deepEqual(await bills(id), []);
  assert.equal(await issue(await plan()), "created");
  assert.deepEqual((await bills(id)).map(b => b.total), ["1100000"], "the held deposit isn't billed");
  // Both at once, each order: a bill at the old rent and a saved correction never go together.
  for (let i = 0; i < 3; i++) {
    const lateId = await lease(), late = await facts(lateId), view = await readFullBillPreview(admin, late.entryMonth);
    assert.equal(view.state, "ready");
    const digest = view.rows.find(x => x.leaseId === lateId)?.digest, c = await h.begin();
    assert.ok(digest);
    const make = async () => {
      try {
        const out = await h.call(c, "j32_full_bill_issue", [randomUUID(), lateId, late.entryMonth + "-01", digest]);
        await c.query("COMMIT");
        return out.status === "created";
      } finally { await h.close(c); }
    };
    const [made, corrected] = await Promise.all([make(), correctImportedLease(admin, change(lateId, late, { rentMinor: 1100000 }))]);
    assert.equal(corrected.state, made ? "stale" : "saved");
    assert.deepEqual((await bills(lateId)).map(b => b.total), made ? ["1000000"] : []);
  }
});

test("MGT-169: a payment day of 29 to 31 from the file, or from a correction, is due on the last day of February", async () => {
  await enableFullBillForTest(h.db, ORG_ID, [ORG2_ID]);
  // The plan of one lease and the plan of all, on 2/1 of a year with 28 days and of one with 29.
  const due = async (id: string) => (await h.db.query(`WITH t AS MATERIALIZED (SELECT set_config('request.jwt.claim.role','service_role',true))
    SELECT app.j32_full_bill_plan($1,$2,m.day,m.day) AS one, (SELECT b.plan FROM app.j32_full_bill_plans($1,ARRAY[$2::uuid],m.day,m.day) b) AS all
      FROM t, (VALUES (1,DATE '2027-02-01'),(2,DATE '2028-02-01'),(3,DATE '2028-03-01')) m(n,day) ORDER BY m.n`, [ORG_ID, id])).rows.map(r => {
    assert.deepEqual(r.all, r.one); return [r.one.state, r.one.dueDate];
  });
  const days = (march: string) => [["ready", "2027-02-28"], ["ready", "2028-02-29"], ["ready", march]];
  for (const day of [29, 30, 31]) {
    const id = await lease({ dueDay: String(day) });
    assert.equal((await saved(id)).due, day);
    assert.deepEqual(await due(id), days(`2028-03-${day}`), String(day));
  }
  const id = await lease();
  assert.deepEqual(await correctImportedLease(admin, change(id, await facts(id), { dueDay: 30 })), { state: "saved", depositWarn: false });
  assert.equal((await saved(id)).due, 30);
  assert.deepEqual(await due(id), days("2028-03-30"));
});
