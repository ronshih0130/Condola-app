import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { StaffRepairForm } from "../components/v3/m/tickets/new-repair-form";
import { RecordAnswerDialog } from "../components/v3/m/tickets/record-answer";
import { TicketVisitCard } from "../components/v3/m/tickets/ticket-visit";
import { TenantRepairProgressV3, type VisitControls } from "../components/v3/tenant/repair";
import { VendorVisitTimeForm } from "../components/v3/vendor/vendor-visit-time";
import { FlowError } from "./errors";
import type { TenantVisit } from "./b088-visit-rules";
import type { RecordedAnswer } from "./b088-visit";
import { tenantRepairView } from "./b090-tenant-lease-repair";
import type { StaffVisit } from "./b095-vendor-visit";
import type { TenantInviteCard } from "./invite-card";
import type { StaffRepairState } from "./staff-visit-actions";
import { parseStaffAnswer, staffAnswerFields, type StaffAnswer } from "./staff-visit-answer";
import type { Session } from "./types";

// Staff write down when the tenant is home: MGT-205-AC1 to AC7. Synthetic names only.
const T1 = "11111111-1111-4111-8111-111111111111", RQ = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", LEASE = "22222222-2222-4222-8222-222222222222",
  C1 = "33333333-3333-4333-8333-333333333333", C2 = "44444444-4444-4444-8444-444444444444", AT = "2026-12-22T06:00:00.000Z";
function compile(path: string, mocks: Record<string, unknown>) {
  const file = resolve(path), load = createRequire(file), exports: Record<string, unknown> = {};
  const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  new Function("require", "exports", code)((name: string) => name in mocks ? mocks[name] : load(name), exports);
  return exports;
}
const staff = { kind: "staff", role: "manager", locale: "zh-TW", orgId: "o", liveOrgId: "o", userId: "u", sessionId: "s", environment: "live" } as unknown as Session;
const one = { contactId: C1, name: "第一位租客" }, two = { contactId: C2, name: "第二位租客" };
const never = (async () => null) as never;

// ---------- the new-repair form ----------

const leases = [{ id: LEASE, label: "第一位租客 · 示範大樓 3F", tenants: [one, two] }, { id: T1, label: "第二位租客 · 示範大樓 4F", tenants: [two] },
  { id: C1, label: " · 示範大樓 5F", tenants: [] }];
const typed = { requestId: RQ, leaseId: LEASE, category: "plumbing", title: "漏水", description: "水槽下方", answer: "home", slots: ["weekend"], tenant: C2 };
const form = (initial: StaffRepairState = null, locale: "zh-TW" | "en" = "zh-TW") =>
  renderToStaticMarkup(<StaffRepairForm leases={leases} requestId={RQ} locale={locale} action={never} initial={initial} />);
const failed = (over: Partial<typeof typed> = {}): StaffRepairState => ({ error: "errors.required", attempt: 1, draft: { ...typed, ...over } });

test("AC1, AC7: the form asks whether the tenant will be home, with nothing chosen, and never offers 授權進入", () => {
  const out = form();
  assert.match(out, /<legend class="f">師傅到訪時，租客會在家嗎？<\/legend>/);
  assert.match(out, /required="" name="answer" value="home"\/> 租客表示會在家/);
  assert.match(out, /required="" name="answer" value="not_asked"\/> 尚未詢問租客/);
  assert.match(out, /租客不在家時，目前無法在此安排進屋。請與租客約一個有人在家的時段。/);
  assert.doesNotMatch(out, /checked=""|name="slots"|name="tenant"|授權進入/);
  const en = form(null, "en");
  for (const line of ["Will the tenant be home for the visit?", "The tenant says they&#x27;ll be home", "I haven&#x27;t asked yet", "Entry while nobody is home can&#x27;t be arranged here yet. Agree on a time when someone is home."])
    assert.ok(en.includes(line), line);
});

test("AC1, AC5: 租客表示會在家 asks for the times; two tenants ask which one called; a failed save keeps everything", () => {
  const out = form(failed());
  assert.match(out, /方便的時段（可以多選）/);
  assert.deepEqual([...out.matchAll(/type="checkbox"( required="")? name="slots"( checked="")? value="(\w+)"/g)].map(m => [m[3], !!m[2], !!m[1]]),
    [["weekday_day", false, false], ["weekday_evening", false, false], ["weekend", true, false]]);
  assert.match(form(failed({ slots: [] })), /type="checkbox" required="" name="slots" value="weekday_day"/, "at least one is asked for");
  assert.match(out, /是哪一位租客報修？/);
  assert.match(out, new RegExp(`required="" name="tenant" checked="" value="${C2}"/> 第二位租客`));
  for (const kept of [`value="${LEASE}" selected=""`, 'value="漏水"', ">水槽下方</textarea>", 'value="plumbing" selected=""', `name="requestId" value="${RQ}"`]) assert.ok(out.includes(kept), kept);
  assert.match(out, /role="alert"/);
  assert.doesNotMatch(form(failed({ leaseId: T1, tenant: "" })), /是哪一位租客報修/, "one tenant is not a question");
  const empty = form(failed({ leaseId: C1, tenant: "", answer: "", slots: [] }));
  assert.match(empty, /type="hidden" name="answer" value="not_asked"/); assert.doesNotMatch(empty, /租客會在家嗎/);
});

test("the form's answer: home needs a slot, 尚未詢問 needs none, anything else is refused", () => {
  assert.deepEqual(staffAnswerFields({ answer: "home", slots: ["weekend", "weekday_day"], tenant: C1 }), { slots: ["weekday_day", "weekend"], contactId: C1 });
  assert.deepEqual(staffAnswerFields({ answer: "not_asked", slots: ["weekend"], tenant: "" }), { slots: null, contactId: null });
  for (const [answer, slots, tenant, want] of [["", [], "", "required"], ["home", [], "", "required"], ["home", ["night"], "", "invalid"],
    ["authorised_entry", [], "", "invalid"], ["home", ["weekend"], "x", "invalid"]] as const)
    assert.equal(staffAnswerFields({ answer, slots: [...slots], tenant }), want, answer);
});

function actions(over: { on?: boolean; create?: () => Promise<string>; record?: string | Error } = {}) {
  const calls: unknown[] = [], to: string[] = [], ids: string[] = [];
  const mod = compile("src/server/staff-visit-actions.ts", {
    "next/navigation": { redirect: (url: string) => { to.push(url); throw Object.assign(new Error("r"), { digest: `NEXT_REDIRECT;${url}` }); } },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown, key: string) => { assert.equal(key, "tickets.update"); return s; } },
    "./consent-gate": { requireCurrentConsent: async () => { ids.push("consent"); } }, "./session": { getSession: async () => staff }, "./errors": { FlowError },
    "./domain": { createTicket: async (...args: unknown[]) => { calls.push(args.slice(1)); return over.create ? over.create() : T1; } },
    "./staff-visit-answer": { staffAnswerFields, staffAnswerFormOn: async () => over.on ?? true,
      recordStaffAnswer: async (_s: unknown, input: unknown) => { calls.push(input); if (over.record instanceof Error) throw over.record; return over.record ?? "recorded"; } },
  }) as unknown as typeof import("./staff-visit-actions");
  const data = (fields: Record<string, string | string[]>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) for (const value of [v].flat()) f.append(k, value);
    return f;
  };
  return { calls, to, ids, create: (f: Record<string, string | string[]>) => mod.actionStaffRepair(null, data(f)), record: (f: Record<string, string | string[]>) => mod.actionRecordStaffAnswer(null, data(f)) };
}
test("AC1, AC5: the repair, whose it is and the answer go into one save", async () => {
  const a = actions();
  await assert.rejects(a.create(typed), /r/);
  assert.deepEqual(a.to, [`/m/tickets/${T1}`]);
  assert.deepEqual(a.calls, [[{ leaseId: LEASE, category: "plumbing", title: "漏水", description: "水槽下方", priority: "normal" }, undefined, undefined,
    { slots: ["weekend"], contactId: C2, requestId: RQ, asked: true }]]);
  const b = actions();
  await assert.rejects(b.create({ ...typed, answer: "not_asked", slots: [], tenant: "" }), /r/);
  assert.deepEqual((b.calls[0] as unknown[])[3], { slots: null, contactId: null, requestId: RQ, asked: true });
  for (const over of [{ answer: "" }, { slots: [] }, { leaseId: "" }]) {
    const c = actions(), state = await c.create({ ...typed, ...over });
    assert.equal(state?.error, "errors.required"); assert.equal(state?.draft.title, "漏水"); assert.deepEqual(c.calls, []);
  }
  assert.equal((await actions().create({ ...typed, answer: "authorised_entry" }))?.error, "errors.generic");
  assert.equal((await actions({ create: async () => { throw new FlowError("errors.required"); } }).create(typed))?.error, "errors.required");
  const off = actions({ on: false });
  await assert.rejects(off.create(typed), /r/); await assert.rejects(off.record({ ticketId: T1 }), /r/);
  assert.deepEqual(off.to, ["/m/tickets?error=errors.notFound", "/m/tickets?error=errors.notFound"]); assert.deepEqual(off.calls, []);
});

test("AC2: 「記下租客的回覆」 saves once; a refusal says so; a conflict shows the page as it is now", async () => {
  const fields = { ticketId: T1, requestId: RQ, tenant: C1, slots: ["weekend", "weekday_day"] };
  const ok = actions();
  await assert.rejects(ok.record(fields), /r/);
  assert.deepEqual(ok.calls, [{ ticketId: T1, requestId: RQ, contactId: C1, reopenId: null, slots: ["weekday_day", "weekend"] }]);
  assert.deepEqual(ok.to, [`/m/tickets/${T1}`]);
  const reopened = actions();
  await assert.rejects(reopened.record({ ...fields, reopenId: LEASE }), /r/);
  assert.equal((reopened.calls[0] as { reopenId: string }).reopenId, LEASE, "the reopen the form was opened for");
  assert.deepEqual(await actions().record({ ...fields, reopenId: "x" }), { error: "errors.generic" });
  const conflict = actions({ record: "rejected_conflict" });
  await assert.rejects(conflict.record(fields), /r/); assert.deepEqual(conflict.to, [`/m/tickets/${T1}`]);
  for (const record of ["busy", "rejected_invalid"]) assert.deepEqual(await actions({ record }).record(fields), { error: "errors.generic" });
  assert.deepEqual(await actions({ record: new FlowError("errors.forbidden") }).record(fields), { error: "errors.forbidden" });
  const none = actions();
  assert.deepEqual(await none.record({ ...fields, slots: [] }), { error: "errors.required" });
  assert.deepEqual(await none.record({ ...fields, slots: ["night"] }), { error: "errors.generic" });
  assert.deepEqual(none.calls, []);
});

// ---------- the repair page ----------

const visit = (over: Partial<StaffVisit> = {}): StaffVisit => ({ choice: "home", slots: ["weekend"], chosenAt: AT, chosenBy: "第一位租客", currentSlots: ["weekend"], state: "none",
  start: null, proposedAt: null, phoneAgreed: false, recordedBy: null, recordedByName: null, recordedAt: null, timezone: "Asia/Taipei", blocker: null, autoSlot: null, ...over });
const answered = (over: Partial<StaffAnswer> = {}): StaffAnswer => ({ leaseId: LEASE, canRecord: true, reopened: false, reopenId: null, tenants: [one],
  recorded: { slots: ["weekday_day", "weekend"], at: AT, by: "示範員工" }, ...over });
const invite = (contactId: string): TenantInviteCard => ({ contactId, name: "x", role: "primary", data: { state: "none" } });
async function block(name: "VisitAnswer" | "VisitAnswerCard", answer: StaffAnswer | null | Error, v: StaffVisit, cards: TenantInviteCard[] | null = [], locale: "zh-TW" | "en" = "zh-TW") {
  let asked = 0; const dialogs: unknown[] = [];
  const mod = compile("src/components/v3/m/tickets/visit-answer.tsx", {
    "@/components/link": { default: (p: object) => <a {...p} />, __esModule: true },
    "../../../../server/invite-card": { leaseInviteCardsV3: async (_s: unknown, lease: string) => { asked++; assert.equal(lease, LEASE); return cards; } },
    "../../../../server/staff-visit-actions": { actionRecordStaffAnswer: "/record" },
    "../../../../server/staff-visit-answer": { loadStaffAnswer: async () => { if (answer instanceof Error) throw answer; return answer; } },
    "./record-answer": { RecordAnswerDialog: (p: { tenants: unknown[]; slots: string[] }) => { dialogs.push([p.tenants, p.slots]); return <i>dialog</i>; } },
  }) as Record<string, (p: object) => Promise<React.ReactElement | null>>;
  const el = await mod[name]({ session: { ...staff, locale }, ticketId: T1, visit: v });
  return { html: el ? renderToStaticMarkup(el) : "", dialogs, asked };
}

test("AC2: without an answer the block says so and offers to write it down; nothing on a reopened or ended repair", async () => {
  const none = visit({ choice: null, slots: null, currentSlots: [], blocker: "no_choice" });
  const out = await block("VisitAnswerCard", answered({ recorded: null, tenants: [one, two] }), none);
  assert.match(out.html, /尚未確認租客何時在家。確認後，廠商才能約時間。/);
  assert.doesNotMatch(out.html, /等師傅提時間/);
  assert.deepEqual(out.dialogs, [[[one, two], []]]);
  assert.match((await block("VisitAnswerCard", answered({ recorded: null }), none, [], "en")).html, /We don&#x27;t know yet when the tenant is home\. The vendor can offer a time once we do\./);
  for (const answer of [null, answered({ canRecord: false, recorded: null }), answered({ reopened: true, recorded: null })]) assert.equal((await block("VisitAnswerCard", answer, none)).html, "");
  assert.match((await block("VisitAnswerCard", new Error("db"), none)).html, /role="alert"/);
});

test("AC3, AC4: what staff wrote down is marked with who and when, and can be corrected until a time is agreed", async () => {
  const out = await block("VisitAnswer", answered(), visit());
  assert.match(out.html, /租客會在家・平日白天、週末（示範員工於 12\/22 記下）/);
  assert.doesNotMatch(out.html, /租客方便的時段/);
  assert.deepEqual(out.dialogs, [[[one], ["weekday_day", "weekend"]]], "the dialog starts with the recorded times");
  assert.match((await block("VisitAnswer", answered(), visit(), [], "en")).html, /The tenant will be home: Weekday daytime, Weekend \(recorded by 示範員工 on 12\/22\)/);
  assert.deepEqual((await block("VisitAnswer", answered({ canRecord: false }), visit())).dialogs, []);
  const gone = await block("VisitAnswer", answered({ recorded: null }), visit({ slots: [], currentSlots: [] }));
  assert.equal(gone.html, "<i>dialog</i>", "PLT-77's card says what happened"); assert.deepEqual(gone.dialogs, [[[one], []]], "after a cancelled join staff can write a new answer down");
  const own = await block("VisitAnswer", answered({ recorded: null, canRecord: false }), visit());
  assert.equal(own.html, "<p>租客方便的時段：週末</p>", "the tenant's own answer stays as it was");
  const broken = await block("VisitAnswer", new Error("db"), visit());
  assert.match(broken.html, /role="alert"/); assert.doesNotMatch(broken.html, /週末/, "never shown as the tenant's own");
});

test("AC6: staff are asked to tell or call a tenant who hasn't joined; an agreed phone call needs no line", async () => {
  const START = "2026-12-26T02:00:00.000Z", inside = visit({ state: "agreed", start: START, autoSlot: "weekend" });
  const tell = "第一位租客尚未加入租多啦，不會收到通知。請告知對方到訪時間。", call = "第一位租客尚未加入租多啦。請打電話確認，再記下約好的時間。";
  assert.ok((await block("VisitAnswer", answered({ canRecord: false }), inside, [invite(C1)])).html.includes(tell));
  assert.ok((await block("VisitAnswer", answered(), visit({ state: "question", start: START }), [invite(C1)])).html.includes(call));
  for (const [v, cards] of [[inside, []], [inside, [invite(C2)]], [inside, null], [visit({ state: "agreed", start: START, phoneAgreed: true, recordedBy: "staff" }), [invite(C1)]],
    [visit(), [invite(C1)]]] as [StaffVisit, TenantInviteCard[] | null][])
    assert.doesNotMatch((await block("VisitAnswer", answered(), v, cards)).html, /尚未加入/);
  assert.equal((await block("VisitAnswer", answered(), visit(), [])).asked, 0, "invitations are read only when a line may be needed");
});

test("the 來訪 block shows the given answer in place of the plain line, and what helps when the tenant chose 授權進入", () => {
  const card = (v: StaffVisit, locale: "zh-TW" | "en" = "zh-TW") => renderToStaticMarkup(<TicketVisitCard visit={v} ticketId={T1} subject="漏水" vendor="示範廠商" nowIso={AT} locale={locale} answer={<p>answer</p>} />);
  assert.match(card(visit()), /<p>answer<\/p>/); assert.doesNotMatch(card(visit()), /租客方便的時段/);
  const entry = visit({ choice: "authorised_entry", slots: [], currentSlots: [], blocker: "authorised_entry" });
  assert.match(card(entry), /租客選擇授權進入，目前無法在此約定時間。請聯絡租客，請對方在報修頁按「取消授權進入」，並選擇在家的時段。/);
  assert.doesNotMatch(card(entry), /<p>answer<\/p>/);
  assert.match(card(entry, "en"), /The tenant allowed entry while away\. A time can&#x27;t be agreed here yet\./);
});

test("after a cancelled join the card keeps its own line and shows what staff write down under it", () => {
  const ended = (v: StaffVisit | null) => renderToStaticMarkup(<TicketVisitCard visit={v} ticketId={T1} subject="漏水" vendor="示範廠商" nowIso={AT} notice="vendor" answer={<p>answer</p>} />);
  assert.match(ended(visit({ slots: [], currentSlots: [] })), /data-testid="join-visit-ended".*尚未約定.*<p>answer<\/p>/);
  // A reopened repair waits for a new answer: VisitAgainCard asks for it, not this card.
  assert.doesNotMatch(ended(visit({ choice: null, slots: [], currentSlots: [], blocker: "no_choice" })), /<p>answer<\/p>/);
  assert.doesNotMatch(ended(null), /<p>answer<\/p>/);
});

test("the dialog asks for the times, and for the tenant only when there are several", () => {
  const dialog = (tenants: (typeof one)[], slots: "weekend"[] = [], initialOpen = true) => renderToStaticMarkup(
    <RecordAnswerDialog ticketId={T1} reopenId={LEASE} tenants={tenants} slots={slots} locale="zh-TW" action={never} initialOpen={initialOpen} />);
  assert.match(dialog([one], [], false), /^<button type="button"[^>]*>記下租客的回覆<\/button>$/);
  const open = dialog([one, two]);
  assert.match(open, /是哪一位租客報修？.*第一位租客.*第二位租客.*方便的時段（可以多選）.*平日白天.*平日晚上.*週末/);
  assert.doesNotMatch(open, /aria-pressed="true"|授權進入/, "nothing chosen in advance");
  assert.ok(open.includes(`name="reopenId" value="${LEASE}"`));
  assert.match(open, /<button type="submit" class="v-token-primary" disabled="">送出<\/button>/);
  const again = dialog([one], ["weekend"]);
  assert.doesNotMatch(again, /是哪一位租客/); assert.match(again, /name="slots" value="weekend"/); assert.match(again, /class="v-token-primary">送出/);
});

test("the reader is decoded strictly", () => {
  const raw = { leaseId: LEASE, canRecord: true, reopened: false, reopenId: null, tenants: [one], recorded: { slots: ["weekend"], at: AT, by: null } };
  assert.deepEqual(parseStaffAnswer(raw), raw);
  for (const bad of [null, { ...raw, extra: 1 }, { ...raw, canRecord: 1 }, { ...raw, reopened: null }, { ...raw, reopenId: "x" }, { ...raw, tenants: [{ contactId: C1 }] }, { ...raw, recorded: { slots: [], at: AT, by: null } },
    { ...raw, recorded: { slots: ["night"], at: AT, by: null } }]) assert.throws(() => parseStaffAnswer(bad), /Malformed/);
});

// ---------- the tenant and the vendor ----------

const controls: VisitControls = { sheet: null, requestId: RQ, respond: "/respond" as never, withdraw: "/withdraw" as never, chooseAgain: "/again" as never, changeAnswer: "/change" as never };
async function tenantPage(recorded: RecordedAnswer | null | Error, over: Partial<TenantVisit> = {}, sheet: VisitControls["sheet"] = null, locale: "zh-TW" | "en" = "zh-TW") {
  const view = await tenantRepairView({ kind: "tenant", locale: "zh-TW", orgId: "o", userId: "u" } as unknown as Session, "lease", T1, {
    repairs: (async () => [{ id: T1, number: "1", title: "漏水", category: "plumbing", status: "assigned" }]) as never,
    detail: (async () => ({ ticket: { id: T1, number: "1", title: "漏水", description: null, category: "plumbing", status: "assigned", completed_on: null }, comments: [], photos: [] })) as never,
    recovery: (async () => null) as never, visitFlag: async () => true, reopenPending: async () => null,
    recorded: async () => { if (recorded instanceof Error) throw recorded; return recorded; },
    visits: async () => [{ ticketId: T1, choice: "home", slots: ["weekend"], chosenAt: AT, currentSlots: ["weekend"], state: "none", appointmentId: null, start: null, end: null,
      timezone: "Asia/Taipei", proposalReason: null, phoneAgreed: false, autoSlot: null, ...over }] });
  if (view.state !== "progress") return view.state;
  return renderToStaticMarkup(<TenantRepairProgressV3 repair={view.repair} locale={locale} calendar="gregorian" company="安居物業" notices={null}
    category={{ label: "", value: "" }} cancel={null} thread={null} controls={{ ...controls, sheet }} />);
}
test("AC3, AC4: the tenant reads that the company wrote the times down, never as their own answer, and can change them", async () => {
  const out = await tenantPage({ slots: ["weekend"], canChange: true, reopenId: null });
  assert.match(out, /安居物業已依你的回覆，記下你方便的時段：週末。/);
  assert.match(out, /修改時段/); assert.doesNotMatch(out, /我會在家/);
  assert.match(await tenantPage({ slots: ["weekend"], canChange: true, reopenId: null }, {}, null, "en"), /安居物業 recorded the times you said suit you: Weekend\./);
  const sheet = await tenantPage({ slots: ["weekend"], canChange: true, reopenId: null }, {}, "change");
  assert.match(sheet, /role="dialog".*修改時段.*action="\/change".*name="slots" checked="" value="weekend".*送出/);
  assert.match(await tenantPage({ slots: ["weekend"], canChange: true, reopenId: C2 }, {}, "change"), new RegExp(`name="reopenId" value="${C2}"`));
  const asked = await tenantPage({ slots: ["weekend"], canChange: false, reopenId: null }, { state: "question", appointmentId: C1, start: "2026-12-26T02:00:00.000Z" });
  assert.doesNotMatch(asked, /修改時段|你勾/); assert.match(asked, /換個時間/);
  const agreed = await tenantPage({ slots: ["weekend"], canChange: false, reopenId: null }, { state: "agreed", appointmentId: C1, start: "2026-12-26T02:00:00.000Z", autoSlot: "weekend" });
  assert.doesNotMatch(agreed, /你勾選/, "the tenant did not choose these times in the app"); assert.match(agreed, /記下你方便的時段：週末/);
  const own = await tenantPage(null);
  assert.match(own, /我會在家，請先與我約定時間/); assert.doesNotMatch(own, /tenant-visit-recorded/);
  assert.equal(await tenantPage(new Error("db")), "error", "a failed read never shows it as the tenant's own");
});

test("AC3: the vendor sees the times with the company's name", () => {
  const time = (recordedBy: string | null, locale: "zh-TW" | "en" = "zh-TW") => renderToStaticMarkup(<VendorVisitTimeForm token="synthetic" nowIso={AT} autoAgree locale={locale} recordedBy={recordedBy}
    visit={{ choice: "home", slots: ["weekday_day", "weekend"], state: "none", start: null, phoneAgreed: false, timezone: "Asia/Taipei", blocker: null }} />);
  assert.match(time("安居物業"), /<p class="v-case-help">租客會在家，方便 平日白天、週末（安居物業記下）<\/p>/);
  assert.match(time("安居物業", "en"), /The tenant will be home: Weekday daytime, Weekend \(recorded by 安居物業\)/);
  assert.match(time(null), /<p class="v-case-help">租客方便的時段：平日白天、週末<\/p>/);
});
