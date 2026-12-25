import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { moveOutLines, moveOutRemovalLines, type MoveOutFacts } from "@/lib/move-out-date";
import { sessionLanding } from "./b064-notification-landing";
import { buildStoredConsent } from "./consent";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { ORG2_ID } from "./ids";
import { commitImportBatch, dryRunImport } from "./import-batch";
import { readMgt180Lease } from "./mgt180-lease-page";
import { moveOutDateOffered, saveMoveOutDate, type MoveOutChange } from "./move-out-date";
import { recordMoveOutNotice } from "./move-out-notice";
import { centerSessionOpen, centerSessionPage } from "./notification-center";
import type { ImportRequestRow } from "./owner-import";
import { ORG_ID, USERS, scheduleHarness, type Who } from "./r34-handover-schedule-fixtures";
import type { Session } from "./types";

// MGT-202: a private database copy, the real page reader, writer, bill issue command and nightly run.
let h: Awaited<ReturnType<typeof scheduleHarness>>, admin: Session, manager: Session, accountant: Session;
let today: string, past: string, thisMonth: string, next: string, after: string, third: string;
const env = process.env.MOVE_OUT_NOTICE_ENABLED;
const shift = (month: string, by: number) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 + by, 1)).toISOString().slice(0, 7);
const days = (day: string, by: number) => new Date(Date.parse(`${day}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10);
const last = (month: string) => days(`${shift(month, 1)}-01`, -1);
const RENT = 3000000;

async function flag(key: string, on: boolean) {
  await h.db.query("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, ORG_ID]);
  await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG_ID, key, on]);
}
test.before(async () => {
  process.env.MOVE_OUT_NOTICE_ENABLED = "true";
  h = await scheduleHarness();
  const staff = (who: Who, role: "admin" | "manager" | "accountant"): Session => ({ userId: USERS[who], sessionId: h.sessions[who], email: `${who}@example.test`, name: "Synthetic", kind: "staff",
    role, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("signup") });
  admin = staff("admin", "admin"); manager = staff("manager", "manager"); accountant = staff("accountant", "accountant");
  await enableFullBillForTest(h.db, ORG_ID);
  for (const key of ["billing_previews", "monthly_rent_posting"]) await flag(key, true);
  today = (await one("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date::text AS d", [])).d;
  thisMonth = today.slice(0, 7); past = shift(thisMonth, -1); next = shift(thisMonth, 1); after = shift(thisMonth, 2); third = shift(thisMonth, 3);
});
test.after(async () => {
  if (env === undefined) delete process.env.MOVE_OUT_NOTICE_ENABLED; else process.env.MOVE_OUT_NOTICE_ENABLED = env;
  await h?.cleanup();
});

const one = async (sql: string, args: unknown[]) => (await h.db.query(sql, args)).rows[0];
async function lease(over: { start?: string; end?: string | null; method?: string; tenant?: string } = {}) {
  const property = (await one("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id", [ORG_ID, "合成物件" + randomUUID().slice(0, 8)])).id;
  const unit = (await one("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'5F','whole_unit',$3) RETURNING id", [ORG_ID, property, over.method ?? "by_reading"])).id;
  const id = (await one(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$3,'active','imported',$4,$5,'TWD',$6) RETURNING id`, [ORG_ID, property, unit, over.start ?? "2025-01-01", over.end === undefined ? "2032-12-31" : over.end, RENT])).id as string;
  const payer = over.tenant ?? (await one("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'合成租客',true) RETURNING id", [ORG_ID])).id;
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, payer]);
  return id;
}
/** Another active lease in the unit of this one, on its own connection or in the open transaction given. */
async function neighbour(id: string, start: string, end: string, on?: Client) {
  const c = on ?? new Client({ connectionString: process.env.DATABASE_URL });
  if (!on) await c.connect();
  try {
    return (await c.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
      SELECT org_id,property_id,unit_id,target_unit_id,'active','imported',$2,$3,'TWD',$4 FROM leases WHERE id=$1 RETURNING id`, [id, start, end, RENT])).rows[0].id as string;
  } finally { if (!on) await c.end(); }
}
/** A tenant who pays, so that the planner can bill the lease. */
async function tenant(id: string, on?: Client) {
  const payer = (await one("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'合成租客',true) RETURNING id", [ORG_ID])).id;
  await (on ?? h.db).query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, payer]);
  return id;
}
const nextLease = async (id: string, start: string, end = "2032-12-31") => tenant(await neighbour(id, start, end));
/** The nightly run, for a lease whose end date and day have passed. */
async function nightly(id: string) {
  await h.db.query("UPDATE leases SET id_retention_auto_end=false WHERE id=$1", [id]);
  await h.db.query("SELECT public.expire_formed_leases()");
  assert.equal((await one("SELECT status::text FROM leases WHERE id=$1", [id])).status, "ended");
}
/** Who the planner would bill for every day from the first to the last month. Two leases for one day fail here. */
async function billedDays(ids: string[], first: string, final: string) {
  const who = new Map<string, string>();
  for (let month = first; month <= final; month = shift(month, 1)) for (const id of ids) {
    const row = await plan(id, month);
    if (row?.state !== "ready") continue;
    assert.ok(row.periodStart && row.periodEnd);
    for (let day = row.periodStart; day <= row.periodEnd; day = days(day, 1)) {
      assert.ok(!who.has(day), `${day} would be billed twice`);
      who.set(day, id);
    }
  }
  return who;
}
/** The two leases follow each other: the first up to its last day, the second from the day after, and no day is left out. */
async function follows(first: string, second: string, day: string) {
  const who = await billedDays([first, second], past, next);
  for (let at = `${past}-01`; at <= last(next); at = days(at, 1)) assert.equal(who.get(at), at <= day ? first : second, at);
}
async function page(id: string, who = admin) {
  const read = await readMgt180Lease(who, id, { moveOutForm: true });
  assert.equal(read.state, "ready");
  return read.state === "ready" ? read.lease : assert.fail();
}
async function facts(id: string): Promise<MoveOutFacts> {
  const form = (await page(id)).moveOut?.form;
  assert.ok(form);
  return form;
}
const change = (id: string, f: Pick<MoveOutFacts, "version">, day: string | null, over: Partial<MoveOutChange> = {}): MoveOutChange =>
  ({ leaseId: id, version: f.version, day, reason: "日期填錯", idempotencyKey: randomUUID(), ...over });
const save = async (id: string, day: string | null, over: Partial<MoveOutChange> = {}, who = admin) => saveMoveOutDate(who, change(id, await facts(id), day, over));
const stored = async (id: string) => (await one("SELECT moved_out_on::text AS day FROM leases WHERE id=$1", [id])).day as string | null;
type PlanRow = { leaseId: string; periodStart: string | null; periodEnd: string | null; state: string; reason: string | null; totalMinor: string | null; digest: string | null };
async function plan(id: string, month: string): Promise<PlanRow | undefined> {
  const c = await h.begin("admin");
  try { return ((await h.call(c, "j32_full_bill_preview", [`${month}-01`])) as unknown as { rows: PlanRow[] }).rows.find(row => row.leaseId === id); } finally { await h.close(c); }
}
async function issue(id: string, month: string, digest?: string | null) {
  const planned = digest === undefined ? (await plan(id, month))?.digest : digest, c = await h.begin("admin");
  try {
    const result = await h.call(c, "j32_full_bill_issue", [randomUUID(), id, `${month}-01`, planned]) as unknown as { status: string };
    await c.query("COMMIT");
    return result.status;
  } finally { await h.close(c); }
}
/** Every stored fact of the lease's bills, their lines and their ledger. */
const billsOf = async (id: string) => (await h.db.query(`SELECT to_jsonb(i) AS bill, (SELECT jsonb_agg(to_jsonb(il) ORDER BY il.line_no) FROM invoice_lines il WHERE il.invoice_id=i.id) AS lines,
    (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.id) FROM app.j32_full_bill_occurrences o WHERE o.lease_id=i.lease_id) AS issued,
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM ledger_entries e WHERE e.org_id=i.org_id AND e.lease_id=i.lease_id) AS ledger
  FROM invoices i WHERE i.lease_id=$1 ORDER BY i.period_start, i.id`, [id])).rows;
const keys = (f: MoveOutFacts, day: string) => moveOutLines(f, day).map(line => line.key);

test("MGT-202-AC2/3: the month's bill runs up to the day and no later bill is made", async () => {
  const id = await lease(), day = `${next}-10`;
  assert.deepEqual((await page(id)).moveOut?.act, true);
  // Spec-Change: MGT-202-AC5b — the last sentence gives the first day of a new lease.
  assert.deepEqual(moveOutLines(await facts(id), day), [{ key: "runs", month: next, day }, { key: "electricity", months: [next], bill: true }, { key: "free", from: `${next}-11` }]); // Spec-Change: MGT-202-AC5b — the first day of a new lease, no longer until when the unit stays taken.
  assert.deepEqual(await save(id, day, { reason: "" }), { state: "saved", day });
  assert.equal((await plan(id, next))?.totalMinor, String(RENT / 30 * 10));
  assert.equal(await issue(id, next), "created");
  assert.deepEqual((await billsOf(id)).map(b => [b.lines[0].amount_minor, b.lines[0].service_period]), [[RENT / 30 * 10, `[${next}-01,${next}-11)`]]);
  assert.notEqual((await plan(id, after))?.state, "ready");
  assert.equal((await plan(id, thisMonth))?.totalMinor, String(RENT));
  const audit = await h.db.query(`SELECT actor_user_id AS who, reason, old_row->>'moved_out_on' AS was, new_row->>'moved_out_on' AS now FROM audit_log
    WHERE table_name='leases' AND row_id=$1 AND request_id LIKE 'mgt202:%'`, [id]);
  assert.deepEqual(audit.rows, [{ who: USERS.admin, reason: null, was: null, now: day }]);
});

test("MGT-202-AC3/4: a bill already issued stays exactly as issued when a date is recorded, corrected and removed", async () => {
  const id = await lease();
  for (const month of [next, after]) assert.equal(await issue(id, month), "created");
  const before = await billsOf(id);
  assert.equal(before.length, 2);
  const f = await facts(id);
  assert.deepEqual(keys(f, `${next}-15`), ["whole", "electricity", "refund", "later", "unpaid", "free"]);
  assert.deepEqual(keys(f, last(next)), ["whole", "electricity", "later", "unpaid", "free"]);
  for (const day of [`${next}-15`, `${next}-20`, last(next), null]) {
    assert.deepEqual(await save(id, day), { state: "saved", day });
    assert.deepEqual(await billsOf(id), before, String(day));
    assert.equal((await plan(id, third))?.state === "ready", day === null);
  }
});

test("MGT-202-AC4: a bill made with the first date stays, and the days after it are named and never billed", async () => {
  const id = await lease();
  await save(id, `${next}-10`);
  assert.equal(await issue(id, next), "created");
  const before = await billsOf(id), f = await facts(id), gap = { key: "gap", from: `${next}-11`, to: last(next) };
  assert.deepEqual(moveOutLines(f, `${next}-20`).slice(0, 3), [{ key: "earlierDay", month: next, day: `${next}-20` }, { key: "electricity", months: [thisMonth, next], bill: true }, { ...gap, to: `${next}-20` }]);
  assert.deepEqual(moveOutLines(f, `${next}-05`).slice(0, 3).map(line => line.key), ["earlierDay", "electricity", "refund"]);
  assert.deepEqual(moveOutLines(f, `${after}-05`).slice(0, 3), [{ key: "earlierDay", month: next, day: `${next}-10` }, gap, { key: "runs", month: after, day: `${after}-05` }]);
  assert.deepEqual(moveOutRemovalLines(f), [{ key: "earlierDay", month: next, day: `${next}-10` }, gap]);
  await save(id, `${next}-20`);
  assert.deepEqual([(await plan(id, next))?.state === "ready", await issue(id, next, "0".repeat(64)) === "created"], [false, false]);
  await save(id, null);
  assert.notEqual((await plan(id, next))?.state, "ready");
  assert.equal((await plan(id, after))?.totalMinor, String(RENT));
  assert.deepEqual(await billsOf(id), before);
});

test("MGT-202: two people at once save one day; the other gets the facts now and nothing of theirs is stored", async () => {
  const id = await lease(), f = await facts(id), wanted = [`${next}-10`, `${next}-20`];
  const both = await Promise.all([admin, manager].map((who, i) => saveMoveOutDate(who, change(id, f, wanted[i], { reason: "" }))));
  assert.deepEqual(both.map(r => r.state).sort(), ["saved", "stale"]);
  const lost = both.find(r => r.state === "stale"), day = await stored(id);
  assert.ok(lost?.state === "stale" && lost.facts?.day === day && day !== null && wanted.includes(day));
  assert.equal((await one("SELECT count(*)::int AS n FROM app.mgt202_changes WHERE lease_id=$1", [id])).n, 1);
  // The same press again answers the same; another day under that key is refused.
  const again = change(id, await facts(id), `${next}-12`);
  assert.deepEqual(await saveMoveOutDate(admin, again), { state: "saved", day: `${next}-12` });
  assert.deepEqual(await saveMoveOutDate(admin, again), { state: "saved", day: `${next}-12` });
  assert.equal((await saveMoveOutDate(admin, { ...again, day: `${next}-13` })).state, "stale");
  assert.equal(await stored(id), `${next}-12`);
});

test("MGT-202-AC4: a month written off after the first day is named when the lease runs on; nothing here bills it again", async () => {
  const id = await lease();
  assert.equal(await issue(id, after), "created");
  await withoutTriggers(["invoice_lines"], async () => { await h.db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor,service_period)
    SELECT org_id,id,9,'utility','電費',1,100,100,daterange($2::date,$3::date,'[]') FROM invoices WHERE lease_id=$1`, [id, `${thisMonth}-01`, last(next)]); });
  // The bill that stands has the electricity up to the end of next month.
  const billed = await facts(id);
  assert.equal(billed.electricityTo, last(next));
  assert.deepEqual(keys(billed, `${next}-10`).slice(0, 2), ["runs", "later"]);
  await save(id, `${next}-10`);
  await withoutTriggers(["invoices"], async () => { await h.db.query("UPDATE invoices SET status='written_off' WHERE lease_id=$1", [id]); });
  const f = await facts(id), gone = { key: "gap", from: `${after}-01`, to: last(after) };
  assert.deepEqual([f.covers.map(cover => cover.state), f.billable, f.electricityTo], [["written_off"], true, null]);
  assert.deepEqual(moveOutRemovalLines(f), [gone]);
  assert.deepEqual(moveOutLines(f, `${third}-05`).slice(0, 2), [gone, { key: "runs", month: third, day: `${third}-05` }]);
  await save(id, null);
  assert.notEqual((await plan(id, after))?.state, "ready");
  assert.equal((await plan(id, third))?.totalMinor, String(RENT));
  // A rent the planner refuses: no bill is promised.
  await h.db.query("UPDATE leases SET rent_amount_minor=rent_amount_minor+50 WHERE id=$1", [id]);
  assert.notEqual((await plan(id, third))?.state, "ready");
  assert.deepEqual(keys(await facts(id), `${third}-05`).slice(0, 1), ["gap"]);
});

test("MGT-202: a day another lease already has is refused, recorded or corrected, for a unit and its rooms", async () => {
  const end = days(today, -20), id = await lease({ end }), start = days(today, -10);
  const second = await neighbour(id, start, "2032-12-31");
  assert.deepEqual(await save(id, start), { state: "overlap", leaseId: second, startDate: start, endDate: "2032-12-31", signed: true }); // Spec-Change: MGT-202-AC5d — signed decides what the form tells staff.
  assert.equal(await stored(id), null);
  assert.equal((await save(id, days(start, -1))).state, "saved");
  assert.equal((await save(id, days(start, 3))).state, "overlap");
  assert.equal(await stored(id), days(start, -1));
  // After the nightly run ended it, and when the other lease has ended too.
  await h.db.query("UPDATE leases SET status='ended' WHERE id=ANY($1::uuid[])", [[id, second]]);
  await h.db.query("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [second, days(start, 2)]);
  assert.equal((await save(id, days(start, 1))).state, "overlap");
  assert.equal((await save(id, end)).state, "saved");
  // The older form writes the row directly: the database refuses it as well.
  await assert.rejects(h.db.query("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [id, start]), { code: "23P01" });
  const old = new Client({ connectionString: process.env.DATABASE_URL });
  await old.connect();
  try {
    await assert.rejects(recordMoveOutNotice(old, { orgId: ORG_ID, actorUserId: USERS.admin, liveOrgId: ORG_ID, environment: "live", leaseId: id, movedOutOn: start }), { code: "23P01" });
  } finally { await old.end(); }
  // Two rooms of one unit don't meet; the same room does.
  const unit = (await one("INSERT INTO units(org_id,property_id,label,rental_mode) SELECT org_id,property_id,'6F','by_room' FROM leases WHERE id=$1 RETURNING id", [id])).id;
  const [a, b] = await Promise.all(["A", "B"].map(async label => (await one("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,$3) RETURNING id", [ORG_ID, unit, label])).id as string));
  const room = async (target: string, from: string, to: string) => (await one(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    SELECT org_id,property_id,$2,$3,'active','imported',$4,$5,'TWD',$6 FROM leases WHERE id=$1 RETURNING id`, [id, unit, target, from, to, RENT])).id as string;
  const inA = await room(a, "2025-01-01", end);
  await room(b, start, "2032-12-31");
  assert.equal((await save(inA, start)).state, "saved");
  await assert.rejects(room(a, start, "2032-12-31"), { code: "23P01" });
  assert.ok(await room(a, days(start, 1), "2032-12-31"), "from the day after");
});

test("MGT-202: an ended lease keeps its days up to the recorded one, so no day is billed for two leases (A, B)", async () => {
  // A: ended on its last day; a new lease from the middle of that month would be billed for the same days.
  const a = await lease({ end: last(past) });
  assert.equal((await save(a, last(past))).state, "saved");
  await nightly(a);
  await assert.rejects(neighbour(a, `${past}-15`, "2032-12-31"), { code: "23P01" });
  await assert.rejects(neighbour(a, last(past), "2032-12-31"), { code: "23P01" }, "the last day itself");
  await follows(a, await nextLease(a, `${thisMonth}-01`), last(past));

  // B: a wrong early day let the next lease in; correcting it into that lease is refused, up to the day before it is not.
  const b = await lease({ end: last(shift(past, -1)) });
  assert.equal((await save(b, `${past}-02`)).state, "saved");
  await nightly(b);
  const after = await nextLease(b, `${past}-10`);
  assert.deepEqual(await save(b, `${past}-20`), { state: "overlap", leaseId: after, startDate: `${past}-10`, endDate: "2032-12-31", signed: true }); // Spec-Change: MGT-202-AC5d — signed decides what the form tells staff.
  await assert.rejects(h.db.query("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [b, `${past}-20`]), { code: "23P01" });
  assert.equal(await stored(b), `${past}-02`);
  assert.equal((await save(b, `${past}-09`)).state, "saved");
  await follows(b, after, `${past}-09`);
  // The other lease has ended too: its own recorded day counts, no longer its end date.
  await h.db.query("UPDATE leases SET status='ended', moved_out_on=$2 WHERE id=$1", [after, `${past}-12`]);
  assert.equal((await save(b, `${past}-11`)).state, "overlap");
  await billedDays([b, after], past, next);
  // A lease that was cancelled has no days.
  await withoutTriggers(["leases"], async () => { await h.db.query("UPDATE leases SET status='cancelled' WHERE id=$1", [after]); });
  assert.equal((await save(b, `${past}-11`)).state, "saved");
  await withoutTriggers(["leases"], async () => { await h.db.query("UPDATE leases SET status='cancelled' WHERE id=$1", [b]); });
  await follows(b, await nextLease(b, `${past}-01`), days(`${past}-01`, -1));
});

test("MGT-202: a date can't be removed while the next lease has the days after it", async () => {
  const id = await lease({ end: last(thisMonth) });
  assert.equal((await save(id, last(thisMonth))).state, "saved");
  const second = await nextLease(id, `${next}-01`);
  assert.deepEqual(await save(id, null), { state: "overlap", leaseId: second, startDate: `${next}-01`, endDate: "2032-12-31", signed: true }); // Spec-Change: MGT-202-AC5d — signed decides what the form tells staff.
  await assert.rejects(h.db.query("UPDATE leases SET moved_out_on=NULL WHERE id=$1", [id]), { code: "23P01" });
  assert.equal(await stored(id), last(thisMonth));
  await follows(id, second, last(thisMonth));
  await withoutTriggers(["leases"], async () => { await h.db.query("UPDATE leases SET status='cancelled' WHERE id=$1", [second]); });
  assert.deepEqual(await save(id, null), { state: "saved", day: null });
  assert.equal((await plan(id, next))?.totalMinor, String(RENT));
});

// Spec-Change: MGT-202-AC5b — the room is free from the day after the move-out day, no longer from the day after the end date.
test("MGT-202-AC5b: after an early move-out the next lease starts the day after, also before the first has ended", async () => {
  const id = await lease({ end: last(past) }), day = `${past}-10`;
  assert.equal((await save(id, day)).state, "saved");
  await assert.rejects(neighbour(id, day, "2032-12-31"), { code: "23P01" }, "the day itself");
  const second = await nextLease(id, days(day, 1));
  await follows(id, second, day);
  await nightly(id);
  await assert.rejects(neighbour(id, day, day), { code: "23P01" });
  await follows(id, second, day);
});

test("MGT-202: leases without any recorded date work as before", async () => {
  // The first is past its end date, still active and without a date; or it ended without one.
  const id = await lease({ end: last(past) });
  assert.ok(await neighbour(id, `${thisMonth}-01`, "2032-12-31"));
  const ended = await lease({ end: last(past) });
  await h.db.query("UPDATE leases SET status='ended' WHERE id=$1", [ended]);
  const second = await neighbour(ended, `${past}-15`, `${past}-20`);
  await h.db.query("UPDATE leases SET end_date=$2 WHERE id=$1", [second, `${past}-18`]);
  // The old end date of the first doesn't block recording a day for the second.
  assert.equal((await save(second, `${past}-25`)).state, "saved");
  assert.equal((await save(second, null)).state, "saved");
  assert.equal((await one("SELECT count(*)::int AS n FROM leases WHERE unit_id=(SELECT unit_id FROM leases WHERE id=$1)", [ended])).n, 2);
});

test("MGT-202: a new lease and a day written directly in the same unit wait for each other and never block both", async () => {
  const other = async (work: (c: Client) => Promise<unknown>) => {
    const c = new Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try { await c.query("BEGIN"); await work(c); await c.query("COMMIT"); } finally { await c.end(); }
  };
  const dated = (id: string) => (c: Client) => c.query("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [id, `${past}-20`]);
  const made = (id: string) => async (c: Client) => tenant(await neighbour(id, `${thisMonth}-01`, "2032-12-31", c), c);
  for (const first of ["lease", "date"] as const) {
    const id = await lease({ end: `${past}-10` });
    let waiting: Promise<unknown> = Promise.resolve();
    await other(async c => {
      // The first session writes, the second starts and waits, then the first writes again in the same unit.
      const second = first === "lease" ? await neighbour(id, `${thisMonth}-01`, "2032-12-31", c) : null;
      if (!second) await dated(id)(c);
      waiting = other(first === "lease" ? dated(id) : made(id));
      waiting.catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 300));
      if (second) await tenant(second, c); else await c.query("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [id, `${past}-21`]);
    });
    await waiting;
    const second = (await one("SELECT id FROM leases WHERE unit_id=(SELECT unit_id FROM leases WHERE id=$1) AND id<>$1", [id])).id;
    const who = await billedDays([id, second], past, next);
    assert.deepEqual([who.get(await stored(id) ?? ""), who.get(`${thisMonth}-01`)], [id, second]);
  }
});

test("MGT-202: the import preview names the row whose lease starts on days of an ended lease, and the database agrees", async () => {
  const mark = randomUUID().slice(0, 8);
  const row = (over: Partial<ImportRequestRow>): ImportRequestRow => ({ line: 2, propertyName: `合成匯入${mark}`, address: `台北市大安區合成路${mark}號`, ownerName: `合成屋主${mark}`, ownerEmail: "", rentalMode: "整層", unitLabel: "5F",
    roomLabel: "", roomType: "", area: "12", rent: "30000", tenantName: "合成租客一", tenantPhone: "0912000221", tenantEmail: "", startDate: "2025-01-01", endDate: "2032-12-31", deposit: "0", dueDay: "5", electricity: "",
    rate: "", billKwh: "", billAmount: "", depositReason: "", rateReason: "", notes: "", ...over });
  const next1 = (startDate: string) => row({ line: 7, tenantName: "合成租客二", tenantPhone: "0912000222", startDate });
  assert.deepEqual((await commitImportBatch(admin, { fileName: `a-${mark}.csv`, rows: [row({})] })).errors, []);
  const { id } = await one("SELECT l.id FROM leases l JOIN properties p ON p.id=l.property_id WHERE p.name=$1", [`合成匯入${mark}`]);
  await h.db.query("UPDATE leases SET end_date=$2, moved_out_on=$2 WHERE id=$1", [id, last(past)]);
  await nightly(id);
  const errors = (result: { errors: { line: number; key: string }[] }) => result.errors.map(issue => [issue.line, issue.key]);
  assert.deepEqual(errors(await dryRunImport(admin, { fileName: `b-${mark}.csv`, rows: [next1(`${past}-15`)] })), [[7, "im_e_occupied"]]);
  const refused = await commitImportBatch(admin, { fileName: `b-${mark}.csv`, rows: [next1(`${past}-15`)] });
  assert.deepEqual([errors(refused), refused.created.leases], [[[7, "im_e_occupied"]], 0]);
  await assert.rejects(neighbour(id, `${past}-15`, "2032-12-31"), { code: "23P01" });
  // The day is written while the import runs: the import waits, then its answer names the same row and nothing is saved.
  await h.db.query("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [id, `${past}-10`]);
  const c = await h.begin("admin");
  try {
    await c.query("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [id, last(past)]);
    const racing = commitImportBatch(admin, { fileName: `r-${mark}.csv`, rows: [next1(`${past}-15`)] });
    racing.catch(() => {});
    for (let i = 0; ; i++) {
      if ((await h.db.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rowCount) break;
      assert.ok(i < 100, "the import never waited");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await c.query("COMMIT");
    const raced = await racing;
    assert.deepEqual([errors(raced), raced.created.leases], [[[7, "im_e_occupied"]], 0]);
  } finally { await h.close(c); }
  assert.deepEqual(errors(await dryRunImport(admin, { fileName: `c-${mark}.csv`, rows: [next1(`${thisMonth}-01`)] })), []);
  assert.equal((await commitImportBatch(admin, { fileName: `c-${mark}.csv`, rows: [next1(`${thisMonth}-01`)] })).created.leases, 1);
  const second = (await one("SELECT id FROM leases WHERE unit_id=(SELECT unit_id FROM leases WHERE id=$1) AND id<>$1", [id])).id;
  await follows(id, second, last(past));
});

test("MGT-202: a date and a new lease in the same unit at the same moment never both stand", async () => {
  const end = days(today, -20), start = days(today, -10);
  for (const first of ["lease", "date"] as const) {
    const id = await lease({ end }), f = await facts(id), c = await h.begin("admin");
    if (first === "lease") {
      let waiting: ReturnType<typeof saveMoveOutDate>;
      try {
        await neighbour(id, start, "2032-12-31", c);
        waiting = saveMoveOutDate(admin, change(id, f, start));
        await new Promise(resolve => setTimeout(resolve, 300));
        await c.query("COMMIT");
      } finally { await h.close(c); }
      assert.equal((await waiting).state, "overlap");
      assert.equal(await stored(id), null);
    } else {
      try {
        await c.query("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [id, start]);
        const waiting = assert.rejects(neighbour(id, start, "2032-12-31"), { code: "23P01" });
        await new Promise(resolve => setTimeout(resolve, 300));
        await c.query("COMMIT");
        await waiting;
      } finally { await h.close(c); }
      assert.equal(await stored(id), start);
    }
  }
  for (let i = 0; i < 6; i++) {
    const id = await lease({ end }), f = await facts(id);
    const [dated, made] = await Promise.all([saveMoveOutDate(admin, change(id, f, start)), neighbour(id, start, "2032-12-31").then(() => true, error => { assert.equal(error.code, "23P01"); return false; })]);
    assert.deepEqual([dated.state, await stored(id)], made ? ["overlap", null] : ["saved", start]);
  }
});

test("MGT-202: a date and that month's bill at the same moment never disagree", async () => {
  for (let i = 0; i < 6; i++) {
    const id = await lease(), f = await facts(id), digest = (await plan(id, next))!.digest;
    const [made, dated] = await Promise.all([issue(id, next, digest), saveMoveOutDate(admin, change(id, f, `${next}-10`))]);
    const total = (await billsOf(id)).map(b => b.lines[0].amount_minor).join(), day = await stored(id);
    // Bill first: the person is told and saves again knowing it. Date first: the bill is planned again.
    if (made === "created") assert.deepEqual([dated.state, total, day], ["stale", String(RENT), null]);
    else assert.deepEqual([dated.state, total, day], ["saved", "", `${next}-10`]);
  }
  // Both orders, forced. Date first: the bill planned before it is refused, a new plan runs up to the day.
  const dated = await lease(), planned = (await plan(dated, next))!.digest;
  assert.equal((await save(dated, `${next}-10`)).state, "saved");
  assert.notEqual(await issue(dated, next, planned), "created");
  assert.deepEqual(await billsOf(dated), []);
  assert.equal(await issue(dated, next), "created");
  // Bill first: while it holds the month the date waits, and then sees it.
  const id = await lease(), f = await facts(id), digest = (await plan(id, next))!.digest, c = await h.begin("admin");
  let waiting: ReturnType<typeof saveMoveOutDate>;
  try {
    assert.equal((await h.call(c, "j32_full_bill_issue", [randomUUID(), id, `${next}-01`, digest])).status, "created");
    waiting = saveMoveOutDate(admin, change(id, f, `${next}-10`));
    await new Promise(resolve => setTimeout(resolve, 300));
    await c.query("COMMIT");
  } finally { await h.close(c); }
  const result = await waiting;
  assert.ok(result.state === "stale" && result.facts?.covers.length === 1);
  assert.equal(await stored(id), null);
});

test("MGT-202-AC4b: after the nightly run ended the lease the day can be corrected up to today, not removed, and the lease stays ended", async () => {
  const id = await lease({ end: days(today, -5) }), day = days(today, -3);
  assert.ok(keys(await facts(id), day).includes("ends"));
  assert.ok(!keys(await facts(id), days(today, 1)).includes("ends"));
  await h.db.query("UPDATE leases SET id_retention_auto_end=false WHERE id=$1", [id]);
  assert.deepEqual(await save(id, day), { state: "saved", day });
  await h.db.query("SELECT public.expire_formed_leases()");
  assert.equal((await one("SELECT status::text FROM leases WHERE id=$1", [id])).status, "ended");
  const f = await facts(id);
  assert.deepEqual([f.ended, f.day], [true, day]);
  assert.ok(!keys(f, today).includes("ends"));
  assert.deepEqual(await save(id, days(today, 1)), { state: "afterToday" });
  await assert.rejects(save(id, null), { key: "errors.required" });
  for (const other of [today, days(today, -10), "2025-01-01"]) assert.deepEqual(await save(id, other), { state: "saved", day: other });
  assert.deepEqual(await save(id, "2024-12-31"), { state: "beforeStart" });
  assert.deepEqual(await one("SELECT status::text, moved_out_on::text AS day FROM leases WHERE id=$1", [id]), { status: "ended", day: "2025-01-01" });
});

test("MGT-202: an ended lease of a whole unit can still be corrected after the unit was switched to rooms, up to the next lease's days", async () => {
  const id = await lease({ end: last(past) });
  await h.db.query("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [id, last(past)]);
  await nightly(id);
  const { org_id, unit_id } = await one("SELECT org_id, unit_id FROM leases WHERE id=$1", [id]);
  await h.db.query("UPDATE units SET rental_mode='by_room' WHERE id=$1", [unit_id]);
  const room = (await one("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A') RETURNING id", [org_id, unit_id])).id;
  assert.equal((await save(id, `${past}-20`, { reason: "更正" })).state, "saved");
  assert.equal(await stored(id), `${past}-20`);
  await h.db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    SELECT org_id,property_id,unit_id,$2,'active','imported',$3,'2032-12-31','TWD',1000000 FROM leases WHERE id=$1`, [id, room, `${past}-25`]);
  assert.equal((await save(id, last(past), { reason: "更正" })).state, "overlap");
  assert.equal(await stored(id), `${past}-20`);
});

test("MGT-202-AC1: who sees the row, who may save, and nothing with the switch off", async () => {
  const id = await lease(), f = await facts(id), input = change(id, f, `${next}-10`);
  assert.deepEqual((await page(id, accountant)).moveOut, { act: false });
  assert.equal((await page(id, manager)).moveOut?.act, true);
  assert.deepEqual([await moveOutDateOffered(admin), await moveOutDateOffered(manager), await moveOutDateOffered(accountant)], [{ act: true }, { act: true }, { act: false }]);
  await assert.rejects(saveMoveOutDate(accountant, input), { key: "errors.forbidden" });
  await assert.rejects(saveMoveOutDate({ ...admin, role: null, kind: "tenant", userId: USERS.tenant, sessionId: h.sessions.tenant }, input), { key: "errors.forbidden" });
  await assert.rejects(saveMoveOutDate({ ...admin, orgId: ORG2_ID, liveOrgId: ORG2_ID }, input));
  await assert.rejects(saveMoveOutDate(admin, { ...input, leaseId: randomUUID() }), { key: "errors.notFound" });
  assert.deepEqual(await saveMoveOutDate(admin, { ...input, day: "2026-02-30" }), { state: "invalid" });
  const later = await lease({ start: `${after}-01` });
  assert.equal((await page(later)).moveOut, undefined, "not started");
  assert.deepEqual(await saveMoveOutDate(admin, change(later, f, `${after}-10`)), { state: "stale", facts: null });
  for (const off of [() => flag("move_out_notice", false), async () => { await flag("move_out_notice", true); process.env.MOVE_OUT_NOTICE_ENABLED = "false"; }]) {
    await off();
    assert.equal((await page(id)).moveOut, undefined);
    assert.equal(await moveOutDateOffered(admin), null);
    await assert.rejects(saveMoveOutDate(admin, input), { key: "errors.notFound" });
  }
  process.env.MOVE_OUT_NOTICE_ENABLED = "true";
  assert.equal(await stored(id), null);
  assert.deepEqual(await saveMoveOutDate(manager, input), { state: "saved", day: `${next}-10` });
  // Correcting and removing ask why; saving the same day again is nothing to save.
  for (const [day, reason] of [[`${next}-11`, " "], [null, ""], [`${next}-10`, "同一天"]] as const) await assert.rejects(save(id, day, { reason }), { key: "errors.required" });
  assert.equal(await stored(id), `${next}-10`);
});

/** A state that takes a whole settlement to reach, written into this private copy with the tables' own triggers off. */
async function withoutTriggers(tables: string[], write: () => Promise<void>) {
  await h.db.query("BEGIN");
  try {
    for (const table of tables) await h.db.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
    await write();
    for (const table of tables) await h.db.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
    await h.db.query("COMMIT");
  } catch (error) { await h.db.query("ROLLBACK"); throw error; }
}

test("MGT-202-AC7: a sent settlement and a renewal refuse the date, also when they came after the form was opened", async () => {
  const settled = await lease(), opened = await facts(settled), record = randomUUID();
  await withoutTriggers(["app.deposit_settlement_records", "app.deposit_settlement_versions"], async () => {
    await h.db.query(`INSERT INTO app.deposit_settlement_records(id,org_id,lease_id,basis,status,deposit_held_minor,currency,created_by,document_revision,
      sent_version,minor_unit,confirmed_total_deduction_minor,confirmed_at) VALUES($1,$2,$3,'move_out','confirmed',2000000,'TWD',$4,1,1,2,0,now())`, [record, ORG_ID, settled, USERS.admin]);
    await h.db.query(`INSERT INTO app.deposit_settlement_versions(org_id,lease_id,settlement_id,version_no,deposit_held_minor,total_deduction_minor,
      refund_due_minor,topup_due_minor,currency,minor_unit,line_count,lines,request_id,sent_by) VALUES($1,$2,$3,1,2000000,0,2000000,0,'TWD',2,0,'[]',$4,$5)`,
    [ORG_ID, settled, record, randomUUID(), USERS.admin]);
  });
  for (const f of [opened, await facts(settled)]) {
    const result = await saveMoveOutDate(admin, change(settled, f, `${next}-10`));
    assert.ok(result.state === "stale" && result.facts?.blocked?.by === "settlement");
  }
  assert.equal(await stored(settled), null);

  const id = await lease({ end: last(next) }), { property_id, unit_id } = await one("SELECT property_id, unit_id FROM leases WHERE id=$1", [id]);
  const renewal = (await one(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor,previous_lease_id)
    VALUES($1,$2,$3,$3,'draft','not_sent',$4,'2033-12-31','TWD',$5,$6) RETURNING id`, [ORG_ID, property_id, unit_id, `${after}-01`, RENT, id])).id;
  const refused = await save(id, `${next}-10`);
  assert.ok(refused.state === "stale");
  assert.deepEqual(refused.facts?.blocked, { by: "renewal", leaseId: renewal });
  await h.db.query("UPDATE leases SET status='cancelled' WHERE id=$1", [renewal]);
  assert.equal((await save(id, `${next}-10`)).state, "saved");
});

test("MGT-202-AC7: a standing move-out notice gives the planned day; staff save the actual day and the notice stays as it is", async () => {
  const id = await lease(), planned = `${next}-20`;
  await h.db.query("BEGIN");
  await h.db.query("INSERT INTO app.lease_move_out_notices(org_id,lease_id,current_revision) VALUES($1,$2,1)", [ORG_ID, id]);
  await h.db.query(`INSERT INTO app.lease_move_out_notice_versions(org_id,lease_id,revision,status,planned_move_out_on,source,giver_side,giver_party_key,notice_on,recorder_user_id)
    VALUES($1,$2,1,'active',$4,'tenant_app','tenant','tenant',current_date,$3)`, [ORG_ID, id, USERS.tenant, planned]);
  await h.db.query("COMMIT");
  const notice = () => one("SELECT to_jsonb(v) AS v FROM app.lease_move_out_notice_versions v WHERE lease_id=$1", [id]), before = await notice();
  assert.deepEqual([(await facts(id)).planned, (await facts(id)).day], [planned, null]);
  assert.deepEqual(await save(id, `${next}-18`), { state: "saved", day: `${next}-18` });
  assert.equal((await plan(id, next))?.totalMinor, String(RENT / 30 * 18));
  assert.deepEqual(await notice(), before);
  assert.equal((await facts(id)).planned, planned);
  assert.equal((await facts(id)).tenantNotice, true);
  assert.equal((await save(id, null)).state, "saved");
  assert.deepEqual((await h.db.query("SELECT new_day::text AS day, notice_stands AS stands FROM app.mgt202_changes WHERE lease_id=$1 ORDER BY id", [id])).rows,
    [{ day: `${next}-18`, stands: false }, { day: null, stands: true }]);
});

test("MGT-202-AC6: tenants who have joined get one notice per change, with that day's sentence; nobody else does", async () => {
  await flag("notification_center_v2", false);
  const join = async (name: string): Promise<{ contact: string; session: Session }> => {
    const userId = randomUUID(), sessionId = randomUUID();
    await h.db.query("INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud) VALUES($1,$2,'{}'::jsonb,now(),'authenticated','authenticated')", [userId, `mgt202.${userId}@example.test`]);
    await h.db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, userId, createHash("sha256").update(sessionId).digest("hex")]);
    const contact = (await one("INSERT INTO contacts(org_id,display_name,is_tenant,user_id) VALUES($1,$2,true,$3) RETURNING id", [ORG_ID, name, userId])).id;
    return { contact, session: { ...admin, userId, sessionId, kind: "tenant", role: null } };
  };
  const [tenant, coTenant, stranger] = [await join("合成租客"), await join("合成同住人"), await join("其他租客")];
  const id = await lease({ tenant: tenant.contact });
  await lease({ tenant: stranger.contact });
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, id, coTenant.contact]);
  const rows = async (who: Session) => (await centerSessionPage(who)).items.filter(item => item.kind === "move_out_date_changed");
  assert.equal((await facts(id)).tenantTold, false);
  assert.equal((await save(id, `${next}-10`)).state, "saved");
  await flag("notification_center_v2", true);
  assert.deepEqual(await rows(tenant.session), [], "a change while the center was off is never told later");
  assert.equal((await facts(id)).tenantTold, true);

  assert.equal((await save(id, `${next}-12`, { reason: "只給公司看的原因" })).state, "saved");
  assert.equal(await issue(id, next), "created");
  assert.equal((await save(id, `${next}-15`)).state, "saved");
  assert.equal((await save(id, null)).state, "saved");
  const { company, place } = await one("SELECT o.name AS company, p.name||' '||u.label AS place FROM leases l JOIN organizations o ON o.id=l.org_id JOIN properties p ON p.id=l.property_id JOIN units u ON u.id=l.unit_id WHERE l.id=$1", [id]);
  for (const who of [tenant.session, coTenant.session]) {
    const items = await rows(who);
    assert.deepEqual(items.map(item => [item.title, item.lines]).sort(), [
      [`搬離日：${next}-12`, [`${company}已登記你在${place}的搬離日，最後一期租金會計算到這一天。如日期有誤，請聯絡${company}。`]],
      [`搬離日：${next}-15`, [`${company}已登記你在${place}的搬離日。如日期有誤，請聯絡${company}。`]],
      ["搬離日已取消", [`${company}已取消你在${place}的搬離日，租約照常進行。如有疑問，請聯絡${company}。`]]].sort());
    const opened = await centerSessionOpen(who, items[0].recipient_id!), landing = await sessionLanding(who, opened, { billCursor: async () => ({ found: false }) });
    assert.match(landing.location, new RegExp(`^/t/lease\\?.*lease=${id}`));
    assert.ok((await rows(who))[0].read_at);
  }
  assert.equal(await centerSessionOpen(stranger.session, (await rows(tenant.session))[0].recipient_id!), null);
  assert.deepEqual(await rows(stranger.session), []);
  assert.deepEqual((await h.db.query(`SELECT DISTINCT r.persona FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.id=r.event_id WHERE e.kind='move_out_date_changed'`)).rows, [{ persona: "tenant" }]);
  // Someone taken off the lease no longer sees it.
  await h.db.query("DELETE FROM lease_parties WHERE lease_id=$1 AND contact_id=$2", [id, coTenant.contact]);
  assert.deepEqual(await rows(coTenant.session), []);
  assert.deepEqual((await h.db.query("SELECT 1 FROM app.mgt202_changes c WHERE to_jsonb(c)::text LIKE '%只給公司看的原因%'")).rows, []);
});

test("MGT-202: the new functions and the table are closed, and a notice can't be made outside a save", async () => {
  const fns = (await h.db.query(`SELECT proname, prosecdef, proconfig::text AS config, has_function_privilege('authenticated', oid, 'EXECUTE') a,
    has_function_privilege('anon', oid, 'EXECUTE') b, has_function_privilege('service_role', oid, 'EXECUTE') c FROM pg_proc WHERE proname LIKE 'mgt202%' ORDER BY 1`)).rows;
  const locked = { prosecdef: true, config: '{"search_path=pg_catalog, pg_temp"}', a: false, b: false };
  assert.deepEqual(fns, [["mgt202_facts", true], ["mgt202_notice_content", true], ["mgt202_notice_current", false], ["mgt202_notify", true], ["mgt202_overlap", true], ["mgt202_space_first", false], ["mgt202_space_guard", false], ["mgt202_space_lock", true]].map(([proname, c]) => ({ proname, ...locked, c })));
  for (const role of ["anon", "authenticated", "service_role"]) for (const right of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
    assert.equal((await one("SELECT has_table_privilege($1,'app.mgt202_changes',$2) AS x", [role, right])).x, false);
  }
  const id = await lease(), c = await h.begin("admin");
  try { await assert.rejects(c.query("SELECT app.mgt202_notify($1,$2,NULL,$3::date,true)", [ORG_ID, id, `${next}-10`]), { code: "42501" }); } finally { await h.close(c); }
});
