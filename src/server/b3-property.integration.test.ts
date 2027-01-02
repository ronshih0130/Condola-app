import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { brandProperty, PROPERTY_ADMISSION_SQL as ADMIT, PROPERTY_SQL as PROPERTY, PROPERTY_ROOMS_SQL as ROOMS } from "./b3-property";
import { staffInviteVisible, staffInviteEntries } from "./b040-staff-ui";
import { governCustomRole } from "./b017-custom-role-governance";
import { tx } from "./db";
import { FlowError } from "./errors";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { propertyRentedSql, propertyTargetsSql } from "./property-occupancy";
import type { Session } from "./types";

// Mac only. Fully migrated disposable clone; no migrations, seed or send adapters.
disposableDbUrl(process.env.DATABASE_URL,process.env.CONDOLA_RLS_DISPOSABLE);
let clone:Awaited<ReturnType<typeof cloneTestDatabase>>;
let db:Client;
const saved=process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
const ON={v3:async()=>true};
const denied=(e:unknown)=>e instanceof FlowError && e.key==="errors.forbidden";
test.before(async()=>{
  clone=await cloneTestDatabase();process.env.CUSTOM_ROLES_ORG_ALLOWLIST="";
  db=new Client({connectionString:process.env.DATABASE_URL});await db.connect();
});
test.after(async()=>{
  await db?.end();await clone?.cleanup();
  if(saved===undefined)delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST;else process.env.CUSTOM_ROLES_ORG_ALLOWLIST=saved;
});
type Role="admin"|"manager"|"accountant"|"maintenance";
async function fixture(n=5) {
  const org=(await db.query(`INSERT INTO organizations(name,country_code,default_currency,timezone)
    VALUES('R2 PROP synthetic','US','USD','America/Los_Angeles') RETURNING id::text`)).rows[0].id as string;
  const staff={} as Record<Role,Session>;
  for(const role of ["admin","manager","accountant","maintenance"] as const){
    const user=randomUUID(),sid=randomUUID();
    await db.query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud)
      VALUES($1,$2,'{}',now(),'authenticated','authenticated')`,[user,`${user}@example.test`]);
    await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3::org_role,'active')",[org,user,role]);
    await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')",[sid,user,randomUUID()]);
    staff[role]={userId:user,sessionId:sid,orgId:org,liveOrgId:org,environment:"live",kind:"staff",role,locale:"en",calendar:"gregorian",leaseId:null,name:"Synthetic",email:""};
  }
  const property=(await db.query(`INSERT INTO properties(org_id,name,country_code,currency,timezone)
    VALUES($1,'R2 property','US','USD','America/Los_Angeles') RETURNING id::text`,[org])).rows[0].id as string;
  const unit=(await db.query(`INSERT INTO units(org_id,property_id,label,rental_mode)
    VALUES($1,$2,'U','by_room') RETURNING id::text`,[org,property])).rows[0].id as string;
  const rooms=(await db.query(`INSERT INTO rooms(org_id,unit_id,label,room_type)
    SELECT $1,$2,'Room '||lpad(n::text,3,'0'),'suite'::room_type FROM generate_series(1,$3::int) n RETURNING id::text`,[org,unit,n])).rows.map(r=>r.id as string);
  return {org,staff,property,unit,rooms};
}
type Fixture=Awaited<ReturnType<typeof fixture>>;
async function lease(f:Fixture,room:string|null,status:string,unit=f.unit){
  return (await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,CASE WHEN $4::uuid IS NULL THEN $3::uuid END,$5::lease_status,'imported','2030-01-01','2031-01-01','USD',0) RETURNING id::text`,[f.org,f.property,unit,room,status])).rows[0].id as string;
}
async function read(s:Session,id:string){
  const result=await brandProperty(s,id,ON);assert.equal(result.state,"ready");
  if(result.state!=="ready")assert.fail("reader unavailable");return result;
}
test("uncapped targets, occupancy parity, no lease fan-out, room states and inherited pending facts",async()=>{
  const f=await fixture(57);
  const active=await lease(f,f.rooms[0],"active");await lease(f,f.rooms[1],"pending_signature");await lease(f,f.rooms[2],"draft");
  await lease(f,f.rooms[3],"ended");await lease(f,f.rooms[3],"terminated");
  for(const role of ["primary","co_tenant"]){
    const contact=(await db.query("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true) RETURNING id",[f.org])).rows[0].id;
    await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4::lease_party_role)",[f.org,active,contact,role]);
  }
  const a=await read(f.staff.manager,f.property);
  assert.equal(a.rooms,57);assert.equal(a.rows.length,57);assert.equal(a.occupied,2);
  assert.equal(a.pending,57*3-3);assert.equal(a.unknown,57*2-1);
  assert.deepEqual(a.rows.slice(0,5).map(r=>r.status),["active","pending_signature","draft","vacant","vacant"]);
  assert.equal(a.rows[0].tenantReady,true);assert.deepEqual(a.rows[0].unknown,["money"]);
  const owner=(await db.query("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true) RETURNING id",[f.org])).rows[0].id;
  await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,(SELECT (now() AT TIME ZONE timezone)::date FROM organizations WHERE id=$1))",[f.org,f.property,owner]);
  await db.query(`UPDATE properties SET address='{"city":"Synthetic city","street":"Synthetic street"}' WHERE id=$1`,[f.property]);
  const noFloor=await read(f.staff.manager,f.property);assert.ok(noFloor.rows.every(r=>r.pending.includes("address")));
  await db.query("UPDATE units SET floor='3' WHERE id=$1",[f.unit]);
  const b=await read(f.staff.manager,f.property);assert.equal(b.pending,a.pending-114);
  assert.ok(b.rows.every(r=>r.moneyReady===null)); // owner alone never proves money setup
  assert.ok(b.rows.every(r=>!r.pending.includes("owner")&&!r.pending.includes("address")));
});
test("whole-home target, archived children, zero-target empty and archived read-only property",async()=>{
  const f=await fixture(2);
  const whole=(await db.query(`INSERT INTO units(org_id,property_id,label,rental_mode,floor) VALUES($1,$2,'','whole_unit','1') RETURNING id::text`,[f.org,f.property])).rows[0].id;
  await lease(f,null,"pending_signature",whole);
  let result=await read(f.staff.manager,f.property);assert.equal(result.rooms,3);assert.equal(result.occupied,1);
  const row=result.rows.find(r=>r.kind==="whole_unit")!;assert.equal(row.label,"");assert.equal(row.tasks.some(t=>t.key==="roomType"),false);
  await db.query("UPDATE rooms SET archived_at=now() WHERE id=$1",[f.rooms[0]]);
  result=await read(f.staff.manager,f.property);assert.equal(result.rooms,2);
  await db.query("UPDATE units SET archived_at=now() WHERE id=$1",[f.unit]);
  result=await read(f.staff.manager,f.property);assert.equal(result.rooms,1);
  await db.query("UPDATE properties SET archived_at=now() WHERE id=$1",[f.property]);
  result=await read(f.staff.manager,f.property);assert.equal(result.archived,true);assert.equal(result.canInvite,false);
  await db.query("UPDATE units SET archived_at=now() WHERE id=$1",[whole]);
  result=await read(f.staff.manager,f.property);assert.deepEqual(result.rows,[]);assert.equal(result.rooms,0);assert.equal(result.occupied,0);
});
test("native admin/manager, forged accountant/maintenance roles and existing invite flag gates",async()=>{
  const f=await fixture();
  for(const role of ["admin","manager"] as const)assert.equal((await read(f.staff[role],f.property)).canInvite,true);
  for(const s of [f.staff.accountant,{...f.staff.accountant,role:"admin" as const}])assert.equal((await read(s,f.property)).canInvite,false);
  for(const s of [f.staff.maintenance,{...f.staff.maintenance,role:"admin" as const}])await assert.rejects(brandProperty(s,f.property,ON),denied);
  assert.equal(await staffInviteVisible(f.staff.manager),false);
  assert.deepEqual(await staffInviteEntries(f.staff.manager,[{id:f.rooms[0],kind:"room"}]),[]);
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('unit_line_invite',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,[f.org]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"unit_line_invite":true}'::jsonb WHERE id=$1`,[f.org]);
  assert.equal(await staffInviteVisible(f.staff.manager),true);assert.equal(await staffInviteVisible(f.staff.accountant),false);
  // Existing backend maps every split room to the same unit, not separate invitations.
  const entries=await staffInviteEntries(f.staff.manager,f.rooms.map(id=>({id,kind:"room" as const})));
  assert.equal(entries.length,5);assert.equal(new Set(entries.map(e=>e.unitId)).size,1);
});
test("cross-org lookup and SQL denial, session/environment forgery, anon and revocation",async()=>{
  const f=await fixture(),other=await fixture();
  assert.deepEqual(await brandProperty(f.staff.manager,other.property,ON),{state:"not_found"});
  const cross=await tx(f.staff.manager.userId,async c=>({
    property:(await c.query(PROPERTY,[other.org,other.property])).rows,
    rooms:(await c.query(ROOMS,[other.org,other.property])).rows,
  }),{orgId:f.org,environment:"live"},{readOnly:true});
  assert.deepEqual(cross,{property:[],rooms:[]});
  for(const s of [{...f.staff.manager,orgId:other.org,liveOrgId:other.org},{...f.staff.manager,environment:"sandbox" as const},
    {...f.staff.manager,sessionId:randomUUID()},{...f.staff.manager,kind:"tenant" as const},{...f.staff.manager,role:null}])
    await assert.rejects(brandProperty(s,f.property,ON),denied);
  await db.query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1",[f.staff.manager.sessionId]);
  await assert.rejects(brandProperty(f.staff.manager,f.property,ON),denied);
  await db.query("UPDATE auth_sessions SET expires_at=now()-interval '1 second' WHERE id=$1",[f.staff.admin.sessionId]);
  await assert.rejects(brandProperty(f.staff.admin,f.property,ON),denied);
  for(const [sql,args] of [[ADMIT,[f.org,f.staff.admin.sessionId,f.staff.admin.userId,"live",f.org]],[PROPERTY,[f.org,f.property]],[ROOMS,[f.org,f.property]]] as const){
    await db.query("BEGIN");try{await db.query("SET LOCAL ROLE anon");await assert.rejects(db.query(sql,[...args]),(e:unknown)=>(e as {code?:string}).code==="42501");}finally{await db.query("ROLLBACK");}
  }
});
test("B-017 props.view alone permits read-only, leases.edit restores capability, snapshot revocation denies",async()=>{
  const f=await fixture();
  await db.query("UPDATE org_members SET is_billing_owner=true WHERE org_id=$1 AND user_id=$2",[f.org,f.staff.admin.userId]);
  const previous=process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
  try{
    process.env.CUSTOM_ROLES_ORG_ALLOWLIST=JSON.stringify([f.org]);
    await db.query(`INSERT INTO platform_settings(key,value) VALUES('custom_roles',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,[f.org]);
    await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"custom_roles":true}'::jsonb WHERE id=$1`,[f.org]);
    const memberId=(await db.query("SELECT id::text FROM org_members WHERE org_id=$1 AND user_id=$2",[f.org,f.staff.manager.userId])).rows[0].id;
    const roleId=(await governCustomRole(f.staff.admin,{operation:"create",grants:["props.view"],requestId:randomUUID()})).roleId!;
    const assign=()=>governCustomRole(f.staff.admin,{operation:"assign",roleId,memberId,requestId:randomUUID()});
    const fresh=async()=>{
      const sessionId=randomUUID();await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",[sessionId,f.staff.manager.userId,randomUUID()]);
      return {...f.staff.manager,sessionId};
    };
    await assign();assert.equal((await read(await fresh(),f.property)).canInvite,false);
    await governCustomRole(f.staff.admin,{operation:"revise",roleId,grants:["props.view","leases.edit"],requestId:randomUUID()});await assign();
    const allowed=await fresh();assert.equal((await read(allowed,f.property)).canInvite,true);
    const revoked:typeof tx=async(...args)=>{
      await governCustomRole(f.staff.admin,{operation:"revise",roleId,grants:["leases.edit"],requestId:randomUUID()});await assign();return tx(...args);
    };
    await assert.rejects(brandProperty(allowed,f.property,{...ON,transaction:revoked}),denied);
  }finally{if(previous===undefined)delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST;else process.env.CUSTOM_ROLES_ORG_ALLOWLIST=previous;}
});
test("selected sandbox uses its own property facts and live-org membership, never live target data",async()=>{
  const live=await fixture(2),sandbox=await fixture(3);
  await db.query("UPDATE organizations SET environment='sandbox',live_org_id=$2 WHERE id=$1",[sandbox.org,live.org]);
  const session={...live.staff.manager,orgId:sandbox.org,environment:"sandbox" as const};
  assert.equal((await read(session,sandbox.property)).rooms,3);
  assert.deepEqual(await brandProperty(session,live.property,ON),{state:"not_found"});
  assert.deepEqual(await brandProperty(live.staff.manager,sandbox.property,ON),{state:"not_found"});
});

// UX walk 12/07 §2: MGT-112 / MGT-82 — distinct current rentable targets.
test("property list and hero agree when one target has two leases and another is archived (5/4)", async () => {
  const f = await fixture(5);
  for (const room of f.rooms) await lease(f, room, "pending_signature");
  // Non-overlapping dates satisfy the same-room exclusion constraint while both statuses count as occupying.
  await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,'active','imported','2029-01-01','2029-12-31','USD',0)`, [f.org, f.property, f.unit, f.rooms[0]]);
  await db.query("UPDATE rooms SET archived_at=now() WHERE id=$1", [f.rooms[4]]);
  const hero = await read(f.staff.manager, f.property);
  const { searchProperties } = await import("./queries");
  const { brandPropertyList } = await import("./b3-properties-list");
  const legacy = await searchProperties(f.staff.manager);
  const list = await brandPropertyList(f.staff.manager);
  assert.equal(list.state, "ready");
  if (list.state !== "ready") assert.fail();
  assert.deepEqual([hero.occupied, hero.rooms], [4, 4]);
  assert.deepEqual([Number(legacy.rows[0].occupied), Number(legacy.rows[0].rooms)], [4, 4]);
  assert.deepEqual([list.rows[0].occupied, list.rows[0].rooms], [4, 4]);
  assert.deepEqual(list.totals, { occupied: 4, rooms: 4 });
});


test("UX 12/07: whole-unit occupancy and room wizard options ignore archived ancestry", async () => {
  const f = await fixture(1);
  const other = await fixture(1);
  const whole = (await db.query(`INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'Whole','whole_unit') RETURNING id::text`, [f.org, f.property])).rows[0].id;
  await lease(f, null, "pending_signature", whole);
  await db.query("UPDATE units SET archived_at=now() WHERE id=$1", [whole]);
  const { searchProperties, vacantRooms } = await import("./queries");
  const [row] = (await searchProperties(f.staff.manager)).rows;
  assert.deepEqual([Number(row.occupied), Number(row.rooms)], [0, 1]);
  const options = await vacantRooms(f.staff.manager);
  assert.ok(options.some(o => o.id === f.rooms[0]));
  assert.ok(!options.some(o => o.id === other.rooms[0] || o.id === whole));
  await db.query("UPDATE rooms SET archived_at=now() WHERE id=$1", [f.rooms[0]]);
  assert.ok(!(await vacantRooms(f.staff.manager)).some(o => o.id === f.rooms[0]));
});

test("出租 x／y: a tenant whose move-out day has passed no longer counts, on every page that shows the count", async () => {
  const f = await fixture(5);
  const [stays, today, yesterday, next] = f.rooms;
  const running = await lease(f, stays, "active"); await lease(f, f.rooms[4], "pending_signature");
  // One room is let again, before the earlier lease is closed: it counts once.
  const left = [await lease(f, today, "active"), await lease(f, yesterday, "active"), await lease(f, next, "active")];
  const whole = (await db.query(`INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'Whole','whole_unit') RETURNING id::text`, [f.org, f.property])).rows[0].id as string;
  const home = await lease(f, null, "active", whole);
  const { dashboard, searchProperties } = await import("./queries");
  const { INTERIM_SQL_FOR_TEST } = await import("./today-page-load");
  const { brandPropertyList } = await import("./b3-properties-list");
  const { readMgt175List } = await import("./mgt175-lists");
  const { GLOBAL_SEARCH_SQL } = await import("./b074-global-search");
  const { propertySummary } = await import("../components/v3/m/properties/overview-rules");
  const { buildStoredConsent } = await import("./consent");
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"daily_ops_panel":true}'::jsonb WHERE id=$1`, [f.org]);
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('daily_ops_panel',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [f.org]);
  const s = { ...f.staff.manager, consent: buildStoredConsent("reconsent") };
  const counts = async () => {
    const page = await read(s, f.property), old = await dashboard(s), legacy = (await searchProperties(s)).rows[0], b057 = await brandPropertyList(s), list = await readMgt175List(s, "properties");
    assert.ok(b057.state === "ready" && list.state === "ready");
    const found = await tx(s.userId, c => c.query(GLOBAL_SEARCH_SQL.properties, [f.org, "%R2 property%"]).then(r => r.rows[0]), { orgId: f.org, environment: "live" });
    const { rows: [now] } = await tx(s.userId, c => c.query(INTERIM_SQL_FOR_TEST, [f.org]), { orgId: f.org, environment: "live" });
    return { today: [now.occupied, now.rooms], v2: [old.occupied, old.rooms], property: [page.occupied, page.rooms], legacy: [Number(legacy.occupied), Number(legacy.rooms)],
      b057: [b057.totals.occupied, b057.totals.rooms], search: [found.occupied, found.rooms],
      // These two never counted a lease that isn't signed yet; the room of that lease is added for the comparison.
      list: [list.rows[0].occupied! + 1, list.rows[0].rooms], summary: [propertySummary(page.rows).occupied + 1, page.rows.length] };
  };
  const all = (occupied: number) => Object.fromEntries(["today", "v2", "property", "legacy", "b057", "search", "list", "summary"].map(key => [key, [occupied, 6]]));
  assert.deepEqual(await counts(), all(6));

  // The day is the property's, not the company's or the database's: at any hour one of these two calendars has another date than the server.
  const move = (id: string, days: number) => db.query(`UPDATE leases l SET start_date=current_date-400,end_date=current_date+200,moved_out_on=(now() AT TIME ZONE p.timezone)::date+$2::int
    FROM properties p WHERE l.id=$1 AND p.id=l.property_id`, [id, days]);
  for (const zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
    await db.query("UPDATE properties SET timezone=$2 WHERE id=$1", [f.property, zone]);
    await move(left[0], 0); await move(left[1], 1); await move(left[2], 30);
    assert.deepEqual(await counts(), all(6), `${zone}: the day itself and a later one still count`);
    await move(left[1], -1);
    assert.deepEqual(await counts(), all(5), `${zone}: the day after no longer counts`);
  }
  await move(home, -1); assert.deepEqual(await counts(), all(4), "a whole unit too");

  // The next tenant's lease on the same room: rented again, and once.
  await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,'active','imported',current_date+201,current_date+500,'USD',0)`, [f.org, f.property, f.unit, yesterday]);
  assert.deepEqual(await counts(), all(5));

  // Spec-Change: MGT-231-AC1. The room keeps its lease and gets no new invitation; its word is now 「待出租」 (vacant), as its count.
  const kept = (await read(s, f.property)).rows.find(row => row.id === whole)!;
  assert.deepEqual([kept.leaseId, kept.leaseStatus, kept.status, kept.occupied], [home, "active", "vacant", false]);
  const units = await readMgt175List(s, "units");
  assert.ok(units.state === "ready");
  assert.deepEqual(units.rows.filter(row => row.room?.tenantLeft).map(row => [row.id, row.room!.leaseId, row.room!.leaseStatus]), [[whole, null, null]], "單位與房間 marks the same room, and only that one");
  assert.ok((await read(s, f.property)).rows.some(row => row.leaseId === running && row.occupied));
});

test("MGT-231: 「待出租」 from the day after the move-out on the property's own calendar, and the next lease wins", async () => {
  const f = await fixture(4), s = f.staff.manager;
  const [stays, moves, passed, ended] = f.rooms;
  await lease(f, stays, "active"); await lease(f, passed, "active");
  const old = await lease(f, moves, "active"), over = await lease(f, ended, "active");
  await db.query("UPDATE leases SET start_date=current_date-400,end_date=current_date-30 WHERE org_id=$1", [f.org]);
  await db.query("UPDATE leases SET end_date=current_date+200 WHERE id=$1", [old]);
  const word = async (room: string) => { const row = (await read(s, f.property)).rows.find(entry => entry.id === room)!; return [row.status, row.leaseId, row.occupied]; };

  // At any hour one of these two calendars has another date than the server.
  for (const zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
    await db.query("UPDATE properties SET timezone=$2 WHERE id=$1", [f.property, zone]);
    for (const [days, expected] of [[1, "active"], [0, "active"], [-1, "vacant"]] as const) {
      await db.query(`UPDATE leases l SET moved_out_on=(now() AT TIME ZONE p.timezone)::date+$2::int FROM properties p WHERE l.id=$1 AND p.id=l.property_id`, [old, days]);
      assert.deepEqual(await word(moves), [expected, old, expected === "active"], `${zone}: ${days}`);
    }
    assert.equal((await word(passed))[0], "active", `${zone}: an end date that has passed, without a move-out, changes nothing`);
    assert.equal((await word(stays))[0], "active");
  }
  // A terminated lease has no room any more: the word was right before and stays so.
  await db.query("UPDATE leases SET status='terminated',terminated_on=current_date-1 WHERE id=$1", [over]);
  assert.deepEqual(await word(ended), ["vacant", null, false]);

  // The next lease in each of its three states, whatever the order of the two ids.
  for (const [status, occupied] of [["draft", false], ["pending_signature", true], ["active", true]] as const)
    for (const id of ["00000000-0000-4000-8000-000000000001", "ffffffff-ffff-4fff-bfff-ffffffffffff"]) {
      await db.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
        VALUES($6,$1,$2,$3,$4,$5::lease_status,'imported',current_date+201,current_date+500,'USD',0)`, [f.org, f.property, f.unit, moves, status, id]);
      assert.deepEqual(await word(moves), [status, id, occupied], `${status} ${id.slice(0, 1)}`);
      await db.query("DELETE FROM leases WHERE id=$1", [id]);
    }
  assert.deepEqual(await word(moves), ["vacant", old, false]);
});

test("MGT-202-AC5c: with several leases a room shows who lives there today, then who comes next, whatever their numbers", async () => {
  const { readMgt175List } = await import("./mgt175-lists"), { readPropertyLeaseRents } = await import("./mgt172-room-rows");
  const { buildStoredConsent } = await import("./consent");
  const f = await fixture(1), s = { ...f.staff.manager, consent: buildStoredConsent("reconsent") }, [room] = f.rooms;
  await db.query("UPDATE rooms SET base_rent_minor=900 WHERE id=$1", [room]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"daily_ops_panel":true}'::jsonb WHERE id=$1`, [f.org]);
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('daily_ops_panel',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [f.org]);
  const LOW = "00000000-0000-4000-8000-00000000000", HIGH = "ffffffff-ffff-4fff-bfff-fffffffffff";
  /** Leases of the one room: name, status, start and end in days from today on the property's calendar, the move-out day, the rent. */
  type Given = [name: string, status: string, start: number, end: number, out?: number | null];
  const shown = async (given: Given[], ids: (n: number) => string) => {
    await db.query("DELETE FROM leases WHERE org_id=$1", [f.org]);
    for (const [n, [, status, start, end, out]] of given.entries()) await db.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor)
      SELECT $1,$2,$3,$4,$5,$6::lease_status,'imported',d+$7::int,d+$8::int,d+$9::int,'USD',$10 FROM (SELECT (now() AT TIME ZONE timezone)::date AS d FROM properties WHERE id=$3) t`,
      [ids(n), f.org, f.property, f.unit, room, status, start, end, out ?? null, (n + 1) * 1000]);
    const row = (await read(s, f.property)).rows[0], units = await readMgt175List(s, "units"); assert.ok(units.state === "ready");
    const listed = units.rows.find(entry => entry.id === room)!.room!, at = given.findIndex((_, n) => ids(n) === row.leaseId), rents = await readPropertyLeaseRents(s, f.property);
    // Word, end date, rent and link come from that one lease, on the property's page and in 單位與房間.
    const own = (await db.query("SELECT end_date::text AS e,status::text AS s,rent_amount_minor::text AS r FROM leases WHERE id=$1", [row.leaseId])).rows[0];
    assert.deepEqual([row.endDate, row.leaseStatus, rents[room].amount], [own.e, own.s, own.r]);
    // MGT-231-AC4: a room whose tenant has left is a free one there, without the former lease, and 月租 is the list price.
    assert.deepEqual([listed.leaseId, listed.leaseStatus, listed.endDate, listed.rent?.amount], row.tenantLeft ? [null, null, undefined, "900"] : [row.leaseId, own.s, own.e, own.r]);
    // The page counts the room as every other 「出租 x／y」 does, also when another lease than the shown one is the reason.
    assert.equal(row.occupied, (await db.query(`SELECT ${propertyRentedSql("$1", "$2::uuid")} AS r FROM (${propertyTargetsSql("$1", "$2::uuid")}) t`, [f.org, f.property])).rows[0].r, given[at][0]);
    return given[at][0];
  };
  const cases: [string, Given[]][] = [
    ["present", [["present", "active", -300, 8], ["next, signed by everybody", "active", 9, 400]]],
    ["present", [["present", "active", -300, 8], ["next, being signed", "pending_signature", 9, 400], ["a draft with an old start", "draft", -500, 400]]],
    ["leaves today", [["leaves today", "active", -300, 200, 0], ["next, signed by everybody", "active", 201, 400]]],
    ["leaves in five days", [["leaves in five days", "active", -300, 200, 5], ["next, signed by everybody", "active", 201, 400]]],
    ["the new tenant", [["left", "active", -300, -4, -5], ["the new tenant", "active", -3, 400]]],
    ["next", [["left", "active", -300, 8, -1], ["next", "active", 9, 400]]],
    ["next", [["left", "active", -300, 8, -1], ["next", "pending_signature", 9, 400]]],
    ["starts today", [["over, no move-out", "active", -300, -1], ["starts today", "active", 0, 400]]],
    ["over, no move-out", [["over, no move-out", "active", -300, 0], ["starts tomorrow", "active", 1, 400]]],
    ["the later of two that have started", [["the earlier", "active", -300, -100], ["the later of two that have started", "active", -99, 400]]],
    ["the earliest start", [["a later start", "active", 200, 400], ["the earliest start", "pending_signature", 9, 100], ["the last start", "draft", 500, 600]]],
    ["signed for later", [["a forgotten draft", "draft", -500, 400], ["signed for later", "active", 9, 400]]],
    ["being signed", [["a draft with an earlier start", "draft", 5, 400], ["being signed", "pending_signature", 9, 400]]],
    ["the earlier draft", [["the later draft", "draft", 20, 400], ["the earlier draft", "draft", 9, 400], ["left", "active", -300, 8, -1]]],
    ["the last to leave", [["left long ago", "active", -900, -500, -500], ["the last to leave", "active", -300, 8, -1]]],
  ];
  // At any hour one of these two calendars has another date than the server.
  for (const zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
    await db.query("UPDATE properties SET timezone=$2 WHERE id=$1", [f.property, zone]);
    for (const [expected, given] of cases) for (const ids of [(n: number) => (n ? HIGH : LOW) + n, (n: number) => (n ? LOW : HIGH) + n]) assert.equal(await shown(given, ids), expected, `${zone}: ${JSON.stringify(given)}`);
  }
});
