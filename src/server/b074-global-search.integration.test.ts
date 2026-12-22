import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { governCustomRole, guardEffectiveSession } from "./b017-custom-role-governance";
import { globalSearch, GLOBAL_SEARCH_SQL, GLOBAL_SEARCH_PHONE_SQL } from "./b074-global-search";
import { archiveView } from "./record-archive";
import { TENANTS_ADMISSION_SQL as ADMIT } from "./b3-tenants";
import { FlowError } from "./errors";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// Mac only: clone the fully migrated local disposable DB. No migration, seed,
// transport or provider runs. Fixture flags exist solely in the disposable clone.
disposableDbUrl(process.env.DATABASE_URL,process.env.CONDOLA_RLS_DISPOSABLE);
let clone:Awaited<ReturnType<typeof cloneTestDatabase>>;
let db:Client;
const saved=process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
const ON={enabled:async()=>true};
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
async function fixture(directory=false,mobile=false) {
  const org=(await db.query(`INSERT INTO organizations(name,country_code,default_currency,timezone,feature_flags)
    VALUES('R2 TEN synthetic','US','USD','America/Los_Angeles',$1::jsonb) RETURNING id::text`,[JSON.stringify({tenant_directory_edit:directory,tenant_mobile_required:mobile})])).rows[0].id as string;
  if(directory) await db.query(`INSERT INTO platform_settings(key,value) VALUES('tenant_directory_edit',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=jsonb_build_object('enabled',true,'allowed_org_ids',coalesce(platform_settings.value->'allowed_org_ids','[]'::jsonb)||jsonb_build_array($1::text))`,[org]);
  if(mobile) await db.query(`INSERT INTO platform_settings(key,value) VALUES('tenant_mobile_required',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=jsonb_build_object('enabled',true,'allowed_org_ids',coalesce(platform_settings.value->'allowed_org_ids','[]'::jsonb)||jsonb_build_array($1::text))`,[org]);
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
    VALUES($1,'R2 property','US','USD','America/Los_Angeles') RETURNING id::text`,[org])).rows[0].id;
  const unit=(await db.query(`INSERT INTO units(org_id,property_id,label,rental_mode)
    VALUES($1,$2,'Searchable unit','whole_unit') RETURNING id::text`,[org,property])).rows[0].id;
  const lease=(await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$3,'active','imported','2030-01-01','2031-01-01','USD',0) RETURNING id::text`,[org,property,unit])).rows[0].id;
  return {org,staff,property,unit,lease};
}
type Fixture=Awaited<ReturnType<typeof fixture>>;
async function contact(f:Fixture,n:number,phone:string|null=null,role:"primary"|"co_tenant"|null="primary",archived=false,tenant=true){
  const id=(await db.query(`INSERT INTO contacts(org_id,display_name,is_tenant,phone_e164,archived_at)
    VALUES($1,$2,$3,$4,CASE WHEN $5 THEN now() END) RETURNING id::text`,[f.org,`Person ${String(n).padStart(3,"0")}`,tenant,phone,archived])).rows[0].id as string;
  if(role)await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4::lease_party_role)",[f.org,f.lease,id,role]);
  return id;
}

test("MGT-139: exact preview counts and filtered overflow, role-specific matching, no hidden contact fields", async () => {
  const f = await fixture(true);
  const ids = [];
  for (let n=0;n<8;n++) ids.push(await contact(f,n,n===0?"+19995550987":null,null));
  await contact(f,99,null,null,true);
  const owner = (await db.query("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Person owner',true) RETURNING id::text",[f.org])).rows[0].id;
  await db.query("UPDATE contacts SET legal_name='Private legal',email='private@example.test' WHERE id=$1",[ids[0]]);
  const preview = await globalSearch(f.staff.manager,{q:"Person"},ON);
  const tenants = preview.sections.find(s=>s.group==="tenants");
  assert.equal(tenants?.total,8); assert.equal(tenants?.rows.length,5);
  assert.ok(preview.sections.find(s=>s.group==="owners")?.rows.some(r=>r.id===owner));
  const full = await globalSearch(f.staff.manager,{q:"Person",group:"tenants"},ON);
  assert.equal(full.sections[0].total,8); assert.deepEqual(full.sections[0].rows.map(r=>r.id),ids);
  assert.equal((await globalSearch(f.staff.manager,{q:"0987"},ON)).sections.find(s=>s.group==="tenants")?.rows[0].id,ids[0]);
  assert.equal((await globalSearch(f.staff.manager,{q:"987"},ON)).sections.some(s=>s.group==="tenants"),false);
  assert.equal((await globalSearch(f.staff.manager,{q:"P"},ON)).sections.length,0);
  const accountant = await globalSearch(f.staff.accountant,{q:"Person"},ON);
  assert.equal(accountant.sections.some(s=>s.group==="owners"),false);
  assert.equal(accountant.sections.find(s=>s.group==="tenants")?.total,8);
  for (const q of ["0987","Private legal","private@example.test"]) assert.equal((await globalSearch(f.staff.accountant,{q},ON)).sections.length,0);
  await assert.rejects(globalSearch(f.staff.accountant,{q:"Person",group:"owners"},ON),denied);
  // Random ids can contain any four digits, so leave them out of the search for the phone's ending.
  const shown = JSON.stringify(accountant).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g,"id");
  assert.doesNotMatch(shown,/phone|email|legal_name|lineLinked|0987/);
});
test("MGT-139: property/unit result opens existing property and archived ancestry stays separate", async () => {
  const f=await fixture();
  const active=await globalSearch(f.staff.accountant,{q:"Searchable unit"},ON);
  assert.equal(active.sections.find(s=>s.group==="properties")?.rows[0].href,`/m/properties/${f.property}`);
  await db.query("UPDATE properties SET archived_at=now() WHERE id=$1",[f.property]);
  const archived=await globalSearch(f.staff.manager,{q:"Searchable unit"},ON);
  assert.equal(archived.sections.some(s=>s.group==="properties"),false);
  assert.equal(archived.sections.find(s=>s.group==="archived")?.rows[0].href,`/m/archive/unit/${f.unit}`);
  const nativeArchive=await globalSearch(f.staff.accountant,{q:"Searchable unit",group:"archived"},ON);
  assert.equal(nativeArchive.sections[0].rows[0].href,`/m/archive/unit/${f.unit}`);
});
test("MGT-139: anonymous and cross-org denial; no foreign names, counts or rows", async () => {
  const f=await fixture(true), other=await fixture(true);
  await contact(other,77,null,null);
  await db.query("UPDATE properties SET name='Person 077', archived_at=now() WHERE id=$1",[other.property]);
  await db.query("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Person 077',true)",[other.org]);
  assert.equal((await globalSearch(f.staff.manager,{q:"Person 077"},ON)).sections.length,0);
  for(const s of [{...f.staff.manager,orgId:other.org,liveOrgId:other.org},{...f.staff.manager,environment:"sandbox" as const},
    {...f.staff.manager,sessionId:randomUUID()},{...f.staff.manager,kind:"tenant" as const},{...f.staff.manager,role:"maintenance" as const},{...f.staff.accountant,role:"manager" as const}]) {
    await assert.rejects(globalSearch(s,{q:"Person"},ON),denied);
  }
  await db.query("UPDATE auth_sessions SET expires_at=now()-interval '1 second' WHERE id=$1",[f.staff.manager.sessionId]);
  await assert.rejects(globalSearch(f.staff.manager,{q:"Person"},ON),denied);
  // Spec-Change: MGT-139 anonymous SQL denial is verified through effective ACLs, without changing the connection role.
  // Each of the six original statements requires a relation on which anon has neither table nor column SELECT.
  for (const [sql, table] of [[ADMIT, "organizations"], [GLOBAL_SEARCH_SQL.tenants, "contacts"],
    [GLOBAL_SEARCH_PHONE_SQL, "contacts"], [GLOBAL_SEARCH_SQL.properties, "properties"],
    [GLOBAL_SEARCH_SQL.owners, "contacts"], [GLOBAL_SEARCH_SQL.archived, "properties"]] as const) {
    assert.match(sql, new RegExp(`\\bFROM ${table}\\b`, "i"));
    const acl = (await db.query<{ readable: boolean }>(
      "SELECT has_any_column_privilege('anon', $1::regclass, 'SELECT') AS readable", ["public." + table]
    )).rows[0];
    assert.equal(acl.readable, false, `anon cannot read required search relation ${table}`);
  }
});

test("MGT-139: a restricted custom manager cannot match phone or open owner/archive results", async () => {
  const f=await fixture(true);
  await contact(f,0,"+19995550987",null);
  await db.query("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Person owner',true)",[f.org]);
  await db.query("UPDATE properties SET name='Person archived', archived_at=now() WHERE id=$1",[f.property]);
  await db.query("UPDATE org_members SET is_billing_owner=true WHERE org_id=$1 AND user_id=$2",[f.org,f.staff.admin.userId]);
  const previous=process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
  try {
    process.env.CUSTOM_ROLES_ORG_ALLOWLIST=JSON.stringify([f.org]);
    await db.query(`INSERT INTO platform_settings(key,value) VALUES('custom_roles',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`,[f.org]);
    await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"custom_roles":true}'::jsonb WHERE id=$1`,[f.org]);
    // With custom roles enabled, the archive pages require props.edit even for an unassigned native accountant
    // (assigned:false), so search must not offer archive results that the accountant cannot open.
    assert.equal((await guardEffectiveSession(f.staff.accountant,"props.view")).customRole?.assigned,false);
    await assert.rejects(archiveView(f.staff.accountant,{kind:"property",id:f.property}),/errors.forbidden/);
    await assert.rejects(globalSearch(f.staff.accountant,{q:"Person archived",group:"archived"},ON),/errors.forbidden/);
    const accountantPreview=await globalSearch(f.staff.accountant,{q:"Person archived"},ON);
    assert.equal(accountantPreview.sections.some(s=>s.group==="archived"),false);
    const adminArchive=await globalSearch(f.staff.admin,{q:"Person archived",group:"archived"},ON);
    assert.ok(adminArchive.sections[0].rows.some(row=>row.href===`/m/archive/property/${f.property}`));
    await assert.doesNotReject(archiveView(f.staff.admin,{kind:"property",id:f.property}));
    const memberId=(await db.query("SELECT id::text FROM org_members WHERE org_id=$1 AND user_id=$2",[f.org,f.staff.manager.userId])).rows[0].id;
    const roleId=(await governCustomRole(f.staff.admin,{operation:"create",grants:["props.view"],requestId:randomUUID()})).roleId!;
    await governCustomRole(f.staff.admin,{operation:"assign",roleId,memberId,requestId:randomUUID()});
    const sessionId=randomUUID();
    await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",[sessionId,f.staff.manager.userId,randomUUID()]);
    const restricted={...f.staff.manager,sessionId};
    const result=await globalSearch(restricted,{q:"Person"},ON);
    assert.deepEqual(result.sections.map(s=>s.group),["tenants"]);
    assert.equal((await globalSearch(restricted,{q:"0987"},ON)).sections.length,0);
    for(const group of ["owners","archived"] as const) await assert.rejects(globalSearch(restricted,{q:"Person",group},ON),denied);
  } finally {
    if(previous===undefined)delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST;else process.env.CUSTOM_ROLES_ORG_ALLOWLIST=previous;
  }
});

test("MGT-139: filtered full-list pagination preserves total and never includes other matches", async () => {
  const f=await fixture(true);
  const ids=[];
  for(let n=0;n<53;n++) ids.push(await contact(f,n,null,null));
  await db.query("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Unrelated name',true)",[f.org]);
  const first=await globalSearch(f.staff.manager,{q:"Person",group:"tenants",page:1},ON);
  const second=await globalSearch(f.staff.manager,{q:"Person",group:"tenants",page:2},ON);
  assert.equal(first.sections[0].total,53);
  assert.equal(second.sections[0].total,53);
  assert.equal(first.sections[0].rows.length,50);
  assert.deepEqual([...first.sections[0].rows,...second.sections[0].rows].map(row=>row.id),ids);
});

// MGT-139: local Taiwan mobile digits and international digits match the same
// authorized contact; the accountant's search never evaluates either form.
test("MGT-139: Taiwan local and E.164 mobile matching stays permission scoped", async () => {
  const f=await fixture(true);
  const id=await contact(f,0,"+886912345678",null);
  const other=await fixture(true);
  await contact(other,0,"+886912345678",null);
  await contact(other,1,"+886987654321",null);
  for (const q of ["09-12","0912345678","+886 (912) 345","345678"]) {
    const result=await globalSearch(f.staff.manager,{q,group:"tenants"},ON);
    assert.equal(result.sections[0].total,1,q);
    assert.deepEqual(result.sections[0].rows.map(row=>row.id),[id],q);
    assert.equal((await globalSearch(f.staff.accountant,{q,group:"tenants"},ON)).sections[0].total,0,q);
  }
  assert.equal((await globalSearch(f.staff.manager,{q:"091",group:"tenants"},ON)).sections[0].total,0);
  assert.equal((await globalSearch(f.staff.manager,{q:"09-87",group:"tenants"},ON)).sections[0].total,0);
});

test("MGT-139: a newer ended lease does not mask an older active lease end date", async () => {
  const f=await fixture();
  const id=await contact(f,0);
  const ended=(await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor,created_at)
    VALUES($1,$2,$3,$3,'ended','imported','2028-01-01','2029-01-01','USD',0,now()+interval '1 day') RETURNING id::text`,[f.org,f.property,f.unit])).rows[0].id;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')",[f.org,ended,id]);
  const result=await globalSearch(f.staff.manager,{q:"Person 000",group:"tenants"},ON);
  assert.equal(result.sections[0].rows[0].endDate,"2031-01-01");
});
