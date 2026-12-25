import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  BUSY_CODES, VENDOR_VISIT_KEYS, parsePhoneInput, parseProposeInput, parseStaffPhoneInput, parseStaffVisit, parseVendorVisit,
} from "./b095-vendor-visit";

// B-095 VEN-VISIT S1 (VEN-27-AC1…AC4 / AC6 data, MGT-146-AC1 / AC2 / AC4): pure parsers and the migration text rules.
const read = (path: string) => readFileSync(path, "utf8");
const lines = (path: string, from: number, to: number) => read(path).split("\n").slice(from - 1, to).join("\n") + "\n";
const MIGRATION = "supabase/migrations/20261123120000_b095_ven_visit.sql";
const sql = read(MIGRATION);
const code = sql.replace(/--[^\n]*/g, "");

const vendorRow = { choice: "home", slots: ["weekday_day", "weekend"], state: "question", start: "2026-11-30T02:00:00+00:00",
  phoneAgreed: false, timezone: "Asia/Taipei", blocker: null };
const staffRow = { choice: "home", slots: ["weekend"], chosenAt: "2026-11-23T01:00:00+00:00", chosenBy: "王小明", currentSlots: ["weekend"],
  state: "agreed", start: "2026-11-30T02:00:00+00:00", proposedAt: "2026-11-23T02:00:00+00:00", phoneAgreed: true, recordedBy: "staff",
  recordedByName: "Staff", recordedAt: "2026-11-23T02:00:00+00:00", timezone: "Asia/Taipei", blocker: null };

test("VEN-27-AC1/AC2: the RV-TIME read parses only its exact keys — never a phone, name or contact (R4)", () => {
  assert.deepEqual(parseVendorVisit(vendorRow), { ...vendorRow, slots: ["weekday_day", "weekend"] });
  assert.deepEqual([...VENDOR_VISIT_KEYS].sort(), Object.keys(vendorRow).sort());
  for (const extra of ["phone", "tenantName", "tenantPhone", "contactId", "appointmentId", "reason"]) {
    assert.throws(() => parseVendorVisit({ ...vendorRow, [extra]: "x" }), /Malformed/, extra);
  }
  for (const bad of [{ state: "unknown" }, { slots: ["weekend", "weekday_day"] }, { slots: ["night"] }, { choice: "maybe" },
    { start: null }, { state: "none", start: "2026-11-30T02:00:00+00:00" }, { phoneAgreed: true }, { blocker: "closed" },
    { timezone: "" }, { start: "soon" }]) {
    assert.throws(() => parseVendorVisit({ ...vendorRow, ...bad }), /Malformed/, JSON.stringify(bad));
  }
  assert.throws(() => parseVendorVisit(null), /Malformed/);
  assert.equal(parseVendorVisit({ ...vendorRow, state: "agreed", phoneAgreed: true }).phoneAgreed, true);
  assert.equal(parseVendorVisit({ ...vendorRow, state: "none", start: null, blocker: "authorised_entry" }).blocker, "authorised_entry");
});

test("MGT-146-AC1: the RV-MGR read parses its exact keys; a phone record is consistent with its recorder", () => {
  assert.equal(parseStaffVisit(staffRow).recordedBy, "staff");
  assert.equal(parseStaffVisit({ ...staffRow, choice: null, slots: null, chosenAt: null, chosenBy: null, state: "none", start: null,
    proposedAt: null, phoneAgreed: false, recordedBy: null, recordedByName: null, recordedAt: null, blocker: "no_choice" }).state, "none");
  for (const bad of [{ phone: "+886900000000" }, { recordedBy: null }, { phoneAgreed: false }, { recordedBy: "tenant" },
    { state: "question" }, { blocker: "other" }]) {
    assert.throws(() => parseStaffVisit({ ...staffRow, ...bad }), /Malformed/, JSON.stringify(bad));
  }
});

test("request shapes: UUID request ids, an instant with an offset, an optional reason of at most 500 characters", () => {
  const id = "3f6f2b8e-5d8a-4c3b-9a71-0d2c8e4b1a90";
  assert.deepEqual(parseProposeInput({ token: "t", requestId: id, start: "2026-11-30T10:00:00+08:00", reason: "  只有週一有空 \r\n" }),
    { requestId: id, start: "2026-11-30T10:00:00+08:00", reason: "只有週一有空" });
  assert.equal(parseProposeInput({ requestId: id, start: "2026-11-30T02:00:00Z", reason: "" })?.reason, null);
  for (const bad of [{ requestId: "x", start: "2026-11-30T02:00:00Z" }, { requestId: id, start: "2026-11-30 10:00" },
    { requestId: id, start: "2026-11-30T02:00:00Z", reason: "x".repeat(501) }, { requestId: id, start: "2026-11-30T02:00:00Z", reason: "a\u0007b" },
    { requestId: id, start: "2026-11-30T02:00:00Z", reason: "a\u2028b" }, { requestId: id, start: "2026-11-30T02:00:00Z", extra: 1 }]) {
    assert.equal(parseProposeInput(bad), null, JSON.stringify(bad));
  }
  // 500 code points, as SQL char_length counts them: 500 supplementary characters (1000 UTF-16 units) pass, 501 do not.
  assert.equal(parseProposeInput({ requestId: id, start: "2026-11-30T02:00:00Z", reason: "\u{20BB7}".repeat(500) })?.reason?.length, 1000);
  assert.equal(parseProposeInput({ requestId: id, start: "2026-11-30T02:00:00Z", reason: "\u{20BB7}".repeat(501) }), null);
  assert.equal(parsePhoneInput({ requestId: id, start: "2026-11-30T02:00:00Z", reason: "x" }), null, "a phone record takes no reason");
  assert.deepEqual(parseStaffPhoneInput({ ticketId: id, requestId: id, start: "2026-11-30T02:00:00Z" }),
    { ticketId: id, requestId: id, start: "2026-11-30T02:00:00Z" });
  assert.equal(parseStaffPhoneInput({ ticketId: "x", requestId: id, start: "2026-11-30T02:00:00Z" }), null);
  assert.deepEqual([...BUSY_CODES].sort(), ["40P01", "55P03", "57014"]);
});

// Spec-Change: PLT-55-AC1 (LINE messages right after the save). After the commit the module hands the saved time to
// line/send-now, which sends only the message the database wrote, behind every LINE switch. No other way out.
test("R10: nothing in the B-095 module reaches an outbound channel but the sending after the save", () => {
  const source = read("src/server/b095-vendor-visit.ts").replace('import { scheduleLineSend } from "./line/send-now";\n', "");
  for (const imported of source.matchAll(/from "([^"]+)"/g)) {
    assert.doesNotMatch(imported[1], /line|sms|mail|push|notif|outbox|deliver|twilio|brevo|resend/i, imported[1]);
  }
  const fresh = code.slice(0, code.indexOf("CREATE OR REPLACE FUNCTION"));
  assert.doesNotMatch(fresh, /b013_repair_event_outbox|b028_(?:notification|delivery|center)|b033_|b037_|b038_|b039_|notifications|deliveries|email_log|messages|line_push/i);
});

test("migration: three replaced functions are their only definitions byte for byte plus one marked addition each", () => {
  const replaced = (start: string) => {
    const at = sql.indexOf(start);
    assert.ok(at > 0, start);
    return sql.slice(at, sql.indexOf("END $$;\n", at) + "END $$;\n".length);
  };
  const cases: { start: string; source: string; from: number; to: number; addition: RegExp }[] = [
    { start: "CREATE OR REPLACE FUNCTION app.b088_time_state(", source: "supabase/migrations/20261121150000_b088_ten_visit.sql", from: 170, to: 197,
      addition: / -- B-095 addition \(E2\)[^\n]*\n IF state='question' AND EXISTS \(SELECT 1 FROM app\.b095_time_agreements g\n  WHERE g\.org_id=p_org AND g\.ticket_id=p_ticket AND g\.appointment_id=p\.id\) THEN state:='agreed'; END IF;\n/ },
    { start: "CREATE OR REPLACE FUNCTION app.b013_record_vendor_appointment(", source: "supabase/migrations/20261105190000_b024_vendor_completion_reason.sql", from: 71, to: 128,
      addition: / -- B-095 addition \(E3\)[^\n]*\n ELSIF p_event_kind='vendor_proposed' AND app\.b095_legacy_proposal_closed\(p_org\) THEN\n  result := '\{"status":"rejected_disabled"\}';\n/ },
    { start: "CREATE OR REPLACE FUNCTION app.b013_record_appointment(", source: "supabase/migrations/20261107120000_b028_repair_context_integrity.sql", from: 281, to: 330,
      addition: / -- B-095 addition \(E3\)[^\n]*\n ELSIF p_event_kind = 'vendor_proposed' AND app\.b095_legacy_proposal_closed\(p_org\) THEN\n  result := '\{"status":"rejected_disabled"\}';\n/ },
  ];
  for (const c of cases) {
    const body = replaced(c.start);
    assert.equal((body.match(new RegExp(c.addition.source, "g")) ?? []).length, 1, `${c.start}: exactly one addition`);
    assert.equal(body.replace(c.addition, "").replace("CREATE OR REPLACE FUNCTION", "CREATE FUNCTION"), lines(c.source, c.from, c.to), c.start);
  }
  assert.equal((code.match(/CREATE OR REPLACE/g) ?? []).length, 3);
  assert.equal((sql.match(/B-095 addition/g) ?? []).length, 3);
  // ACLs restated, and the 20261107151000 lock_timeout settings restated verbatim after each legacy writer (CREATE OR REPLACE
  // resets function settings; Codex design r2 BLOCKING).
  const timeouts = "supabase/migrations/20261107151000_s3_b013_mutator_lock_timeout.sql";
  for (const [source, from, to, alter] of [
    ["supabase/migrations/20261105190000_b024_vendor_completion_reason.sql", 129, 132, lines(timeouts, 25, 26)],
    ["supabase/migrations/20261107120000_b028_repair_context_integrity.sql", 331, 334, lines(timeouts, 23, 24)],
  ] as const) {
    assert.ok(sql.includes(lines(source, from, to) + "-- CREATE OR REPLACE resets settings: restate "), `${source} ACL then the restated setting`);
    assert.ok(sql.includes(alter), alter);
    assert.match(alter, /SET lock_timeout = '3s';/);
  }
  assert.ok(sql.includes("REVOKE ALL ON FUNCTION app.b088_time_state(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;\n"));
  assert.equal((sql.match(/ALTER FUNCTION/g) ?? []).length, 2, "b088_time_state had no later setting to restate");
});

test("migration: new objects are revoked, migration-owned, flag-gated, and write no ticket field or organization reader", () => {
  assert.deepEqual([...sql.matchAll(/^CREATE FUNCTION app\.(\w+)/gm)].map(m => m[1]), ["b095_enabled", "b095_blocker",
    "b095_legacy_proposal_closed", "b095_record", "b095_vendor_write", "b095_vendor_propose", "b095_vendor_record_phone",
    "b095_staff_record_phone", "b095_vendor_visit", "b095_staff_visit"]);
  assert.equal((code.match(/^CREATE FUNCTION app\.\w+\([^$]*?VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp/gm) ?? []).length, 10);
  assert.equal((code.match(/SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS/g) ?? []).length, 4, "three writers and the shared vendor write");
  for (const table of ["b095_requests", "b095_time_agreements"]) {
    assert.match(sql, new RegExp(`ALTER TABLE app\\.${table} ENABLE ROW LEVEL SECURITY;`));
    assert.match(sql, new RegExp(`REVOKE ALL ON app\\.${table} FROM PUBLIC,anon,authenticated,service_role;`));
    assert.match(sql, new RegExp(`CREATE TRIGGER b095_immutable_row BEFORE UPDATE OR DELETE ON app\\.${table}`));
    assert.match(sql, new RegExp(`CREATE TRIGGER b095_immutable_truncate BEFORE TRUNCATE ON app\\.${table}`));
  }
  const compact = sql.replace(/\s+/g, "");
  const gateways = ["b095_vendor_propose(text,boolean,uuid,timestamptz,text)", "b095_vendor_record_phone(text,boolean,uuid,timestamptz)",
    "b095_staff_record_phone(uuid,uuid,text,uuid,boolean,uuid,uuid,timestamptz)", "b095_vendor_visit(text,boolean)",
    "b095_staff_visit(uuid,uuid,text,uuid,boolean,uuid)"];
  for (const signature of gateways) {
    assert.ok(compact.includes(`REVOKEALLONFUNCTIONapp.${signature}FROMPUBLIC,anon,authenticated;`), signature);
    assert.ok(compact.includes(`GRANTEXECUTEONFUNCTIONapp.${signature}TOservice_role;`), signature);
    assert.ok(read("supabase/rpc-allowlist.txt").includes(`# service-only: app.${signature}`), signature);
  }
  for (const signature of ["b095_enabled(uuid,boolean)", "b095_blocker(uuid,uuid,text,uuid)", "b095_legacy_proposal_closed(uuid)",
    "b095_record(uuid,uuid,uuid,uuid,uuid,text,timestamptz,text,text,uuid,uuid,uuid,uuid,jsonb)",
    "b095_vendor_write(text,boolean,uuid,text,timestamptz,text)"]) {
    assert.ok(compact.includes(`REVOKEALLONFUNCTIONapp.${signature}FROMPUBLIC,anon,authenticated,service_role;`), signature);
    assert.ok(!compact.includes(`GRANTEXECUTEONFUNCTIONapp.${signature}`), signature);
  }
  // Only the five new gateways plus the two restated legacy grants.
  assert.equal((compact.match(/GRANTEXECUTE/g) ?? []).length, 7);
  assert.doesNotMatch(code, /org_members|scheduled_on\s*=|UPDATE public\.|DELETE FROM|GRANT[^;]*\bON (?:TABLE )?(?:app|public)\.|platform_settings\(key/i);
  assert.match(code, /app\.b105_enabled\(p_org,p_env_v2\),false\) AND coalesce\(app\.b088_enabled\(p_org,p_env_v2\),false\)/);
  assert.match(code, /PERFORM public\.b017_authorize\(p_org,actor,p_session,'tickets\.update',false\);/);
  assert.match(code, /actor:=app\.b026_account_staff\(p_org,p_live,p_env,p_session\);/);
  assert.match(code, /app\.b105_read_job\(p_token_hash,p_env_v2\)/);
  assert.doesNotMatch(code, /FOR UPDATE\) x;\n SELECT \* INTO d/, "jobs are SHARE-locked in the B-095 writers");
  assert.equal((code.match(/ORDER BY x\.id FOR SHARE\) x;/g) ?? []).length, 2);
  assert.match(sql, /SET LOCAL lock_timeout='5s'/);
  assert.match(read("scripts/check-function-privileges.sh"), /B-095 gateway ACL\/config mismatch/);
  assert.match(read("scripts/check-function-privileges.sh"), /B-095 replaced legacy writer ACL\/config mismatch/);
});

test("B095 D2 property-local seven days and approved time choices", async () => {
 const { visitDays, visitButtons, insideVisitSlot, visitInstant } = await import("../lib/b095-visit-time");
 const days=visitDays(new Date("2026-12-04T17:00:00Z"),"Asia/Taipei",["weekday_day","weekday_evening"]);
 assert.equal(days.length,7);
 assert.equal(days[0].day,"2026-12-05");
 assert.deepEqual(days[0].times,[]);
 assert.deepEqual(days[2].times,["10:00","14:00","16:00","18:30","19:30"]);
 assert.deepEqual(visitButtons("2026-12-05",["weekend"]),["10:00","14:00","16:00"]);
 assert.equal(insideVisitSlot("2026-12-07","18:00",["weekday_day"]),false);
 assert.equal(insideVisitSlot("2026-12-07","18:00",["weekday_evening"]),true);
 assert.equal(insideVisitSlot("2026-12-05","20:59",["weekend"]),true);
 assert.equal(insideVisitSlot("2026-12-05","21:00",["weekend"]),false);
 assert.equal(visitInstant("2026-12-07","10:00","Asia/Taipei"),"2026-12-07T02:00:00.000Z");
 assert.equal(visitInstant("2026-03-08","02:30","America/Los_Angeles"),null,"DST gap");
 assert.equal(visitInstant("2026-11-01","01:30","America/Los_Angeles"),null,"DST fold");
 assert.equal(visitInstant("2026-12-07","10:00","Not/AZone"),null);
 assert.equal(visitInstant("2026-02-30","10:00","Asia/Taipei"),null);
});

test("B095 S2 retry reuses the same exact request id and cannot submit a second uncertain selection", async () => {
 const { createVisitController }=await import("../components/v3/vendor/vendor-visit-controller");
 const requests:unknown[]=[];let sends=0,recorded=0;
 const ctl=createVisitController({
  newId:()=>"3f6f2b8e-5d8a-4c3b-9a71-0d2c8e4b1a90",
  fetch:async (_path,init)=>{requests.push(JSON.parse(String(init.body)));if(++sends===1)throw Error("fixture network failure");return Response.json({status:"recorded"});},
  onRecorded:()=>{recorded++;},onConflict:()=>assert.fail("unexpected conflict"),
 });
 const fields={start:new Date(Date.now()+86400_000).toISOString(),reason:"測試原因"};
 assert.equal(await ctl.submit("synthetic-token",fields),"retry");
 assert.equal(ctl.pending,true);
 assert.equal(await ctl.submit("synthetic-token",{...fields,start:"2026-12-07T06:00:00.000Z"}),"retry");
 assert.equal(requests.length,1);
 assert.equal(await ctl.submit("synthetic-token",fields),"recorded");
 assert.deepEqual(requests[0],requests[1]);
 assert.equal(recorded,1); assert.equal(ctl.pending,false);
});

test("B095 S2 read-only render matrix: admitted chooser and actual visit state control the primary", async () => {
 const { createElement }=await import("react");
 const { renderToStaticMarkup }=await import("react-dom/server");
 const { VendorVisitTimeForm }=await import("../components/v3/vendor/vendor-visit-time");
 const { VendorCaseView }=await import("../components/v3/vendor/vendor-case");
 const visit={choice:"home" as const,slots:["weekday_day" as const],state:"none" as const,start:null,phoneAgreed:false,timezone:"Asia/Taipei",blocker:null};
 const picker=renderToStaticMarkup(createElement(VendorVisitTimeForm,{token:"synthetic",visit,nowIso:"2026-12-04T17:00:00Z",autoAgree:false}));
 assert.match(picker,/12\/5/);assert.match(picker,/送出時間/);assert.match(picker,/disabled/);
 assert.doesNotMatch(picker,/送出就約好/,"B118 is not yet available");
 const base={locale:"zh-TW" as const,token:"synthetic",heading:"測試案件",company:"測試公司",stage:"open" as const,presetDate:null,scheduledOn:null,ownerWaitVersion:null,estimates:false};
 const before=renderToStaticMarkup(createElement(VendorCaseView,base));
 assert.doesNotMatch(before,/b095-case-visit|b095-case-before/);
 const choosing=renderToStaticMarkup(createElement(VendorCaseView,{...base,visit}));
 assert.match(choosing,/b095-case-visit/);
 const waiting=renderToStaticMarkup(createElement(VendorCaseView,{...base,visit:{...visit,state:"question",start:"2026-12-07T02:00:00Z"}}));
 assert.match(waiting,/等租客確認/);assert.doesNotMatch(waiting,/b095-case-visit|b095-case-before|vendor-case-report/);
 assert.match(waiting,/記下電話約好的時間/);
 const agreed=renderToStaticMarkup(createElement(VendorCaseView,{...base,visit:{...visit,state:"agreed",start:"2026-12-07T02:00:00Z"}}));
 assert.match(agreed,/時間已確認/);assert.match(agreed,/b095-case-before/);
});

test("B118 extended visit reads validate exact proposal facts without widening unrelated fields",()=>{
 const extended={proposalReason:"測試原因",priorStart:null,autoSlot:null};
 assert.equal(parseVendorVisit({...vendorRow,...extended}).proposalReason,"測試原因");
 assert.throws(()=>parseVendorVisit({...vendorRow,proposalReason:"測試原因"}),/Malformed/);
 assert.equal(parseVendorVisit({...vendorRow,...extended,state:"waiting",start:null,proposalReason:null,priorStart:vendorRow.start}).priorStart,vendorRow.start);
 assert.throws(()=>parseVendorVisit({...vendorRow,...extended,state:"agreed",proposalReason:null,autoSlot:"weekend",phoneAgreed:true}),/Malformed/);
 assert.throws(()=>parseStaffVisit({...staffRow,...extended,proposalReason:null,autoSlot:"weekend"}),/Malformed/);
});

test("B095 R13 phone controller requires confirmation and reuses exact request on retry",async()=>{
 const {createPhoneAgreementController}=await import("../components/v3/vendor/vendor-visit-controller");
 const log:{path:string;body:unknown}[]=[];let sends=0,success=0;
 const ctl=createPhoneAgreementController({newId:()=>"3f6f2b8e-5d8a-4c3b-9a71-0d2c8e4b1a90",
  fetch:async(path,init)=>{log.push({path,body:JSON.parse(String(init.body))});if(++sends===1)throw Error("fixture");return Response.json({status:"recorded"});},
  onRecorded:()=>{success++;},onConflict:()=>assert.fail("unexpected conflict")});
 const scope={type:"staff" as const,ticketId:"synthetic-ticket"},start="2026-12-07T02:00:00Z";
 assert.equal(await ctl.submit(scope,start,false),"invalid");assert.equal(log.length,0);
 assert.equal(await ctl.submit(scope,start,true),"retry");
 assert.equal(await ctl.submit(scope,"2026-12-07T06:00:00Z",true),"retry");assert.equal(log.length,1);
 assert.equal(await ctl.submit(scope,start,true),"recorded");assert.equal(success,1);
 assert.deepEqual(log[0],log[1]);
 assert.equal(log[0].path,"/api/repair-visit-phone");
 assert.deepEqual(log[0].body,{ticketId:scope.ticketId,start,confirmed:true,requestId:"3f6f2b8e-5d8a-4c3b-9a71-0d2c8e4b1a90"});
});

test("R13 RV-MGR renders current visit status and phone entry only when admitted",async()=>{
 const {createElement}=await import("react");const {renderToStaticMarkup}=await import("react-dom/server");
 const {TicketVisitCard}=await import("../components/v3/m/tickets/ticket-visit");
 const base={ticketId:"synthetic",subject:"測試案件",vendor:"測試師傅",nowIso:"2026-12-03T03:00:00Z"};
 const waiting={...parseStaffVisit(staffRow),state:"question" as const,phoneAgreed:false,recordedBy:null,recordedByName:null,recordedAt:null,proposalReason:"測試原因"};
 const question=renderToStaticMarkup(createElement(TicketVisitCard,{...base,visit:waiting}));
 assert.match(question,/等租客確認/);assert.match(question,/師傅說明：測試原因/);assert.match(question,/記下電話約好的時間/);
 const changed=renderToStaticMarkup(createElement(TicketVisitCard,{...base,visit:{...waiting,state:"waiting",start:null,priorStart:staffRow.start}}));
 assert.match(changed,/<s>[^<]+<\/s>/);
 const agreed=renderToStaticMarkup(createElement(TicketVisitCard,{...base,visit:parseStaffVisit(staffRow)}));
 assert.match(agreed,/電話約定/);assert.match(agreed,/記下 Staff/);assert.doesNotMatch(agreed,/b095-phone-trigger/);
 const off=renderToStaticMarkup(createElement(TicketVisitCard,{...base,visit:{...waiting,blocker:"no_version"}}));
 assert.doesNotMatch(off,/b095-phone-trigger/);
});

test("MGT-146-AC7 AC11: the company's card says 等師傅提時間 only when nothing stops the assigned vendor from offering one",async()=>{
 const {createElement}=await import("react");const {renderToStaticMarkup}=await import("react-dom/server");
 const {TicketVisitCard}=await import("../components/v3/m/tickets/ticket-visit");
 const none={...parseStaffVisit(staffRow),state:"none" as const,start:null,phoneAgreed:false,recordedBy:null,recordedByName:null,recordedAt:null};
 const card=(patch:object,vendor:string|null="測試師傅")=>renderToStaticMarkup(createElement(TicketVisitCard,
  {ticketId:"synthetic",subject:"測試案件",vendor,nowIso:"2026-12-03T03:00:00Z",visit:{...none,...patch}}));
 const lead=(html:string)=>html.match(/<p class="b095-visit-lead">([^<]*)<\/p>/)?.[1]??null;
 assert.equal(lead(card({})),"等師傅提時間");
 assert.equal(lead(card({state:"waiting"})),"等師傅提時間");
 assert.equal(lead(card({},null)),"待派工");
 assert.equal(lead(card({blocker:"no_version"})),"等師傅送出估價，之後才能約到場時間。");
 assert.equal(lead(card({blocker:"no_version"},null)),"待派工");
 // Spec-Change: MGT-205-AC7 (CoS 2026-12-22): the lead says why no time can be agreed and what helps, instead of only 授權進入.
 assert.equal(lead(card({choice:"authorised_entry",blocker:"authorised_entry"})),"租客選擇授權進入，目前無法在此約定時間。請聯絡租客，請對方在報修頁按「取消授權進入」，並選擇在家的時段。");
 // Spec-Change: MGT-146-AC11 (Design 2026-12-22): an estimate that is not approved now has its own sentence.
 assert.equal(lead(card({blocker:"work_not_allowed"})),"估價核准後才能約到場時間。");
 assert.equal(lead(card({blocker:"work_not_allowed"},null)),"待派工");
 assert.doesNotMatch(card({blocker:"work_not_allowed"}),/等師傅提時間|b095-phone-trigger|在等屋主核准估價/);
 for(const blocker of ["closed","no_choice"]){
  assert.equal(lead(card({blocker})),null,blocker);
  assert.doesNotMatch(card({blocker}),/等師傅提時間|b095-phone-trigger/,blocker);
 }
});

test("B095 route wire DTOs use normal form fields and affirmative phone confirmation",async()=>{
 const {parseVendorProposeBody,parseVendorPhoneBody,parseStaffPhoneBody}=await import("./b095-vendor-visit");
 const token=Buffer.alloc(32,1).toString("base64url"),requestId="3f6f2b8e-5d8a-4c3b-9a71-0d2c8e4b1a90",start="2026-12-07T02:00:00Z";
 const ticketId="4f6f2b8e-5d8a-4c3b-9a71-0d2c8e4b1a90";
 assert.deepEqual(parseVendorProposeBody({token,requestId,start,reason:"測試\n第二行"}),{token,input:{requestId,start,reason:"測試\n第二行"}});
 assert.deepEqual(parseVendorProposeBody({token,requestId,start}),{token,input:{requestId,start,reason:null}});
 assert.deepEqual(parseVendorPhoneBody({token,requestId,start,confirmed:true}),{token,input:{requestId,start}});
 assert.deepEqual(parseStaffPhoneBody({ticketId,requestId,start,confirmed:true}),{ticketId,requestId,start});
 assert.equal(parseVendorPhoneBody({token,requestId,start,confirmed:false}),null);
 assert.equal(parseStaffPhoneBody({ticketId,requestId,start,confirmed:false}),null);
});

test("B095 expired phone session clears retry and requests session refresh",async()=>{
 const {createPhoneAgreementController}=await import("../components/v3/vendor/vendor-visit-controller");
 let refresh=0;
 const controller=createPhoneAgreementController({fetch:async()=>new Response(null,{status:401}),onRecorded:()=>assert.fail("unexpected record"),
  onConflict:()=>{refresh++;},newId:()=>"3f6f2b8e-5d8a-4c3b-9a71-0d2c8e4b1a90"});
 assert.equal(await controller.submit({type:"staff",ticketId:"synthetic"},"2026-12-07T02:00:00Z",true),"unavailable");
 assert.equal(controller.pending,false);assert.equal(refresh,1);
});
