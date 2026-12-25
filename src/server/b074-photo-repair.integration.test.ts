import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ORG2_ID, ORG_ID, USERS } from "./ids";
import { createPhotoRepair, photoRepairChoices, photoRepairDigest, photoRepairEnabledForOrg, photoRepairPrefill, PHOTO_REPAIR_DEFAULT_TITLE } from "./b074-photo-repair";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// B-074 slice A3 / MGT-143-AC3 (R6-PHOTO 「拍照建立報修」) on a cloned disposable database: the photo-first repair goes
// through the unchanged staff createTicket path with a request receipt. No pg mock; outbound fetch throws and is counted.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const savedBrandV2 = process.env.BRAND_V2;
const savedFetch = globalThis.fetch;
let fetchCalls = 0;
const staff: Partial<Record<"admin" | "manager" | "accountant" | "maintenance", Session>> = {};

async function staffSession(role: "admin" | "manager" | "accountant" | "maintenance", org = ORG_ID): Promise<Session> {
  const sessionId = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, USERS[role], randomUUID()]);
  return { userId: USERS[role], sessionId, email: "", name: "staff", kind: "staff", role, orgId: org, liveOrgId: org, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
}

/** A unit in `org` with `leases` active leases (0 = vacant; 2 = two room leases on the same unit). */
async function unit(opts: { org?: string; leases?: number } = {}) {
  const org = opts.org ?? ORG_ID, tag = randomUUID().slice(0, 8), count = opts.leases ?? 1;
  const p = (await db.query<{ id: string }>("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [org, `A3 ${tag}`])).rows[0].id;
  const u = (await db.query<{ id: string }>(`INSERT INTO units(org_id,property_id,label${count > 1 ? ",rental_mode" : ""}) VALUES($1,$2,'5F'${count > 1 ? ",'by_room'" : ""}) RETURNING id::text`, [org, p])).rows[0].id;
  const leaseIds: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const r = count > 1 ? (await db.query<{ id: string }>("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,$3) RETURNING id::text", [org, u, `R${i}`])).rows[0].id : null;
    const id = randomUUID();
    await db.query(
      "INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,$5,$6,'active','imported','2026-01-01','TWD',0)",
      [id, org, p, u, r ? null : u, r],
    );
    leaseIds.push(id);
  }
  return { unitId: u, propertyName: `A3 ${tag}`, leaseIds };
}

async function tickets(unitId: string) {
  return (await db.query<{ id: string; title: string; description: string; status: string; reported_by_user: string; lease_id: string }>(
    "SELECT id::text, title, description, status::text, reported_by_user::text, lease_id::text FROM maintenance_tickets WHERE unit_id = $1 ORDER BY created_at, id", [unitId])).rows;
}
async function receipts(ticketId: string) {
  return Number((await db.query<{ n: string }>("SELECT count(*)::text AS n FROM app.b074_photo_repair_requests WHERE ticket_id = $1", [ticketId])).rows[0].n);
}
async function flag(on: boolean) {
  await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('photo_repair_v1',$2::boolean) WHERE id=$1", [ORG_ID, on]);
  await db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='photo_repair_v1'", [ORG_ID, on]);
}

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  delete process.env.BRAND_V2;
  globalThis.fetch = (async () => { fetchCalls += 1; throw new Error("B074 A3: outbound fetch is forbidden"); }) as typeof fetch;
  await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"notification_events_v2\":false,\"notification_center_v2\":false,\"brand_v2\":true,\"brand_v3\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) staff[role] = await staffSession(role);
});
test.after(async () => {
  globalThis.fetch = savedFetch;
  if (savedBrandV2 === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = savedBrandV2;
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

test("MGT-143-AC3: photo_repair_v1 is seeded OFF and needs the org and the platform flag", async () => {
  const seeded = (await db.query<{ value: unknown }>("SELECT value FROM platform_settings WHERE key='photo_repair_v1'")).rows[0]?.value;
  assert.deepEqual(seeded, { enabled: false, allowed_org_ids: [] });
  assert.equal(await photoRepairEnabledForOrg(ORG_ID), false);
  await flag(true);
  assert.equal(await photoRepairEnabledForOrg(ORG_ID), true);
  assert.equal(await photoRepairEnabledForOrg(ORG2_ID), false);
  await flag(false);
  assert.equal(await photoRepairEnabledForOrg(ORG_ID), false);
});

test("MGT-143-AC3: admin, manager and maintenance create one open repair on the unit's one active lease; a retry returns the same repair", async () => {
  for (const role of ["admin", "manager", "maintenance"] as const) {
    const target = await unit();
    const requestId = randomUUID();
    const first = await createPhotoRepair(staff[role]!, { requestId, unitId: target.unitId, description: "" });
    assert.equal(first.ok, true, role);
    const rows = await tickets(target.unitId);
    assert.equal(rows.length, 1, role);
    assert.equal(first.ok && first.ticketId, rows[0].id);
    assert.equal(rows[0].title, PHOTO_REPAIR_DEFAULT_TITLE);
    assert.equal(rows[0].status, "open");
    assert.equal(rows[0].reported_by_user, USERS[role]);
    assert.equal(rows[0].lease_id, target.leaseIds[0]);
    assert.equal(await receipts(rows[0].id), 1);
    // The answer was lost; 「建立報修」 is pressed again with the same request id and the same content.
    const again = await createPhotoRepair(staff[role]!, { requestId, unitId: target.unitId, description: "  " });
    assert.deepEqual(again, first, role);
    assert.equal((await tickets(target.unitId)).length, 1, role);
    // A new request id is a new repair.
    const second = await createPhotoRepair(staff[role]!, { requestId: randomUUID(), unitId: target.unitId, description: "  浴室  漏水 " });
    assert.equal(second.ok, true);
    const after = await tickets(target.unitId);
    assert.equal(after.length, 2);
    assert.equal(after[1].title, "浴室 漏水");
    assert.equal(after[1].description, "浴室 漏水");
  }
});

test("MGT-143-AC3: the same request id with another unit or sentence is refused and writes nothing", async () => {
  const target = await unit(), other = await unit();
  const requestId = randomUUID();
  const first = await createPhotoRepair(staff.admin!, { requestId, unitId: target.unitId, description: "冷氣不冷" });
  assert.equal(first.ok, true);
  assert.deepEqual(await createPhotoRepair(staff.admin!, { requestId, unitId: target.unitId, description: "冷氣滴水" }), { ok: false, error: "errors.invalid" });
  assert.deepEqual(await createPhotoRepair(staff.admin!, { requestId, unitId: other.unitId, description: "冷氣不冷" }), { ok: false, error: "errors.invalid" });
  assert.equal((await tickets(target.unitId)).length, 1);
  assert.equal((await tickets(other.unitId)).length, 0);
  // The receipt key is per person: another manager may use the same id for their own repair.
  const manager = await createPhotoRepair(staff.manager!, { requestId, unitId: other.unitId, description: "冷氣不冷" });
  assert.equal(manager.ok, true);
  assert.notDeepEqual(manager, first);
});

test("Gemini MINOR 6: a retry after a lost answer returns the repair even if the unit's leases changed since", async () => {
  const target = await unit();
  const requestId = randomUUID();
  const first = await createPhotoRepair(staff.manager!, { requestId, unitId: target.unitId, description: "門鎖壞了" });
  assert.equal(first.ok, true);
  await db.query("UPDATE leases SET status='ended' WHERE id=$1", [target.leaseIds[0]]);
  assert.deepEqual(await createPhotoRepair(staff.manager!, { requestId, unitId: target.unitId, description: "門鎖壞了" }), first);
  assert.equal((await tickets(target.unitId)).length, 1);
  // A new request on the now-vacant unit is refused.
  assert.deepEqual(await createPhotoRepair(staff.manager!, { requestId: randomUUID(), unitId: target.unitId, description: "門鎖壞了" }), { ok: false, error: "vacant" });
});

test("MGT-202-AC5c: with two active leases on one unit the repair goes to who lives there today", async () => {
  const today = (await db.query<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date::text AS d")).rows[0].d;
  const add = (by: number) => new Date(Date.parse(`${today}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10);
  const target = await unit(), first = target.leaseIds[0], next = randomUUID();
  const report = async () => {
    const made = await createPhotoRepair(staff.manager!, { requestId: randomUUID(), unitId: target.unitId, description: "" });
    return made.ok ? (await db.query("SELECT lease_id::text AS id FROM maintenance_tickets WHERE id=$1", [made.ticketId])).rows[0].id : made.error;
  };
  const status = async () => { const c = await photoRepairChoices(staff.manager!); return c.state === "ready" ? c.units.find(u => u.unitId === target.unitId)?.status : c.state; };
  await db.query("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [first, today]);
  await db.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor)
    SELECT $2,org_id,property_id,unit_id,target_unit_id,'active','imported',$3,'TWD',0 FROM leases WHERE id=$1`, [first, next, add(1)]);
  assert.deepEqual([await status(), await report()], ["one", first]);
  await db.query("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [first, add(-1)]);
  await db.query("UPDATE leases SET start_date=$2 WHERE id=$1", [next, today]);
  assert.deepEqual([await status(), await report()], ["one", next]);
  await db.query("UPDATE leases SET status='cancelled' WHERE id=$1", [next]);
  assert.deepEqual([await status(), await report()], ["vacant", "vacant"]);
});

test("Q-M1: a vacant unit or a unit with several active leases is refused and nothing is written", async () => {
  const vacant = await unit({ leases: 0 }), rooms = await unit({ leases: 2 });
  assert.deepEqual(await createPhotoRepair(staff.admin!, { requestId: randomUUID(), unitId: vacant.unitId, description: "" }), { ok: false, error: "vacant" });
  assert.deepEqual(await createPhotoRepair(staff.admin!, { requestId: randomUUID(), unitId: rooms.unitId, description: "" }), { ok: false, error: "multiple" });
  assert.equal((await tickets(vacant.unitId)).length, 0);
  assert.equal((await tickets(rooms.unitId)).length, 0);
  const view = await photoRepairChoices(staff.admin!);
  assert.equal(view.state, "ready");
  const units = view.state === "ready" ? view.units : [];
  assert.equal(units.find(u => u.unitId === vacant.unitId)?.status, "vacant");
  assert.equal(units.find(u => u.unitId === rooms.unitId)?.status, "multiple");
});

test("MGT-143-AC2: an accountant, another organization's unit and bad input are refused; nothing is written", async () => {
  const target = await unit(), foreign = await unit({ org: ORG2_ID });
  assert.deepEqual(await createPhotoRepair(staff.accountant!, { requestId: randomUUID(), unitId: target.unitId, description: "" }), { ok: false, error: "errors.forbidden" });
  assert.deepEqual(await photoRepairChoices(staff.accountant!), { state: "forbidden" });
  assert.equal(await photoRepairPrefill(staff.accountant!, `/m/units/${target.unitId}`), undefined);
  const crossOrg = await createPhotoRepair(staff.admin!, { requestId: randomUUID(), unitId: foreign.unitId, description: "" });
  assert.deepEqual(crossOrg, { ok: false, error: "errors.notFound" });
  const view = await photoRepairChoices(staff.admin!);
  assert.equal(view.state === "ready" && view.units.some(u => u.unitId === foreign.unitId), false);
  assert.equal(await photoRepairPrefill(staff.admin!, `/m/units/${foreign.unitId}`), undefined);
  const tenantId = randomUUID(), tenantSession = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [tenantId, `${randomUUID()}@example.invalid`]);
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [tenantSession, tenantId, randomUUID()]);
  await db.query("INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,'A3 tenant')", [ORG_ID, tenantId]);
  const tenant: Session = { userId: tenantId, sessionId: tenantSession, email: "", name: "A3 tenant", kind: "tenant", role: null, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
  assert.deepEqual(await createPhotoRepair(tenant, { requestId: randomUUID(), unitId: target.unitId, description: "" }), { ok: false, error: "errors.forbidden" });
  assert.deepEqual(await photoRepairChoices(tenant), { state: "forbidden" });
  const edge = await unit();
  const boundary = await createPhotoRepair(staff.admin!, { requestId: randomUUID(), unitId: edge.unitId, description: "長".repeat(200) });
  assert.equal(boundary.ok, true);
  assert.equal((await tickets(edge.unitId)).length, 1);
  for (const body of [null, [], { requestId: "x", unitId: target.unitId }, { requestId: randomUUID(), unitId: "y" }, { requestId: randomUUID(), unitId: target.unitId, description: "長".repeat(201) }, { requestId: randomUUID(), unitId: target.unitId, description: 3 }]) {
    assert.deepEqual(await createPhotoRepair(staff.admin!, body), { ok: false, error: "errors.invalid" });
  }
  assert.equal((await tickets(target.unitId)).length, 0);
  assert.equal((await tickets(foreign.unitId)).length, 0);
});

test("R6-PHOTO: 「已依前一頁帶入」 prefills the unit from a unit, lease or tenant page in this organization only", async () => {
  const target = await unit();
  assert.equal(await photoRepairPrefill(staff.manager!, `/m/units/${target.unitId}`), target.unitId);
  assert.equal(await photoRepairPrefill(staff.manager!, `/m/leases/${target.leaseIds[0]}?tab=repairs`), target.unitId);
  const party = (await db.query<{ id: string }>("SELECT c.id::text FROM contacts c WHERE c.org_id=$1 AND c.display_name=$2", [ORG_ID, "A3 prefill tenant"])).rows[0]?.id
    ?? (await db.query<{ id: string }>("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'A3 prefill tenant') RETURNING id::text", [ORG_ID])).rows[0].id;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, target.leaseIds[0], party]);
  assert.equal(await photoRepairPrefill(staff.manager!, `/m/tenants/${party}`), target.unitId);
  assert.equal(await photoRepairPrefill(staff.manager!, `/m/UNITS/${target.unitId}`), undefined);
  const foreign = await unit({ org: ORG2_ID });
  const foreignParty = (await db.query<{ id: string }>("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'A3 foreign tenant') RETURNING id::text", [ORG2_ID])).rows[0].id;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG2_ID, foreign.leaseIds[0], foreignParty]);
  assert.equal(await photoRepairPrefill(staff.manager!, `/m/leases/${foreign.leaseIds[0]}`), undefined);
  assert.equal(await photoRepairPrefill(staff.manager!, `/m/tenants/${foreignParty}`), undefined);
  assert.equal(await photoRepairPrefill(staff.manager!, "/m/units/not-a-uuid"), undefined);
  assert.equal(await photoRepairPrefill(staff.manager!, `https://example.invalid/m/units/${target.unitId}`), undefined);
});

test("The receipt functions refuse a repair from another transaction, another person or another organization", async () => {
  const target = await unit();
  const made = await createPhotoRepair(staff.admin!, { requestId: randomUUID(), unitId: target.unitId, description: "" });
  assert.equal(made.ok, true);
  const old = made.ok ? made.ticketId : "";
  const digest = photoRepairDigest(target.unitId, "");
  // An older repair (created in an earlier transaction) cannot be bound to a new key, by its own reporter or anyone else.
  // The functions are SECURITY DEFINER and read the caller from the request claim, as the app's tx() sets it.
  const as = async (user: string | null, sql: string, params: unknown[]) => {
    await db.query("BEGIN");
    try {
      if (user) await db.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [user]);
      await db.query(sql, params);
      return "ok";
    } catch (error) {
      return (error as { code?: string }).code ?? "?";
    } finally {
      await db.query("ROLLBACK");
    }
  };
  const store = "SELECT app.b074_photo_repair_store($1,$2,$3,$4)";
  for (const [user, org] of [[USERS.admin, ORG_ID], [USERS.manager, ORG_ID], [USERS.admin, ORG2_ID]] as const) {
    assert.equal(await as(user, store, [org, randomUUID(), digest, old]), "42501", `${user} ${org}`);
  }
  assert.equal(await as(null, store, [ORG_ID, randomUUID(), digest, old]), "42501");
  // Malformed digests and a missing caller are refused before anything is read.
  assert.equal(await as(USERS.admin, "SELECT app.b074_photo_repair_lookup($1,$2,$3)", [ORG_ID, randomUUID(), "nope"]), "42501");
  assert.equal(await as(null, "SELECT app.b074_photo_repair_lookup($1,$2,$3)", [ORG_ID, randomUUID(), digest]), "42501");
  // Another person's key is invisible: the lookup is keyed by the caller, so it returns nothing for the manager.
  const key = (await db.query<{ request_id: string }>("SELECT request_id::text FROM app.b074_photo_repair_requests WHERE ticket_id = $1", [old])).rows[0].request_id;
  await db.query("BEGIN");
  try {
    await db.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [USERS.manager]);
    const seen = (await db.query<{ id: string | null }>("SELECT app.b074_photo_repair_lookup($1,$2,$3)::text AS id", [ORG_ID, key, digest])).rows[0].id;
    assert.equal(seen, null);
  } finally {
    await db.query("ROLLBACK");
  }
  assert.equal(await receipts(old), 1);
  // No client role can read or write the receipt table directly, and only authenticated and service_role may execute.
  const grants = (await db.query<{ grantee: string }>("SELECT grantee FROM information_schema.role_table_grants WHERE table_schema='app' AND table_name='b074_photo_repair_requests' AND grantee IN ('anon','authenticated','service_role','PUBLIC')")).rows;
  assert.deepEqual(grants, []);
  const exec = (await db.query<{ role: string; lookup: boolean; store: boolean }>(
    `SELECT r AS role, has_function_privilege(r,'app.b074_photo_repair_lookup(uuid,uuid,text)','EXECUTE') AS lookup,
            has_function_privilege(r,'app.b074_photo_repair_store(uuid,uuid,text,uuid)','EXECUTE') AS store
       FROM unnest(ARRAY['anon','authenticated','service_role']) r ORDER BY r`)).rows;
  assert.deepEqual(exec, [{ role: "anon", lookup: false, store: false }, { role: "authenticated", lookup: true, store: true }, { role: "service_role", lookup: true, store: true }]);
});

test("Nothing is sent outside the app", () => {
  assert.equal(fetchCalls, 0);
});
