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
import { agreementStop, visitStop } from "../components/v3/m/tickets/agreement-words";
import { TenantRepairProgressV3, type VisitControls } from "../components/v3/tenant/repair";
import { createPhoneAgreementController } from "../components/v3/vendor/vendor-visit-controller";
import { PhoneAgreementDialog, type PhoneAgreementAsk } from "../components/v3/vendor/vendor-visit-phone";
import { VendorVisitTimeForm } from "../components/v3/vendor/vendor-visit-time";
import { FlowError } from "./errors";
import type { TenantVisit } from "./b088-visit-rules";
import type { RecordedAnswer, VisitAsk } from "./b088-visit";
import { tenantRepairView } from "./b090-tenant-lease-repair";
import { parseStaffPhoneBody, type AgreementRefusal, type StaffVisit } from "./b095-vendor-visit";
import type { TenantInviteCard } from "./invite-card";
import type { StaffRepairState } from "./staff-visit-actions";
import { parseStaffAnswer, staffAnswerFields, type StaffAnswer } from "./staff-visit-answer";
import type { Session } from "./types";

// Staff write down when the tenant is home: MGT-205-AC1 to AC7 and AC10 to AC12. Synthetic names only.
// Spec-Change: MGT-205-AC10 to AC12 (adopted, CoS 2026-12-22) reword the recorded line (it names the tenant), the tenant's line (it says
// how to correct it), the line before any answer (it says who hasn't chosen) and, on a repair page, the question about which tenant.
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
  recorded: { slots: ["weekday_day", "weekend"], at: AT, by: "示範員工", name: "第一位租客" }, joined: [], tenantLeft: false, waits: false, withdrawn: null, agreedByLeft: null, agreedByNobody: null, recordedForOther: false, ...over });
const invite = (contactId: string): TenantInviteCard => ({ contactId, name: "x", role: "primary", data: { state: "none" } });
async function block(name: "VisitAnswer" | "VisitAnswerCard", answer: StaffAnswer | null | Error, v: StaffVisit, cards: TenantInviteCard[] | null = [], locale: "zh-TW" | "en" = "zh-TW",
  phone?: { subject: string; vendor: string | null; nowIso: string }) {
  let asked = 0; const dialogs: unknown[] = [], phones: Parameters<typeof PhoneAgreementDialog>[0][] = [];
  const mod = compile("src/components/v3/m/tickets/visit-answer.tsx", {
    "@/components/link": { default: (p: object) => <a {...p} />, __esModule: true },
    "../../../../server/invite-card": { leaseInviteCardsV3: async (_s: unknown, lease: string) => { asked++; assert.equal(lease, LEASE); return cards; } },
    "../../../../server/staff-visit-actions": { actionRecordStaffAnswer: "/record" },
    "../../../../server/staff-visit-answer": { loadStaffAnswer: async () => { if (answer instanceof Error) throw answer; return answer; } },
    "./record-answer": { RecordAnswerDialog: (p: { tenants: unknown[]; slots: string[] }) => { dialogs.push([p.tenants, p.slots]); return <i>dialog</i>; } },
    "../../vendor/vendor-visit-phone": { PhoneAgreementDialog: (p: Parameters<typeof PhoneAgreementDialog>[0]) => { phones.push(p); return <PhoneAgreementDialog {...p} />; } },
  }) as Record<string, (p: object) => Promise<React.ReactElement | null>>;
  const el = await mod[name]({ session: { ...staff, locale }, ticketId: T1, visit: v, phone });
  return { html: el ? renderToStaticMarkup(el) : "", dialogs, phones, asked };
}

test("AC2, AC11: without an answer the block says who hasn't chosen and offers to write it down; nothing on a reopened or ended repair", async () => {
  const none = visit({ choice: null, slots: null, currentSlots: [], blocker: "no_choice" });
  const asks = (over: Partial<StaffAnswer> = {}) => answered({ recorded: null, waits: true, ...over });
  const out = await block("VisitAnswerCard", asks({ tenants: [one, two] }), none);
  assert.match(out.html, /此租約的租客尚未加入租多啦，無法自行選擇時段。請打電話詢問，再記下對方的回覆。/);
  assert.doesNotMatch(out.html, /等師傅提時間/);
  assert.deepEqual(out.dialogs, [[[one, two], []]]);
  for (const [over, locale, line] of [
    [{}, "zh-TW", "第一位租客尚未加入租多啦，無法自行選擇時段。請打電話詢問，再記下對方的回覆。"],
    [{}, "en", "第一位租客 hasn&#x27;t joined Condola, so they can&#x27;t choose times here. Call them, then record their answer."],
    [{ tenants: [one, two] }, "en", "No tenant on this lease has joined Condola, so they can&#x27;t choose times here. Call them, then record their answer."],
    [{ joined: [C1] }, "zh-TW", "第一位租客尚未選擇方便的時段。你也可以打電話詢問，再記下對方的回覆。"],
    [{ tenants: [one, two], joined: [C2] }, "en", "第二位租客 hasn&#x27;t chosen times yet. You can also call them, then record their answer."],
    [{ tenants: [two], tenantLeft: true }, "zh-TW", "尚未確認租客何時在家。確認後，廠商才能約時間。"],
    [{ tenants: [], canRecord: false }, "zh-TW", "目前沒有可以回覆的租客，請確認本案的租客資料。"],
  ] as [Partial<StaffAnswer>, "zh-TW" | "en", string][]) {
    const card = await block("VisitAnswerCard", asks(over), none, [], locale);
    assert.ok(card.html.includes(line), line); assert.equal(card.dialogs.length, over.canRecord === false ? 0 : 1);
  }
  for (const answer of [null, asks({ waits: false, canRecord: false }), asks({ reopened: true })]) assert.equal((await block("VisitAnswerCard", answer, none)).html, "");
  assert.match((await block("VisitAnswerCard", new Error("db"), none)).html, /role="alert"/);
});

test("AC3, AC4: what staff wrote down is marked with who and when, and can be corrected until a time is agreed", async () => {
  const out = await block("VisitAnswer", answered(), visit());
  assert.match(out.html, /第一位租客會在家・平日白天、週末（示範員工於 12\/22 記下）/);
  assert.doesNotMatch(out.html, /租客方便的時段/);
  assert.deepEqual(out.dialogs, [[[one], ["weekday_day", "weekend"]]], "the dialog starts with the recorded times");
  assert.match((await block("VisitAnswer", answered(), visit(), [], "en")).html, /第一位租客 will be home: Weekday daytime, Weekend \(recorded by 示範員工 on 12\/22\)/);
  assert.deepEqual((await block("VisitAnswer", answered({ canRecord: false }), visit())).dialogs, []);
  const gone = await block("VisitAnswer", answered({ recorded: null }), visit({ slots: [], currentSlots: [] }));
  assert.equal(gone.html, "<i>dialog</i>", "PLT-77's card says what happened"); assert.deepEqual(gone.dialogs, [[[one], []]], "after a cancelled join staff can write a new answer down");
  const own = await block("VisitAnswer", answered({ recorded: null, canRecord: false }), visit());
  assert.equal(own.html, "<p>租客方便的時段：週末</p>", "the tenant's own answer stays as it was");
  const broken = await block("VisitAnswer", new Error("db"), visit());
  assert.match(broken.html, /role="alert"/); assert.doesNotMatch(broken.html, /週末/, "never shown as the tenant's own");
});

test("AC8: staff read what the tenant they spoke with doesn't get, while a time can be agreed", async () => {
  const other = answered({ recordedForOther: true, tenants: [one, two], recorded: { slots: ["weekend"], at: AT, by: "示範員工", name: "第二位租客" } });
  const line = "第二位租客無法開啟此件報修，也不會收到通知。約好時間後，請直接告知對方。";
  assert.ok((await block("VisitAnswer", other, visit())).html.includes(`記下）</p><p data-testid="visit-answer-other">${line}</p>`), "below the recorded answer");
  assert.ok((await block("VisitAnswer", other, visit(), [], "en")).html.includes("第二位租客 can&#x27;t open this maintenance request and gets no notice. Once a time is agreed, please tell them directly."));
  for (const [answer, v] of [[{ ...other, recordedForOther: false }, visit()], [{ ...other, recorded: null }, visit()], [other, visit({ blocker: "closed" })]] as [StaffAnswer, StaffVisit][])
    assert.doesNotMatch((await block("VisitAnswer", answer, v)).html, /visit-answer-other/);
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

test("a visit agreed by somebody who has moved out stays, and the company reads what to do; a permission taken back is shown", async () => {
  const START = "2026-12-26T02:00:00.000Z", ahead = visit({ choice: null, slots: null, currentSlots: [], blocker: "no_choice", state: "agreed", start: START });
  const say = async (livedIn: boolean, locale: "zh-TW" | "en" = "zh-TW") => (await block("VisitAnswer", answered({ recorded: null, canRecord: false, agreedByLeft: { name: "第一位租客", livedIn } }), ahead, [], locale)).html;
  assert.ok((await say(true)).includes("到訪時間仍然有效，但同意此時間的第一位租客已搬離。請與目前的租客確認。"));
  assert.ok((await say(false)).includes("到訪時間仍然有效，但同意此時間的第一位租客已搬離，目前沒有租客居住。請安排人員到場開門。"));
  assert.ok((await say(true, "en")).includes("The visit time still stands, but 第一位租客, who agreed to it, has moved out. Check it with the current tenant."));
  assert.ok((await say(false, "en")).includes("has moved out and nobody lives there now. Arrange for someone to open the door."));
  // Design, 2026-12-23: nobody who lived there had agreed. No name, in either case.
  const nobody = async (livedIn: boolean, locale: "zh-TW" | "en" = "zh-TW") => (await block("VisitAnswer", answered({ recorded: null, canRecord: false, agreedByNobody: { livedIn, canRecord: false, refusal: null } }), ahead, [], locale)).html;
  assert.ok((await nobody(true)).includes("到訪時間仍然有效，但目前的租客尚未同意此時間。請與目前的租客確認。"));
  assert.ok((await nobody(false)).includes("到訪時間仍然有效，但目前沒有租客居住。請安排人員到場開門。"));
  assert.ok((await nobody(true, "en")).replaceAll("&#x27;", "'").includes("The visit time still stands, but the current tenant hasn't agreed to it. Check it with them."));
  assert.ok((await nobody(false, "en")).includes("The visit time still stands, but nobody lives there now. Arrange for someone to open the door."));
  assert.doesNotMatch(await nobody(true) + await nobody(false), /已搬離/);
  // The CoS, 2026-12-23: staff call the tenant who lives there and write it down here, in one form: whom they called, that
  // tenant's times and the time that stands.
  const called = answered({ recorded: null, canRecord: false, agreedByNobody: { livedIn: true, canRecord: true, refusal: null } }), phone = { subject: "漏水", vendor: "示範廠商", nowIso: AT };
  const call = await block("VisitAnswer", called, ahead, [], "zh-TW", phone);
  assert.deepEqual(call.dialogs, [], "never the answer alone"); assert.match(call.html, /b095-phone-trigger[^>]*>記下電話約好的時間/);
  assert.deepEqual([call.phones.length, call.phones[0].ask?.tenants, call.phones[0].slots, call.phones[0].prefill], [1, [one], [], { day: "2026-12-26", time: "10:00" }]);
  const said = await block("VisitAnswer", { ...called, recorded: answered().recorded }, visit({ state: "agreed", start: START }), [], "zh-TW", phone);
  assert.deepEqual([said.dialogs, said.phones[0].slots], [[], []], "not even the times written down before");
  assert.deepEqual((await block("VisitAnswer", { ...called, agreedByNobody: null }, ahead, [], "zh-TW", phone)).dialogs, [], "otherwise the card below asks");
  // AC13: what the page already knows stands in place of the button.
  const stopped = async (refusal: AgreementRefusal, canRecord = true, locale: "zh-TW" | "en" = "zh-TW") => {
    const out = await block("VisitAnswer", { ...called, agreedByNobody: { livedIn: true, canRecord, refusal } }, canRecord ? ahead : visit({ state: "agreed", start: START }), [], locale, phone);
    assert.equal(out.phones.length, 0, refusal); assert.doesNotMatch(out.html, /記下電話約好的時間/);
    return /visit-agreement-refusal">([^<]*)</.exec(out.html)?.[1].replaceAll("&#x27;", "'");
  };
  for (const canRecord of [true, false]) assert.deepEqual([await stopped("no_version", canRecord), await stopped("work_not_allowed", canRecord), await stopped("link", canRecord), await stopped("unshared", canRecord), await stopped("undecided", canRecord), await stopped("declined", canRecord)],
    ["等師傅送出估價，之後才能約到場時間。", "估價核准後才能約到場時間。", "廠商的連結已失效，要重新分享或重新派工。", "尚未把連結傳給廠商。請先確認分享內容。", "示範廠商尚未接單。接單後才能約到場時間。", "廠商未接此案。"]);
  assert.equal(await stopped("undecided", true, "en"), "示範廠商 hasn't accepted the work order yet. A visit can be agreed once they do.");
  assert.equal((await block("VisitAnswer", called, ahead, [], "zh-TW", { ...phone, vendor: null } as never)).phones.length, 0, "nobody could come");
  // That tenant has answered in the app: only the time, as before.
  const own = { ...called, agreedByNobody: { livedIn: true, canRecord: false, refusal: null } };
  const home = visit({ state: "agreed", start: START }), offers = async (a: StaffAnswer, v: StaffVisit, p?: typeof phone | { subject: string; vendor: null; nowIso: string }) => (await block("VisitAnswer", a, v, [], "zh-TW", p)).phones.map(x => x.ask === undefined);
  assert.deepEqual(await offers(own, home, phone), [true]);
  assert.deepEqual([await offers({ ...own, agreedByNobody: null }, home, phone), await offers(own, { ...home, blocker: "work_not_allowed" }, phone), await offers(own, { ...home, state: "informed" }, phone),
    await offers(own, home, { ...phone, vendor: null }), await offers(own, home)], [[], [], [], [], []]);
  const card = renderToStaticMarkup(<TicketVisitCard visit={ahead} ticketId={T1} subject="漏水" vendor="示範廠商" nowIso={AT} answer={<p>answer</p>} />);
  assert.match(card, /<p>answer<\/p>/, "the agreed visit is still on the page although no answer counts any more");
  assert.equal(renderToStaticMarkup(<TicketVisitCard visit={{ ...ahead, state: "none", start: null }} ticketId={T1} subject="漏水" vendor="示範廠商" nowIso={AT} answer={<p>answer</p>} />), "");
  const back = await block("VisitAnswer", answered({ recorded: null, canRecord: false, withdrawn: { at: AT, name: "第一位租客" } }), ahead);
  assert.match(back.html, /data-testid="visit-withdrawn">取消授權進入 第一位租客・12\/22/);
});

test("AC13: the phone form asks for the tenant and their times too, sends all of it at once and says why nothing was saved", async () => {
  const START = "2026-12-26T02:00:00.000Z", phone = { subject: "漏水", vendor: "示範廠商", nowIso: AT };
  const ahead = visit({ choice: null, slots: null, currentSlots: [], blocker: "no_choice", state: "agreed", start: START });
  const opened = async (over: Partial<StaffAnswer>, start = START, locale: "zh-TW" | "en" = "zh-TW") => {
    const { phones } = await block("VisitAnswer", answered({ recorded: null, canRecord: false, agreedByNobody: { livedIn: true, canRecord: true, refusal: null }, ...over }), { ...ahead, start }, [], locale, phone);
    return { ask: phones[0].ask as PhoneAgreementAsk, html: renderToStaticMarkup(<PhoneAgreementDialog {...phones[0]} initialOpen />) };
  };
  const both = await opened({ tenants: [one, two] });
  assert.deepEqual([...both.html.matchAll(/<legend>([^<]*)<\/legend>/g)].map(m => m[1]), ["你與哪一位租客確認？", "選日期", "選時間", "方便的時段（可以多選）"]);
  assert.deepEqual([...both.html.matchAll(/aria-pressed="true"[^>]*>([^<]*)</g)].map(m => m[1]), ["12/26（六）", "10:00"], "the time that stands; no tenant and no times are guessed");
  assert.doesNotMatch(both.html, /v-visit-outside|checked=""/, "nothing is said about the tenant's times yet");
  assert.match((await opened({}, "2026-12-26T03:20:00.000Z")).html, /type="time" value="11:20"/);
  assert.match(both.html, /確認已經跟租客電話約好這個時間。/); assert.match(both.html, /<button type="submit"[^>]*disabled=""[^>]*>記下這個時間<\/button>/);
  const single = await opened({ recorded: { slots: ["weekend"], at: AT, by: "示範員工", name: "第一位租客" } });
  assert.doesNotMatch(single.html, /你與哪一位租客確認/, "one tenant is not a question");
  assert.deepEqual([...single.html.matchAll(/aria-pressed="true"[^>]*>([^<]*)</g)].map(m => m[1]), ["12/26（六）", "10:00"], "nor the times written down before");
  assert.match((await opened({}, "2027-01-06T06:00:00.000Z")).html, /aria-pressed="true"[^>]*>1\/6（三）/, "also a visit later than the seven days");
  assert.match((await opened({ tenants: [one, two] }, START, "en")).html, /<legend>Which tenant did you speak with\?<\/legend>.*<legend>選日期<\/legend>.*<legend>Times that suit them \(choose any\)<\/legend>/);
  // The sentences are the ones the company already reads elsewhere on this page.
  assert.deepEqual(both.ask.refused, { no_version: "等師傅送出估價，之後才能約到場時間。", work_not_allowed: "估價核准後才能約到場時間。", link: "廠商的連結已失效，要重新分享或重新派工。",
    unshared: "尚未把連結傳給廠商。請先確認分享內容。", undecided: "示範廠商尚未接單。接單後才能約到場時間。", declined: "廠商未接此案。" });
  assert.deepEqual([both.ask.changed, both.ask.failed], ["狀態已變更，請重新整理。", "沒有存成功，請再試一次。"]);

  const sent: Record<string, unknown>[] = [], seen: string[] = [], replies: { status: string; reason?: string }[] = [{ status: "rejected_state", reason: "link" }, { status: "rejected_conflict" }, { status: "recorded" }];
  const ctl = createPhoneAgreementController({ newId: () => RQ, onRecorded: () => seen.push("recorded"), onConflict: () => seen.push("changed"), onRefused: reason => seen.push(reason),
    fetch: async (_url, init) => { sent.push(JSON.parse(String(init.body))); const reply = replies.shift()!; return Response.json(reply, { status: reply.status === "recorded" ? 200 : 409 }); } });
  const scope = { type: "staff" as const, ticketId: T1 }, answer = { contactId: C1, slots: ["weekend"] };
  assert.equal(await ctl.submit(scope, START, true, answer), "refused"); assert.equal(ctl.pending, false, "the form can be changed and sent again");
  assert.equal(await ctl.submit(scope, START, true, answer), "conflict");
  assert.equal(await ctl.submit(scope, START, true, answer), "recorded");
  assert.deepEqual(seen, ["link", "changed", "recorded"]);
  assert.deepEqual(parseStaffPhoneBody(sent[0]), { ticketId: T1, requestId: RQ, start: START, answer });
  for (const bad of [null, {}, { contactId: C1 }, { contactId: "x", slots: ["weekend"] }, { contactId: C1, slots: [] }, { contactId: C1, slots: ["night"] }, { ...answer, name: "x" }])
    assert.equal(parseStaffPhoneBody({ ...sent[0], answer: bad }), null, JSON.stringify(bad));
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

test("Design 2026-12-24: where no time can be agreed with the vendor, the card says why instead of 「記下電話約好的時間」", () => {
  const START = "2026-12-26T02:00:00.000Z", ready = { revoked: false, expiresAt: "2027-01-05T01:00:00+00", sharing: { approved: true, photos: [] } }, relay = (why: string | null) => ({ state: "ready", view: "estimate", relay: { why } }) as never;
  const stop = (job: object | null | undefined, why: string | null = null) => agreementStop(job === undefined ? null : { job } as never, relay(why), AT);
  assert.deepEqual([stop(ready), stop(undefined), stop({ ...ready, sharing: undefined }), stop(ready, "waiting")], [null, null, null, null], "nothing the page has read stops it");
  assert.deepEqual([stop(null), stop({ ...ready, revoked: true }), stop({ ...ready, expiresAt: "2020-01-01 00:00:00+00" }), stop({ ...ready, sharing: { approved: false, photos: [] } })],
    ["no_job", "link", "link", "unshared"].map(reason => ({ reason, said: false })));
  // The line above has said it; it also knows what the job alone doesn't, e.g. for staff who may not open photos and so don't get `sharing`.
  assert.deepEqual([stop(ready, "blocked_declined"), stop({ ...ready, sharing: undefined }, "blocked_unshared"), stop({ ...ready, revoked: true }, "blocked_link"), stop(null, "blocked_link")],
    ["declined", "unshared", "link", "link"].map(reason => ({ reason, said: true })));
  const why = { link: "廠商的連結已失效，要重新分享或重新派工。", unshared: "尚未把連結傳給廠商。請先確認分享內容。", declined: "廠商未接此案。", no_job: "待派工" } as const, reasons = Object.keys(why) as (keyof typeof why)[];
  const card = (v: StaffVisit, reason: keyof typeof why | null, notice?: "vendor", said = false) => renderToStaticMarkup(<TicketVisitCard visit={v} ticketId={T1} subject="漏水" vendor="示範廠商" nowIso={AT} stop={reason && { reason, said }} notice={notice} />);
  for (const reason of reasons) for (const said of [false, true]) {
    for (const [v, notice] of [[visit()], [visit({ state: "question", start: START })], [visit({ state: "waiting", priorStart: START } as never)], [visit(), "vendor"]] as const) {
      const out = card(v, reason, notice, said);
      assert.equal(out.split(why[reason]).length, said ? 1 : 2, `${reason} ${v.state} ${notice} ${said}`); assert.doesNotMatch(out, /記下電話約好的時間|等師傅提時間/);
    }
    // A time that stands stays as it is, and so does a reason that comes first.
    assert.doesNotMatch(card(visit({ state: "agreed", start: START }), reason), new RegExp(why[reason]));
    assert.match(card(visit({ blocker: "work_not_allowed" }), reason), /估價核准後才能約到場時間。/);
  }
  for (const v of [visit(), visit({ state: "question", start: START })]) assert.match(card(v, null), /記下電話約好的時間/);
  assert.match(card(visit(), null), /等師傅提時間/); assert.match(card(visit(), null, "vendor"), /記下電話約好的時間/);
});

test("MGT-146-AC2: the visit's own read says that the vendor hasn't accepted yet, and the card says it instead of the form", () => {
  const line = "示範廠商尚未接單。接單後才能約到場時間。", refusal = "undecided" as const;
  const card = (v: StaffVisit, notice?: "vendor", stop: ReturnType<typeof visitStop> = null) => renderToStaticMarkup(<TicketVisitCard visit={v} ticketId={T1} subject="漏水" vendor="示範廠商" nowIso={AT} notice={notice} stop={stop} />);
  for (const notice of [undefined, "vendor"] as const) {
    const out = card(visit({ refusal }), notice);
    assert.equal(out.split(line).length, 2); assert.doesNotMatch(out, /記下電話約好的時間|等師傅提時間/);
    assert.match(card(visit(), notice), /記下電話約好的時間/);
  }
  // What the page has read already comes first: it may stand in the line above.
  assert.deepEqual([visitStop({ reason: "declined", said: true }, { refusal }), visitStop(null, { refusal }), visitStop(null, {}), visitStop(null, null)],
    [{ reason: "declined", said: true }, { reason: "undecided", said: false }, null, null]);
  assert.doesNotMatch(card(visit({ refusal }), undefined, { reason: "declined", said: true }), /尚未接單|記下電話約好的時間/);
});

test("the dialog asks for the times, and for the tenant only when there are several", () => {
  const dialog = (tenants: (typeof one)[], slots: "weekend"[] = [], initialOpen = true) => renderToStaticMarkup(
    <RecordAnswerDialog ticketId={T1} reopenId={LEASE} tenants={tenants} slots={slots} locale="zh-TW" action={never} initialOpen={initialOpen} />);
  assert.match(dialog([one], [], false), /^<button type="button"[^>]*>記下租客的回覆<\/button>$/);
  const open = dialog([one, two]);
  assert.match(open, /你與哪一位租客確認？.*第一位租客.*第二位租客.*方便的時段（可以多選）.*平日白天.*平日晚上.*週末/);
  assert.doesNotMatch(open, /aria-pressed="true"|授權進入/, "nothing chosen in advance");
  assert.ok(open.includes(`name="reopenId" value="${LEASE}"`));
  assert.match(open, /<button type="submit" class="v-token-primary" disabled="">送出<\/button>/);
  const again = dialog([one], ["weekend"]);
  assert.doesNotMatch(again, /哪一位租客/); assert.match(again, /name="slots" value="weekend"/); assert.match(again, /class="v-token-primary">送出/);
});

test("the reader is decoded strictly", () => {
  const raw = { leaseId: LEASE, canRecord: true, reopened: false, reopenId: null, tenants: [one], joined: [C1], tenantLeft: false, waits: false, recordedForOther: true,
    recorded: { slots: ["weekend"], at: AT, by: null, name: "第一位租客" }, withdrawn: { at: AT, name: "第二位租客" }, agreedByLeft: { name: "第二位租客", livedIn: true }, agreedByNobody: null };
  assert.deepEqual(parseStaffAnswer({ ...raw, agreedByNobody: { livedIn: false, canRecord: false, refusal: null } }).agreedByNobody, { livedIn: false, canRecord: false, refusal: null });
  assert.deepEqual(parseStaffAnswer(raw), raw);
  for (const bad of [null, { ...raw, extra: 1 }, { ...raw, canRecord: 1 }, { ...raw, reopened: null }, { ...raw, reopenId: "x" }, { ...raw, tenants: [{ contactId: C1 }] }, { ...raw, recorded: { ...raw.recorded, slots: [] } },
    { ...raw, recorded: { ...raw.recorded, slots: ["night"] } }, { ...raw, recorded: { slots: ["weekend"], at: AT, by: null } }, { ...raw, joined: [C2] }, { ...raw, waits: undefined }, { ...raw, tenantLeft: "no" }, { ...raw, recordedForOther: undefined },
    { ...raw, withdrawn: { at: "x", name: "" } }, { ...raw, agreedByLeft: { name: "", livedIn: 1 } }, { ...raw, agreedByNobody: undefined }, { ...raw, agreedByNobody: {} }, { ...raw, agreedByNobody: { livedIn: true } }, { ...raw, agreedByNobody: { livedIn: true, canRecord: 1, refusal: null } }, { ...raw, agreedByNobody: { livedIn: true, canRecord: true } },
    { ...raw, agreedByNobody: { livedIn: true, canRecord: true, refusal: "closed" } }, { ...raw, agreedByNobody: { livedIn: true, canRecord: true, refusal: null, name: "x" } }]) assert.throws(() => parseStaffAnswer(bad), /Malformed/);
});

// ---------- the tenant and the vendor ----------

const controls: VisitControls = { sheet: null, requestId: RQ, respond: "/respond" as never, withdraw: "/withdraw" as never, chooseAgain: "/again" as never, changeAnswer: "/change" as never };
async function tenantPage(recorded: RecordedAnswer | null | Error, over: Partial<TenantVisit> = {}, sheet: VisitControls["sheet"] = null, locale: "zh-TW" | "en" = "zh-TW",
  ask: VisitAsk = { chooseAgain: null, mayWithdraw: false, livesThere: true, byStaff: true }, pending: boolean | null = null) {
  const view = await tenantRepairView({ kind: "tenant", locale: "zh-TW", orgId: "o", userId: "u" } as unknown as Session, "lease", T1, {
    repairs: (async () => [{ id: T1, number: "1", title: "漏水", category: "plumbing", status: "assigned" }]) as never,
    detail: (async () => ({ ticket: { id: T1, number: "1", title: "漏水", description: null, category: "plumbing", status: "assigned", completed_on: null }, comments: [], photos: [] })) as never,
    recovery: (async () => null) as never, visitFlag: async () => true, reopenPending: async () => pending, visitAsk: async () => ask,
    recorded: async () => { if (recorded instanceof Error) throw recorded; return recorded; },
    visits: async () => [{ ticketId: T1, choice: "home", slots: ["weekend"], chosenAt: AT, currentSlots: ["weekend"], state: "none", appointmentId: null, start: null, end: null,
      timezone: "Asia/Taipei", proposalReason: null, phoneAgreed: false, autoSlot: null, ...over }] });
  if (view.state !== "progress") return view.state;
  return renderToStaticMarkup(<TenantRepairProgressV3 repair={view.repair} locale={locale} calendar="gregorian" company="安居物業" notices={null}
    category={{ label: "", value: "" }} cancel={null} thread={null} controls={{ ...controls, sheet }} />);
}
test("AC3, AC4: the tenant reads that the company wrote the times down, never as their own answer, and can change them", async () => {
  const out = await tenantPage({ slots: ["weekend"], canChange: true, reopenId: null });
  assert.match(out, /安居物業已依你的回覆，記下你方便的時段：週末。如不正確，請修改時段。/);
  assert.match(out, /修改時段/); assert.doesNotMatch(out, /我會在家/);
  assert.match(await tenantPage({ slots: ["weekend"], canChange: true, reopenId: null }, {}, null, "en"), /安居物業 recorded the times you said suit you: Weekend\. If that&#x27;s not right, change the times\./);
  const sheet = await tenantPage({ slots: ["weekend"], canChange: true, reopenId: null }, {}, "change");
  assert.match(sheet, /role="dialog".*修改時段.*action="\/change".*name="slots" checked="" value="weekend".*送出/);
  assert.match(await tenantPage({ slots: ["weekend"], canChange: true, reopenId: C2 }, {}, "change"), new RegExp(`name="reopenId" value="${C2}"`));
  const asked = await tenantPage({ slots: ["weekend"], canChange: false, reopenId: null }, { state: "question", appointmentId: C1, start: "2026-12-26T02:00:00.000Z" });
  assert.doesNotMatch(asked, /修改時段|你勾/); assert.match(asked, /如到訪時間不方便，可以更換。/); assert.match(asked, /換個時間/);
  const agreed = await tenantPage({ slots: ["weekend"], canChange: false, reopenId: null }, { state: "agreed", appointmentId: C1, start: "2026-12-26T02:00:00.000Z", autoSlot: "weekend" });
  assert.doesNotMatch(agreed, /你勾選/, "the tenant did not choose these times in the app"); assert.match(agreed, /記下你方便的時段：週末。如到訪時間不方便，可以更換。/);
  const over = await tenantPage({ slots: ["weekend"], canChange: false, reopenId: null }, { state: "informed", start: "2026-12-20T02:00:00.000Z" });
  assert.match(over, /記下你方便的時段：週末。<\/p>/, "nothing to change, so the sentence offers nothing");
  // After a reopen too (AC8): said on the repair itself, instead of the question.
  const again = await tenantPage({ slots: ["weekend"], canChange: true, reopenId: C2 }, {}, null, "zh-TW", { chooseAgain: null, mayWithdraw: false, livesThere: true, byStaff: false }, true);
  assert.match(again, /已重開本案.*data-testid="tenant-visit-recorded"><p>安居物業已依你的回覆，記下你方便的時段：週末。如不正確，請修改時段。.*data-testid="repair-detail"/); assert.doesNotMatch(again, /tenant-visit-again/);
  const own = await tenantPage(null);
  assert.match(own, /我會在家，請先與我約定時間/); assert.doesNotMatch(own, /tenant-visit-recorded/);
  assert.equal(await tenantPage(new Error("db")), "error", "a failed read never shows it as the tenant's own");
});

test("AC10: on a repair the company entered, the tenant is asked, with nothing ticked and no 授權進入", async () => {
  const none = { choice: null, slots: null, chosenAt: null, currentSlots: [] } as Partial<TenantVisit>;
  const ask = { chooseAgain: "", mayWithdraw: false, livesThere: true, byStaff: true };
  const out = await tenantPage(null, none, null, "zh-TW", ask);
  assert.match(out, /安居物業已為你建立此筆報修。請選擇你會在家的時段，廠商才能約時間。/);
  assert.match(out, /data-testid="tenant-visit-again" action="\/again"/); assert.match(out, /name="reopenId" value=""/);
  assert.equal((out.match(/type="checkbox" name="slots"/g) ?? []).length, 3); assert.doesNotMatch(out, /checked=""|授權進入/);
  assert.match(await tenantPage(null, none, null, "en", ask), /安居物業 entered this repair for you\. Choose times when you&#x27;ll be home so the vendor can offer a visit\./);
  assert.doesNotMatch(await tenantPage(null, none, null, "zh-TW", { ...ask, byStaff: false }), /已為你建立/, "the tenant's own repair");
  assert.doesNotMatch(await tenantPage(null, none, null, "zh-TW", { ...ask, chooseAgain: null }), /tenant-visit-again/);
});

test("somebody who has moved out takes 授權進入 back without choosing times", async () => {
  const none = { choice: null, slots: null, chosenAt: null, currentSlots: [] } as Partial<TenantVisit>;
  const left = await tenantPage(null, none, "withdraw", "zh-TW", { chooseAgain: null, mayWithdraw: true, livesThere: false, byStaff: false });
  assert.match(left, /data-testid="tenant-visit-withdraw-sheet".*action="\/withdraw".*name="withoutTimes" value="1"/); assert.doesNotMatch(left, /name="slots"/);
  const lives = await tenantPage(null, { choice: "authorised_entry", slots: [], currentSlots: [] }, "withdraw", "zh-TW", { chooseAgain: null, mayWithdraw: true, livesThere: true, byStaff: false });
  assert.match(lives, /data-testid="tenant-visit-withdraw-sheet".*name="slots"/); assert.doesNotMatch(lives, /withoutTimes/);
});

test("AC3: the vendor sees the times with the company's name", () => {
  const time = (recordedBy: string | null, locale: "zh-TW" | "en" = "zh-TW") => renderToStaticMarkup(<VendorVisitTimeForm token="synthetic" nowIso={AT} autoAgree locale={locale} recordedBy={recordedBy}
    visit={{ choice: "home", slots: ["weekday_day", "weekend"], state: "none", start: null, phoneAgreed: false, timezone: "Asia/Taipei", blocker: null }} />);
  assert.match(time("安居物業"), /<p class="v-case-help">租客會在家，方便 平日白天、週末（安居物業記下）<\/p>/);
  assert.match(time("安居物業", "en"), /The tenant will be home: Weekday daytime, Weekend \(recorded by 安居物業\)/);
  assert.match(time(null), /<p class="v-case-help">租客方便的時段：平日白天、週末<\/p>/);
});
