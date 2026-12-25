// Who pays a room's electricity once the lease's end date has passed, against a disposable clone.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { query, withClient } from "./db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";
import { confirmUtilityRun, listUtilityBoard, prepareUtilityRun } from "./utility-posting";

const admin: Session = { userId: USERS.admin, sessionId: "", email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID,
  liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
test.before(async () => { clone = await cloneTestDatabase(); admin.sessionId = await withClient((c) => insertTestAuthSession(c, admin.userId)); });
test.after(async () => { await clone?.cleanup(); });

const insert = async (sql: string, values: unknown[]) => (await query<{ id: string }>(`${sql} RETURNING id::text`, values)).rows[0].id;
async function home(mode: "whole_unit" | "by_room" = "by_room") {
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [ORG_ID, `Synthetic ${randomUUID()}`]);
  const owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true)", [ORG_ID]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, property, owner]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'1F',$3,'by_reading')", [ORG_ID, property, mode]);
  const room = mode === "by_room" ? await insert("INSERT INTO rooms(org_id,unit_id,label,electricity_method) VALUES($1,$2,'A','by_reading')", [ORG_ID, unit]) : null;
  return { property, unit, room };
}
type Home = Awaited<ReturnType<typeof home>>;
async function lease(h: Home, l: { start: string; end: string | null; status?: string; moved?: string; terminated?: string }) {
  const id = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,start_date,end_date,moved_out_on,terminated_on,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$5,$6,'imported',$7,$8,$9,$10,'TWD',1000000)`,
  [ORG_ID, h.property, h.unit, h.room ? null : h.unit, h.room, l.status ?? "active", l.start, l.end, l.moved ?? null, l.terminated ?? null]);
  const tenant = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)", [ORG_ID]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, tenant]);
  return id;
}
/** Writes rows as before 20261231235420 (MGT-202). The clone belongs to this file alone. */
async function beforeMoveOutRule<T>(write: () => Promise<T>) {
  await query("ALTER TABLE public.leases DISABLE TRIGGER trg_mgt202_space_guard");
  try { return await write(); } finally { await query("ALTER TABLE public.leases ENABLE TRIGGER trg_mgt202_space_guard"); }
}
const MONTHS = { nov: ["2026-11-01", "2026-11-30"], dec: ["2026-12-01", "2026-12-31"], jan: ["2027-01-01", "2027-01-31"] } as const;
/** Who pays 100 kWh in that month: [lease or "owner", days, amount]. */
async function bill(h: Home, month: keyof typeof MONTHS, confirm = false, others: string[] = []) {
  const [periodStart, periodEnd] = MONTHS[month];
  const { runId } = await prepareUtilityRun(admin, { unitId: h.unit, periodStart, periodEnd, rateMajor: 5, totalKwh: null, billTotalMajor: null, overrideReason: "",
    readings: [{ spaceId: h.room ?? h.unit, kwh: 100 }, ...others.map((spaceId) => ({ spaceId, kwh: 20 }))] });
  if (confirm) await confirmUtilityRun(admin, runId);
  const { rows } = await query<{ lease_id: string | null; bearer: string; days: number; amount: string }>(
    "SELECT lease_id::text, bearer::text, days_occupied AS days, amount_minor::text AS amount FROM utility_allocation_lines WHERE run_id=$1 ORDER BY days_occupied DESC", [runId]);
  return rows.map((row) => [row.bearer === "owner" ? "owner" : row.lease_id, Number(row.days), Number(row.amount)]);
}

test("a tenant who stays past the end date pays, and the owner gets no expense", async () => {
  for (const mode of ["by_room", "whole_unit"] as const) {
    const h = await home(mode), stays = await lease(h, { start: "2025-12-01", end: "2026-11-30" });
    assert.deepEqual(await bill(h, "dec", true), [[stays, 31, 50000]], mode);
    assert.equal((await query("SELECT 1 FROM expenses WHERE property_id=$1 AND status<>'void'", [h.property])).rowCount, 0);
    const board = await listUtilityBoard(admin, ...MONTHS.dec, 1, 200);
    assert.equal(board.spaces.find((space) => space.unit_id === h.unit)?.lease_id, stays, "the page names the same tenant");
  }
});

test("a lease that is over counts up to the day the tenant left, also when the bill comes later", async () => {
  const ended = await home(), a = await lease(ended, { start: "2025-12-01", end: "2026-11-30", status: "ended", moved: "2026-11-30" });
  assert.deepEqual(await bill(ended, "nov", true), [[a, 30, 50000]]);
  assert.deepEqual(await bill(ended, "dec"), [["owner", 0, 50000]]);
  const early = await home(), b = await lease(early, { start: "2025-12-01", end: "2026-11-15", status: "terminated", terminated: "2026-11-10" });
  assert.deepEqual(await bill(early, "nov"), [[b, 10, 50000]]);
  const noMoveOut = await home(), c = await lease(noMoveOut, { start: "2025-12-01", end: "2026-11-20", status: "ended" });
  assert.deepEqual(await bill(noMoveOut, "nov"), [[c, 20, 50000]]);
});

test("a tenant who left before the end date stops paying the day after", async () => {
  const h = await home(), left = await lease(h, { start: "2026-07-01", end: "2027-06-30", moved: "2026-12-10" });
  assert.deepEqual(await bill(h, "dec"), [[left, 10, 50000]]);
  assert.deepEqual(await bill(h, "jan"), [["owner", 0, 50000]]);
});

test("a stay without a recorded departure stops when the next lease starts; nobody pays the same day twice", async () => {
  const h = await home(), old = await lease(h, { start: "2025-12-01", end: "2026-11-30" }), next = await lease(h, { start: "2026-12-11", end: "2027-12-10" });
  assert.deepEqual(await bill(h, "jan"), [[next, 31, 50000]]);
  const december = await bill(h, "dec");
  assert.deepEqual(december.map(([who, days]) => [who, days]), [[next, 21], [old, 10]]);
  assert.equal(december.reduce((sum, row) => sum + Number(row[2]), 0), 50000);
  // Another room's lease doesn't end the stay.
  const alone = await home(), stays = await lease(alone, { start: "2025-12-01", end: "2026-11-30" });
  const roomB = await insert("INSERT INTO rooms(org_id,unit_id,label,electricity_method) VALUES($1,$2,'B','by_reading')", [ORG_ID, alone.unit]);
  const neighbour = await lease({ ...alone, room: roomB }, { start: "2026-12-01", end: "2027-11-30" });
  assert.deepEqual((await bill(alone, "dec", false, [roomB])).sort(), [[stays, 31, 50000], [neighbour, 31, 10000]].sort());
});

async function plan(leaseId: string, day: string, status = "active") {
  await withClient(async (c) => { await c.query("BEGIN"); try {
    await c.query("INSERT INTO app.lease_move_out_notices(org_id,lease_id,current_revision) VALUES($1,$2,1)", [ORG_ID, leaseId]);
    await c.query(`INSERT INTO app.lease_move_out_notice_versions(org_id,lease_id,revision,status,planned_move_out_on,source,notice_on,recorder_user_id)
      VALUES($1,$2,1,$3,$4,'staff','2026-11-20',$5)`, [ORG_ID, leaseId, status, day, USERS.admin]);
    await c.query("COMMIT");
  } catch (error) { await c.query("ROLLBACK"); throw error; } });
}

test("a planned move-out ends the stay as in the rent bill, unless it was withdrawn", async () => {
  for (const [status, days] of [["active", 20], ["withdrawn", 31]] as const) {
    const h = await home(), leaving = await lease(h, { start: "2025-12-01", end: "2026-11-30" });
    await plan(leaving, "2026-12-20", status);
    assert.deepEqual(await bill(h, "dec"), [[leaving, days, 50000]], status);
  }
});

test("a planned move-out that passed unconfirmed asks staff, as the rent bill does, until someone else moves in", async () => {
  const h = await home(), leaving = await lease(h, { start: "2025-12-01", end: "2027-06-30" });
  await plan(leaving, "2026-12-20");
  await assert.rejects(bill(h, "jan"), { key: "errors.moveOutUnconfirmed" });
  assert.equal((await query("SELECT 1 FROM utility_allocation_runs WHERE unit_id=$1", [h.unit])).rowCount, 0);
  await query("UPDATE leases SET moved_out_on='2026-12-20' WHERE id=$1", [leaving]);
  assert.deepEqual(await bill(h, "jan"), [["owner", 0, 50000]], "confirmed: the empty room is the owner's");
});

test("a recorded or planned day after the next lease began doesn't charge the same days twice", async () => {
  const h = await home(), old = await lease(h, { start: "2025-12-01", end: "2026-11-30", status: "ended", moved: "2027-01-31" });
  const following = { start: "2026-12-01", end: "2027-11-30" };
  // MGT-202 refuses this now. Rows saved before its migration can still look like this, so they are written the way they were then.
  await assert.rejects(lease(h, following), { code: "23P01", message: /by its move-out date/ });
  const next = await beforeMoveOutRule(() => lease(h, following));
  assert.deepEqual(await bill(h, "nov"), [[old, 30, 50000]]);
  assert.deepEqual(await bill(h, "dec"), [[next, 31, 50000]]);
  const p = await home(), staying = await lease(p, { start: "2025-12-01", end: "2026-11-30" }), after = await lease(p, { start: "2026-12-11", end: "2027-12-10" });
  await plan(staying, "2026-12-20");
  assert.deepEqual((await bill(p, "dec")).map(([who, days]) => [who, days]), [[after, 21], [staying, 10]]);
  assert.deepEqual(await bill(p, "jan"), [[after, 31, 50000]], "someone else moved in: nothing left to ask");
});

test("a next lease that never began doesn't end the stay, and an old lease without a day stops asking once someone moved in", async () => {
  const h = await home(), stays = await lease(h, { start: "2025-12-01", end: "2026-11-30" });
  await lease(h, { start: "2026-12-05", end: "2027-12-04", status: "terminated", terminated: "2026-12-01" });
  assert.deepEqual(await bill(h, "dec"), [[stays, 31, 50000]]);
  const o = await home(); await lease(o, { start: "2025-01-01", end: null, status: "ended" });
  const now = await lease(o, { start: "2026-10-01", end: "2027-09-30" });
  assert.deepEqual(await bill(o, "dec"), [[now, 31, 50000]]);
});

test("an even split bills each tenant their days, and the page names the one who lives there now", async () => {
  for (let i = 0; i < 6; i++) {
    const h = await home("whole_unit"); await query("UPDATE units SET electricity_method='even' WHERE id=$1", [h.unit]);
    const old = await lease(h, { start: "2025-12-01", end: "2026-11-30", status: "ended", moved: "2026-12-01" });
    const next = await lease(h, { start: "2026-12-02", end: "2027-12-01" });
    const { runId } = await prepareUtilityRun(admin, { unitId: h.unit, periodStart: MONTHS.dec[0], periodEnd: MONTHS.dec[1], rateMajor: 5, totalKwh: null, billTotalMajor: 3000, overrideReason: "", readings: [] });
    const { rows } = await query("SELECT lease_id::text, amount_minor::text AS amount FROM utility_allocation_lines WHERE run_id=$1 ORDER BY amount_minor DESC", [runId]);
    // Spec-Change (MGT-208-AC1): one of 31 days is the former tenant's; the one the page names had paid them all.
    assert.deepEqual(rows, [{ lease_id: next, amount: "290300" }, { lease_id: old, amount: "9600" }]);
    const board = await listUtilityBoard(admin, ...MONTHS.dec, 1, 200);
    assert.equal(board.spaces.find((space) => space.unit_id === h.unit)?.lease_id, next);
  }
});

test("a room nobody rents and a lease cancelled before it began stay with the owner", async () => {
  assert.deepEqual(await bill(await home(), "dec"), [["owner", 0, 50000]]);
  const never = await home(); await lease(never, { start: "2026-12-05", end: "2027-12-04", status: "terminated", terminated: "2026-12-01" });
  assert.deepEqual(await bill(never, "dec"), [["owner", 0, 50000]]);
});

test("a lease that is over without any date asks staff and stores nothing", async () => {
  const h = await home(); await lease(h, { start: "2025-12-01", end: null, status: "ended" });
  await assert.rejects(bill(h, "dec"), { key: "errors.leaseEndUnknown" });
  assert.equal((await query("SELECT 1 FROM utility_allocation_runs WHERE unit_id=$1", [h.unit])).rowCount, 0);
});

test("the reader is private, reads only the caller's company and belongs to the owner of the leases table", async () => {
  const { rows } = await query(`SELECT p.prosecdef, p.proconfig, p.proowner=c.relowner AS same_owner, has_function_privilege('anon',p.oid,'EXECUTE') AS anon,
    has_function_privilege('authenticated',p.oid,'EXECUTE') AS staff FROM pg_proc p, pg_class c WHERE p.oid='app.electricity_stays(uuid,uuid[],date,date)'::regprocedure AND c.oid='public.leases'::regclass`);
  assert.deepEqual(rows, [{ prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp"], same_owner: true, anon: false, staff: true }]);
  const h = await home(); await lease(h, { start: "2025-12-01", end: null });
  await assert.rejects(query("SELECT * FROM app.electricity_stays($1,ARRAY[$2::uuid],'2026-12-01','2026-12-31')", [ORG_ID, h.unit]), { code: "42501" });
  const read = (org: string) => withClient(async (c) => { await c.query("BEGIN"); try {
    await c.query("SELECT set_config('request.jwt.claim.role','service_role',true)");
    return (await c.query("SELECT lease_id FROM app.electricity_stays($1,ARRAY[$2::uuid],'2026-12-01','2026-12-31')", [org, h.unit])).rowCount;
  } finally { await c.query("ROLLBACK"); } });
  assert.equal(await read(ORG_ID), 1); assert.equal(await read(ORG2_ID), 0, "another company's unit gives nothing");
});
