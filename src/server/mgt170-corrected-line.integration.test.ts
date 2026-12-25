// MGT-170-AC8, a repair of its own: electricity was taken into a 退租結算 draft with 「從押金扣」, then its registration was corrected in 電費登記.
// Sending was refused for good as outdated, and nothing said which line was the reason. Uses only what the app had before the repair, so that it
// can run there too.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { loadR3mo, r3moAction } from "./b011-r3mo";
import { query } from "./db";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { ORG_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { confirmElectricityReview, reviewElectricity } from "./utility-correction";
import { confirmUtilityRun, prepareUtilityRun } from "./utility-posting";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!;
const staff: Session = { userId: USERS.admin, sessionId: randomUUID(), email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID,
  liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client;
const insert = async (sql: string, values: unknown[]) => (await query<{ id: string }>(`${sql} RETURNING id::text`, values)).rows[0].id;

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url; db = new Client({ connectionString: clone.url }); await db.connect();
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [staff.sessionId, staff.userId, randomUUID()]);
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"b135b_custodian_settings":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  for (const key of ["billing_previews", "monthly_rent_posting", "deposit_settlement"]) {
    await query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [key, ORG_ID]);
    await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
  }
  await query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]);
  await enableFullBillForTest(db, ORG_ID);
});
test.after(async () => { try { await db?.end(); await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });

async function lease(h: { property: string; unit: string }, start: string, end: string | null, room: string | null = null) {
  const id = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor,deposit_amount_minor) VALUES($1,$2,$3,$7,$8,$4,'imported',$5,$6,$6,'TWD',2000000,0)`,
    [ORG_ID, h.property, h.unit, end ? "ended" : "active", start, end, room ? null : h.unit, room]);
  const tenant = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)", [ORG_ID]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, tenant]);
  return id;
}
async function home() {
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [ORG_ID, `Synthetic ${randomUUID()}`]);
  await query("INSERT INTO app.property_taipower_payers(org_id,property_id,payer,set_by) VALUES($1,$2,'company',$3)", [ORG_ID, property, USERS.admin]);
  await query("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,'company',$3,$4)", [ORG_ID, property, USERS.admin, randomUUID()]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method,rate_per_kwh) VALUES($1,$2,'1F','whole_unit','by_reading',5)", [ORG_ID, property]);
  const owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true)", [ORG_ID]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, property, owner]);
  const rule = await insert("INSERT INTO fee_rules(org_id,name,purpose,kind,currency,percent_bp) VALUES($1,'Synthetic rule','management_fee','percent','TWD',1000)", [ORG_ID]);
  await query("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, owner, rule]);
  return { property, unit, owner, lease: await lease({ property, unit }, "2026-01-01", "2026-10-20") };
}
type Home = Awaited<ReturnType<typeof home>>;
const reading = (h: Home, kwh: number) => ({ unitId: h.unit, periodStart: "2026-10-01", periodEnd: "2026-10-31", rateMajor: 5, totalKwh: null, billTotalMajor: kwh * 5, overrideReason: "",
  readings: [{ spaceId: h.unit, kwh }], taipowerPayer: "company" as const });
const view = async (h: Home) => { const v = await loadR3mo(staff, async () => h.lease); assert.ok(v.state === "ready", JSON.stringify(v)); return v.view; };
async function press(h: Home) {
  const v = await view(h), row = v.postLeaseElectricity!.find(p => p.state === "unbilled")!;
  return r3moAction(staff, async () => ({ action: "addElectricity", form: { requestId: randomUUID(), leaseId: h.lease, settlementId: v.settlementId, registrationId: row.registrationId, expectedRevision: String(v.revision) } }), {}, "addElectricity");
}
async function send(h: Home) {
  const v = await view(h), total = v.lines!.reduce((a, l) => a + BigInt(l.amountMinor), BigInt(0));
  return r3moAction(staff, async () => ({ action: "send", uploadsPending: false, notReceived: true, form: { leaseId: h.lease, settlementId: v.settlementId, requestId: randomUUID(), expectedReceiptSourceRevision: String(v.receiptSourceRevision),
    expectedRevision: String(v.revision), expectedDepositMinor: v.totals?.depositMinor ?? "0", expectedTotalDeductionMinor: String(total), expectedLineCount: v.lines!.length } }) as never);
}

test("MGT-170-AC8 taken with one press, then 更正: the page names the old line, and the corrected amount can be sent", async () => {
  const h = await home(), { runId } = await prepareUtilityRun(staff, reading(h, 240)); await confirmUtilityRun(staff, runId);
  assert.ok((await r3moAction(staff, async () => ({ action: "open", form: { requestId: randomUUID(), leaseId: h.lease } }))).ok);
  assert.ok((await press(h)).ok); assert.deepEqual((await view(h)).lines!.map(l => l.amountMinor), ["120000"]);
  const corrected = await reviewElectricity(staff, reading(h, 200), "correct"); await confirmElectricityReview(staff, corrected.runId, corrected.review);
  const now = await view(h), old = now.lines![0].lineId;
  assert.deepEqual(await send(h), { ok: false, reason: "electricity_replaced" }, "the old line is the reason, not an outdated page");
  assert.deepEqual(now.postLeaseElectricity!.map(p => [p.amountMinor, p.replaced?.lineId]), [["100000", old]]);
  assert.ok((await r3moAction(staff, async () => ({ action: "edit", form: { leaseId: h.lease, settlementId: now.settlementId, requestId: randomUUID(), expectedRevision: String(now.revision), op: "remove_line", lineId: old } }))).ok);
  assert.ok((await press(h)).ok); assert.ok((await send(h)).ok);
  assert.deepEqual((await query("SELECT x.amount_minor::text FROM app.deposit_settlement_lines x JOIN app.deposit_settlement_records r ON r.id=x.settlement_id AND r.sent_version=x.version_no WHERE r.lease_id=$1 AND x.removed_at IS NULL", [h.lease])).rows, [{ amount_minor: "100000" }]);
});
