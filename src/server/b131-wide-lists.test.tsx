import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import type { Client } from "pg";
import { chromium } from "playwright";
import { execFileSync } from "node:child_process";
import { wideListCopy } from "../i18n/lanes/brand-v3-wide-lists";
import { WideMoneyTable, filteredMoneyTotal } from "../components/v3/m/money/wide-money";
import { WideRepairsTable, repairColumns } from "../components/v3/m/tickets/wide-repairs";
import { RepairsView, RepairsLoading, RepairsForbidden } from "../components/v3/m/tickets/ops";
import { listDate, elapsedDays } from "../components/v3/m/wide-list-format";
import { brandRepairList, ownerApprovalState, REPAIR_LIST_SQL, type RepairRow, type RepairListResult } from "./b057-repairs";
import { BILLS_SUMMARY_SQL_FOR_TEST, B124_BILLS_SUMMARY_SQL_FOR_TEST, BILLS_LIST_SQL_FOR_TEST, moneyMonthBills, type MoneyMonthBill, type MoneyFilteredTotal } from "./b3-money-month";
import { managerApprovalList, MANAGER_APPROVAL_LIST_SQL, MANAGER_APPROVAL_LIST_MAX, type ManagerApprovalRow } from "./repair-approval";
import type { Session } from "./types";
import type { tx } from "./db";
const read = (path: string) => readFileSync(path, "utf8");
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const session: Session = { kind:"staff", role:"admin", orgId:id(1), liveOrgId:id(1), userId:id(2), sessionId:id(3), name:"Synthetic", email:"", locale:"zh-TW", environment:"live", calendar:"gregorian", leaseId:null };
const row: RepairRow = { id:id(4), number:"4", title:"Synthetic leak", place:"Unit 3", status:"assigned", bucket:"progress", handler:"Synthetic vendor", reportedDate:"2026-11-20", today:"2026-11-25", waitingDays:5, ownerApproval:"pending" };
const data = (canDispatch = true): Extract<RepairListResult,{ state:"ready" }> => ({ state:"ready", filter:"default", open:1, cancelled:0, rows:[row], notice:!canDispatch, canDispatch, canCreate:canDispatch, wideReady:true });
const bill: MoneyMonthBill = { leaseId:id(5), month:"2026-11", place:"Unit 2", tenantName:"Synthetic tenant", currency:"TWD", dueDate:"2026-11-20", propertyToday:"2026-11-25", totalMinor:"1200000", confirmedMinor:"200000", remainingMinor:"1000000", status:"reported" };
const totals: MoneyFilteredTotal[] = [
  { status:"reported", currency:"TWD", count:45, totalMinor:"54000000", confirmedMinor:"9000000", remainingMinor:"45000000" },
  { status:"paid", currency:"TWD", count:1, totalMinor:"10000", confirmedMinor:"20000", remainingMinor:"0" },
];
const moneyProps = { rows:[bill], totals, month:bill.month, tab:"all" as const, reportsReady:true,
  forBill:() => [], action:() => <button>確認已繳款</button>, source:() => "租客回報", status:() => null, billAction:() => null };
const headers = (html:string) => [...html.matchAll(/<th\b[^>]*>(.*?)<\/th>/g)].map(m=>m[1].replace(/<[^>]+>/g,""));

test("MGT-166-AC1: Chrome computed layout matches origin/main D12 and phone, wide only at 60em", async () => {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage();
    for (const width of [390, 1100, 1181, 1182, 1280, 1300, 1440]) for (const panel of [false, true]) for (const kind of ["money", "repair"]) {
      const results = [];
      for (const baseline of [true, false]) {
        let css = ["src/app/globals.css", "public/brand/v2/theme.css", ...["theme.css", "shell.css", "money.css", "ops-list.css"].map(file => `public/brand/v3/${file}`)].map(file => baseline
          ? execFileSync("git", ["show", `origin/main:${file}`], {encoding:"utf8"})
          : read(file)).join("\n").replace(/@import[^;]+;|@config[^;]+;/g, "");
        if (!baseline) css += read("public/brand/v3/data-tokens.css");
        await page.setViewportSize({width,height:800});
        await page.setContent(`<html data-brand="v2" data-brand-v3><head><style>*{box-sizing:border-box}${css}</style></head><body style="margin:0"><div class="v3-shell"><nav>rail</nav><main class="shell-content"><section class="${kind === "money" ? "v3-money" : "v3-ops"}"><div class="${kind === "money" ? "card v3-money-card" : "v3-ops-card"} ${baseline ? "" : "v3-wide-container"}" data-panel-open="${panel}"><div class="v3-wide-only"><table><thead><tr><th>wide</th></tr></thead></table></div><div class="v3-narrow-only"><table class="${kind === "money" ? "v3-money-table" : "v3-ops-table"}"><thead><tr><th>物件</th><th>應繳</th><th>狀態</th><th>來源</th><th>輪到誰</th></tr></thead><tbody><tr><td>fixture</td></tr></tbody></table></div></div></section></main></div></body></html>`);
        // A string, not a function: tsx/esbuild keepNames would inject a `__name` helper the page does not have.
        results.push(await page.evaluate(`(() => {
          const display = (s) => getComputedStyle(document.querySelector(s)).display;
          return {head:display(".v3-narrow-only thead"),row:display(".v3-narrow-only tbody tr"),wide:display(".v3-wide-only"),narrow:display(".v3-narrow-only"),width:document.querySelector(".v3-money-card,.v3-ops-card").clientWidth,font:parseFloat(getComputedStyle(document.querySelector(".v3-money-card,.v3-ops-card")).fontSize)};
        })()`) as {head:string;row:string;wide:string;narrow:string;width:number;font:number});
      }
      const [before, after] = results;
      console.log(JSON.stringify({viewport:width,kind,panel,...after}));
      assert.equal(after.head,before.head,`${width} panel=${panel}: D12 thead`);
      assert.equal(after.row,before.row,`${width} panel=${panel}: D12 row`);
      assert.equal(after.width,before.width,`${width}: shell unchanged`);
      // Container-query em = the container's computed font size (14px from globals.css), so 60em is 840px, not 960px.
      const wideAt = 60 * after.font;
      assert.equal(after.wide,after.width >= wideAt && !panel ? "block" : "none",`${width} ${kind} panel=${panel}: wide`);
      assert.equal(after.narrow,after.width >= wideAt && !panel ? "none" : "block",`${width} ${kind} panel=${panel}: narrow`);
    }
  } finally { await browser.close(); }
});

test("MGT-166-AC2/AC5: nine money columns in order; confirmed only, tenant-only second line, date and warn overdue days", () => {
  const html=render(<WideMoneyTable {...moneyProps} />);
  assert.deepEqual(headers(html),["物件・租客","應繳","已繳","差額","到期日","逾期天數","狀態","來源","輪到誰"]);
  for(const copy of ["NT$12,000","NT$2,000","NT$10,000","11/20","5 天","已回報・待確認"]) assert.ok(html.includes(copy),copy);
  assert.match(html,/<small>Synthetic tenant<\/small>/);
  assert.doesNotMatch(html,/v3-wide-overdue-days|已繳 .*還差/);
  const late=render(<WideMoneyTable {...moneyProps} rows={[{...bill,status:"overdue"}]} />);
  assert.match(late,/v3-wide-overdue-days/);
  const paid=render(<WideMoneyTable {...moneyProps} rows={[{...bill,status:"paid",confirmedMinor:"1400000",remainingMinor:"0"}]} />);
  assert.doesNotMatch(paid,/5 天/);
});

test("MGT-166-AC3: 45-row filtered totals survive a one-row rendered page; all includes paid; clamp per bill, not sum", () => {
  assert.deepEqual(filteredMoneyTotal(totals,"needs_reported"),{count:45,due:BigInt(54000000),paid:BigInt(9000000),remaining:BigInt(45000000)});
  assert.deepEqual(filteredMoneyTotal(totals,"all"),{count:46,due:BigInt(54010000),paid:BigInt(9020000),remaining:BigInt(45000000)});
  assert.deepEqual(filteredMoneyTotal(totals,"overdue"),{count:0,due:BigInt(0),paid:BigInt(0),remaining:BigInt(0)});
  const html=render(<WideMoneyTable {...moneyProps} tab="needs_reported" />);
  assert.match(html,/合計（45 筆）/); assert.match(html,/NT\$540,000/); assert.match(html,/NT\$450,000/);
  assert.equal(filteredMoneyTotal(undefined,"all"),null);
  assert.equal(filteredMoneyTotal([{...totals[0],currency:"USD"}],"all"),null);
  for(const sql of [BILLS_SUMMARY_SQL_FOR_TEST,B124_BILLS_SUMMARY_SQL_FOR_TEST]) {
    assert.match(sql,/sum\(remaining\)::text AS "remainingMinor"/);
    assert.match(sql,/FROM selected_bills GROUP BY filter_status, currency/);
    assert.doesNotMatch(sql,/\$[4567]/);
  }
});

test("MGT-166-AC3 server read returns full snapshot totals and 50-row cursor, never recomputes from page", async () => {
  const transaction: typeof tx = async (_user, fn, scope, opts) => {
    assert.equal(scope && "orgId" in scope ? scope.orgId : null,session.orgId); assert.equal(opts?.readOnly,true);
    return fn({ query:async (sql:string,args:unknown[])=>{
      if(sql===BILLS_SUMMARY_SQL_FOR_TEST) return {rows:[{today:"2026-11-25",timezone:"Asia/Taipei",invalid_currencies:0,all_count:46,counts:{reported:45,paid:1},totals:[],filtered_totals:totals,owing:45,outstanding:[]}]};
      if(sql===BILLS_LIST_SQL_FOR_TEST) { assert.equal(args[6],51); return {rows:Array.from({length:51},(_,i)=>({...bill,leaseId:id(i+10),has_pending_report:true}))}; }
      if(sql.includes("has_role")) return {rows:[{ok:true}]};
      return {rows:[]};
    }} as unknown as Client);
  };
  for(const role of ["admin","manager","accountant"] as const) {
    const result=await moneyMonthBills({...session,role},{month:bill.month,status:"reported"},{transaction,v3:async()=>true,leaseEnd:async()=>false});
    assert.equal(result.state,"ready"); if(result.state!=="ready") continue;
    assert.equal(result.rows.length,50); assert.equal(result.filteredCount,45); assert.ok(result.nextCursor);
    assert.deepEqual(result.filteredTotals,totals);
  }
});

test("MGT-166-AC4/AC5: repair column order by role; P-MNT has neither approval header nor value, one row action", () => {
  assert.deepEqual(repairColumns(true),["物件・報修","回報日","已等天數","師傅","屋主核准","狀態",""]);
  assert.deepEqual(repairColumns(false),["物件・報修","回報日","已等天數","師傅","狀態",""]);
  for(const manager of [true,false]) {
    const html=render(<WideRepairsTable data={data(manager)} params={{}} />);
    assert.equal(headers(html).length,manager?7:6);
    assert.equal(html.includes("待屋主核准"),manager);
    assert.equal(html.includes("屋主核准"),manager);
    assert.match(html,/<strong>Unit 3<\/strong><small>Synthetic leak<\/small>/);
    assert.match(html,/11\/20/); assert.match(html,/5 天/); assert.match(html,/Synthetic vendor/);
    assert.equal((html.match(/class="btn /g)??[]).length,1);
    assert.match(html,/scroll|panel=progress/);
  }
});

test("MGT-166-AC4: only current above-threshold approval; exact four Q53 strings; closed/cancelled days blank", () => {
  assert.equal(ownerApprovalState([]),null);
  assert.equal(ownerApprovalState([{is_current:true,requires_owner_decision:false,decision:"approved"}]),null);
  for(const decision of [null,"approved","rejected","more_information"] as const) {
    const state=ownerApprovalState([{is_current:false,requires_owner_decision:true,decision:"rejected"},{is_current:true,requires_owner_decision:true,decision}]);
    assert.equal(state,decision??"pending");
  }
  for(const bucket of ["done","cancelled"] as const) {
    const html=render(<WideRepairsTable data={{...data(),rows:[{...row,bucket}]}} params={{}} />);
    assert.doesNotMatch(html,/5 天/);
  }
  assert.deepEqual(Object.values(wideListCopy.approval),["待屋主核准","估價已核准","屋主退回了估價","屋主要求補充資料"]);
});

const transaction: typeof tx = async (_user, fn, scope, opts) => {
  assert.equal(scope && "orgId" in scope ? scope.orgId : null,session.orgId); assert.equal(opts?.readOnly,true);
  return fn({query:async(sql:string,args:unknown[])=>{
    if(sql===REPAIR_LIST_SQL) { assert.deepEqual(args,[session.orgId]); return {rows:[row]}; }
    return {rows:[]};
  }} as unknown as Client);
};
test("MGT-166-AC5: P-MNT server projection strips owner state and NEVER reads policy/approvals; accountant forbidden", async () => {
  let calls=0;
  const forbidden=async()=>{calls++;throw new Error("private read");};
  const result=await brandRepairList({...session,role:"maintenance"},{},{transaction,maintNotice:async()=>true,approvalPolicy:forbidden,approvals:forbidden});
  assert.equal(result.state,"ready"); if(result.state!=="ready") return;
  assert.equal(calls,0); assert.equal(result.canDispatch,false); assert.equal(result.notice,true);
  assert.equal(Object.hasOwn(result.rows[0],"ownerApproval"),false);
  assert.equal(result.rows[0].reportedDate,"2026-11-20");
  await assert.rejects(brandRepairList({...session,role:"accountant"},{},{transaction}));
});
test("MGT-166-AC4/AC6: manager approval policy OFF and partial read failures never fabricate state", async () => {
  for(const role of ["admin","manager"] as const) {
    let calls=0;
    const approvals=async()=>{calls++;return [{ticket_id:row.id,is_current:true,requires_owner_decision:true,decision:"approved"}] as (ManagerApprovalRow & {ticket_id:string})[];};
    const off=await brandRepairList({...session,role},{},{transaction,approvalPolicy:async()=>({approvals:false,estimates:false}),approvals});
    assert.equal(calls,0); assert.equal(off.state,"ready");
    const on=await brandRepairList({...session,role},{},{transaction,approvalPolicy:async()=>({approvals:true,estimates:true}),approvals});
    assert.equal(calls,1); assert.equal(on.state,"ready"); if(on.state==="ready") assert.equal(on.rows[0].ownerApproval,"approved");
    const partial=await brandRepairList({...session,role},{},{transaction,approvalPolicy:async()=>({approvals:true,estimates:true}),approvals:async()=>{throw new Error("synthetic read failure");}});
    assert.equal(partial.state,"ready"); if(partial.state==="ready") assert.equal(partial.rows[0].ownerApproval,null);
  }
  assert.match(REPAIR_LIST_SQL,/t\.created_at AT TIME ZONE p\.timezone/);
  assert.match(REPAIR_LIST_SQL,/WHERE t\.org_id = \$1/);
});

test("MGT-166-AC6: empty/error/forbidden/loading contain no fabricated amount/day; partial fields are dashes", () => {
  for(const state of [<RepairsLoading key="loading" locale="zh-TW"/>,<RepairsForbidden key="forbidden" locale="zh-TW"/>,<RepairsView key="error" data={{state:"unavailable"}} locale="zh-TW" params={{}}/>,<RepairsView key="empty" data={{...data(),rows:[],open:0}} locale="zh-TW" params={{}}/>]) {
    const html=render(state); assert.doesNotMatch(html,/NT\$0|0 天|待屋主核准/);
  }
  assert.match(render(<RepairsView key="error" data={{state:"unavailable"}} locale="zh-TW" params={{}}/>),/資料載入失敗/);
  const partial=render(<WideRepairsTable data={{...data(),rows:[{...row,reportedDate:null,waitingDays:null,handler:null,ownerApproval:null}]}} params={{}} />);
  assert.equal((partial.match(/>—<\/td>/g)??[]).length,4);
  const unavailableTotal=render(<WideMoneyTable {...moneyProps} totals={undefined} />);
  assert.doesNotMatch(unavailableTotal,/<tfoot/);
});
test("MGT-166-AC2/AC6: date/year formats and date-only elapsed days at DST and year boundaries", () => {
  assert.equal(listDate("2026-01-05","2026-11-25"),"1/5");
  assert.equal(listDate("2027-04-30","2026-11-25"),"2027/4/30");
  assert.equal(listDate(null,"2026-11-25"),"—");
  assert.equal(elapsedDays("2026-03-07","2026-03-09"),2);
  assert.equal(elapsedDays("2025-12-31","2026-01-01"),1);
  assert.equal(elapsedDays("2026-11-25","2026-11-25"),0);
  assert.equal(elapsedDays("2026-11-26","2026-11-25"),null);
});
test("MGT-166-AC7: no estimate column, sorting, export, chooser or bulk selection", () => {
  for(const html of [render(<WideMoneyTable {...moneyProps}/>),render(<WideRepairsTable data={data()} params={{}}/>)]) {
    assert.doesNotMatch(html,/type="checkbox"|aria-sort|download=|匯出|選欄|排序|批次/);
    assert.ok(!headers(html).includes("估價"));
  }
  assert.equal(wideListCopy.days,"{n} 天"); assert.equal(wideListCopy.total,"合計（{n} 筆）");
});

test("MGT-166-AC2/AC7: multiple unconfirmed reports still give one action and never inflate confirmed amount", () => {
  const report = { id:id(70), leaseId:bill.leaseId, place:bill.place, tenantName:bill.tenantName, amountMinor:"999999999", currency:"TWD", paidOn:"2026-11-25", submittedAt:"2026-11-25T00:00:00Z", source:"tenant_portal" as const, bankTransactionId:null, proofFileId:null, billRows:[{leaseId:bill.leaseId,month:bill.month}], attachment:"allocation" as const };
  const html=render(<WideMoneyTable {...moneyProps} linkConfirm forBill={()=>[report,{...report,id:id(71)}]} />);
  assert.equal((html.match(/<button/g)??[]).length,1);
  assert.match(html,/NT\$2,000/); assert.doesNotMatch(html,/999999/);
  assert.match(html,/class="v3-wide-row-link"/); assert.match(html,/confirm=00000000-0000-4000-8000-000000000070/);
});

test("MGT-166-AC4/AC6, PLT-58-AC5: repair filters use whole-list counts, toggle to all, remain available at zero matches", async () => {
  const result=await brandRepairList(session,{filter:"dispatch"},{transaction,approvalPolicy:async()=>({approvals:false,estimates:false})});
  assert.equal(result.state,"ready"); if(result.state!=="ready") return;
  assert.equal(result.wideRows?.length,0); assert.equal(result.rows.length,1); assert.deepEqual(result.filterCounts,{all:1,dispatch:0,progress:1,cancelled:0});
  const html=render(<RepairsView data={result} locale="zh-TW" params={{filter:"dispatch"}} />);
  assert.match(html,/aria-pressed="true"[^>]*value=""|value=""[^>]*aria-pressed="true"/);
  for(const text of ["全部 1","待派工 0","處理中 1","已取消 0"]) assert.ok(html.includes(text),text);
  assert.match(html,/data-testid="repair-empty"/);
});

test("MGT-166-AC3/AC6: empty filtered list has no totals; highlight and absent turn preserved", () => {
  assert.doesNotMatch(render(<WideMoneyTable {...moneyProps} rows={[]} totals={[]} />), /<tfoot/);
  const html=render(<WideMoneyTable {...moneyProps} highlight={bill.leaseId} rows={[{...bill,leaseEnd:{ended:true,canStop:false} as MoneyMonthBill["leaseEnd"]}]} />);
  assert.match(html,new RegExp(`id="bill-${bill.leaseId}"`));
  assert.match(html,/aria-current="true"/);
  assert.match(html,/v3-wide-action">—<\/td>/);
});


test("MGT-166-AC4/AC5: one approval batch only for wide rendered rows; narrow keeps original list", async () => {
  const second={...row,id:id(80),status:"open" as const};
  const txMany:typeof tx=async(_user,fn)=>fn({query:async(sql:string)=>({rows:sql===REPAIR_LIST_SQL?[row,second]:[]})} as unknown as Client);
  let calls=0;
  const result=await brandRepairList(session,{filter:"progress"},{transaction:txMany,approvalPolicy:async()=>({approvals:true,estimates:true}),
    approvals:async(_session,input)=>{calls++;assert.deepEqual(input.ticketIds,[row.id]);return [{ticket_id:row.id,is_current:true,requires_owner_decision:true,decision:"approved"}];}});
  assert.equal(calls,1); assert.equal(result.state,"ready"); if(result.state!=="ready")return;
  assert.equal(result.rows.length,2); assert.equal(result.wideRows?.length,1);
  const html=render(<RepairsView data={result} locale="zh-TW" params={{filter:"progress",panel:"progress"}}/>);
  const narrow=html.split('<div class="v3-narrow-only">').at(-1)!;
  assert.equal((narrow.match(/data-testid="repair-row"/g)??[]).length,2);
});


test("MGT-166-AC4: batch is bounded, current-only, uses the existing authorized gateway", async () => {
  assert.throws(()=>managerApprovalList(session,{ticketIds:Array.from({length:MANAGER_APPROVAL_LIST_MAX+1},(_,n)=>id(n+100))}));
  assert.deepEqual(await managerApprovalList(session,{ticketIds:[]}),[]);
  assert.match(MANAGER_APPROVAL_LIST_SQL,/unnest\(\$5::uuid\[\]\)/);
  assert.match(MANAGER_APPROVAL_LIST_SQL,/app\.b013_manager_view\(\$1::uuid,\$2::uuid,\$3::text,\$4::uuid,ids.ticket_id\)/);
  assert.match(MANAGER_APPROVAL_LIST_SQL,/WHERE r.is_current/);
  const html=render(<WideRepairsTable data={{...data(false),rows:[{...row,status:"open",bucket:"dispatch"}]}} params={{}}/>);
  assert.match(html,/v3-wide-info/); assert.doesNotMatch(html,/v3-wide-warn/);
});
