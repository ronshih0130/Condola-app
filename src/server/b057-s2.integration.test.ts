import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { brandRepairList, brandRepairPanel, estimatePending, opsInternalNote, opsRepairWrite } from "./b057-repairs";
import { FlowError } from "./errors";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// B-057 S2 on the disposable DB (MGT-116-AC1/AC3/AC5/AC6/AC7/AC8, Round 10 Q17; D4/D7 = A). Fixture rows exist only
// in the clone. Nothing sends anything; the vendor job row is inserted directly (no link is created or delivered).
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
let db: Client;
const saved = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
const denied = (e: unknown) => e instanceof FlowError && e.key === "errors.forbidden";
test.before(async () => {
  clone = await cloneTestDatabase(); process.env.CUSTOM_ROLES_ORG_ALLOWLIST = "";
  db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
});
test.after(async () => {
  await db?.end(); await clone?.cleanup();
  if (saved === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = saved;
});
type Role = "admin" | "manager" | "accountant" | "maintenance";
async function fixture(name: string) {
  const org = (await db.query(`INSERT INTO organizations(name,country_code,default_currency,timezone)
    VALUES($1,'TW','TWD','Asia/Taipei') RETURNING id::text`, [name])).rows[0].id as string;
  const staff = {} as Record<Role, Session>, member = {} as Record<Role, string>;
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) {
    const user = randomUUID(), sid = randomUUID();
    await db.query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud)
      VALUES($1,$2,'{}',now(),'authenticated','authenticated')`, [user, `${user}@example.test`]);
    await db.query("INSERT INTO profiles(id,display_name) VALUES($1,$2) ON CONFLICT (id) DO UPDATE SET display_name=EXCLUDED.display_name", [user, `Synthetic ${role}`]);
    member[role] = (await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3::org_role,'active') RETURNING id::text", [org, user, role])).rows[0].id;
    await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sid, user, randomUUID()]);
    staff[role] = { userId: user, sessionId: sid, orgId: org, liveOrgId: org, environment: "live", kind: "staff", role, locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "Synthetic", email: "" };
  }
  const property = (await db.query(`INSERT INTO properties(org_id,name,country_code,currency,timezone)
    VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text`, [org, `${name} property`])).rows[0].id as string;
  const unit = (await db.query(`INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'3F','whole_unit') RETURNING id::text`, [org, property])).rows[0].id as string;
  let n = 0;
  const ticket = async (status: string, assignee: string | null = null) => (await db.query(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,unit_id,title,status,assigned_member_id)
    VALUES($1,$2,$3,$4,$5,$6::ticket_status,$7) RETURNING id::text`, [org, ++n, property, unit, `Synthetic ${n}`, status, assignee])).rows[0].id as string;
  const vendorJob = async (ticketId: string, expired = false) => {
    const contactId = randomUUID();
    await db.query("INSERT INTO contacts(id,org_id,is_vendor,display_name) VALUES($1,$2,true,'Synthetic vendor')", [contactId, org]);
    await db.query("UPDATE maintenance_tickets SET assigned_vendor_contact_id=$3 WHERE org_id=$1 AND id=$2", [org, ticketId, contactId]);
    await db.query(`INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_at,vendor_contact_id)
      VALUES($1,$2,'Stale job name','+886912000111','Mon',$3,CASE WHEN $4 THEN now()-interval '1 day' ELSE now()+interval '7 days' END,
        CASE WHEN $4 THEN now()-interval '30 days' ELSE now() END,$5)`, [org, ticketId, randomBytes(32).toString("hex"), expired, contactId]);
  };
  /** A current B-013 estimate version above its threshold with no decision: owner approval pending. */
  const pendingEstimate = async (ticketId: string) => {
    const version = randomUUID();
    await db.query("BEGIN");
    await db.query(`INSERT INTO app.b013_estimate_heads(org_id,ticket_id,current_version_id) VALUES($1,$2,$3)`, [org, ticketId, version]);
    await db.query(`INSERT INTO app.b013_estimate_versions(id,org_id,ticket_id,property_id,version_no,currency,minor_unit,amount_minor,work_scope,
      designated_ownership_id,designated_contact_id,designated_principal_id,captured_threshold_minor,threshold_source,threshold_provenance_sha256,payload_sha256,submitted_by)
      VALUES($1,$2,$3,$4,1,'TWD',0,600000,'Synthetic scope',$5,$5,$5,100000,'regional_default',sha256('t'),sha256('p'),$6)`,
      [version, org, ticketId, property, randomUUID(), staff.admin.userId]);
    await db.query("COMMIT");
  };
  return { org, staff, member, ticket, vendorJob, pendingEstimate };
}
const state = async (id: string) => (await db.query(`SELECT status::text, assigned_member_id::text AS member, closed_at IS NOT NULL AS closed FROM maintenance_tickets WHERE id=$1`, [id])).rows[0];
const comments = async (id: string) => (await db.query(`SELECT body, is_internal, status_from::text AS "from", status_to::text AS "to" FROM ticket_comments WHERE ticket_id=$1 ORDER BY created_at, is_internal, body NULLS FIRST`, [id])).rows;

test("S2 list: legacy population, buckets, lead count, 已取消 filter; P-ACC is 403 (Round 10 Q17)", async () => {
  const f = await fixture("B057 S2 list");
  const open = await f.ticket("open"), prog = await f.ticket("in_progress", f.member.maintenance), done = await f.ticket("closed"), gone = await f.ticket("cancelled");
  const list = await brandRepairList(f.staff.manager);
  if (list.state !== "ready") assert.fail();
  assert.deepEqual(new Map(list.rows.map(r => [r.id, r.bucket])), new Map([[done, "done"], [prog, "progress"], [open, "dispatch"]]));
  assert.equal(list.open, 2); assert.equal(list.cancelled, 1); assert.equal(list.canDispatch, true);
  assert.equal(list.rows.find(r => r.id === prog)?.handler, "Synthetic maintenance");
  const cancelled = await brandRepairList(f.staff.admin, { filter: "cancelled" });
  if (cancelled.state !== "ready") assert.fail(); assert.deepEqual(cancelled.rows.map(r => r.id), [gone]);
  const mnt = await brandRepairList(f.staff.maintenance);
  if (mnt.state !== "ready") assert.fail(); assert.equal(mnt.canDispatch, false); assert.equal(mnt.notice, false, "maint_unit_assign OFF: no notice");
  await assert.rejects(brandRepairList(f.staff.accountant), denied);
  await assert.rejects(brandRepairPanel(f.staff.accountant, open, "progress"), denied);
  assert.deepEqual(await brandRepairPanel(f.staff.maintenance, open, "dispatch"), { state: "forbidden" });
  const other = await fixture("B057 S2 other");
  assert.deepEqual(await brandRepairPanel(other.staff.admin, open, "progress"), { state: "not_found" }, "another company's ticket");
});

test("S2 dispatch (internal): assignee + assigned + status comment + internal 備註; maintenance and a second dispatch are refused", async () => {
  const f = await fixture("B057 S2 dispatch");
  const t = await f.ticket("open");
  const panel = await brandRepairPanel(f.staff.manager, t, "dispatch");
  if (panel.state !== "ready") assert.fail(); assert.equal(panel.dispatchable, true);
  assert.deepEqual(panel.members.map(m => m.name), ["Synthetic maintenance"]);
  await assert.rejects(opsRepairWrite(f.staff.maintenance, t, { mode: "dispatch", target: "assigned", memberId: f.member.maintenance }), denied);
  await assert.rejects(opsRepairWrite(f.staff.manager, t, { mode: "dispatch", target: "assigned", memberId: f.member.accountant }), (e: unknown) => e instanceof FlowError && e.key === "errors.notFound", "only maintenance members");
  await opsRepairWrite(f.staff.manager, t, { mode: "dispatch", target: "assigned", memberId: f.member.maintenance, note: "Synthetic gate code" });
  assert.deepEqual(await state(t), { status: "assigned", member: f.member.maintenance, closed: false });
  assert.deepEqual(await comments(t), [{ body: null, is_internal: false, from: "open", to: "assigned" }, { body: "Synthetic gate code", is_internal: true, from: null, to: null }]);
  await assert.rejects(opsRepairWrite(f.staff.manager, t, { mode: "dispatch", target: "assigned", memberId: f.member.maintenance }), denied, "already dispatched");
  await opsInternalNote(f.staff.manager, t, "Synthetic vendor note");
  assert.equal((await comments(t)).at(-1)?.is_internal, true);
  // 0 outbound: nothing is queued in any notice / delivery table for this organisation.
  for (const table of ["notifications", "deliveries", "app.b013_repair_event_outbox", "app.b028_notification_events", "app.b028_delivery_attempts"]) {
    const n = (await db.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id=$1`, [f.org])).rows[0].n;
    assert.equal(n, 0, table);
  }
});

test("1124b #305: opsInternalNote refuses a ticket whose unit or property is archived and writes no comment; a live ticket still takes the note", async () => {
  const f = await fixture("B057 S2 note archive");
  const notFound = (e: unknown) => e instanceof FlowError && e.key === "errors.notFound";
  const live = await f.ticket("open");
  await opsInternalNote(f.staff.manager, live, "Synthetic live note");
  assert.deepEqual((await comments(live)).map(c => [c.body, c.is_internal]), [["Synthetic live note", true]]);
  const underUnit = await f.ticket("open");
  const unit = (await db.query(`SELECT unit_id::text AS id FROM maintenance_tickets WHERE id=$1`, [underUnit])).rows[0].id as string;
  await db.query("UPDATE units SET archived_at=now() WHERE id=$1", [unit]);
  await assert.rejects(opsInternalNote(f.staff.manager, underUnit, "Synthetic note on archived unit"), notFound);
  assert.deepEqual(await comments(underUnit), [], "archived unit: no comment row");
  await db.query("UPDATE units SET archived_at=NULL WHERE id=$1", [unit]);
  const property = (await db.query(`SELECT property_id::text AS id FROM maintenance_tickets WHERE id=$1`, [underUnit])).rows[0].id as string;
  await db.query("UPDATE properties SET archived_at=now() WHERE id=$1", [property]);
  await assert.rejects(opsInternalNote(f.staff.manager, underUnit, "Synthetic note on archived property"), notFound);
  assert.deepEqual(await comments(underUnit), [], "archived property: no comment row");
  assert.deepEqual((await comments(live)).length, 1, "the live ticket's note is untouched");
});

test("S2 progress guard (D4): no-op, 處理中, 已完成 → closed, refusals G1–G4 under the row lock, reassignment admin / manager only", async () => {
  const f = await fixture("B057 S2 progress");
  const t = await f.ticket("assigned", f.member.maintenance);
  await opsRepairWrite(f.staff.maintenance, t, { mode: "progress", target: "assigned" });
  assert.deepEqual(await comments(t), [], "the current value is a no-op");
  await opsRepairWrite(f.staff.maintenance, t, { mode: "progress", target: "in_progress" });
  assert.equal((await state(t)).status, "in_progress");
  await assert.rejects(opsRepairWrite(f.staff.maintenance, t, { mode: "progress", target: "in_progress", memberId: f.member.maintenance }), denied, "G6");
  await assert.rejects(opsRepairWrite(f.staff.manager, t, { mode: "progress", target: "open" }), denied, "G4: 待派工 with a handler");
  await opsRepairWrite(f.staff.manager, t, { mode: "progress", target: "done" });
  assert.deepEqual(await state(t), { status: "closed", member: f.member.maintenance, closed: true });
  for (const target of ["open", "assigned", "in_progress", "done"]) await assert.rejects(opsRepairWrite(f.staff.admin, t, { mode: "progress", target }), denied, `G1 closed → ${target}`);
  const bare = await f.ticket("open");
  await assert.rejects(opsRepairWrite(f.staff.admin, bare, { mode: "progress", target: "in_progress" }), denied, "G3 no handler");
  await opsRepairWrite(f.staff.admin, bare, { mode: "progress", target: "in_progress", memberId: f.member.maintenance });
  assert.deepEqual(await state(bare), { status: "in_progress", member: f.member.maintenance, closed: false }, "reassign supplies the handler");
  const vend = await f.ticket("assigned");
  await f.vendorJob(vend);
  await assert.rejects(opsRepairWrite(f.staff.admin, vend, { mode: "progress", target: "done" }), denied, "G2 the vendor closes it");
  await assert.rejects(opsRepairWrite(f.staff.admin, vend, { mode: "progress", target: "assigned", memberId: f.member.maintenance }), denied, "no internal reassign over a live vendor job");
  const p = await brandRepairPanel(f.staff.admin, vend, "progress");
  if (p.state !== "ready") assert.fail(); assert.deepEqual(p.options, ["assigned", "in_progress"]); assert.equal(p.handler, "Synthetic vendor"); assert.equal(p.canReassign, false);
  await assert.rejects(opsRepairWrite(f.staff.accountant, vend, { mode: "progress", target: "in_progress" }), denied, "P-ACC");
  for (const status of ["resolved", "cancelled"]) {
    const x = await f.ticket(status, f.member.maintenance);
    await assert.rejects(opsRepairWrite(f.staff.admin, x, { mode: "progress", target: "in_progress" }), denied, status);
  }
});

test("Codex S2 r1 G2: an active, unrevoked vendor job with an EXPIRED link still owns completion; the handler is still the vendor", async () => {
  const f = await fixture("B057 S2 expired");
  const t = await f.ticket("assigned");
  await f.vendorJob(t, true);
  await assert.rejects(opsRepairWrite(f.staff.admin, t, { mode: "progress", target: "done" }), denied, "no direct close past vendor completion");
  assert.equal((await state(t)).status, "assigned");
  const p = await brandRepairPanel(f.staff.admin, t, "progress");
  if (p.state !== "ready") assert.fail();
  assert.deepEqual(p.options, ["assigned", "in_progress"]); assert.equal(p.handler, "Synthetic vendor"); assert.equal(p.canReassign, false);
  const list = await brandRepairList(f.staff.admin);
  if (list.state !== "ready") assert.fail(); assert.equal(list.rows.find(r => r.id === t)?.handler, "Synthetic vendor");
});

test("Codex S2 r1 G5: while the current estimate awaits owner approval, 處理中 / 已完成 are neither offered nor written", async () => {
  const f = await fixture("B057 S2 estimate");
  const t = await f.ticket("assigned", f.member.maintenance);
  const free = await f.ticket("assigned", f.member.maintenance);
  await f.pendingEstimate(t);
  assert.equal(await estimatePending(f.staff.admin, t), true);
  assert.equal(await estimatePending(f.staff.admin, free), false, "no estimate version: not pending");
  const p = await brandRepairPanel(f.staff.manager, t, "progress");
  if (p.state !== "ready") assert.fail(); assert.deepEqual(p.options, ["assigned"]);
  const m = await brandRepairPanel(f.staff.maintenance, t, "progress");
  if (m.state !== "ready") assert.fail(); assert.deepEqual(m.options, ["assigned"], "maintenance gets the same options");
  for (const target of ["in_progress", "done"]) await assert.rejects(opsRepairWrite(f.staff.admin, t, { mode: "progress", target }), denied, target);
  assert.equal((await state(t)).status, "assigned");
  const q = await brandRepairPanel(f.staff.manager, free, "progress");
  if (q.state !== "ready") assert.fail(); assert.deepEqual(q.options, ["assigned", "in_progress", "done"]);
});
