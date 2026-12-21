import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync} from "node:fs";
import React from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {AppRouterContext} from "next/dist/shared/lib/app-router-context.shared-runtime";
import {StaffPayeeSettings,OwnerPayeePage} from "../components/v3/payee/settings";
import {entryText} from "../components/v3/m/settings/audit";
import {ownerNavigationV3} from "./nav-v3";
import {tenantNotice,coownedMissing,ownerNotice} from "./mgt176-copy";
import {m176Admitted} from "./mgt176-payee";
import {mapDbError,FlowError} from "./errors";
import type {M176StaffView,M176PortalView,M176Account} from "./mgt176-payee";
import type {Session} from "./types";
import {NotificationListV3} from "../components/v3/notifications/notifications";
import {sessionLanding} from "./b064-notification-landing";
import {TenantPayV3} from "../components/v3/tenant/pay";
import type {TenantPayView} from "./b090-tenant-pay";

const read=(p:string)=>readFileSync(p,"utf8");
const sql=()=>read("supabase/migrations/20261227090000_mgt176_payee_s1.sql");
const router={push(){},replace(){},refresh(){},back(){},forward(){},prefetch:async()=>{}} as never;
const render=(node:React.ReactNode)=>renderToStaticMarkup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>);
const user=(kind:Session["kind"],role:Session["role"]):Session=>({kind,role,locale:"zh-TW"} as Session);
const a:M176Account={id:"a",holder_name:"甲屋主",bank_name:"甲銀行",bank_code:"013",branch_code:"123",account_number:null,account_last5:"54321",owner_contact_id:"o1",is_default_payee:false,details:{},ownerName:"甲屋主"};
const b:M176Account={...a,id:"b",holder_name:"乙屋主",ownerName:"乙屋主",owner_contact_id:"o2",bank_code:"012",account_last5:"20087"};
const staff=(over:Partial<M176StaffView>={}):M176StaffView=>({status:"ok",name:"甲屋主",canEdit:true,accounts:[a],owners:[{id:"o1",name:"甲屋主"}],mode:"owner",accountId:"a",resolvedMode:"owner",version:1,previous:a,inherited:a,company:null,latest:null,country:"TW",coowned:false,missing:false,...over});
const staffHtml=(view:M176StaffView,kind:"owner"|"property"="owner")=>render(<StaffPayeeSettings view={view} kind={kind} target="fixture" locale="zh-TW"/>);
const portal=(over:Partial<M176PortalView>={}):M176PortalView=>({status:"ok",accounts:[a],rows:[{id:"p",name:"甲物件",accountId:"a",version:1}],logs:[],ownerId:"o1",country:"TW",...over});

test("F21 / MGT-176 staff and owner displays use only the projected suffix", () => {
  for (const [suffix, shown] of [["03", "03"], ["123456", "—"]]) {
    const account = {...a, account_last5: suffix, account_number: "1234567003"};
    const staffView = staffHtml(staff({accounts: [account], previous: account}));
    const ownerView = render(<OwnerPayeePage view={portal({accounts: [account]})} locale="zh-TW"/>);
    assert.ok(staffView.includes("帳號末碼 " + shown));
    assert.ok(ownerView.includes("末碼 " + shown));
    assert.doesNotMatch(staffView + ownerView, /末五碼|123456/);
  }
});

test("MGT-176 AC1/AC5/AC8: current lease account drives B-010 proxy attribution, with no per-period storage",()=>{
 const s=sql();
 assert.match(s,/UPDATE public.leases SET payee_bank_account_id=CASE WHEN affected.mode='owner'/);
 assert.match(s,/CASE WHEN b.owner_contact_id IS NULL THEN 'management' ELSE 'owner' END/);
 assert.match(s,/JOIN LATERAL app.m176_payment_collector\(p.org_id,p.id\) lc ON lc.collector='owner'/);
 assert.match(s,/FROM app.m176_payment_collector\(v_payment.org_id,v_payment.id\)/);
 assert.match(s,/WHEN v_via='owner_direct' AND EXISTS[\s\S]*?app.m176_payment_attributions/);
 // CoS 12/09 AC5 ruling explicitly permits the one confirmation-time
 // payment trigger, not invoice/period/allocations storage or rewrites.
 assert.doesNotMatch(s,/CREATE TRIGGER[^\n]*(?:ON public.invoices|ON public.payment_allocations)/);
 assert.deepEqual(s.match(/CREATE TRIGGER[^\n]*ON public.payments/g),["CREATE TRIGGER m176_capture_payment_attribution AFTER INSERT OR UPDATE OF status ON public.payments"]);
 assert.match(s,/pg_try_advisory_xact_lock/);
 assert.match(s,/clock_timestamp\(\)\+interval '2 seconds'/);
 assert.match(s,/ERRCODE='55P03'/);
});
test("MGT-176 AC2/AC4: staff writer shows approved choices, no-account state and disabled save",()=>{
 const html=staffHtml(staff({accounts:[],accountId:null,previous:null}));
 assert.match(html,/租金匯給誰/);assert.match(html,/匯到公司帳戶/);assert.match(html,/直接匯給屋主/);
 assert.match(html,/甲屋主尚未有匯款帳戶，請先新增。/);assert.match(html,/新增帳戶/);
 assert.match(html,/<button[^>]*disabled=""[^>]*>儲存變更<\/button>/);
 assert.doesNotMatch(html,/下一期起|不改已開出的帳單/);
});
test("MGT-176 AC3/AC7: co-owned chooser includes every co-owner and read-only roles cannot write",()=>{
 const view=staff({coowned:true,accounts:[a,b],owners:[{id:"o1",name:"甲屋主"},{id:"o2",name:"乙屋主"}]});
 const html=staffHtml(view,"property");
 assert.match(html,/屋主設定：共有物件需在此設定/);assert.match(html,/乙屋主・甲銀行/);
 assert.doesNotMatch(html,/name="mode"[^>]*>沿用/);
 assert.doesNotMatch(staffHtml({...view,canEdit:false},"property"),/>儲存變更<|>確認修改<|>新增帳戶</);
 assert.equal(m176Admitted(user("staff","admin"),true),true);
 for(const role of ["manager","accountant","maintenance"] as const) assert.equal(m176Admitted(user("staff",role),true),false);
 assert.equal(m176Admitted(user("tenant",null),true),false);
 assert.match(read("src/components/v3/m/properties/overview.tsx"),/payeeMissing.*coownedMissing/);
 assert.equal(coownedMissing,"共有物件的匯款帳戶尚未設定");
});
test("MGT-176 AC9/AC10: owner portal has account picker and log but no confirm surface",()=>{
 const line="屋主甲屋主於 2026-12-08 21:40 修改了匯款帳戶（末碼 54321 → 20087）";
 const html=render(<OwnerPayeePage view={portal({logs:[{line,staff:false}]})} locale="zh-TW"/>);
 for(const text of ["租金匯到哪裡","我的帳戶","修改紀錄","甲物件","末碼 54321","新增帳戶","修改",line]) assert.ok(html.includes(text),text);
 assert.doesNotMatch(html,/等待確認|確認已繳款|匯到公司帳戶|乙屋主|管理方修改了你的匯款帳戶|下一期起/);
 const coownerHtml=render(<OwnerPayeePage view={portal({rows:[]})} locale="zh-TW"/>);
 assert.doesNotMatch(coownerHtml,/甲物件|確認已繳款|>修改<\/button>/);
 const nav=ownerNavigationV3(user("owner",null),[],[],"disabled",false,false,false,false,true);
 assert.ok(nav.more.some(e=>e.href==="/o/payee"&&e.label==="匯款帳戶"));
 assert.ok(!ownerNavigationV3(user("owner",null),[],[],"disabled").more.some(e=>e.href==="/o/payee"));
});
test("MGT-176 AC10: exact confirmation copy, immutable log and in-app-only notice",()=>{
 const line="管理員甲於 2026-12-08 21:40 修改了匯款帳戶（末碼 54321 → 20087）";
 const html=staffHtml(staff({latest:line}));
 assert.match(html,/修改屋主的匯款帳戶/); assert.match(html,/這是屋主自己的帳戶設定。修改會留下紀錄，並通知屋主。/);assert.match(html,/確認修改/);assert.ok(html.includes(line));
 assert.equal(entryText("zh-TW",{key:"k",who:"甲",item:"",when:"",reason:"",plain:null,legacy:null,event:{kind:"m176_payee_change",line}}),line);
 const s=sql();
 assert.match(s,/m176_log_immutable BEFORE UPDATE OR DELETE/);
 assert.match(s,/m176_log_no_truncate BEFORE TRUNCATE/);
 assert.match(s,/p_input->'confirmed' IS DISTINCT FROM 'true'::jsonb/);
 assert.match(s,/INSERT INTO public.audit_log[\s\S]*'m176_payee_change'/);
 assert.equal(ownerNotice,"管理方修改了你的匯款帳戶");

 assert.doesNotMatch(s,/INSERT INTO (?:public\.)?(?:deliveries|notification_jobs|notifications|email_jobs)/i);
});
test("AC10 B-064 owner notice renders unread/read and opens payee settings",async()=>{
 const item={recipient_id:"synthetic",kind:"m176_payee_changed" as const,occurred_at:"2026-12-08T12:00:00Z",read_at:null,place:null,unit_label:null,org_timezone:"Asia/Taipei"};
 const html=(readAt:string|null)=>render(<NotificationListV3 page={{items:[{...item,read_at:readAt}],continuation:null}} locale="zh-TW" party="o" action="/o/notifications/open" now={new Date("2026-12-08T13:00:00Z")} empty={null}/>);
 assert.match(html(null),/noti-unread/);assert.match(html(null),new RegExp(ownerNotice));
 assert.match(html(item.occurred_at),/noti-read/);
 const english=render(<NotificationListV3 page={{items:[{...item,read_at:null}],continuation:null}} locale="en" party="o" action="/o/notifications/open" now={new Date("2026-12-08T13:00:00Z")} empty={null}/>);
 assert.match(english,/Management changed your payment account/);

 assert.deepEqual(await sessionLanding(user("owner",null),{item,destination:{kind:"payee",ref:item.recipient_id,lease:null,unit:null,room:null,property:null,month:null}},{billCursor:async()=>({found:false})}),{location:"/o/payee"});
});
test("MGT-176 AC6: notice is above the assigned account card, absent without the change-month fact",()=>{
 const v={state:"ready",currency:"TWD",pay:{headline:{kind:"due",month:"2027-01",amountMinor:1500000,dueOn:"2027-01-05"},badge:{kind:"due"},owedMinor:1500000,pendingMinor:0,restMinor:1500000,canReport:true,waiting:null},today:"2027-01-01",lastLast5:null,redo:null,account:{kind:"account",holder:"甲屋主",bank:"甲銀行",bankCode:"013",number:"0000054321",swift:null,routing:null,payee:"owner"},history:[],olderMonths:false} as Extract<TenantPayView,{state:"ready"}>;
 const markup=(noticeMonth?:number)=>render(<TenantPayV3 view={{...v,noticeMonth}} locale="zh-TW" place="甲物件" company="測試公司" brand="租多啦"/>);
 const on=markup(1); assert.ok(on.indexOf(tenantNotice(1))>=0 && on.indexOf(tenantNotice(1))<on.indexOf('data-testid="tenant-pay-account"'));
 assert.doesNotMatch(on,/收款/);assert.doesNotMatch(markup(),/m176-tenant-notice/);
 const normal=render(<TenantPayV3 view={{...v,account:{kind:"none"}}} locale="zh-TW" place="甲物件" company="測試公司" brand="租多啦"/>);
 assert.match(normal,/管理方尚未提供匯款帳戶/);

});
test("MGT-176 flag OFF preserves B-010 legacy collector and B-003 gateway paths; all private tables are denied",()=>{
 const s=sql();
 assert.match(s,/mgt176_payee_s1','\{"enabled":false,"allowed_org_ids":\[\],"expires_at":/);
 assert.match(s,/expiry>clock_timestamp\(\)/);
 assert.match(s,/FROM app.b010_lease_collectors lc[\s\S]*NOT app.m176_enabled\(p_org\)/);
 for(const name of ["m176_selections","m176_lease_changes","m176_payment_attributions"]) assert.match(s,new RegExp("ALTER TABLE app."+name+" ENABLE ROW LEVEL SECURITY"));
 for(const name of ["m176_selections","m176_lease_changes","m176_payment_attributions"]) assert.match(s,new RegExp("REVOKE ALL ON app."+name+" FROM PUBLIC,anon,authenticated,service_role"));
 assert.match(read("scripts/check-function-privileges.sh"),/M176 private table privilege leaked/);
 assert.match(s,/GRANT EXECUTE ON FUNCTION app.m176_gateway\(uuid,uuid,text,uuid,text,text,text,uuid,jsonb\) TO service_role/);
});

test("MGT-176 AC5: record at confirmation; recorded attribution outranks flag, current account and legacy table",()=>{
 const s=sql();
 const body=(name:string)=>s.split("FUNCTION app."+name+"(")[1].split("END $$;")[0];
 const capture=body("m176_capture_payment_attribution");
 assert.match(capture,/NEW.status<>'confirmed'/);
 assert.match(capture,/OLD.status='confirmed'/);
 assert.match(capture,/PERFORM app.m176_lock\(NEW.org_id,NEW.lease_id,false\)/);
 assert.match(capture,/INSERT INTO app.m176_payment_attributions/);
 assert.match(capture,/NEW.source='manager_entry'[\s\S]*?ERRCODE='M1763'/);
 const denied=mapDbError(Object.assign(new Error("Proxy owner confirmation required"),{code:"M1763"}));
 assert.ok(denied instanceof FlowError);
 assert.equal(denied.key,"errors.proxyOwnerConfirmRequired");
 assert.match(s,/m176_attribution_immutable BEFORE UPDATE OR DELETE/);
 assert.match(s,/m176_attribution_no_truncate BEFORE TRUNCATE/);
 assert.match(s,/FOREIGN KEY\(org_id,payment_id\) REFERENCES public.payments\(org_id,id\)/);
 const collector=body("m176_payment_collector");
 assert.match(collector,/FROM app.m176_payment_attributions a[\s\S]*?IF FOUND THEN RETURN; END IF;[\s\S]*?IF v_status IN \('submitted','pending'\) THEN/);
 assert.doesNotMatch(collector,/m176_enabled/);
 assert.match(body("b014_payment_collectors"),/WHEN a.payment_id IS NOT NULL THEN CASE WHEN a.collector='owner' THEN 'owner_direct' ELSE 'company' END/);
 assert.doesNotMatch(body("b010_confirmation_audit"),/m176_enabled/);
 assert.match(body("b010_confirmation_audit"),/a.owner_contact_id=owner_contact.id/);
});
