import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { moveOutLines, type MoveOutFacts } from "@/lib/move-out-date";
import { buildStoredConsent } from "./consent";
import { tx } from "./db";
import { createTicket } from "./domain";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { commitImportBatch, dryRunImport, previewImport } from "./import-batch";
import { correctImportedLease, importedLeaseFormOn } from "./imported-lease-terms";
import { readMgt175List } from "./mgt175-lists";
import { readMgt180Lease } from "./mgt180-lease-page";
import { saveMoveOutDate } from "./move-out-date";
import { recordMoveOutNotice } from "./move-out-notice";
import type { ImportRequestRow } from "./owner-import";
import { requireOrgScope } from "./org-guard";
import { ORG_ID, USERS, scheduleHarness } from "./r34-handover-schedule-fixtures";
import type { Session } from "./types";

// MGT-202-AC5b/5c/5d: a room or unit is let again from the day after a recorded move-out day, while the first lease is still active.
let h: Awaited<ReturnType<typeof scheduleHarness>>, admin: Session, today: string;
const env = process.env.MOVE_OUT_NOTICE_ENABLED;
const FAR = "2032-12-31", RENT = 3000000;
const days = (day: string, by: number) => new Date(Date.parse(`${day}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10);
const months = (month: string, by: number) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 + by, 1)).toISOString().slice(0, 7);
const one = async (sql: string, args: unknown[] = []) => (await h.db.query(sql, args)).rows[0];

test.before(async () => {
  process.env.MOVE_OUT_NOTICE_ENABLED = "true";
  h = await scheduleHarness();
  admin = { userId: USERS.admin, sessionId: h.sessions.admin, email: "admin@example.test", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID,
    liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("signup") };
  await enableFullBillForTest(h.db, ORG_ID);
  for (const key of ["billing_previews", "monthly_rent_posting"]) {
    await h.db.query("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, ORG_ID]);
    await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
  }
  today = (await one("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date::text AS d")).d;
});
test.after(async () => {
  if (env === undefined) delete process.env.MOVE_OUT_NOTICE_ENABLED; else process.env.MOVE_OUT_NOTICE_ENABLED = env;
  await h?.cleanup();
});

type Kind = "unit" | "room";
type Place = { property: string; unit: string; room: string | null };
async function place(kind: Kind = "unit"): Promise<Place> {
  const property = (await one("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id", [ORG_ID, `合成物件${randomUUID().slice(0, 8)}`])).id;
  const unit = (await one("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'5F',$3,'by_reading') RETURNING id", [ORG_ID, property, kind === "room" ? "by_room" : "whole_unit"])).id;
  return { property, unit, room: kind === "room" ? (await one("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A') RETURNING id", [ORG_ID, unit])).id : null };
}
type Over = { start?: string; end?: string | null; day?: string | null; status?: string; esign?: string; tenant?: string };
/** A lease with one tenant, written on the connection given: the rules of the database decide. */
async function lease(at: Place, over: Over = {}, on: Client = h.db): Promise<string> {
  const id = (await on.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'TWD',$11) RETURNING id`, [ORG_ID, at.property, at.unit, at.room ? null : at.unit, at.room, over.status ?? "active", over.esign ?? "imported",
    over.start ?? "2025-01-01", over.end === undefined ? FAR : over.end, over.day ?? null, RENT])).rows[0].id as string;
  const tenant = over.tenant ?? (await one("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'合成租客',true) RETURNING id", [ORG_ID])).id;
  await on.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, tenant]);
  return id;
}
const taken = (work: Promise<unknown>, why?: string) => assert.rejects(work, { code: "23P01" }, why);
async function facts(id: string): Promise<MoveOutFacts> {
  const read = await readMgt180Lease(admin, id, { moveOutForm: true });
  const form = read.state === "ready" ? read.lease.moveOut?.form : undefined;
  assert.ok(form);
  return form;
}
const save = async (id: string, day: string | null, f?: MoveOutFacts) =>
  saveMoveOutDate(admin, { leaseId: id, version: (f ?? await facts(id)).version, day, reason: "日期填錯", idempotencyKey: randomUUID() });
const stored = async (id: string) => (await one("SELECT moved_out_on::text AS day FROM leases WHERE id=$1", [id])).day as string | null;
async function withoutTriggers(table: string, write: () => Promise<unknown>) {
  await h.db.query("BEGIN");
  try {
    await h.db.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
    await write();
    await h.db.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
    await h.db.query("COMMIT");
  } catch (error) { await h.db.query("ROLLBACK"); throw error; }
}

test("MGT-202-AC5b: the next lease starts the day after a day in the past or still ahead, for a unit and a room, while the first stays active", async () => {
  for (const kind of ["unit", "room"] as const) for (const day of [days(today, -20), days(today, 20)]) {
    const at = await place(kind), first = await lease(at);
    await taken(lease(at, { start: days(day, 1) }), "no day recorded");
    const f = await facts(first);
    assert.deepEqual(moveOutLines(f, day).at(-1), { key: "free", from: days(day, 1) });
    assert.deepEqual(await save(first, day, f), { state: "saved", day });
    await taken(lease(at, { start: day }), "the day itself");
    await taken(lease(at, { start: "2024-01-01" }), "around both ends");
    const second = await lease(at, { start: days(day, 1) });
    assert.deepEqual((await h.db.query("SELECT status::text, end_date::text AS end FROM leases WHERE id=ANY($1::uuid[]) ORDER BY start_date", [[first, second]])).rows, [{ status: "active", end: FAR }, { status: "active", end: FAR }]);
    // A next lease has its own start, so the form no longer says from when one can start.
    assert.ok(!moveOutLines(await facts(first), days(day, -1)).some(line => line.key === "free"));
  }
});

test("MGT-202-AC5b: a whole unit and its rooms see each other's move-out day", async () => {
  const day = days(today, -20);
  for (const kind of ["unit", "room"] as const) {
    const at = await place(kind);
    await lease(at, { day });
    // The way of renting can't change while a lease is active, so both levels are only reached by hand.
    await withoutTriggers("units", () => h.db.query("UPDATE units SET rental_mode=$2 WHERE id=$1", [at.unit, kind === "unit" ? "by_room" : "whole_unit"]));
    const other: Place = { ...at, room: kind === "unit" ? (await one("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A') RETURNING id", [ORG_ID, at.unit])).id : null };
    await taken(lease(other, { start: day }), kind);
    assert.ok(await lease(other, { start: days(day, 1) }), kind);
  }
});

test("MGT-202-AC5b: a day before the start and a lease without an end are safe", async () => {
  // Spec-Change: MGT-202-AC5b. The older action refuses it like the form; before: it stored the day. A row that has such a day keeps its first day.
  const start = days(today, -30), at = await place(), id = await lease(at, { start });
  assert.deepEqual(await save(id, days(start, -5)), { state: "beforeStart" });
  const old = new Client({ connectionString: process.env.DATABASE_URL });
  await old.connect();
  try { assert.deepEqual(await recordMoveOutNotice(old, { orgId: ORG_ID, actorUserId: USERS.admin, liveOrgId: ORG_ID, environment: "live", leaseId: id, movedOutOn: days(start, -5) }), { ok: false, reason: "before_start" }); } finally { await old.end(); }
  assert.equal(await stored(id), null);
  await h.db.query("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [id, days(start, -5)]);
  await taken(lease(at, { start }), "its first day");
  assert.ok(await lease(at, { start: days(start, 1) }));

  const open = await place(), endless = await lease(open, { end: null }), day = days(today, -3);
  await taken(lease(open, { start: "2040-01-01", end: "2040-12-31" }), "no end");
  assert.equal((await save(endless, day)).state, "saved");
  await taken(lease(open, { start: day }));
  const next = await lease(open, { start: days(day, 1), end: null });
  assert.deepEqual(await save(endless, null), { state: "overlap", leaseId: next, startDate: days(day, 1), endDate: null, signed: true });
});

test("MGT-202-AC5b/5d: the day may move up to the next lease and never into it; the answer says whether that lease is signed", async () => {
  for (const [status, esign, signed] of [["pending_signature", "sent", false], ["pending_signature", "fully_signed", true], ["active", "imported", true]] as const) {
    const at = await place("room"), id = await lease(at), day = days(today, 10), start = days(today, 15);
    assert.equal((await save(id, day)).state, "saved");
    const next = await lease(at, { start, end: FAR, status, esign });
    const overlap = { state: "overlap", leaseId: next, startDate: start, endDate: FAR, signed };
    for (const wrong of [start, days(start, 40), null]) {
      assert.deepEqual(await save(id, wrong), overlap, String(wrong));
      await taken(h.db.query("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [id, wrong]));
      assert.equal(await stored(id), day);
    }
    assert.equal((await save(id, days(start, -1))).state, "saved");
    assert.equal((await save(id, days(today, 2))).state, "saved");
  }
  // Recorded for the first time, after the end date, with the next lease already there.
  const at = await place(), id = await lease(at, { end: days(today, -5) }), next = await lease(at, { start: days(today, -4) });
  assert.deepEqual(await save(id, days(today, -4)), { state: "overlap", leaseId: next, startDate: days(today, -4), endDate: FAR, signed: true });
  assert.equal(await stored(id), null);
});

test("MGT-202-AC5b: two sessions in one unit wait for each other in either order, and never block both", async () => {
  const connect = async () => { const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect(); return { c, pid: (await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number }; };
  const day = days(today, -20), into = days(day, 10), start = days(day, 1);
  type Work = (c: Client, id: string, at: Place) => Promise<unknown>;
  const dated = (to: string): Work => (c, id) => c.query("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [id, to]);
  const made: Work = (c, _id, at) => lease(at, { start }, c);
  const again: Work = (c, _id, at) => c.query("UPDATE leases SET end_date=end_date-1 WHERE unit_id=$1 AND start_date=$2", [at.unit, start]);
  for (const [name, first, then, second, stands] of [
    ["the lease first", made, again, dated(into), false],
    ["a later day first", dated(into), dated(days(into, 1)), made, false],
    ["an earlier day first", dated(days(day, -5)), dated(days(day, -4)), made, true],
  ] as const) {
    const at = await place(), id = await lease(at, { day }), a = await connect(), b = await connect();
    try {
      await a.c.query("BEGIN");
      await first(a.c, id, at);
      const waiting = second(b.c, id, at).then(() => true, error => { assert.equal(error.code, "23P01", name); return false; });
      // Asked until the second session waits for the first one, never for a time.
      for (let i = 0; !(await one("SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS waits", [a.pid, b.pid])).waits; i++) {
        assert.ok(i < 5000, `${name}: never waited`);
        await new Promise(resolve => setImmediate(resolve));
      }
      await then(a.c, id, at);
      await a.c.query("COMMIT");
      assert.equal(await waiting, stands, name);
    } finally { await a.c.end(); await b.c.end(); }
    const kept = (await h.db.query("SELECT coalesce(moved_out_on, end_date)::text AS last, start_date::text AS start FROM leases WHERE unit_id=$1 ORDER BY start_date", [at.unit])).rows;
    if (kept.length === 2) assert.ok(kept[0].last < kept[1].start, name);
  }
});

test("MGT-202-AC5b: no day is billed for two leases, and the nightly run ends the first one after its end date", async () => {
  const month = today.slice(0, 7), past = months(month, -1), at = await place(), day = `${past}-10`;
  const first = await lease(at, { end: days(today, -1), day }), second = await lease(at, { start: `${past}-11` });
  const c = await h.begin("admin"), who = new Map<string, string>();
  try {
    for (const each of [past, month]) {
      const { rows } = (await h.call(c, "j32_full_bill_preview", [`${each}-01`])) as unknown as { rows: { leaseId: string; state: string; periodStart: string; periodEnd: string }[] };
      for (const row of rows.filter(r => [first, second].includes(r.leaseId) && r.state === "ready")) for (let on = row.periodStart; on <= row.periodEnd; on = days(on, 1)) {
        assert.ok(!who.has(on), on);
        who.set(on, row.leaseId);
      }
    }
  } finally { await h.close(c); }
  assert.deepEqual([who.get(`${past}-01`), who.get(day), who.get(`${past}-11`), who.get(`${month}-01`)], [first, first, second, second]);
  await h.db.query("UPDATE leases SET id_retention_auto_end=false WHERE id=$1", [first]);
  await h.db.query("SELECT public.expire_formed_leases()");
  assert.deepEqual((await h.db.query("SELECT status::text FROM leases WHERE id=ANY($1::uuid[]) ORDER BY start_date", [[first, second]])).rows, [{ status: "ended" }, { status: "active" }]);
  assert.equal((await save(first, `${past}-11`)).state, "overlap");
  assert.equal((await save(first, `${past}-09`)).state, "saved");
});

test("MGT-202-AC5b: the import follows the form for the old and the new tenant of one room", async () => {
  for (const mode of ["整層", "分租"]) {
    const mark = randomUUID().slice(0, 8), day = days(today, -15);
    const row = (over: Partial<ImportRequestRow>): ImportRequestRow => ({ line: 2, propertyName: `合成匯入${mark}`, address: `台北市大安區合成路${mark}號`, ownerName: `合成屋主${mark}`, ownerEmail: "", rentalMode: mode, unitLabel: "5F",
      roomLabel: mode === "分租" ? "A" : "", roomType: mode === "分租" ? "套房" : "", area: "", rent: "30000", tenantName: "合成租客一", tenantPhone: "0912000331", tenantEmail: "", startDate: "2025-01-01", endDate: FAR, deposit: "0", dueDay: "5",
      electricity: "", rate: "", billKwh: "", billAmount: "", depositReason: "", rateReason: "", notes: "", ...over });
    const old = row({}), next = (startDate: string) => row({ line: 3, tenantName: "合成租客二", tenantPhone: "0912000332", startDate });
    const run = async (rows: ImportRequestRow[]) => {
      const file = { fileName: `${mark}-${randomUUID().slice(0, 4)}.csv`, rows }, errors = (r: { errors: { line: number; key: string }[] }) => r.errors.map(e => [e.line, e.key]);
      const checked = errors(await dryRunImport(admin, file)), saved = await commitImportBatch(admin, file);
      assert.deepEqual(errors(saved), checked);
      return { errors: checked, leases: saved.created.leases };
    };
    assert.deepEqual(await run([old]), { errors: [], leases: 1 });
    const { id } = await one("SELECT l.id FROM leases l JOIN properties p ON p.id=l.property_id WHERE p.name=$1", [`合成匯入${mark}`]);
    assert.deepEqual(await run([next(days(day, 1))]), { errors: [[3, "im_e_occupied"]], leases: 0 });
    assert.equal((await save(id, day)).state, "saved");
    const before = await one("SELECT to_jsonb(l) AS l FROM leases l WHERE id=$1", [id]);
    assert.deepEqual(await run([next(day)]), { errors: [[3, "im_e_occupied"]], leases: 0 });
    // A file takes one row for a room, as before: both tenants in one file are refused, with nothing saved.
    assert.deepEqual(await run([old, next(days(day, 1))]), { errors: [[3, "im_e_dup"]], leases: 0 });
    assert.deepEqual(await run([next(days(day, 1))]), { errors: [], leases: 1 });
    // Either file again, also the old tenant's with the agreed end date: the lease is found, nothing new is made.
    for (const rows of [[old], [next(days(day, 1))]]) assert.deepEqual(await run(rows), { errors: [], leases: 0 });
    assert.deepEqual(await one("SELECT to_jsonb(l) AS l FROM leases l WHERE id=$1", [id]), before);
  }
});

test("import: a tenant who still lives there comes in with the real end date, and is billed until a move-out day is recorded", async () => {
  const mark = randomUUID().slice(0, 8), end = days(`${today.slice(0, 7)}-01`, -40), none = { file: [], saved: [], other: [] };
  const row = (over: Partial<ImportRequestRow> = {}): ImportRequestRow => ({ line: 2, propertyName: `合成續住${mark}`, address: `台北市大安區合成路${mark}號`, ownerName: `合成屋主${mark}`, ownerEmail: "", rentalMode: "整層", unitLabel: "5F", roomLabel: "", roomType: "", area: "",
    rent: "30000", tenantName: "合成租客一", tenantPhone: "0912000341", tenantEmail: "", startDate: "2024-01-01", endDate: end, deposit: "60000", dueDay: "5", electricity: "", rate: "", billKwh: "", billAmount: "", depositReason: "", rateReason: "", notes: "", ...over });
  const run = async (rows: ImportRequestRow[], stay?: string[]) => {
    const saved = await commitImportBatch(admin, { fileName: `${mark}-${randomUUID().slice(0, 4)}.csv`, rows, sameOwners: stay ? { ...none, stay } : none });
    return { errors: saved.errors.map(e => e.key), leases: saved.created.leases, units: saved.created.units };
  };
  // The server asks for itself: a request without the answer saves nothing.
  assert.deepEqual(await run([row()]), { errors: ["im_e_ended"], leases: 0, units: 0 });
  assert.deepEqual(await run([row()], []), { errors: ["im_e_ended_ask"], leases: 0, units: 0 });
  // Where complete bills are off nothing would end or bill such a lease, so the page doesn't ask, and the answer of a request doesn't count.
  for (const key of ["full_bill_v1", "billing_previews"]) {
    // Without the check of turning complete bills on: other tests' homes have nobody named who keeps their deposit.
    const set = async (on: boolean) => {
      await h.db.query("ALTER TABLE organizations DISABLE TRIGGER USER");
      await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG_ID, key, on]);
      await h.db.query("ALTER TABLE organizations ENABLE TRIGGER USER");
    };
    await set(false);
    try {
      assert.deepEqual(await run([row()], ["2"]), { errors: ["im_e_ended"], leases: 0, units: 0 }, key);
      assert.deepEqual((await previewImport(admin, { fileName: "synthetic.csv", rows: [row()], sameOwners: { ...none, stay: ["2"] } })).map(issue => issue.key), ["im_e_ended"], key);
    } finally { await set(true); }
  }
  assert.deepEqual(await run([row()], ["2"]), { errors: [], leases: 1, units: 1 });
  const read = () => one("SELECT l.id, l.unit_id, l.status::text, l.end_date::text AS end_date, l.moved_out_on, l.deposit_amount_minor::int AS deposit FROM leases l JOIN properties p ON p.id=l.property_id WHERE p.name=$1", [`合成續住${mark}`]);
  const lease = await read();
  assert.deepEqual([lease.status, lease.end_date, lease.moved_out_on, lease.deposit], ["active", end, null, 6000000]);
  await h.db.query("SELECT public.expire_formed_leases()");
  assert.equal((await read()).status, "active", "the nightly run doesn't end it");
  const c = await h.begin("admin");
  try {
    const { rows } = (await h.call(c, "j32_full_bill_preview", [`${today.slice(0, 7)}-01`])) as unknown as { rows: { leaseId: string; state: string; periodStart: string; periodEnd: string }[] };
    const [bill] = rows.filter(r => r.leaseId === lease.id);
    assert.ok(bill, "it is in the bill preview");
    assert.deepEqual([bill.state, bill.periodStart, bill.periodEnd], ["ready", `${today.slice(0, 7)}-01`, days(`${months(today.slice(0, 7), 1)}-01`, -1)], "the whole month");
  } finally { await h.close(c); }
  assert.deepEqual(await run([row()], ["2"]), { errors: [], leases: 0, units: 0 }, "the same file again makes nothing new");

  // Another room, let again already from a later day: its first tenant can't still live there.
  const next = row({ unitLabel: "6F", tenantName: "合成租客二", tenantPhone: "0912000342", startDate: days(end, 10), endDate: FAR });
  assert.deepEqual(await run([next]), { errors: [], leases: 1, units: 1 });
  assert.deepEqual(await run([row({ unitLabel: "6F", tenantName: "合成租客三", tenantPhone: "0912000343" })], ["2"]), { errors: ["im_e_occupied"], leases: 0, units: 0 });
});

test("MGT-202-AC5b: correcting an imported lease follows both move-out days", async () => {
  const at = await place(), day = days(today, -20), first = await lease(at, { day }), second = await lease(at, { start: days(day, 5) });
  const correct = async (id: string, over: { startDate?: string; endDate?: string }) => {
    const form = await tx(admin.userId, client => importedLeaseFormOn(client, ORG_ID, id), requireOrgScope(admin));
    assert.ok(form);
    const f = form.facts;
    return correctImportedLease(admin, { leaseId: id, version: f.version, rentMinor: f.rentMinor, depositMinor: f.depositMinor, startDate: f.startDate, endDate: f.endDate, dueDay: f.dueDay, reason: "日期填錯", depositReason: "", idempotencyKey: randomUUID(), ...over });
  };
  // The next lease can move forward up to the day after, and its neighbour is named with its move-out day.
  assert.deepEqual(await correct(second, { startDate: day }), { state: "overlap", leaseId: first, startDate: "2025-01-01", endDate: day });
  assert.equal((await correct(second, { startDate: days(day, 1) })).state, "saved");
  // The first one's agreed end date can still be put right: the room stays with the next tenant.
  assert.equal((await correct(first, { endDate: days(FAR, -31) })).state, "saved");
});

test("MGT-202-AC5c: with both leases active the former tenant sees nothing of the next one, and a repair or a reading stays with its own lease", async () => {
  const join = async (name: string): Promise<{ contact: string; session: Session }> => {
    const userId = randomUUID(), sessionId = randomUUID();
    await h.db.query("INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud) VALUES($1,$2,'{}'::jsonb,now(),'authenticated','authenticated')", [userId, `relet.${userId}@example.test`]);
    await h.db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, userId, createHash("sha256").update(sessionId).digest("hex")]);
    const contact = (await one("INSERT INTO contacts(org_id,display_name,is_tenant,user_id) VALUES($1,$2,true,$3) RETURNING id", [ORG_ID, name, userId])).id;
    return { contact, session: { ...admin, userId, sessionId, kind: "tenant", role: null } };
  };
  const at = await place("room"), former = await join("合成前租客"), present = await join("合成新租客"), day = days(today, -10);
  const first = await lease(at, { tenant: former.contact, day }), second = await lease(at, { tenant: present.contact, start: days(day, 1) });
  for (const [who, own, other] of [[former, first, second], [present, second, first]] as const) {
    const seen = await tx(who.session.userId, async c => ({
      leases: (await c.query("SELECT id FROM leases WHERE unit_id=$1", [at.unit])).rows.map(r => r.id),
      parties: (await c.query("SELECT 1 FROM lease_parties WHERE lease_id=$1", [other])).rowCount,
    }), { orgId: ORG_ID, environment: "live" });
    assert.deepEqual(seen, { leases: [own], parties: 0 });
    const ticket = (leaseId: string) => createTicket({ ...who.session, leaseId }, { leaseId, category: "other", title: "水龍頭漏水", description: "" });
    await assert.rejects(ticket(other));
    if (who === former) await assert.rejects(ticket(own), { key: "errors.repairMovedOut" });
    else assert.equal((await one("SELECT lease_id FROM maintenance_tickets WHERE id=$1", [await ticket(own)])).lease_id, second);
  }
  // Electricity goes by the days: up to the move-out day the first lease, from the day after the second.
  const c = await h.begin("admin");
  try {
    const stays = (await c.query("SELECT lease_id, greatest(first_day,$3::date)::text AS from, least(last_day,$4::date)::text AS to FROM app.electricity_stays($1,$2::uuid[],$3::date,$4::date) ORDER BY first_day", [ORG_ID, [at.unit], days(day, -5), days(day, 5)])).rows;
    assert.deepEqual(stays, [{ lease_id: first, from: days(day, -5), to: day }, { lease_id: second, from: days(day, 1), to: days(day, 5) }]);
  } finally { await h.close(c); }
});

test("MGT-202-AC5c: the tenant list names the home of today, then the next one, never the one already left", async () => {
  const contact = (await one("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'合成換房租客',true) RETURNING id", [ORG_ID])).id;
  const [old, next, later] = [await place(), await place(), await place()];
  const name = async (at: Place) => (await one("SELECT name FROM properties WHERE id=$1", [at.property])).name;
  const shown = async () => {
    const list = await readMgt175List(admin, "tenants");
    assert.equal(list.state, "ready");
    return list.state === "ready" ? list.rows.find(row => row.id === contact)?.place : undefined;
  };
  const first = await lease(old, { tenant: contact, day: days(today, 3) });
  await lease(later, { tenant: contact, start: days(today, 60) });
  await lease(next, { tenant: contact, start: days(today, 4), status: "pending_signature", esign: "sent" });
  assert.equal(await shown(), `${await name(old)} 5F`);
  await h.db.query("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [first, days(today, -1)]);
  assert.equal(await shown(), `${await name(next)} 5F`);
});

test("MGT-202-AC5b undo: refuses once a room has been let again early and changes nothing; before that it restores the rules, and both can run again", async () => {
  const file = "20261231235840_mgt202_room_free_after_move_out.sql", undo = readFileSync(`scripts/rollback/${file}`, "utf8"), migration = readFileSync(`supabase/migrations/${file}`, "utf8");
  const state = async () => (await h.db.query(`SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid='public.leases'::regclass AND contype='x'
    UNION ALL SELECT p.oid::regprocedure::text, pg_get_functiondef(p.oid) || coalesce(p.proacl::text,'') FROM pg_proc p WHERE p.proname LIKE 'mgt202_%' OR p.proname='fn_lease_target_guard'
    UNION ALL SELECT tgname, pg_get_triggerdef(oid) FROM pg_trigger WHERE tgrelid='public.leases'::regclass AND NOT tgisinternal ORDER BY 1`)).rows;
  const at = await place(), day = days(today, -20), first = await lease(at, { day }), next = await lease(at, { start: days(day, 1) }), now = await state();
  await assert.rejects(h.db.query(undo), (error: Error & { code?: string; hint?: string }) => error.code === "23514" && /old rules can't come back: \d+ room/.test(error.message) && /Repair forward/.test(error.hint ?? ""));
  await h.db.query("ROLLBACK");
  assert.deepEqual(await state(), now);
  await withoutTriggers("leases", () => h.db.query(`UPDATE leases a SET status='cancelled' WHERE a.status IN ('pending_signature','active') AND EXISTS (SELECT 1 FROM leases b WHERE b.unit_id=a.unit_id AND b.id<>a.id
    AND b.status IN ('pending_signature','active') AND b.start_date<a.start_date AND b.term && a.term)`));
  await h.db.query(undo);
  await taken(lease(at, { start: days(day, 1) }), "the rule of before");
  assert.deepEqual((await state()).filter(row => /_excl$/.test(row.name)).map(row => row.name), ["leases_target_room_id_term_excl", "leases_target_unit_id_term_excl"]);
  await h.db.query(migration);
  assert.deepEqual(await state(), now);
  assert.ok(await lease(at, { start: days(day, 1) }));
  assert.deepEqual([await stored(first), (await one("SELECT status::text FROM leases WHERE id=$1", [next])).status], [day, "cancelled"]);
});
