/** MGT-174 AC2/AC3, MGT-175 AC4: returning tenant regression, disposable DB only.
 * All invitation delivery is local capture; no real sends. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { createElement } from "react";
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
import { readMgt175List } from "./mgt175-lists";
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
    await t.test("new room rejected delivery takes priority",async()=>{
      // MGT-172 only writes delivery receipts during signing (lease_id NOT NULL).
      // Seed a synthetic rejected receipt keyed by the real pre-lease invitation,
      // using the historical lease FK; this tests the requested list projection
      // without fabricating a production pre-lease signing/delivery path.
      await query(`INSERT INTO app.mgt172_create_signing(org_id,lease_id,request_id,input_digest,started_at)
        VALUES($1,$2,$3,repeat('0',64),clock_timestamp())`,[ORG_ID,ended,randomUUID()]);
      try {
        await query("INSERT INTO app.mgt172_invite_delivery(org_id,lease_id,invitation_id,state) VALUES($1,$2,$3,'rejected')",
          [ORG_ID,ended,source]);
        const {row,rows} = await list();
        assert.equal(row.turn,"mine","returning tenant: failed room-B send must be 待你處理");
        assert.equal(row.place,placeB);
        assert.ok(rowsForTab(rows,"mine").some(r=>r.id===contact));
      } finally {
        await query("DELETE FROM app.mgt172_create_signing WHERE org_id=$1 AND lease_id=$2",[ORG_ID,ended]);
      }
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
      assert.ok(render(data,contact).includes('data-testid="v3-invite-resend-button"'));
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
