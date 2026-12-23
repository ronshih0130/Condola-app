/** MGT-174 AC2/AC3, MGT-175 AC4: returning tenant regression, disposable DB only.
 * All invitation delivery is local capture; no real sends. */
import { allowTestMail } from "../../tests/mail-env";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { PDFDocument } from "pdf-lib";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { setup, staff } from "./b005-s2b-test-fixture";
import { buildStoredConsent } from "./consent";
import { query, withClient } from "./db";
import { ORG_ID, USERS } from "./ids";
import { issuePortalInvite } from "./portal-invite";
import { resendPortalInvite } from "./portal-resend";
import { simulatedResult } from "../lib/portal-resend-state";
import { tenantOverview, type TenantOverview } from "./b3-tenant-one";
import { readMgt175List, tenantFactsSql, type Options } from "./mgt175-lists";
import { createLease } from "./domain";
import { useEmailBinding } from "./mail";
import { readCreateSigningDelivery } from "./esign/create-signing-state";
import { rowsForTab } from "../components/v3/m/lists/rules";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { insertTestAuthSession } from "./test-auth-session";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const now = new Date("2026-12-08T04:00:00Z");
const origin = "http://localhost:3000";

function compile(path: string, mocks: Record<string, unknown>) {
  const file = resolve(path), load = createRequire(file), exports: Record<string, unknown> = {};
  const code = ts.transpileModule(readFileSync(file,"utf8"), {
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}
  }).outputText;
  new Function("require","exports",code)((name:string)=>name in mocks ? mocks[name] : load(name),exports);
  return exports;
}
function render(data:TenantOverview,id:string) {
  const card = compile("src/components/v3/m/invite-card.tsx", {
    "next/navigation":{usePathname:()=>`/m/tenants/${id}`,useRouter:()=>({refresh(){}})},
    "../../../server/auth-actions":{actionIssuePortalInvite:()=>assert.fail("render cannot issue")},
    "../../../server/portal-resend-actions":{actionResendPortalInvite:()=>assert.fail("render cannot resend")},
    "../../../server/mgt172-actions":{actionMgt172RetryMail:()=>assert.fail("render cannot retry")},
  });
  const {TenantOverviewView} = compile("src/components/v3/m/tenants/tenant-overview.tsx",
    {"../invite-card":card}) as typeof import("../components/v3/m/tenants/tenant-overview");
  return renderToStaticMarkup(createElement(TenantOverviewView,{data,id}));
}

test("MGT-174 returning tenant end-to-end read and captured resend", async t => {
  const clone = await cloneTestDatabase();
  let cleanup: Awaited<ReturnType<typeof setup>> | undefined;
  const priorEsign = process.env.ESIGN_ENABLED;
  try {
    // setup performs resetAndSeed, real synthetic auth-session admission, and blocks external fetch.
    cleanup = await setup();
    process.env.ESIGN_ENABLED = "true";
    const session:Session = {...staff, consent:buildStoredConsent("reconsent")};
    for (const key of ["room_invite_v1","tenant_directory_edit","tenant_overview","INVITE_RESEND_RESULTS"]) {
      await query("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",
        [key,{enabled:true,allowed_org_ids:[ORG_ID]}]);
      await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1",[ORG_ID,key]);
    }
    await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"esign":true}'::jsonb WHERE id=$1`,[ORG_ID]);
    const property = randomUUID(), unit = randomUUID(), roomA = randomUUID(), roomB = randomUUID();
    const contact = randomUUID(), ended = randomUUID();
    await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Returning tenant fixture','TW','TWD','Asia/Taipei')",[property,ORG_ID]);
    await query("INSERT INTO units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'U','by_room')",[unit,ORG_ID,property]);
    for (const [id,label] of [[roomA,"A"],[roomB,"B"]]) {
      await query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,$4,'suite')",[id,ORG_ID,unit,label]);
    }
    await query("INSERT INTO contacts(id,org_id,is_tenant,display_name,email,phone_e164,locale) VALUES($1,$2,true,'Returning tenant',$3,'+886912000001','zh-TW')",
      [contact,ORG_ID,`${contact}@example.invalid`]);
    await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
      VALUES($1,$2,$3,$4,$5,'ended','imported','2026-01-01','2026-12-01','TWD',900000)`,[ended,ORG_ID,property,unit,roomA]);
    await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')",[ORG_ID,ended,contact]);
    const issue = await issuePortalInvite(session,{kind:"tenant",contactId:contact,pageId:roomB,targetId:roomB},origin);
    assert.equal(issue.activated,false);
    const source = (await query<{id:string}>(`SELECT id::text FROM invitations WHERE org_id=$1 AND contact_id=$2
      AND target_room_id=$3 AND lease_id IS NULL AND status='pending'`,[ORG_ID,contact,roomB])).rows[0]?.id;
    assert.ok(source,"MGT-172 must issue the pending pre-lease invitation");
    // Pin the repro association date; the live expiry is generated by the real writer.
    await query("UPDATE invitations SET created_at=$2 WHERE id=$1",[source,now]);
    const placeA = "Returning tenant fixture U A", placeB = "Returning tenant fixture U B";
    const list = async (actor = session) => {
      const result = await readMgt175List(actor,"tenants",now);
      assert.equal(result.state,"ready","returning tenant: tenant list must be available");
      if (result.state !== "ready") assert.fail();
      const row = result.rows.find(r=>r.id===contact);
      assert.ok(row);
      return {row,rows:result.rows};
    };
    const page = async () => {
      const result = await tenantOverview(session,contact,{page174:true,now:()=>now});
      assert.equal(result.state,"ready","returning tenant: tenant overview must be available");
      if (result.state !== "ready") assert.fail();
      return result;
    };

    await t.test("new room association wins over history",async()=>{
      const {row,rows} = await list();
      assert.equal(row.turn,"waiting","returning tenant: pending room-B invitation must be 等待他人");
      assert.equal(row.place,placeB,"returning tenant: place must be room B");
      assert.equal(row.joined,false);
      assert.equal(row.leaseStatus,null,"returning tenant: row must not be projected as former");
      assert.ok(rowsForTab(rows,"waiting").some(r=>r.id===contact));
    });
    await t.test("stale and same-day associations do not supersede a former lease",async()=>{
      try {
        for (const at of ["2026-01-01T04:00:00Z","2026-12-01T04:00:00Z"]) {
          await query("UPDATE invitations SET created_at=$2 WHERE id=$1",[source,at]);
          const {row} = await list();
          assert.deepEqual([row.place,row.leaseStatus,row.turn],[placeA,"ended","rest"],
            "returning tenant: stale association must not override a later move-out");
          assert.equal((await page()).invite,undefined);
        }
      } finally {
        await query("UPDATE invitations SET created_at=$2 WHERE id=$1",[source,now]);
      }
    });
    await t.test("latest move-out wins even when history orders by a different start date",async()=>{
      const earlier = randomUUID();
      await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor)
        VALUES($1,$2,$3,$4,$5,'ended','imported','2025-01-01','2026-12-15','2026-12-09','TWD',900000)`,[earlier,ORG_ID,property,unit,roomB]);
      try {
        await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')",[ORG_ID,earlier,contact]);
        const {row} = await list();
        assert.deepEqual([row.place,row.leaseStatus,row.turn],[placeA,"ended","rest"],
          "returning tenant: stale association must not override a later move-out");
        assert.equal((await page()).invite,undefined);
      } finally {
        await query("DELETE FROM lease_parties WHERE org_id=$1 AND lease_id=$2",[ORG_ID,earlier]);
        await query("DELETE FROM leases WHERE org_id=$1 AND id=$2",[ORG_ID,earlier]);
      }
    });
    await t.test("former move-out uses the same directory party scope as list history",async()=>{
      const coLease=randomUUID();
      await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
        VALUES($1,$2,$3,$4,$5,'ended','imported','2025-06-01','2026-12-09','TWD',900000)`,[coLease,ORG_ID,property,unit,roomB]);
      try {
        await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')",[ORG_ID,coLease,contact]);
        assert.equal((await list()).row.leaseStatus,"ended");
        assert.equal((await page()).invite,undefined);
        // The legacy population includes primary leases only.
        await query(`UPDATE organizations SET feature_flags=feature_flags||'{"tenant_directory_edit":false}'::jsonb WHERE id=$1`,[ORG_ID]);
        const {row}=await list();
        assert.deepEqual([row.place,row.leaseStatus,row.turn],[placeB,null,"waiting"],
          "returning tenant: an out-of-scope co-tenant move-out must not suppress a newer association");
        assert.equal((await page()).invite?.targetId,roomB);
      } finally {
        await query(`UPDATE organizations SET feature_flags=feature_flags||'{"tenant_directory_edit":true}'::jsonb WHERE id=$1`,[ORG_ID]);
        await query("DELETE FROM lease_parties WHERE org_id=$1 AND lease_id=$2",[ORG_ID,coLease]);
        await query("DELETE FROM leases WHERE org_id=$1 AND id=$2",[ORG_ID,coLease]);
      }
    });
    await t.test("terminated history permits a newer association",async()=>{
      await query("UPDATE leases SET status='terminated',terminated_on='2026-12-01',end_date='2027-01-01' WHERE id=$1",[ended]);
      try {
        const {row} = await list();
        assert.deepEqual([row.place,row.leaseStatus,row.turn],[placeB,null,"waiting"]);
        assert.equal((await page()).invite?.targetId,roomB);
      } finally {
        await query("UPDATE leases SET status='ended',terminated_on=NULL,end_date='2026-12-01' WHERE id=$1",[ended]);
      }
    });
    await t.test("pending_signature lease wins over newer association and ended history",async()=>{
      const pending = randomUUID();
      await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
        VALUES($1,$2,$3,$4,$5,'pending_signature','sent','2026-12-02','2027-12-01','TWD',900000)`,[pending,ORG_ID,property,unit,roomA]);
      try {
        await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')",[ORG_ID,pending,contact]);
        const {row} = await list();
        assert.deepEqual([row.place,row.leaseStatus,row.turn],[placeA,"pending_signature","waiting"]);
        assert.equal((await page()).invite?.leaseId,pending);
      } finally {
        await query("DELETE FROM lease_parties WHERE org_id=$1 AND lease_id=$2",[ORG_ID,pending]);
        await query("DELETE FROM leases WHERE org_id=$1 AND id=$2",[ORG_ID,pending]);
      }
    });
    await t.test("old lease's real rejected signing delivery does not mark a newer room association failed",async t=>{
      // Separate rooms/contact avoid disturbing the original returning-tenant repro.
      const oldRoom=randomUUID(),newRoom=randomUUID(),person=randomUUID();
      for (const [id,label] of [[oldRoom,"Old signing room"],[newRoom,"New signing room"]]) {
        await query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,$4,'suite')",[id,ORG_ID,unit,label]);
      }
      await query("INSERT INTO contacts(id,org_id,is_tenant,display_name,email,phone_e164,locale) VALUES($1,$2,true,'Signing tenant',$3,'+886912000002','zh-TW')",
        [person,ORG_ID,`${person}@example.invalid`]);
      // The mail renderer requires an HTTPS app link; it stays in the local fake binding.
      const env={ESIGN_V3_MAIL_ENABLED:"true",MAIL_PROVIDER:"cloudflare",CONDOLA_SITE_URL:"https://staging.condola.app"};
      const previous=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
      let oldLease:string;
      let captures=0;
      try {
        Object.assign(process.env,env);
        allowTestMail(t,`${person}@example.invalid`);
        useEmailBinding({send:async()=>{captures++;return {ok:false,rejected:true};}});
        const pdf=await PDFDocument.create();pdf.addPage();
        const made=await createLease(session,{roomId:oldRoom,tenantContactId:person,tenantName:"",tenantPhone:"",tenantEmail:"",lineUserId:"",
          startDate:"2027-03-01",endDate:"2028-02-29",rentMajor:9000,depositMonths:2,depositReason:"",dueDay:5,
          splitMethod:"even",periodStart:"2027-03-01",periodEnd:"2027-03-31",billTotalMajor:null,usageKwh:null,rateMajor:null,
          rateSource:"fixed_rate",overrideReason:"",subUsages:[],idempotencyKey:randomUUID(),
          signing:{pdf:new Uint8Array(await pdf.save()),pair:"company_tenant",foreign:[],coTenantContactIds:[]}});
        oldLease=made.leaseId;
        assert.ok("signing" in made && made.signing?.state==="send_failed");
        assert.equal(captures,1);
      } finally {
        useEmailBinding(null);
        for(const [key,value] of Object.entries(previous)) {
          if(value===undefined) delete process.env[key]; else process.env[key]=value;
        }
      }
      const oldInvite=(await query<{id:string}>(`SELECT id::text FROM invitations WHERE org_id=$1 AND lease_id=$2 AND contact_id=$3 AND status='pending'`,[ORG_ID,oldLease,person])).rows[0]?.id;
      assert.ok(oldInvite);
      assert.equal(await readCreateSigningDelivery(session,oldInvite),"rejected");
      const opts:Options={reports:false,financial:false,legacyInvites:false,manage:true,phone:true,money:false,invites:true,delivery:true,renew:false,leaseEnd:false,directory:true,accountant:false};
      const facts=async()=>(await query<{id:string;failed:boolean}>(tenantFactsSql(opts),[ORG_ID])).rows.find(r=>r.id===person);
      assert.equal((await facts())?.failed,true,"the real rejected signing delivery marks its current lease failed");
      // Model the subsequent end of the lease and revocation of its old link;
      // the durable rejection is produced by createLease, not a synthetic cross-entity receipt.
      await query("UPDATE leases SET status='ended',esign_status='imported',start_date='2026-01-05',end_date='2026-12-01' WHERE id=$1",[oldLease]);
      // An ended lease has no open signing: void the old version first, or the B-001 S3a guard
      // (b001s3a_signing_invite_guard) correctly refuses to revoke its signing invitation.
      // The void goes through the real guards: an active company admin with a live session, as the acting user.
      await withClient(async client => {
        await client.query("BEGIN");
        try {
          const authSession = (await client.query<{id:string}>(`INSERT INTO auth_sessions (user_id, token_hash, expires_at)
            VALUES ($1, md5(random()::text), now() + interval '1 hour') RETURNING id`, [USERS.admin])).rows[0].id;
          await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [USERS.admin]);
          await client.query(`UPDATE esign_versions ev SET status='voided',
              state=jsonb_set(jsonb_set(ev.state,'{status}','"voided"'),'{voided_by}',to_jsonb($3::text)),
              void_reason='fixture: lease ended', voided_by=$3::uuid, voided_at=clock_timestamp()
            FROM esign_cases ec WHERE ec.id=ev.case_id AND ec.org_id=$1 AND ec.lease_id=$2 AND ev.status IN ('sent','partially_signed')`,
            [ORG_ID, oldLease, USERS.admin]);
          await client.query(`DELETE FROM auth_sessions WHERE id=$1`, [authSession]);
          await client.query("COMMIT");
        } catch (error) { await client.query("ROLLBACK"); throw error; }
      });
      await query("UPDATE invitations SET status='revoked' WHERE id=$1",[oldInvite]);
      const issued=await issuePortalInvite(session,{kind:"tenant",contactId:person,pageId:newRoom,targetId:newRoom},origin);
      assert.equal(issued.activated,false);
      await query("UPDATE invitations SET created_at=$3 WHERE org_id=$1 AND contact_id=$2 AND target_room_id=$4 AND status='pending'",[ORG_ID,person,now,newRoom]);
      assert.equal((await query("SELECT state FROM app.mgt172_invite_delivery WHERE org_id=$1 AND lease_id=$2 AND invitation_id=$3",[ORG_ID,oldLease,oldInvite])).rows[0]?.state,"rejected");
      assert.equal((await facts())?.failed,false,"returning tenant: old lease rejection must not mark room B failed");
      const result=await readMgt175List(session,"tenants",now);
      assert.equal(result.state,"ready");
      if(result.state!=="ready") assert.fail();
      const row=result.rows.find(r=>r.id===person);
      assert.deepEqual([row?.place,row?.leaseStatus,row?.turn],["Returning tenant fixture U New signing room",null,"waiting"]);
    });
    await t.test("actual tenant page keeps history and offers create",async()=>{
      const data = await page();
      assert.equal(data.invite?.targetId,roomB);
      assert.equal(data.lease?.state==="ready" && data.lease.leases.some(l=>l.id===ended && l.status==="ended"),true);
      const html = render(data,contact);
      assert.ok(html.includes(`href="/m/leases/new?roomId=${roomB}&amp;tenantId=${contact}">建立租約`),
        "returning tenant: tenant page must prefill room B and tenant");
      assert.ok(html.includes(`href="/m/leases/${ended}">查看租約`));
    });
    await t.test("flag OFF leaves the pre-lease card but no resend",async()=>{
      await query(`UPDATE organizations SET feature_flags=feature_flags||'{"INVITE_RESEND_RESULTS":false}'::jsonb WHERE id=$1`,[ORG_ID]);
      try {
        const data = await page();
        assert.ok(data.invite?.data.state==="pending");
        assert.equal(data.invite.data.resend,null);
        assert.ok(!render(data,contact).includes('data-testid="v3-invite-resend-button"'));
      } finally {
        await query(`UPDATE organizations SET feature_flags=feature_flags||'{"INVITE_RESEND_RESULTS":true}'::jsonb WHERE id=$1`,[ORG_ID]);
      }
    });
    await t.test("existing resend action claims once from the room card",async()=>{
      const data = await page();
      assert.ok(data.invite?.data.state==="pending");
      const resend = data.invite.data.resend;
      assert.equal(resend?.sourceId,source,"returning tenant: pre-lease card must expose room-B resend");
      assert.equal(resend?.used,false);
      // Spec-Change: MGT-160-AC11 — no sender exists, so the reader offers no resend; with one (`sendLive`) the button is back.
      assert.ok(!render(data,contact).includes('data-testid="v3-invite-resend-button"'));
      assert.ok(render({...data,invite:{...data.invite,data:{...data.invite.data,sendLive:true}}},contact).includes('data-testid="v3-invite-resend-button"'));
      let captures = 0;
      const {actionResendPortalInvite} = compile("src/server/portal-resend-actions.ts", {
        "./consent-gate":{requireCurrentConsent:async()=>{}},
        "./session":{getSession:async()=>session},
        "./portal-resend":{resendPortalInvite:(s:Session,input:{sourceId:string;requestId:string})=>
          resendPortalInvite(s,input,{origin,timeoutMs:5000,transport:async()=>{captures++;return "captured";}})},
      }) as typeof import("./portal-resend-actions");
      const form = new FormData(), request = randomUUID();
      form.set("sourceId",source); form.set("requestId",request);
      assert.deepEqual(await actionResendPortalInvite(null,form),simulatedResult("captured"));
      assert.deepEqual(await actionResendPortalInvite(null,form),simulatedResult("captured"));
      form.set("requestId",randomUUID());
      assert.deepEqual(await actionResendPortalInvite(null,form),simulatedResult("conflict"));
      assert.equal(captures,1,"returning tenant: only one captured resend may run");
      assert.deepEqual((await query("SELECT request_id::text,status FROM app.b005_resend_requests WHERE org_id=$1 AND source_id=$2",
        [ORG_ID,source])).rows,[{request_id:request,status:"captured"}]);
      const used = await page();
      assert.ok(used.invite?.data.state==="pending" && used.invite.data.resend?.used);
      assert.ok(!render(used,contact).includes('data-testid="v3-invite-resend-button"'));
    });
    await t.test("accountant projection still has history and no invite columns",async()=>{
      const accountant:Session = {...session,userId:USERS.accountant,role:"accountant",
        sessionId:await withClient(c=>insertTestAuthSession(c,USERS.accountant))};
      const {row} = await list(accountant);
      assert.equal(row.place,placeA);
      assert.equal(row.leaseStatus,"ended");
      assert.equal(row.turn,"rest");
      assert.ok(!("joined" in row) && !("phone" in row));
    });
    await t.test("current lease wins even with a historical association",async()=>{
      const active = randomUUID();
      await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
        VALUES($1,$2,$3,$4,$5,'active','imported','2026-12-02','2027-12-01','TWD',900000)`,[active,ORG_ID,property,unit,roomA]);
      await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')",[ORG_ID,active,contact]);
      const {row} = await list();
      assert.equal(row.place,placeA);
      assert.equal(row.leaseStatus,"active");
      assert.equal(row.turn,"waiting","current lease preserves contact-wide pending invitation behaviour");
      const data = await page();
      assert.equal(data.invite?.leaseId,active);
      assert.equal(data.invite?.data.state,"elsewhere");
      assert.ok(!render(data,contact).includes("建立租約"));
    });
  } finally {
    try { await cleanup?.(); }
    finally {
      if (priorEsign === undefined) delete process.env.ESIGN_ENABLED; else process.env.ESIGN_ENABLED=priorEsign;
      await clone.cleanup();
    }
  }
});
