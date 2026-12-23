import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { nextMonth, termsApplyFrom, type ImportedLeaseFacts } from "@/lib/imported-lease-terms";
import { readBillPreview } from "./b169-bills";
import { buildStoredConsent } from "./consent";
import { tx } from "./db";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { ORG2_ID } from "./ids";
import { commitImportBatch } from "./import-batch";
import { correctImportedLease, importedLeaseFactsOn } from "./imported-lease-terms";
import { readFullBillPreview } from "./j32-full-bill-preview";
import { writeMonthlyRent } from "./monthly-rent-writer";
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
async function facts(id: string): Promise<ImportedLeaseFacts> {
  const read = await tx(admin.userId, client => importedLeaseFactsOn(client, ORG_ID, id), requireOrgScope(admin), { isolation: "repeatable read", readOnly: true });
  assert.ok(read);
  return read;
}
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
  const id = await lease(), f = await facts(id);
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
  assert.equal((await facts(next)).depositDecides, false);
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
  await assert.rejects(correctImportedLease(admin, change(id, f, { rentMinor: 900000 })), { key: "errors.depositCap" });
  await assert.rejects(correctImportedLease(admin, change(id, f, { depositMinor: 2000100 })), { key: "errors.depositCap" });
  assert.equal((await saved(id)).rent, "1000000");
  assert.deepEqual(await correctImportedLease(admin, change(id, f, { rentMinor: 900000, depositReason: "屋主同意" })), { state: "saved", depositWarn: false });
  assert.deepEqual([(await saved(id)).deposit, (await saved(id)).why], ["2000000", "屋主同意"]);
  // Other terms of that lease can still be corrected without explaining the deposit again.
  assert.deepEqual(await correctImportedLease(admin, change(id, await facts(id), { dueDay: 9 })), { state: "saved", depositWarn: false });
  assert.deepEqual([(await saved(id)).due, (await saved(id)).why], [9, "屋主同意"]);
});

test("MGT-201-AC7: refused for an open or finished signing, a linked renewal and overlapping dates", async () => {
  for (const status of ["sent", "fully_signed"]) {
    const id = await lease(), caseId = randomUUID(), pdf = Buffer.from("%PDF-1.4\nfixture\n%%EOF\n"), digest = createHash("sha256").update(pdf).digest("hex");
    await h.db.query("SET session_replication_role=replica");
    try {
      await h.db.query("INSERT INTO esign_cases(id,org_id,lease_id,created_by,retention_until) VALUES($1,$2,$3,$4,'infinity')", [caseId, ORG_ID, id, USERS.admin]);
      await h.db.query(`INSERT INTO esign_versions(id,case_id,status,body,pdf_bytes,content_digest,state,retention_until,sign_by,final_pdf_bytes,final_digest,completed_at)
        VALUES($1,$2,$3,'fixture',$4,$5,'{}','infinity',now()+interval '1 day',CASE WHEN $6 THEN $4::bytea END,CASE WHEN $6 THEN $5::text END,CASE WHEN $6 THEN now() END)`,
      [randomUUID(), caseId, status, pdf, digest, status === "fully_signed"]);
    } finally { await h.db.query("SET session_replication_role=origin"); }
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
  await h.db.query("SET session_replication_role=replica");
  try {
    await h.db.query(`INSERT INTO app.deposit_settlement_versions(org_id,lease_id,settlement_id,version_no,deposit_held_minor,total_deduction_minor,
      refund_due_minor,topup_due_minor,currency,minor_unit,line_count,lines,request_id,sent_by) VALUES($1,$2,$3,1,2000000,0,2000000,0,'TWD',2,0,'[]',$4,$5)`,
    [ORG_ID, settled, record, randomUUID(), USERS.admin]);
  } finally { await h.db.query("SET session_replication_role=origin"); }
  f = await facts(settled);
  assert.deepEqual(f.blocked, { by: "settlement" });
  assert.deepEqual(await correctImportedLease(admin, change(settled, f, { rentMinor: 1100000 })), { state: "settlement" });
});

test("MGT-201-AC1: only a company admin, only an active imported lease, and never without a reason", async () => {
  const id = await lease(), f = await facts(id), input = change(id, f, { rentMinor: 1100000 });
  await assert.rejects(correctImportedLease({ ...admin, role: "manager", userId: USERS.manager, sessionId: h.sessions.manager }, input), { key: "errors.forbidden" });
  await assert.rejects(correctImportedLease({ ...admin, role: null, kind: "tenant", userId: USERS.tenant, sessionId: h.sessions.tenant }, input), { key: "errors.forbidden" });
  await assert.rejects(correctImportedLease(admin, { ...input, reason: "  " }), { key: "errors.required" });
  await assert.rejects(correctImportedLease(admin, change(id, f)), { key: "errors.required" });
  await assert.rejects(correctImportedLease(admin, { ...input, leaseId: randomUUID() }), { key: "errors.notFound" });
  await h.db.query("UPDATE leases SET status='ended' WHERE id=$1", [id]);
  assert.deepEqual(await correctImportedLease(admin, input), { state: "stale" });
  assert.equal((await saved(id)).rent, "1000000");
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
