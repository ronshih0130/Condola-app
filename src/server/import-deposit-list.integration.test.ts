import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import React from "react";
import nextHeaders from "next/headers";
import { Client } from "pg";
import { GET, POST } from "@/app/api/import-deposit-list/route";
import page from "@/app/m/leases/deposits/page";
import { ENV_COOKIE, ORG_COOKIE, SESSION_COOKIE, cookieName } from "@/lib/cookie-names";
import { depositGroups, type DepositEntry, type DepositRow, type Keeper } from "@/lib/import-deposit-list";
import { receiptAction } from "./b011-receipts";
import { governCustomRole } from "./b017-custom-role-governance";
import { buildStoredConsent } from "./consent";
import { svc } from "./db";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { ORG2_ID } from "./ids";
import { importDepositSwitches, readImportDeposits, saveImportDeposits } from "./import-deposit-list";
import { readFullBillPreview } from "./j32-full-bill-preview";
import { ORG_ID, scheduleHarness, USERS, type Who } from "./r34-handover-schedule-fixtures";
import { sessionTokenHash } from "./session";
import type { Session } from "./types";

// The page is called directly; the app's build brings React along by itself.
Object.assign(globalThis, { React });

const AMOUNT = "1000000", ORIGIN = "http://localhost";
let h: Awaited<ReturnType<typeof scheduleHarness>>, today: string, admin: Session;
type TestActor = NonNullable<Session["role"]> | "owner" | "tenant" | "coastAdmin";
let actor: TestActor = "admin";
const tokens = new Map<Who, string>();

function session(who: TestActor): Session {
  const portal = who === "owner" || who === "tenant";
  const orgId = who === "coastAdmin" ? ORG2_ID : ORG_ID;
  return { userId: USERS[who], sessionId: h.sessions[who], role: portal ? null : who === "coastAdmin" ? "admin" : who,
    kind: portal ? who : "staff", orgId, liveOrgId: orgId, environment: "live", email: "staff@example.test",
    name: "Synthetic", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("signup") };
}

const flags = (values: Record<string, boolean | string>) => h.db.query(
  "UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, values]);

async function platform(key: string, enabled: boolean) {
  await h.db.query(`INSERT INTO platform_settings(key,value)
    VALUES($1,jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($3::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [key, enabled, ORG_ID]);
}

test.before(async () => {
  h = await scheduleHarness();
  admin = session("admin");
  for (const who of Object.keys(USERS) as Who[]) {
    const token = randomUUID();
    tokens.set(who, token);
    await h.db.query("UPDATE auth_sessions SET token_hash=$2 WHERE id=$1", [h.sessions[who], sessionTokenHash(token)]);
  }
  mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/m/leases/deposits" }));
  mock.method(nextHeaders, "cookies", async () => ({ get(name: string) {
    if (name === cookieName(SESSION_COOKIE)) return { value: tokens.get(actor) };
    if (name === cookieName(ENV_COOKIE)) return { value: "live" };
    if (name === cookieName(ORG_COOKIE)) return { value: ORG_ID };
    return undefined;
  } }));
  await enableFullBillForTest(h.db, ORG_ID);
  for (const key of ["billing_previews", "monthly_rent_posting"]) await platform(key, true);
  await flags({ billing_previews: true, monthly_rent_posting: true, brand_v4: true,
    import_deposit_list: true, deposit_settlement: true, b135b_custodian_settings: true });
  today = (await h.db.query("SELECT (now() AT TIME ZONE timezone)::date::text AS today FROM organizations WHERE id=$1", [ORG_ID])).rows[0].today;
});

test.after(async () => {
  mock.restoreAll();
  await h?.cleanup();
});

const shift = (delta: number) => new Date(Date.parse(today + "T00:00:00Z") + delta * 86400000).toISOString().slice(0, 10);

async function keeper(property: string, value: Keeper, company = ORG_ID) {
  await h.db.query(`INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id)
    VALUES($1,$2,$3,$4,$5)`, [company, property, value, company === ORG_ID ? USERS.admin : USERS.coastAdmin, randomUUID()]);
}

async function lease({ start = shift(-1), custody = "company", company = ORG_ID, amount = AMOUNT }: {
  start?: string; custody?: Keeper | null; company?: string; amount?: string;
} = {}) {
  const insert = async (sql: string, args: unknown[]) => (await h.db.query<{ id: string }>(sql + " RETURNING id", args)).rows[0].id;
  const property = await insert(`INSERT INTO properties(org_id,name,country_code,currency,timezone,jurisdiction_id)
    SELECT $1,$2,'TW','TWD','Asia/Taipei',id FROM jurisdictions WHERE code='TW'`, [company, "Home " + randomUUID()]);
  const unit = await insert(`INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'A','whole_unit')`, [company, property]);
  const id = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,
    rent_amount_minor,deposit_amount_minor,due_day)
    VALUES($1,$2,$3,$3,'active','imported',$4::date,$4::date+365,'TWD',1000000,$5,5)`, [company, property, unit, start, amount]);
  const contact = await insert(`INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)`, [company]);
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [company, id, contact]);
  if (custody) await keeper(property, custody, company);
  return { id, property, unit, start, contact };
}

async function listed() {
  const list = await readImportDeposits(admin);
  assert.equal(list.state, "ready");
  assert.equal(list.today, today);
  return list.rows;
}

async function displayed(id: string) {
  const row = (await listed()).find(item => item.leaseId === id);
  assert.ok(row, "lease in security deposit list");
  return row;
}

function entry(row: DepositRow, receivedOn = today, expectedKeeper: Keeper = row.keeper ?? "company"): DepositEntry {
  return { leaseId: row.leaseId, requestId: randomUUID(), receivedOn, fromStart: false, amountMinor: row.amountMinor, keeper: expectedKeeper };
}

async function save(rows: DepositEntry[], who = admin, transaction = svc) {
  const results = await saveImportDeposits(who, async () => rows, transaction);
  assert.ok(results);
  return results.map(result => result.status);
}

async function receipts(id: string) {
  return (await h.db.query<{ id: string; amount: string; keeper: Keeper; day: string; method: string | null }>(
    `SELECT receipt_id AS id,amount_minor::text AS amount,deposit_custodian AS keeper,received_on::text AS day,method
     FROM app.deposit_receipts WHERE lease_id=$1 AND event_type='receipt' ORDER BY revision_no`, [id])).rows;
}

async function noWrite(row: DepositEntry) {
  assert.deepEqual(await receipts(row.leaseId), []);
  assert.equal((await h.db.query("SELECT 1 FROM app.b011_requests WHERE org_id=$1 AND request_id=$2", [ORG_ID, row.requestId])).rowCount, 0);
  assert.equal((await h.db.query("SELECT 1 FROM audit_log WHERE org_id=$1 AND request_id=$2", [ORG_ID, row.requestId])).rowCount, 0);
}

async function hold(id: string) {
  return (await h.db.query("SELECT deposit_hold AS hold FROM leases WHERE id=$1", [id])).rows[0].hold;
}

async function firstBill(home: Awaited<ReturnType<typeof lease>>) {
  const month = (home.start > today ? home.start : today).slice(0, 7);
  const preview = await readFullBillPreview(admin, month);
  assert.equal(preview.state, "ready");
  const row = preview.rows.find(item => item.leaseId === home.id);
  assert.ok(row?.digest, "first bill preview has a digest");
  const client = await h.begin();
  try {
    const result = await h.call(client, "j32_full_bill_issue", [randomUUID(), home.id, month + "-01", row.digest]);
    assert.equal(result.status, "created");
    await client.query("COMMIT");
  } finally {
    await h.close(client);
  }
  const lines = (await h.db.query<{ charge_type: string }>(`SELECT il.charge_type
    FROM invoices i JOIN invoice_lines il ON il.org_id=i.org_id AND il.invoice_id=i.id
    WHERE i.org_id=$1 AND i.lease_id=$2 AND i.status<>'void'`, [ORG_ID, home.id])).rows;
  assert.ok(lines.some(line => line.charge_type === "rent"));
  return lines.filter(line => line.charge_type === "deposit").length;
}

const post = (rows: DepositEntry[], origin = ORIGIN) => new Request(ORIGIN + "/api/import-deposit-list", {
  method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(rows),
});
const notFound = (error: unknown) => String((error as { digest?: string })?.digest).endsWith(";404");

test("MGT-240-AC7 the completion read only offers the link to admitted staff with rows", async () => {
  const get = () => GET(new Request(ORIGIN + "/api/import-deposit-list"), {});
  const offered = async (expected: boolean) => {
    const response = await get();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(await response.json(), expected);
  };
  await offered(false);
  const zero = await lease({ amount: "0" });
  await offered(false);
  assert.ok((await listed()).every(row => row.leaseId !== zero.id));
  const home = await lease();
  await offered(true);
  actor = "maintenance";
  try { await offered(false); } finally { actor = "admin"; }
  await flags({ import_deposit_list: false });
  try { assert.equal((await get()).status, 404); } finally { await flags({ import_deposit_list: true }); }
  assert.deepEqual(await save([entry(await displayed(home.id))]), ["saved"]);
  await offered(false);
});

test("MGT-240-AC1 partial security deposits are listed and cannot be recorded in bulk", async () => {
  const home = await lease();
  const request = entry(await displayed(home.id));
  assert.equal((await receiptAction(admin, async () => ({
    action: "record", form: { ...request, requestId: randomUUID(), amountMinor: "400000", method: null },
  }))).status, "saved");
  const row = await displayed(home.id);
  assert.deepEqual([row.amountMinor, row.paidMinor, row.block], [AMOUNT, "400000", "partRecorded"]);
  assert.deepEqual(await save([request]), ["alreadyRecorded"]);
  assert.equal((await receipts(home.id)).length, 1);
  assert.equal((await h.db.query("SELECT 1 FROM app.b011_requests WHERE org_id=$1 AND request_id=$2", [ORG_ID, request.requestId])).rowCount, 0);
});

test("MGT-240-AC1 a tenant who stays past the end date is listed and the security deposit is recorded", async () => {
  const home = await lease({ start: shift(-800) });
  assert.equal((await h.db.query("SELECT end_date<$2::date AS over FROM leases WHERE id=$1", [home.id, today])).rows[0].over, true);
  const row = await displayed(home.id);
  assert.deepEqual([row.amountMinor, row.paidMinor, row.keeper, row.block], [AMOUNT, "0", "company", null]);
  assert.deepEqual(await save([{ ...entry(row, home.start), fromStart: true }]), ["saved"]);
  assert.deepEqual((await receipts(home.id)).map(item => [item.amount, item.day]), [[AMOUNT, home.start]]);
  assert.ok((await listed()).every(item => item.leaseId !== home.id));
});

test("MGT-185a-AC5/AC10 and MGT-110 record in full for past, current and future starts before the first bill", async () => {
  const homes = [await lease({ custody: "owner" }), await lease({ start: today }), await lease({ start: shift(1) })];
  assert.equal(await hold(homes[0].id), "pending");
  const rows = await listed();
  const entries = homes.map(home => {
    const row = rows.find(item => item.leaseId === home.id);
    assert.ok(row);
    return entry(row, row.start <= today ? row.start : today);
  });
  const answer = await POST(post(entries), {});
  assert.equal(answer.status, 200);
  assert.deepEqual((await answer.json()).results, entries.map(row => ({ leaseId: row.leaseId, status: "saved" })));
  for (let i = 0; i < homes.length; i++) {
    const home = homes[i], expected = entries[i];
    const stored = await receipts(home.id);
    assert.equal(stored.length, 1);
    assert.deepEqual(stored[0], { id: stored[0].id, amount: AMOUNT, keeper: expected.keeper, day: expected.receivedOn, method: null });
    assert.notEqual(await hold(home.id), "pending");
    assert.equal(await firstBill(home), 0);
  }
  assert.ok((await listed()).every(row => !homes.some(home => home.id === row.leaseId)));
});

test("MGT-185a-AC5 no keeper and a changed keeper refuse without consuming the request", async () => {
  const missing = await lease({ custody: null });
  const row = await displayed(missing.id);
  assert.deepEqual([row.keeper, row.block], [null, "noKeeper"]);
  const noKeeper = entry(row);
  assert.deepEqual(await save([noKeeper]), ["noKeeper"]);
  await noWrite(noKeeper);
  const home = await lease();
  const stale = entry(await displayed(home.id));
  await keeper(home.property, "owner");
  assert.deepEqual(await save([stale]), ["changed"]);
  await noWrite(stale);
  assert.deepEqual(await save([{ ...stale, keeper: "owner" }]), ["saved"]);
  assert.equal((await receipts(home.id))[0].keeper, "owner");
});

test("MGT-185a-AC5 both higher and lower agreed amounts refuse with no write or audit", async () => {
  for (const amount of [1200000, 800000]) {
    const home = await lease();
    const stale = entry(await displayed(home.id));
    await h.db.query("UPDATE leases SET deposit_amount_minor=$2 WHERE org_id=$3 AND id=$1", [home.id, amount, ORG_ID]);
    assert.deepEqual(await save([stale]), ["changed"]);
    await noWrite(stale);
  }
});

test("MGT-110 replay after a lost response is saved once, and simultaneous staff cannot double record", async () => {
  const home = await lease();
  const request = entry(await displayed(home.id));
  assert.deepEqual(await save([request]), ["saved"]);
  assert.deepEqual(await save([request]), ["saved"]);
  assert.equal((await receipts(home.id)).length, 1);
  await h.db.query("UPDATE leases SET deposit_amount_minor=1200000 WHERE org_id=$1 AND id=$2", [ORG_ID, home.id]);
  assert.deepEqual(await save([request]), ["alreadyRecorded"]);
  assert.equal((await receipts(home.id)).length, 1);
  const other = await lease(), row = await displayed(other.id);
  const both = await Promise.all([save([entry(row)]), save([entry(row)], session("accountant"))]);
  assert.deepEqual(both.flat().sort(), ["alreadyRecorded", "saved"]);
  assert.equal((await receipts(other.id)).length, 1);
});

test("MGT-240-AC4 a lost commit reply leaves the request replayable", async () => {
  const home = await lease();
  const request = entry(await displayed(home.id));
  const loseReply: typeof svc = async (user, operation, options) => {
    const answer = await svc(user, operation, options);
    if (!options?.readOnly) throw new Error("Synthetic lost commit reply");
    return answer;
  };
  assert.deepEqual(await save([request], admin, loseReply), ["unavailable"]);
  assert.equal((await receipts(home.id)).length, 1);
  assert.deepEqual(await save([request]), ["saved"]);
  assert.equal((await receipts(home.id)).length, 1);
});

test("MGT-240-AC4 a lost first group, then the rest, then the first group again: each security deposit exists once", async () => {
  const homes = [await lease(), await lease(), await lease()];
  const [first, second, rest] = await Promise.all(homes.map(async home => entry(await displayed(home.id))));
  const loseReply: typeof svc = async (user, operation, options) => {
    const answer = await svc(user, operation, options);
    if (!options?.readOnly) throw new Error("Synthetic lost commit reply");
    return answer;
  };
  assert.deepEqual(await save([first, second], admin, loseReply), ["unavailable", "unavailable"]);
  assert.deepEqual(await save([rest]), ["saved"]);
  // The same numbers, and for one of them a new number, as after choosing another date.
  assert.deepEqual(await save([first, { ...second, requestId: randomUUID() }]), ["saved", "alreadyRecorded"]);
  for (const home of homes) assert.equal((await receipts(home.id)).length, 1);
});

test("MGT-240-AC4 the same request again after its record was voided says that nothing is recorded, and a new one records", async () => {
  const home = await lease();
  const request = entry(await displayed(home.id));
  assert.deepEqual(await save([request]), ["saved"]);
  const [first] = await receipts(home.id);
  assert.equal((await receiptAction(admin, async () => ({
    action: "void", form: { leaseId: home.id, receiptId: first.id, requestId: randomUUID(), expectedRevision: 1, reason: "Wrong holder" },
  }))).status, "saved");
  assert.deepEqual(await save([request]), ["changed"]);
  assert.equal((await displayed(home.id)).paidMinor, "0");
  assert.deepEqual(await save([entry(await displayed(home.id))]), ["saved"]);
  assert.ok((await listed()).every(row => row.leaseId !== home.id));
});

const voided = async (leaseId: string, receiptId: string) => assert.equal((await receiptAction(admin, async () => ({
  action: "void", form: { leaseId, receiptId, requestId: randomUUID(), expectedRevision: 1, reason: "Wrong date" },
}))).status, "saved");
const agree = (leaseId: string, amount: string) => h.db.query("UPDATE leases SET deposit_amount_minor=$2 WHERE id=$1", [leaseId, amount]);

test("MGT-240-AC4 a repeated request never calls somebody else's record its own", async () => {
  const home = await lease(), request = entry(await displayed(home.id));
  assert.deepEqual(await save([request]), ["saved"]);
  assert.deepEqual(await save([request]), ["saved"]);
  await voided(home.id, (await receipts(home.id))[0].id);
  assert.deepEqual(await save([entry(await displayed(home.id), shift(-3))]), ["saved"]);
  assert.deepEqual(await save([request]), ["alreadyRecorded"]);
});

test("MGT-240-AC4 a repeated request with another agreed amount says changed when nothing stands", async () => {
  const home = await lease(), request = entry(await displayed(home.id));
  assert.deepEqual(await save([request]), ["saved"]);
  await voided(home.id, (await receipts(home.id))[0].id);
  await agree(home.id, "1200000");
  assert.deepEqual(await save([request]), ["changed"]);
  assert.deepEqual(await save([entry(await displayed(home.id))]), ["saved"]);
});

test("MGT-185a-AC5 a start date or an agreed amount changed after the page was opened is not recorded", async () => {
  const home = await lease({ start: shift(-9) }), row = await displayed(home.id), request = { ...entry(row, row.start), fromStart: true };
  await h.db.query("UPDATE leases SET start_date=$2::date WHERE id=$1", [home.id, shift(-5)]);
  assert.deepEqual(await save([request]), ["startChanged"]);
  await noWrite(request);
  await agree(home.id, "0");
  assert.deepEqual(await save([request]), ["changed"]);
  await noWrite(request);
});

test("MGT-185a-AC5 a deposit bill, prior lease and linked renewal are listed but refused", async () => {
  const billed = await lease({ start: today });
  assert.equal(await firstBill(billed), 1);
  const billRow = await displayed(billed.id);
  assert.equal(billRow.block, "onBill");
  const onBill = entry(billRow);
  assert.deepEqual(await save([onBill]), ["onBill"]);
  await noWrite(onBill);
  const home = await lease({ start: today });
  const prior = (await h.db.query<{ id: string }>(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,
    start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'ended','imported',$4::date-60,$4::date-31,'TWD',1000000)
    RETURNING id`, [ORG_ID, home.property, home.unit, today])).rows[0].id;
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, prior, home.contact]);
  const carry = await displayed(home.id);
  assert.equal(carry.block, "earlierLease");
  const unsafe = entry(carry);
  assert.deepEqual(await save([unsafe]), ["earlierLease"]);
  await noWrite(unsafe);
  await h.db.query("UPDATE leases SET status='cancelled' WHERE org_id=$1 AND id=$2", [ORG_ID, prior]);
  await h.db.query("UPDATE leases SET previous_lease_id=$3 WHERE org_id=$1 AND id=$2", [ORG_ID, home.id, prior]);
  assert.equal((await displayed(home.id)).block, "earlierLease");
  assert.deepEqual(await save([unsafe]), ["earlierLease"]);
  await noWrite(unsafe);
});

test("MGT-240 independent rooms can save, including after a different tenant in the same room", async () => {
  const home = await lease({ start: shift(-10) });
  await h.db.query("UPDATE leases SET status='cancelled' WHERE id=$1", [home.id]);
  await h.db.query("UPDATE units SET rental_mode='by_room' WHERE id=$1", [home.unit]);
  const insert = async (sql: string, args: unknown[]) =>
    (await h.db.query<{ id: string }>(sql + " RETURNING id", args)).rows[0].id;
  const rooms = [];
  for (const label of ["A", "B", "C", "D", "E", "F"]) {
    rooms.push(await insert("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,$3)", [ORG_ID, home.unit, label]));
  }
  async function roomLease(room: string, offset: number, name: string, options: {
    status?: "ended" | "active"; contact?: string; phone?: string; role?: "primary" | "co_tenant";
  } = {}) {
    const id = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor,due_day)
      VALUES($1,$2,$3,$4,$5,'imported',$6::date,$6::date+365,'TWD',1000000,$7,5)`,
    [ORG_ID, home.property, home.unit, room, options.status ?? "active", shift(offset), AMOUNT]);
    const contact = options.contact ?? await insert("INSERT INTO contacts(org_id,display_name,phone_e164,is_tenant) VALUES($1,$2,$3,true)",
      [ORG_ID, name, options.phone ?? null]);
    await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [ORG_ID, id, contact, options.role ?? "primary"]);
    return { id, contact };
  }
  await roomLease(rooms[0], -500, "Former tenant", { status: "ended" });
  const a = await roomLease(rooms[0], -3, "Tenant A");
  const b = await roomLease(rooms[1], -2, "Tenant B");
  const c = await roomLease(rooms[2], -1, "Tenant C");
  const rows = await Promise.all([a, b, c].map(item => displayed(item.id)));
  assert.deepEqual(rows.map(row => row.block), [null, null, null]);
  assert.deepEqual(await save(rows.map(row => entry(row))), ["saved", "saved", "saved"]);
  for (const item of [a, b, c]) assert.equal((await receipts(item.id)).length, 1);

  const moved = await roomLease(rooms[3], 0, "", { contact: a.contact });
  const byName = await roomLease(rooms[4], 0, " tenant b ", { role: "co_tenant" });
  const phone = "+886912345679";
  await h.db.query("UPDATE contacts SET phone_e164=$2 WHERE id=$1", [c.contact, phone]);
  const byPhone = await roomLease(rooms[5], 0, "Different name", { phone });
  for (const item of [moved, byName, byPhone]) {
    const row = await displayed(item.id);
    assert.equal(row.block, "earlierLease");
    const request = entry(row);
    assert.deepEqual(await save([request]), ["earlierLease"]);
    await noWrite(request);
  }
});

test("MGT-185a-AC5 the first deposit bill can win between the list and save", async () => {
  const home = await lease({ start: today });
  const row = await displayed(home.id);
  assert.equal(row.block, null);
  const request = entry(row);
  assert.equal(await firstBill(home), 1);
  assert.deepEqual(await save([request]), ["onBill"]);
  await noWrite(request);
});

test("MGT-185a-AC5 native refusals and cross-company leases do not stop eligible rows", async () => {
  const home = await lease(), row = await displayed(home.id);
  const own = entry(row);
  for (const who of ["maintenance", "owner", "tenant"] as const) {
    const input = session(who);
    assert.equal((await readImportDeposits(input)).state, "notAllowed");
    await assert.rejects(saveImportDeposits(input, async () => assert.fail("read refused input")), { key: "errors.forbidden" });
  }
  const foreign = await lease({ company: ORG2_ID });
  const foreignEntry = entry({ ...row, leaseId: foreign.id });
  assert.ok((await listed()).every(item => item.leaseId !== foreign.id));
  assert.deepEqual(await save([foreignEntry, own]), ["notAllowed", "saved"]);
  await noWrite(foreignEntry);
  assert.equal((await receipts(home.id)).length, 1);
});

test("MGT-185a-AC5 custom staff need both permissions before page or action input", async () => {
  const prior = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID]);
  await platform("custom_roles", true);
  await flags({ custom_roles: true });
  try {
    const memberId = (await h.db.query("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, USERS.manager])).rows[0].id;
    const home = await lease();
    const request = entry(await displayed(home.id));
    for (const key of ["pay.record", "props.view"]) {
      const role = await governCustomRole(admin, { operation: "create", grants: [key], requestId: randomUUID() });
      assert.ok(role.roleId);
      assert.equal((await governCustomRole(admin, { operation: "assign", roleId: role.roleId, memberId, requestId: randomUUID() })).roleId, role.roleId);
      actor = "manager";
      await assert.rejects(page({}), notFound);
      const offer = await GET(new Request(ORIGIN + "/api/import-deposit-list"), {});
      assert.equal(offer.status, 200);
      assert.equal(await offer.json(), false);
      const http = post([request]);
      assert.equal((await POST(http, {})).status, 404);
      assert.equal(http.bodyUsed, false);
      await noWrite(request);
    }
  } finally {
    actor = "admin";
    await flags({ custom_roles: false });
    await platform("custom_roles", false);
    if (prior === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
    else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = prior;
  }
});

test("MGT-185a-AC5 each switch OFF or a failed lookup refuses both entrypoints before the body and lease SQL", async () => {
  const home = await lease(), request = entry(await displayed(home.id));
  const original = Client.prototype.query;
  let fail = false, business = 0, probes = 0;
  const watch = mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
    const sql = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text ?? "";
    if (/mgt224_first_bill_deposit|b135b_read_custodian|b011_receipt_write|deposit_amount_minor::text AS amount/.test(sql)) business++;
    if (/SELECT EXISTS.*import_deposit_list/.test(sql) && fail) {
      probes++;
      throw new Error("Synthetic flag lookup failure");
    }
    return Reflect.apply(original, this, args);
  });
  async function refused() {
    await assert.rejects(page({}), notFound);
    const http = post([request]);
    const response = await POST(http, {});
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(http.bodyUsed, false);
  }
  try {
    await page({});
    assert.ok(business, "ON reaches the list through the real page");
    // The database keeps deposits on while the full bill is on, so that one goes off first. The page doesn't need it.
    await flags({ full_bill_v1: false });
    business = 0;
    await page({});
    assert.ok(business, "ON without the full bill");
    business = 0;
    for (const key of ["import_deposit_list", "deposit_settlement", "b135b_custodian_settings", "brand_v4"]) {
      await flags({ [key]: false });
      try { await refused(); } finally { await flags({ [key]: true }); }
    }
    await flags({ import_deposit_list: "true" });
    try { await refused(); } finally { await flags({ import_deposit_list: true }); }
    assert.equal(await importDepositSwitches({ ...admin, liveOrgId: ORG2_ID }), false);
    assert.equal(await importDepositSwitches({ ...admin, environment: "sandbox" }), false);
    await platform("deposit_settlement", false);
    try { await refused(); } finally { await platform("deposit_settlement", true); }
    fail = true;
    await refused();
    assert.equal(probes, 2);
    assert.equal(business, 0);
  } finally {
    watch.mock.restore();
    await enableFullBillForTest(h.db, ORG_ID);
  }
  await noWrite(request);
});

test("MGT-110 company-local future dates refuse, and payment before the lease starts is accepted", async () => {
  const home = await lease({ start: shift(20) }), row = await displayed(home.id);
  const invalid = entry(row, shift(1));
  assert.deepEqual(await save([invalid]), ["invalidDate"]);
  await noWrite(invalid);
  const wrongOrigin = post([entry(row)], "https://example.test");
  assert.equal((await POST(wrongOrigin, {})).status, 403);
  assert.equal(wrongOrigin.bodyUsed, false);
  assert.deepEqual(await save([entry(row, shift(-20))]), ["saved"]);
  assert.equal((await receipts(home.id))[0].day, shift(-20));
});

test("MGT-185a-AC5 sixty leases save in twelve groups with one connection at a time", async t => {
  const ids: string[] = [];
  for (let i = 0; i < 60; i++) ids.push((await lease()).id);
  const rows = (await listed()).filter(row => ids.includes(row.leaseId));
  assert.equal(rows.length, 60);
  const groups = depositGroups(rows.map(row => entry(row)));
  assert.equal(groups.length, 12);
  const proto = Client.prototype as unknown as Record<"connect" | "end", (this: unknown, ...args: unknown[]) => unknown>;
  const { connect, end } = proto;
  const open = new Set<unknown>();
  let peak = 0;
  proto.connect = function (...args) {
    peak = Math.max(peak, open.size + 1);
    if (open.size) throw new Error("Second request connection opened");
    open.add(this);
    return connect.apply(this, args);
  };
  proto.end = function (...args) { open.delete(this); return end.apply(this, args); };
  const started = performance.now();
  try {
    for (const group of groups) {
      const response = await POST(post(group), {});
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).results.map((row: { status: string }) => row.status), Array(5).fill("saved"));
    }
    assert.equal(peak, 1);
    assert.equal(open.size, 0);
    t.diagnostic(`60 security deposit receipts in ${Math.round(performance.now() - started)} ms, peak ${peak} connection`);
  } finally {
    Object.assign(proto, { connect, end });
  }
  assert.equal((await h.db.query("SELECT count(*)::int AS n FROM app.deposit_receipts WHERE lease_id=ANY($1::uuid[]) AND event_type='receipt'", [ids])).rows[0].n, 60);
});

test("MGT-110-AC10 a settlement counts the receipt once, and voiding returns the lease to the list", async () => {
  const home = await lease();
  assert.deepEqual(await save([entry(await displayed(home.id))]), ["saved"]);
  assert.equal(await firstBill(home), 0);
  const client = await h.begin();
  try {
    const settlement = await h.call(client, "b011_open", [randomUUID(), home.id, null]);
    assert.equal(settlement.status, "saved");
    await client.query("COMMIT");
  } finally { await h.close(client); }
  assert.equal((await h.db.query(`SELECT draft_deposit_minor::text AS amount FROM app.deposit_settlement_records
    WHERE org_id=$1 AND lease_id=$2 AND status='draft'`, [ORG_ID, home.id])).rows[0].amount, AMOUNT);
  const [saved] = await receipts(home.id);
  assert.equal((await receiptAction(admin, async () => ({
    action: "void", form: { leaseId: home.id, receiptId: saved.id, requestId: randomUUID(), expectedRevision: 1, reason: "Duplicate entry" },
  }))).status, "saved");
  assert.equal((await displayed(home.id)).block, null);
  assert.equal((await h.db.query(`SELECT draft_deposit_minor::text AS amount FROM app.deposit_settlement_records
    WHERE org_id=$1 AND lease_id=$2 AND status='draft'`, [ORG_ID, home.id])).rows[0].amount, "0");
});
