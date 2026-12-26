// MGT-169 item 9 and the payment day in short months: what the plan of all leases, the plan of one and the issued bill say, always the same.
// A cloned disposable database, synthetic data only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildStoredConsent } from "./consent";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { generateFullBills } from "./j32-full-bill-generate";
import { readFullBillPreview } from "./j32-full-bill-preview";
import { ORG_ID, USERS, scheduleHarness } from "./r34-handover-schedule-fixtures";
import type { Session } from "./types";

const FILE = "20261231235905_next_lease_and_short_months.sql";
// Read inside the tests: on a checkout from before the rule they fail for what they check, not for a missing file.
const undoSql = () => readFileSync(`scripts/rollback/${FILE}`, "utf8"), applySql = () => readFileSync(`supabase/migrations/${FILE}`, "utf8");
const JAN = "2032-01-01", FEB = "2032-02-01", TODAY = "2031-12-20", RENT = 3000000;
let h: Awaited<ReturnType<typeof scheduleHarness>>, admin: Session;
const many = async <T extends object>(sql: string, args: unknown[] = []) => (await h.db.query(sql, args)).rows as T[];
const insert = async (sql: string, args: unknown[]) => (await many<{ id: string }>(`${sql} RETURNING id::text`, args))[0].id;

test.before(async () => {
  h = await scheduleHarness();
  admin = { userId: USERS.admin, sessionId: h.sessions.admin, email: "admin@example.test", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID,
    liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("signup") };
  for (const key of ["billing_previews", "monthly_rent_posting"]) {
    await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)) WHERE key=$1", [key, ORG_ID]);
    await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
  }
  await enableFullBillForTest(h.db, ORG_ID);
});
test.after(async () => { await h?.cleanup(); });

type Kind = "room" | "unit";
type Place = { property: string; unit: string; rooms: string[] };
async function place(kind: Kind): Promise<Place> {
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [ORG_ID, `Synthetic ${randomUUID().slice(0, 8)}`]);
  await h.db.query("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,'company',$3,$4)", [ORG_ID, property, USERS.admin, randomUUID()]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'5F',$3)", [ORG_ID, property, kind === "room" ? "by_room" : "whole_unit"]), rooms: string[] = [];
  if (kind === "room") for (const label of ["A", "B"]) rooms.push(await insert("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,$3)", [ORG_ID, unit, label]));
  return { property, unit, rooms };
}
type Over = { start?: string; end?: string | null; moved?: string; status?: string; esign?: string; signed?: boolean; due?: number; room?: number; whole?: boolean };
async function lease(at: Place, over: Over = {}) {
  const room = over.whole || !at.rooms.length ? null : at.rooms[over.room ?? 0];
  const id = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,signed_at,start_date,end_date,moved_out_on,currency,rent_amount_minor,due_day)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'TWD',$12,$13)`, [ORG_ID, at.property, at.unit, room ? null : at.unit, room, over.status ?? "active", over.esign ?? "imported", over.signed ? "2031-12-01T04:00:00Z" : null,
    over.start ?? "2031-01-01", over.end === undefined ? "2031-12-31" : over.end, over.moved ?? null, RENT, over.due ?? 5]);
  const tenant = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)", [ORG_ID]);
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, tenant]);
  return id;
}
type Plan = { state: string; reason: string | null; dueDate: string | null; pastEndDate: boolean; totalMinor: string | null; digest: string | null; periodStart: string; periodEnd: string } | null;
/** The plan of one lease and the plan of all must say the same, to the byte. */
async function plan(id: string, month: string, today = TODAY): Promise<Plan> {
  const [r] = await many<{ one: Plan; same: boolean }>(`WITH t AS MATERIALIZED (SELECT set_config('request.jwt.claim.role','service_role',true)),
      one AS MATERIALIZED (SELECT app.j32_full_bill_plan($1,$2,$3::date,$4::date) AS p FROM t), many AS MATERIALIZED (SELECT b.plan AS p FROM t, app.j32_full_bill_plans($1,ARRAY[$2::uuid],$3::date,$4::date) b)
    SELECT one.p AS one, one.p::text IS NOT DISTINCT FROM (SELECT p::text FROM many) AS same FROM one`, [ORG_ID, id, month, today]);
  assert.ok(r.same, "both planners agree");
  return r.one;
}
/** What the planners said before this migration. */
async function before<T>(read: () => Promise<T>): Promise<T> {
  await h.db.query("BEGIN");
  try { await h.db.query(undoSql().replace(/^(BEGIN|COMMIT);$/gm, "")); return await read(); } finally { await h.db.query("ROLLBACK"); }
}
const says = async (id: string, month: string) => { const p = await plan(id, month); return p && [p.state, p.reason]; };
async function unchanged(id: string, months: string[], why: string) {
  for (const month of months) assert.deepEqual(await plan(id, month), await before(() => plan(id, month)), `${why}, ${month}`);
}
const issue = async (id: string, month: string) => {
  // The writer plans with the company's own day, so the digest comes from the page.
  const page = await readFullBillPreview(admin, month.slice(0, 7)); assert.ok(page.state === "ready", page.state);
  const row = page.rows.find(r => r.leaseId === id);
  return { row, outcome: (await generateFullBills(admin, { month: month.slice(0, 7), rows: [{ leaseId: id, digest: row?.digest ?? "0".repeat(64) }] })).outcomes[0] };
};
const bills = (id: string) => many<{ due: string; total: string }>("SELECT due_date::text AS due, total_minor::text AS total FROM invoices WHERE lease_id=$1 ORDER BY due_date", [id]);
async function withoutTriggers(table: string, write: () => Promise<unknown>) {
  await h.db.query("BEGIN");
  try {
    await h.db.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`); await write(); await h.db.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`); await h.db.query("COMMIT");
  } catch (error) { await h.db.query("ROLLBACK"); throw error; }
}

test("one home, two leases: from the first whole month after the end the earlier lease gets no bill, on the page, in the plan and when issued", async () => {
  for (const kind of ["room", "unit"] as const) {
    const at = await place(kind), first = await lease(at), next = await lease(at, { start: "2032-01-01", end: "2032-12-31" });
    assert.deepEqual(await before(() => says(first, JAN)), ["ready", null], "both leases were billed");
    for (const month of [JAN, FEB]) {
      const p = (await plan(first, month))!;
      assert.deepEqual([p.state, p.reason, p.pastEndDate, p.totalMinor, p.digest], ["unsupported", `next_lease_${kind}`, true, null, null]);
    }
    await unchanged(next, [JAN, FEB], "the next lease");
    const { row, outcome } = await issue(first, JAN);
    assert.deepEqual([row?.state, row?.reason, row?.pastEndDate, row?.endDate], ["unsupported", `next_lease_${kind}`, true, "2031-12-31"], "the page has the day for its sentence");
    assert.deepEqual([outcome.status, "code" in outcome && outcome.code], ["failed", `next_lease_${kind}`]); assert.deepEqual(await bills(first), []);
    assert.equal((await issue(next, JAN)).outcome.status, "issued"); assert.equal((await bills(next)).length, 1);
  }
});

test("the month in which the lease ends stays as it was, and so does every month until the next lease has started", async () => {
  const at = await place("room"), first = await lease(at, { end: "2032-01-15" }), next = await lease(at, { start: "2032-02-10", end: "2032-12-31" });
  await unchanged(first, ["2031-12-01", JAN], "before the end, and the month of the end");
  assert.deepEqual(await says(first, JAN), ["ready", null]);
  assert.deepEqual(await says(first, FEB), ["unsupported", "next_lease_room"], "it starts on the 10th of this month");
  await h.db.query("UPDATE leases SET start_date='2032-03-01' WHERE id=$1", [next]);
  assert.deepEqual(await says(first, FEB), ["ready", null], "the first day of the month after"); await unchanged(first, [FEB], "nobody else yet");
  await h.db.query("UPDATE leases SET start_date='2032-02-29' WHERE id=$1", [next]);
  assert.deepEqual(await says(first, FEB), ["unsupported", "next_lease_room"], "the month's last day");
});

test("a tenant who stays on without a next lease, and a next lease for another room, change nothing", async () => {
  const at = await place("room"), first = await lease(at);
  await lease(at, { start: "2032-01-01", end: "2032-12-31", room: 1 });
  await unchanged(first, [JAN, FEB, "2032-03-01"], "another room of the unit"); assert.deepEqual(await says(first, FEB), ["ready", null]);
  const alone = await lease(await place("unit"));
  await unchanged(alone, [JAN, FEB], "alone"); assert.deepEqual(await says(alone, FEB), ["ready", null]);
  // An earlier lease of the room isn't a next one, and a lease without an end is never over.
  const third = await place("room"); await lease(third, { start: "2029-01-01", end: "2029-12-31" });
  const endless = await lease(third, { start: "2030-01-01", end: null });
  await unchanged(endless, [JAN], "no end date"); assert.deepEqual(await says(endless, JAN), ["ready", null]);
});

test("only a lease that is active, signed by everybody, or over after days of its own counts as the next one", async () => {
  for (const [over, counts] of [
    [{ status: "draft", esign: "not_sent" }, false], [{ status: "pending_signature", esign: "sent" }, false], [{ status: "pending_signature", esign: "partially_signed" }, false],
    [{ status: "pending_signature", esign: "voided" }, false], [{ status: "cancelled", esign: "voided" }, false],
    [{ status: "pending_signature", esign: "fully_signed", signed: true }, true], [{ status: "active" }, true],
    [{ status: "active", moved: "2032-01-20" }, true], [{ status: "ended", moved: "2032-01-20" }, true],
    // Left on its first day or before: nobody lived there.
    [{ status: "active", moved: "2032-01-01" }, false], [{ status: "ended", moved: "2032-01-01" }, false], [{ status: "ended", moved: "2031-12-31" }, false],
  ] as const) {
    const at = await place("room"), first = await lease(at);
    await withoutTriggers("leases", async () => {
      const id = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,signed_at,start_date,end_date,moved_out_on,currency,rent_amount_minor)
        VALUES($1,$2,$3,$4,$5,$6,$7,'2032-01-01','2032-12-31',$8,'TWD',$9)`, [ORG_ID, at.property, at.unit, at.rooms[0], over.status, "esign" in over ? over.esign : "imported", "signed" in over ? "2031-12-01T04:00:00Z" : null, "moved" in over ? over.moved : null, RENT]);
      assert.ok(id);
    });
    assert.deepEqual(await says(first, FEB), counts ? ["unsupported", "next_lease_room"] : ["ready", null], JSON.stringify(over));
    if (!counts) await unchanged(first, [JAN, FEB], JSON.stringify(over));
  }
});

test("a second lease made by mistake: cancelled, or left on its first day once it is active, it brings the first one back into the plan", async () => {
  for (const [over, undo] of [[{ status: "pending_signature", esign: "fully_signed", signed: true }, "status='cancelled',esign_status='voided'"], [{}, "moved_out_on=start_date"]] as const) {
    const at = await place("room"), first = await lease(at), wrong = await lease(at, { start: "2032-01-01", end: "2032-12-31", ...over });
    assert.deepEqual(await says(first, JAN), ["unsupported", "next_lease_room"]);
    await withoutTriggers("leases", () => h.db.query(`UPDATE leases SET ${undo} WHERE id=$1`, [wrong]));
    for (const month of [JAN, FEB]) assert.deepEqual(await says(first, month), ["ready", null], undo);
    await unchanged(first, [JAN, FEB], undo); assert.equal((await issue(first, JAN)).outcome.status, "issued"); assert.equal((await bills(first)).length, 1);
  }
});

test("the whole unit and one of its rooms are the same home, both ways round", async () => {
  // The way of renting can't change while a lease is active, so both levels are only reached by hand.
  for (const whole of [true, false]) {
    const at = await place("room"); let first = "";
    await withoutTriggers("leases", async () => {
      const row = (target: boolean, start: string, end: string) => insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
        VALUES($1,$2,$3,$4,$5,'active','imported',$6,$7,'TWD',$8)`, [ORG_ID, at.property, at.unit, target ? at.unit : null, target ? null : at.rooms[0], start, end, RENT]);
      first = await row(whole, "2031-01-01", "2031-12-31"); await row(!whole, "2032-01-01", "2032-12-31");
    });
    assert.deepEqual((await plan(first, JAN))!.reason, whole ? "next_lease_unit" : "next_lease_room");
  }
});

test("a recorded or announced move-out day keeps its own rules, and a bill that is already made stays", async () => {
  const at = await place("unit"), left = await lease(at, { moved: "2031-12-31" }); await lease(at, { start: "2032-01-01", end: "2032-12-31" });
  assert.equal(await plan(left, JAN), null, "a recorded day: no row, as before"); await unchanged(left, ["2031-12-01", JAN], "recorded");
  const told = await place("unit"), announced = await lease(told); await lease(told, { start: "2032-01-01", end: "2032-12-31" });
  await h.db.query("BEGIN");
  await h.db.query("INSERT INTO app.lease_move_out_notices(org_id,lease_id,current_revision) VALUES($1,$2,1)", [ORG_ID, announced]);
  await h.db.query("INSERT INTO app.lease_move_out_notice_versions(org_id,lease_id,revision,status,planned_move_out_on,source,notice_on,recorder_user_id) VALUES($1,$2,1,'active','2031-12-31','staff','2031-12-01',$3)", [ORG_ID, announced, USERS.admin]);
  await h.db.query("COMMIT");
  assert.deepEqual(await says(announced, JAN), ["unsupported", "move_out_unconfirmed"]); await unchanged(announced, [JAN], "announced");
  // January was billed while the next lease wasn't there yet.
  const early = await place("unit"), stays = await lease(early); assert.equal((await issue(stays, JAN)).outcome.status, "issued");
  await lease(early, { start: "2032-01-10", end: "2032-12-31" });
  assert.deepEqual(await says(stays, JAN), ["generated", null]); assert.deepEqual(await says(stays, FEB), ["unsupported", "next_lease_unit"]);
  assert.equal((await bills(stays)).length, 1);
});

test("payment day 28 to 31: the month's last day when it is shorter, in both plans and on the issued bill", async () => {
  const last: Record<string, number> = { "2033-02-01": 28, "2032-02-01": 29, "2032-04-01": 30, "2032-01-01": 31 };
  for (const due of [30, 29, 28, 31]) {
    const id = await lease(await place("unit"), { due, start: "2030-01-01", end: "2039-12-31" });
    for (const [month, days] of Object.entries(last)) {
      const want = `${month.slice(0, 8)}${Math.min(due, days)}`, p = (await plan(id, month))!;
      assert.deepEqual([p.state, p.reason, p.dueDate], ["ready", null, want], `${due}, ${month}`);
      const old = (await before(() => plan(id, month)))!;
      if (due <= days || due === 31) assert.deepEqual(p, old, "as before"); else assert.deepEqual([old.state, old.reason], ["unsupported", "due_day_unavailable"], "no bill at all before");
      assert.equal((await issue(id, month)).outcome.status, "issued");
    }
    assert.deepEqual((await bills(id)).map(b => b.due), Object.entries(last).map(([month, days]) => `${month.slice(0, 8)}${Math.min(due, days)}`).sort(), String(due));
  }
  const { payDay } = await import("../lib/pay-day");
  for (const due of [28, 29, 30, 31]) for (const [month, days] of Object.entries(last)) assert.equal(payDay(month, due), `${month.slice(0, 8)}${Math.min(due, days)}`, "the one function in TypeScript");
  // Issued after that day: seven days from the issue day, as for any other payment day.
  const id = await lease(await place("unit"), { due: 30, end: "2039-12-31" });
  assert.equal((await plan(id, "2033-02-01", "2033-02-28"))!.dueDate, "2033-02-28"); assert.equal((await plan(id, "2033-02-01", "2033-03-01"))!.dueDate, "2033-03-08");
  // A day that can't exist: the table refuses it, and without that rule both plans and the function say there is none.
  await assert.rejects(h.db.query("UPDATE leases SET due_day=32 WHERE id=$1", [id]), { code: "23514" });
  for (const wrong of [0, 32]) {
    assert.equal(payDay("2033-02-01", wrong), null);
    await h.db.query("BEGIN");
    try {
      await h.db.query("ALTER TABLE leases DROP CONSTRAINT leases_due_day_check"); await h.db.query("UPDATE leases SET due_day=$2 WHERE id=$1", [id, wrong]);
      const p = (await plan(id, "2033-02-01"))!; assert.deepEqual([p.state, p.reason, p.dueDate], ["unsupported", "due_day_unavailable", null], String(wrong));
    } finally { await h.db.query("ROLLBACK"); }
  }
});

test("60 leases, 30 of them with a next one: hardly more rows are read than before, and no time to speak of", async t => {
  const ids: string[] = [];
  for (let n = 0; n < 30; n++) { const at = await place("room"); ids.push(await lease(at), await lease(at, { start: "2032-01-01", end: "2032-12-31" })); }
  await h.db.query("ANALYZE");
  const read = async () => {
    const count = async () => Number((await many<{ n: string }>("SELECT coalesce(sum(coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0)),0)::text AS n FROM pg_stat_xact_all_tables WHERE schemaname IN ('public','app')"))[0].n);
    await h.db.query("SET LOCAL jit=off; SELECT set_config('request.jwt.claim.role','service_role',true)");
    const from = await count(), start = performance.now(), plans = (await many<{ plan: NonNullable<Plan> }>("SELECT plan FROM app.j32_full_bill_plans($1,$2::uuid[],$3::date,$4::date)", [ORG_ID, ids, JAN, TODAY])).map(r => r.plan);
    return { ms: Math.round(performance.now() - start), rows: await count() - from, ready: plans.filter(p => p.state === "ready").length, all: plans.length };
  };
  const old = await before(read); await h.db.query("BEGIN"); let now: typeof old; try { now = await read(); } finally { await h.db.query("ROLLBACK"); }
  t.diagnostic(JSON.stringify({ old, now }));
  assert.deepEqual([old.ready, old.all, now.ready, now.all], [60, 60, 30, 60]);
  assert.ok(now.rows <= old.rows * 1.1 + 60 * 10, JSON.stringify({ old, now })); assert.ok(now.ms < 2000);
});

test("the undo brings the reviewed texts back; the migration applies again and changes no right", async () => {
  const texts = () => many<{ proname: string; body: string; rights: string }>(`SELECT proname, md5(prosrc) AS body, concat(proacl, prosecdef, provolatile, proconfig, proowner) AS rights FROM pg_proc
    WHERE pronamespace='app'::regnamespace AND proname IN ('j32_full_bill_plan','j32_full_bill_plans') ORDER BY proname`);
  const now = await texts(); assert.equal(now.length, 2);
  await assert.rejects(h.db.query(applySql()), /differs from the reviewed text/); await h.db.query("ROLLBACK");
  await h.db.query(undoSql()); const old = await texts();
  for (const [n, f] of old.entries()) { assert.notEqual(f.body, now[n].body, f.proname); assert.equal(f.rights, now[n].rights, f.proname); }
  await assert.rejects(h.db.query(undoSql()), /differs from the reviewed text/); await h.db.query("ROLLBACK");
  await h.db.query(applySql()); assert.deepEqual(await texts(), now);
});
