import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { StaffRepairV4, staffRepairTurn, type StaffRepairPropsV4 } from "../components/v4/staff-repair";
import type { BookedRepairCost } from "../components/repair-cost-booked";
import { VendorDispatch } from "../components/vendor-dispatch";
import { makeT } from "../i18n";

(globalThis as { React?: typeof React }).React = React;
// Made-up data only.
const id = "00000000-0000-4000-8000-0000000000c1", router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
type P = StaffRepairPropsV4;
const detail = (status = "open", extra: object = {}) => ({ ticket: { id, number: "42", title: "冷氣不冷", description: "開機沒有冷風", status, category: "appliance", place: "示範公寓 4A", property_id: "p1", property_name: "示範公寓", currency: "TWD", property_currency: "TWD",
  vendor_name: null, assigned_vendor_name: null, estimated_cost: null, final_cost: null, cost_bearer: "owner", scheduled_on: null, completed_on: null, expense_id: null, expense_status: null, ...extra },
  comments: [{ id: "1", author: "王小明", at: "2026-12-21 04:00:00+00", body: null, internal: false, status_from: null, status_to: "open" }, { id: "2", author: "陳安禾", at: "2026-12-21 05:00:00+00", body: "換過電容", internal: true, status_from: null, status_to: null }],
  photos: [{ id: "f1", name: "secret-name.jpg", path: "", mime: null, internal: false }], hiddenPhotoCount: 0 }) as unknown as P["detail"];
const relay = (party: string | null, step = "", you = false, why: string | null = null, lead: object | null = null, stopped = false) => ({ state: "ready", view: "estimate", relay: { nodes: [], end: null, why, lead, hidden: [], now: party ? { party, step, you, name: null } : null, ...(stopped ? { stopped } : {}) } }) as unknown as P["relay"];
const maintenance = { state: "ready", view: "maintenance", relay: {} } as unknown as P["relay"];
const job = (extra: object = {}) => ({ jobId: "j1", vendorName: "示範水電", phone: "02-5550-0100", window: "平日晚上", expiresAt: "2027-01-05 01:00:00+00", link: "https://example.com/v/abc", linkOpen: true, reported: false, reportedCost: null, confirmed: false, revoked: false, expenseId: null,
  unreachable: false, notificationOff: false, sharing: { approved: true, photos: [] }, ...extra }) as unknown as NonNullable<NonNullable<P["dispatch"]>["job"]>;
const vendors = [{ id: "v1", name: "示範水電", trade: "water", phone: "", lastOn: null }] as unknown as NonNullable<P["dispatch"]>["vendors"];
const visit = (state: string, extra: object = {}) => ({ choice: "home", slots: [], chosenAt: null, chosenBy: null, currentSlots: ["weekend"], state, start: null, proposedAt: null, phoneAgreed: false, recordedBy: null, recordedByName: null, recordedAt: null, timezone: "Asia/Taipei", blocker: null, ...extra }) as unknown as NonNullable<P["visit"]>;
const at = "2026-12-24T11:00:00Z", unshared = { approved: false, photos: [{ id: "f1", name: "secret-name.jpg" }] };
const props = (extra: Partial<P> = {}): P => ({ detail: detail(), relay: relay("m", "dispatch", true), dispatch: { job: null, vendors }, visit: null, visitFailed: false, visitNotice: null, reopenedNotes: [], answer: null, asks: null, reopen: null, more: null,
  can: { write: true, post: true, photos: true, progress: true }, uploadRecovery: null, savedExpense: null, booked: null, query: {}, progress: null, nowIso: "2026-12-23T03:00:00Z", locale: "zh-TW", calendar: "gregorian", ...extra });
const html = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>).replaceAll("<!-- -->", "").replaceAll("&amp;", "&");
const page = (extra: Partial<P> = {}) => html(<StaffRepairV4 {...props(extra)} />);
const with_ = (value: object) => ({ job: job(value), vendors });
/** Names an action gets, in order. */
const names = (view: string, form: string) => { const part = view.match(new RegExp(`<form(?=[^>]*data-testid="${form}")[^>]*>.*?</form>`))?.[0] ?? ""; return [...part.matchAll(/<(?:input|select|textarea)\b[^>]*?\bname="([^"]+)"/g)].map(m => m[1]); };
const reported = { detail: detail("resolved"), relay: relay("m", "confirm_cost", true, "resolved_need_cost"), dispatch: with_({ reported: true, reportedCost: "180000", linkOpen: false, cost: "check", savedPayer: "undecided", savedCost: null }) };
const declined = { detail: detail("assigned"), relay: relay("m", "dispatch", true, "blocked_declined", { kind: "declined", name: "示範水電" }), dispatch: with_({}), visit: visit("none") };
const DEAD = "廠商的連結已失效，要重新分享或重新派工。";
const stopped = { relay: relay("m", "in_progress", true, null, null, true), detail: detail("assigned"), dispatch: with_({ linkOpen: false, revoked: true, link: "" }) };

test("a dead link: the sentence once, 派工 is the button and 更新進度 a link under it", () => {
  for (const extra of [stopped, { ...stopped, relay: relay("m", "dispatch", true, "blocked_link"), dispatch: with_({ linkOpen: false, link: "" }) }]) {
    const view = page(extra);
    assert.equal(view.split(DEAD).length, 2); assert.doesNotMatch(view, /待你處理/);
    assert.match(view, /class="b4-btn pri wide" href="[^"]*sheet=dispatch"[^>]*>派工<\/a>/);
    assert.match(view, /class="b4-lk" href="[^"]*sheet=progress"[^>]*>更新進度<\/a>/);
    assert.match(page({ ...extra, query: { sheet: "dispatch" } }), /<dialog/);
  }
  // Somebody who can't send it out again goes on as before.
  const other = staffRepairTurn(props({ ...stopped, dispatch: null })); assert.deepEqual([other.say, other.primary], ["待你處理：更新進度", "progress"]);
  // A new link took the old one's place: the new job is what counts, shared or still to be shared.
  const next = { relay: relay("v", "do_repair"), detail: detail("assigned") }, waiting = { ...next, relay: relay("v", "do_repair", false, "blocked_unshared") };
  const again = staffRepairTurn(props({ ...next, dispatch: with_({}) })); assert.deepEqual([again.say, again.primary], ["等廠商到場維修", null]);
  assert.equal(staffRepairTurn(props({ ...waiting, dispatch: with_({ sharing: unshared }) })).primary, "sharing");
  // A vendor at work through an account of their own, with no link to show here: it stays the vendor's turn.
  for (const over of [{ link: "", linkOpen: false }, { link: "", linkOpen: true }]) { const view = page({ ...next, dispatch: with_(over) }); assert.ok(!view.includes(DEAD)); assert.match(view, /等廠商到場維修/); }
  // Finished without the vendor: the page says so and asks nobody for anything more, whatever became of the link; it can still be turned off.
  // `you` is false here: the gateway offers a finished repair's dispatch to nobody.
  for (const [step, why, over, ticket] of [["dispatch", "blocked_unshared", { sharing: unshared }, {}], ["dispatch", "resolved_manager_redispatch", { revoked: true, linkOpen: false, link: "" }, {}], ["dispatch", "blocked_unshared", { sharing: unshared }, { expense_id: "e1", expense_status: "approved" }], ["dispatch", "blocked_link", { linkOpen: false, link: "" }, {}], ["do_repair", "resolved_vendor_repair", {}, { expense_id: "e1", expense_status: "approved" }]] as const) {
    const over_ = { relay: relay(step === "do_repair" ? "v" : "m", step, false, why), detail: detail("resolved", ticket), dispatch: with_(over) }, view = page(over_);
    assert.equal(staffRepairTurn(props(over_)).primary, null); assert.match(view, /這件報修已經完成。/); assert.doesNotMatch(view, /請先確認分享內容|已失效|還在等|等管理方|b4-btn pri/, why);
  }
  assert.match(page({ relay: relay("m", "dispatch", false, "blocked_unshared"), detail: detail("resolved"), dispatch: with_({ sharing: unshared }) }), /vendor-revoke/);
  // Marked as done while the vendor still has a link that works and no cost is booked, or while the owner still has to approve: as before.
  assert.match(page({ relay: relay("v", "do_repair", false, "resolved_vendor_repair"), detail: detail("resolved"), dispatch: with_({}) }), /還在等廠商到場維修/);
  // A vendor who declined isn't waited for either, and the steps don't go back. An estimate the owner sent back can still be sent again.
  const refused = page({ relay: relay("m", "dispatch", false, "blocked_declined"), detail: detail("resolved"), dispatch: with_({}) });
  assert.match(refused, /這件報修已經完成。/); assert.doesNotMatch(refused, /廠商未接此案|等管理方|b4-btn pri/);
  assert.doesNotMatch(page({ relay: relay("m", "re_estimate", true, null), detail: detail("resolved"), dispatch: with_({ sharing: unshared }) }), /這件報修已經完成。/);
  assert.match(page({ relay: relay("m", "re_estimate", true, null), detail: detail("resolved", { expense_id: "e1", expense_status: "posted" }), dispatch: with_({}) }), /這件報修已經完成。/);
  // A cost that is only a draft isn't booked yet, and a link that was never shared doesn't take the owner's approval away.
  assert.match(page({ relay: relay("v", "do_repair", false, "resolved_vendor_repair"), detail: detail("resolved", { expense_id: "e1", expense_status: "draft" }), dispatch: with_({}) }), /還在等廠商到場維修/);
  assert.match(page({ relay: relay("o", "approve_estimate", false, "resolved_owner"), detail: detail("resolved"), dispatch: with_({ sharing: unshared }) }), /還在等屋主核准估價/);
  assert.match(page({ relay: relay("o", "approve_estimate", false, "resolved_owner"), detail: detail("resolved", { expense_id: "e1", expense_status: "approved" }), dispatch: with_({}) }), /還在等屋主核准估價/);
  // Taken over by the company's own staff: the reader no longer says stopped, and the turn is theirs.
  const own = staffRepairTurn(props({ ...stopped, relay: relay("m", "in_progress", true) })); assert.deepEqual([own.say, own.primary], ["待你處理：更新進度", "progress"]);
});

test("one sentence says whose turn it is, and at most one button is solid", () => {
  const rows: [string, Partial<P>, string, string | null, string | undefined][] = [
    ["new", {}, "待你處理：派工", "dispatch", "reported"],
    ["not shared", { relay: relay("v", "do_repair", false, "blocked_unshared"), detail: detail("assigned"), dispatch: with_({ sharing: unshared }) }, "尚未把連結傳給廠商。請先確認分享內容。", "sharing", "dispatched"],
    ["waits for a time", { relay: relay("v", "do_repair"), detail: detail("assigned"), dispatch: with_({}), visit: visit("none") }, "等廠商提時間", null, "dispatched"],
    ["time offered", { relay: relay("v", "do_repair"), detail: detail("assigned"), dispatch: with_({}), visit: visit("question", { start: at }) }, "等租客確認", null, "scheduled"],
    ["time agreed", { relay: relay("v", "do_repair"), detail: detail("assigned"), dispatch: with_({}), visit: visit("agreed", { start: at }) }, "12/24 19:00 到場・已確認", null, "scheduled"],
    ["owner", { relay: relay("o", "approve_estimate"), detail: detail("assigned"), dispatch: with_({}) }, "等屋主核准估價", null, "dispatched"],
    ["declined", declined, "廠商示範水電未接單，請重新派工。", "panel", "reported"],
    ["link over", { relay: relay("m", "dispatch", true, "blocked_link"), detail: detail("assigned"), dispatch: with_({ linkOpen: false }) }, DEAD, "dispatch", "dispatched"],
    ["link stopped by staff", stopped, DEAD, "dispatch", "dispatched"],
    // The link stands, only not for this job: what is shared with it is where staff go.
    ["link not for this job", { ...stopped, relay: relay("m", "dispatch", true, "blocked_link"), dispatch: with_({}) }, DEAD, "sharing", "dispatched"],
    ["own staff", { relay: relay("m", "in_progress", true), detail: detail("in_progress") }, "待你處理：更新進度", "progress", "working"],
    ["cost", reported, "待你處理：核對費用", "confirm", "working"],
    ["done", { relay: relay(null), detail: detail("resolved"), dispatch: with_({ reported: true, confirmed: true, linkOpen: false }) }, "這件報修已經完成。", null, "done"],
    ["cancelled", { relay: relay(null), detail: detail("cancelled") }, "這件報修已取消。", null, undefined],
    ["no answer", { relay: { state: "unavailable" } }, "狀態：待派工", "dispatch", "reported"],
  ];
  for (const [name, extra, say, primary, step] of rows) {
    const turn = staffRepairTurn(props(extra)), view = page(extra);
    assert.deepEqual([turn.say, turn.primary, turn.steps.find(s => s.current)?.id], [say, primary, step], name);
    assert.equal((view.match(/b4-btn pri/g) ?? []).length, primary ? 1 : 0, name);
    assert.doesNotMatch(view, /師傅|secret-name/, name);
  }
  // A repair one of the company's own people has can still go to a vendor, as on the 3.0 page.
  assert.match(page({ relay: relay("m", "in_progress", true), detail: detail("in_progress") }), /b4-lk" href="[^"]*sheet=dispatch"[^>]*>派工/);
});

test("what a person may not do is not offered", () => {
  const read = page({ can: { write: false, post: false, photos: false, progress: false }, detail: { ...detail(), photos: [], hiddenPhotoCount: 2 }, query: { sheet: "record" } });
  assert.match(read, /無權限查看照片/); assert.match(read, /<fieldset[^>]* disabled=""/); assert.match(read, /你的角色只能查看報修/);
  assert.doesNotMatch(read, /<button[^>]*type="submit"|sheet=progress|sheet=dispatch|sheet=sharing/);
  for (const sheet of ["dispatch", "sharing"]) assert.doesNotMatch(page({ can: { write: false, post: true, photos: true, progress: false }, dispatch: with_({ sharing: unshared }), query: { sheet } }), /<dialog/);
  assert.equal(staffRepairTurn(props({ ...reported, can: { write: true, post: false, photos: true, progress: true } })).primary, null);
  // The home's own page is a link for who may open it, else only its name.
  const home = { write: true, post: false, photos: true, progress: true };
  assert.match(page({ can: { ...home, home: true } }), /href="\/m\/properties\//);
  const named = page({ can: { ...home, home: false } }); assert.doesNotMatch(named, /href="\/m\/properties\//); assert.ok(named.includes(detail().ticket.property_name));
  const maint = page({ relay: maintenance, dispatch: null, detail: detail("in_progress", { final_cost: "180000" }) });
  assert.match(maint, /狀態：處理中/); assert.match(maint, /b4-btn pri wide" href="[^"]*sheet=progress"/); assert.doesNotMatch(maint, /1,800|派工<\/a>/);
  assert.doesNotMatch(page({ relay: maintenance, dispatch: null, detail: detail("resolved", { final_cost: "180000" }) }), /1,800/);
});

const settled = (extra: object, ticket: object = {}) => ({ ...reported, detail: detail("resolved", ticket), dispatch: with_({ reported: true, reportedCost: "180000", linkOpen: false, cost: "check", savedPayer: "undecided", savedCost: null, ...extra }) });
const books = (html: string) => /data-testid="vendor-confirm"/.test(html);
const hidden = (html: string, name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1];
const bookedAs = (billTo: string, amount: string, payer = billTo): BookedRepairCost => ({ payer, cost: "180000", expense: { id: "e1", status: "posted", billTo, amount, day: "2026-12-22", month: null, start: null } });
// Spec-Change: MGT-218-AC1 to AC3, the cost is checked with the card of 3.0: the payer is chosen beside the button, and whatever is saved is booked.
// The button stood there only for 屋主 and the reported amount; otherwise the page gave a reason and the way to 修繕紀錄.
test("核對費用: the card of 3.0 sends the payer, and the payer and the cost this page showed", () => {
  for (const [savedPayer, savedCost, seenCost] of [["undecided", null, "180000"], ["tenant", "180000", "180000"], ["owner", "200000", "200000"], ["split", null, "180000"]] as const) {
    const state = settled({ savedPayer, savedCost }), view = page(state), t = makeT("zh-TW");
    const old = html(<VendorDispatch t={t} locale="zh-TW" calendar="gregorian" ticketId={id} canDispatch={false} canConfirm currency="TWD" selectedVendorId="" vendors={[]} job={state.dispatch.job} />);
    assert.ok(books(view)); assert.equal(view.match(/b4-btn pri/g)?.length, 1); assert.match(view, /待你處理：核對費用/);
    assert.deepEqual(names(view, "repair-cost-check"), ["ticketId", "jobId", "seenPayer", "seenCost", "payer", ...(savedPayer === "split" ? ["ownerPart"] : [])]);
    assert.deepEqual(names(view, "repair-cost-check"), names(old, "repair-cost-check"));
    for (const field of ["ticketId", "jobId", "seenPayer", "seenCost"]) assert.equal(hidden(view, field), hidden(old, field), field);
    assert.deepEqual([hidden(view, "ticketId"), hidden(view, "jobId"), hidden(view, "seenPayer"), hidden(view, "seenCost")], [id, "j1", savedPayer, seenCost]);
    assert.match(view, new RegExp(`<option value="${savedPayer}" selected="">`));
    // Staff who may not book don't see it.
    assert.doesNotMatch(page({ ...state, can: { write: true, post: false, photos: true, progress: true } }), /vendor-confirm|repair-cost-check/);
  }
  // 0 is saved: the reason, and the way to the amount.
  const none = page(settled({ savedPayer: "owner", savedCost: "0" }));
  assert.equal(books(none), false); assert.match(none, /data-testid="vendor-confirm-why"/); assert.match(none, /<a class="b4-btn pri wide" href="[^"]*sheet=record">修繕紀錄/);
  assert.equal(none.match(/b4-btn pri/g)?.length, 1); assert.equal(none.match(/sheet=record/g)?.length, 1);
  // On a closed repair, where it is nobody's turn, the cost still waits; also once its expense was voided.
  for (const extra of [{}, { confirmed: true }]) {
    const closed = page({ ...settled(extra, { expense_id: "e1", expense_status: "void" }), relay: relay(null), query: { voided: "1" } });
    assert.ok(books(closed)); assert.match(closed, /待你處理：核對費用/); assert.match(closed, /data-testid="expense-voided">已作廢這筆支出。/);
  }
  assert.match(page({ ...settled({}), query: { error: "errors.ownerPart" } }), /請輸入大於 0、且小於 NT\$1,800 的金額。/);
  assert.doesNotMatch(page(settled({ cost: "done" })), /vendor-confirm/);
});

test("a repair with an expense offers neither 核對費用 nor 記入支出草稿; a voided one doesn't count", () => {
  const record = { query: { sheet: "record" } }, box = /data-testid="repair-post-expense"/, fields = /name="(finalCost|costBearer)"/;
  // A draft: 已連結支出 with the way to it, on the page and in 修繕紀錄. Cost and payer can still be changed.
  const draft = { ...settled({ cost: "done" }, { expense_id: "e1", expense_status: "draft" }), relay: relay("m", "confirm_cost") }, form = page({ ...draft, ...record });
  assert.equal(books(page(draft)), false); assert.match(page(draft), /data-testid="vendor-draft">已連結支出[^<]* <a [^>]*href="\/m\/expenses\/e1"/);
  assert.doesNotMatch(form, box); assert.match(form, fields); assert.match(form, /data-testid="repair-expense-linked">已連結支出[^<]* <a [^>]*href="\/m\/expenses\/e1"/);
  assert.doesNotMatch(page({ ...draft, can: { write: true, post: false, photos: true, progress: true } }), /m\/expenses/);
  // Spec-Change: MGT-218-AC5, a booked cost is text with who pays, on the page and in 修繕紀錄. The page had 「已記入屋主支出」 only for the button, and the form kept the fields.
  for (const [booked, says] of [[bookedAs("owner", "180000"), "已記入屋主支出"], [bookedAs("tenant", "180000"), "已確認費用，由租客負擔"], [bookedAs("owner", "100000", "split"), "已確認費用，屋主負擔 NT$1,000"], [bookedAs("manager", "180000"), "已確認費用，由管理公司負擔"]] as const) {
    const state = { ...settled({ cost: "done" }, { expense_id: "e1", expense_status: "posted", final_cost: "180000", cost_bearer: booked.payer }), relay: relay(null), booked };
    for (const view of [page(state), page({ ...state, ...record })]) {
      assert.equal(view.split(`<p>${says}</p>`).length, 2, says); assert.match(view, /<a [^>]*href="\/m\/expenses\/e1"/);
      assert.equal(view.split("NT$1,800").length, 2, "the cost once"); assert.doesNotMatch(view, /vendor-reported/);
      assert.equal(view.includes("其餘 NT$800 不會計入屋主報表，請另行處理。"), booked.payer === "split");
      assert.equal(view.includes("請另行向租客收取"), booked.payer === "tenant");
      assert.doesNotMatch(view, fields); assert.doesNotMatch(view, box); assert.equal(books(view), false);
    }
    // The vendor reported another amount after staff had booked: that is said too.
    assert.match(page({ ...state, dispatch: with_({ reported: true, reportedCost: "190000", linkOpen: false, cost: "done" }) }), /data-testid="vendor-reported">.*?NT\$1,900/);
    assert.doesNotMatch(page({ ...state, can: { write: true, post: false, photos: true, progress: true } }), /m\/expenses/);
    assert.doesNotMatch(page({ ...state, relay: maintenance, dispatch: null }), /1,800|已確認費用|已記入/);
  }
  // Confirmed, then the expense was voided: as in 3.0 the link's state stands there again, not 「已記入屋主支出」.
  const undone = page(settled({ confirmed: true, expenseId: null, cost: "done" }));
  assert.ok(undone.includes(makeT("zh-TW")("i_vendor_status_expired"))); assert.doesNotMatch(undone, /已記入屋主支出/);
  const voided = settled({}, { expense_id: "e1", expense_status: "void" });
  assert.ok(books(page(voided))); assert.match(page({ ...voided, ...record }), box);
  assert.match(page({ ...settled({}), ...record }), box);
});

test("the link is shown only once its content is approved, and not for a vendor who declined", () => {
  assert.doesNotMatch(page({ detail: detail("assigned"), relay: relay("v", "do_repair", false, "blocked_unshared"), dispatch: with_({ sharing: unshared }), query: { sheet: "link" } }), /example\.com|sheet=link|<dialog/);
  assert.match(page({ detail: detail("assigned"), relay: relay("v", "do_repair"), dispatch: with_({}), query: { sheet: "link" } }), /<dialog.*https:\/\/example\.com\/v\/abc/);
  const view = page(declined);
  assert.match(view, new RegExp(`href="/m/tickets\\?panel=dispatch&ticket=${id}"[^>]*>重新派工`));
  assert.match(view, /停用連結/); assert.doesNotMatch(view, /sheet=link|sheet=sharing|等廠商提時間/);
});

test("the vendor's name leads to the vendor's page, and the LINE message says what happened, as on the 3.0 card", () => {
  const sent = { vendorHref: "/m/vendors/c1?ticket=t1", lineMessage: "sent" }, on = { detail: detail("assigned"), relay: relay("v", "do_repair") };
  const view = page({ ...on, dispatch: with_(sent) });
  assert.match(view, /<a class="b4-lk"[^>]*href="\/m\/vendors\/c1\?ticket=t1"[^>]*>示範水電<\/a>/); assert.match(view, /data-testid="vendor-line-message" data-state="sent"><p>已用 LINE 通知示範水電。/);
  assert.match(page({ ...on, dispatch: with_({ lineMessage: "refused" }) }), /data-state="refused"/);
  const plain = page({ ...on, dispatch: with_({}) }); assert.doesNotMatch(plain, /vendor-page|vendor-line-message/, "nobody who may not open the page gets a link");
  assert.doesNotMatch(page({ ...on, relay: relay("v", "do_repair", false, "blocked_unshared"), dispatch: with_({ ...sent, sharing: unshared }) }), /vendor-line-message/);
});

test("nothing speaks of a visit or a valid link while the vendor can't act on it", () => {
  const gone = page(declined), unread = page({ detail: detail("assigned"), relay: relay("v", "do_repair", false, "blocked_unshared"), dispatch: with_({ sharing: unshared }), visit: visit("none") });
  for (const view of [gone, unread]) { assert.match(view, /示範水電/); assert.doesNotMatch(view, /連結有效至|等廠商提時間|記下電話約好的時間/); }
  assert.doesNotMatch(gone, /尚未約定/); assert.match(unread, /尚未約定/);
  const open = page({ detail: detail("assigned"), relay: relay("v", "do_repair"), dispatch: with_({}), visit: visit("none") });
  assert.match(open, /連結有效至/); assert.match(open, /記下電話約好的時間/);
  // Design 2026-12-24: the reason stands in place of the button, once.
  assert.equal(unread.split("尚未把連結傳給廠商。請先確認分享內容。").length, 2);
  for (const over of [{ revoked: true, linkOpen: false }, { linkOpen: false, expiresAt: "2026-12-01 01:00:00+00" }]) for (const why of [null, "blocked_link"]) {
    const closed = page({ detail: detail("assigned", { assigned_vendor_name: "示範水電" }), relay: relay("v", "do_repair", false, why), dispatch: with_(over), visit: visit("none") });
    assert.equal(closed.split("廠商的連結已失效，要重新分享或重新派工。").length, 2); assert.doesNotMatch(closed, /記下電話約好的時間|等廠商提時間/);
  }
  // Staff who may not open photos don't get the sharing, a vendor can be noted without a job, and a time that was offered can still be accepted.
  const noted = { detail: detail("assigned", { assigned_vendor_name: "示範水電" }), visit: visit("none") };
  for (const view of [page({ ...noted, relay: relay("v", "do_repair", false, "blocked_unshared"), dispatch: with_({ sharing: undefined }) }), page({ ...noted, relay: relay("m", "dispatch", true), dispatch: { job: null, vendors } })])
    assert.doesNotMatch(view, /記下電話約好的時間|等廠商提時間/);
  const offered = page({ ...noted, visit: visit("question", { start: at }), relay: relay("v", "do_repair"), dispatch: with_({ linkOpen: false, expiresAt: "2026-12-01 01:00:00+00" }) });
  assert.match(offered, /等租客確認/); assert.doesNotMatch(offered, /記下電話約好的時間/);
  // MGT-146-AC2: only the visit's own read knows that the vendor hasn't accepted yet.
  const waits = { detail: detail("assigned"), relay: relay("v", "do_repair"), dispatch: with_({}) };
  for (const notice of [null, "vendor"] as const) {
    const view = page({ ...waits, visit: visit("none", { refusal: "undecided" }), visitNotice: notice });
    assert.equal(view.split("示範水電尚未接單。接單後才能約到場時間。").length, 2); assert.doesNotMatch(view, /記下電話約好的時間|等廠商提時間/);
    assert.match(page({ ...waits, visit: visit("none"), visitNotice: notice }), /記下電話約好的時間/);
  }
  // It is what everybody waits for; when it is somebody else's turn it stands once below.
  assert.equal(staffRepairTurn(props({ ...waits, visit: visit("none", { refusal: "undecided" }) })).say, "示範水電尚未接單。接單後才能約到場時間。");
  const theirs = page({ ...waits, relay: relay("o", "approve_estimate"), visit: visit("none", { refusal: "undecided" }) });
  assert.match(theirs, /等屋主核准估價/); assert.equal(theirs.split("示範水電尚未接單。接單後才能約到場時間。").length, 2);
  const checking = page({ ...noted, detail: detail("in_progress"), relay: relay("m", "confirm_cost", true), dispatch: with_({ linkOpen: false, expiresAt: "2026-12-01 01:00:00+00", reported: true, reportedCost: "100000", cost: "check" }) });
  assert.doesNotMatch(checking, /要重新分享或重新派工|記下電話約好的時間/, "nothing can be dispatched while the cost waits");
});

test("a cancelled join, a failed read and a missed LINE message each say what to do", () => {
  const base = { detail: detail("assigned"), relay: relay("v", "do_repair"), dispatch: with_({}) };
  const over = page({ ...base, visit: visit("none"), visitNotice: "vendor" });
  assert.match(over, /先前的進門授權和時段已取消。請通知廠商/); assert.match(over, /記下電話約好的時間/);
  assert.match(page({ ...base, visitFailed: true }), new RegExp(`role="alert"><p>目前無法載入，請再試一次。</p><a[^>]*href="/m/tickets/${id}"`));
  assert.match(page({ ...base, visit: visit("agreed", { start: at }), lineNote: "請打電話告知。" }), /visit-line-note">請打電話告知。/);
  assert.doesNotMatch(page({ ...base, visit: visit("none"), lineNote: "請打電話告知。" }), /visit-line-note/);
  assert.equal((page({ query: { error: "errors.generic" } }).match(/error-banner/g) ?? []).length, 1);
});

test("a message only the company sees is marked, and the first report stands in the history", () => {
  // As the database gives it, without a zone: a message from the evening keeps its day.
  const evening = detail(); evening.comments[1].at = "2026-12-21 22:15:00.123456"; assert.match(page({ detail: evening }), /<b>陳安禾<\/b>[^<]*(?:<[^>]*>)?[^<]*2026\/12\/21/);
  assert.match(page(), /<b>陳安禾<\/b>[^<]*(?:<[^>]*>)?[^<]*2026\/12\/21[^<]*，僅管理公司可見<\/span>.*換過電容/); assert.match(page({ query: { sheet: "history" } }), /<dialog.*王小明.*已送出報修/);
});

test("the panels send the fields of the 3.0 page", () => {
  const old = (value: P["dispatch"], picked = "") => html(<VendorDispatch ticketId={id} canDispatch canConfirm job={value!.job} vendors={value!.vendors} currency="TWD" selectedVendorId={picked} t={makeT("zh-TW")} locale="zh-TW" calendar="gregorian" />);
  for (const list of [vendors, []]) {
    const mine = page({ dispatch: { job: null, vendors: list }, query: { vendor: "v1" } }), before = old({ job: null, vendors: list }, "v1");
    assert.deepEqual(names(mine, "vendor-add-form"), names(before, "vendor-add-form")); assert.equal(names(mine, "vendor-add-form").length, 4);
    if (list.length) { assert.deepEqual(names(mine, "vendor-dispatch-form"), names(before, "vendor-dispatch-form")); assert.match(mine, /<option value="v1" selected="">/); }
  }
  const share = { detail: detail("assigned"), relay: relay("v", "do_repair", false, "blocked_unshared"), dispatch: with_({ sharing: unshared }), query: { sheet: "sharing" } };
  assert.deepEqual(names(page(share), "vendor-sharing-form"), names(old(share.dispatch), "vendor-sharing-form"));
  assert.doesNotMatch(page(share), /checked=""/); // nothing is shared unless staff tick it
  // Design 2026-12-24: what staff shared before is there again; the tenant's words are not.
  const before = { ...share, dispatch: with_({ sharing: { ...unshared, description: "請看冷氣" } }) };
  for (const out of [page(before), old(before.dispatch)]) assert.match(out, /name="description"[^>]*>請看冷氣<\/textarea>/);
  assert.match(page(share), /name="description"[^>]*><\/textarea>/);
  const route = readFileSync("src/app/m/tickets/[id]/page.tsx", "utf8"), form = route.slice(route.indexOf('data-testid="repair-record"'), route.indexOf('data-testid={canWrite ? "repair-save"'));
  const inPage = [...form.matchAll(/\bname="([^"]+)"/g)].map(m => m[1]).filter(name => name !== "vendorName"); // 2.0 only
  const record = page({ query: { sheet: "record" }, can: { write: true, post: false, photos: true, progress: true } });
  assert.deepEqual(names(record, "repair-record").filter(name => !name.startsWith("seen")), inPage);
  // Both pages also send what they showed, out of the one shared component.
  assert.deepEqual(names(record, "repair-record").filter(name => name.startsWith("seen")),
    ["seenStatus", "seenEstimated", "seenScheduledOn", "seenCompletedOn", "seenFinalCost", "seenCostBearer"]);
  // The browser must not put old values back into either form.
  assert.match(route, /<form className="card pad" [^>]*autoComplete="off" data-testid="repair-record">/);
  assert.match(record, /<form[^>]*autoComplete="off"[^>]*data-testid="repair-record"/i);
  assert.match(form, /<RepairSeen ticket=\{ticket\} booked=\{Boolean\(booked\)\} vendor=\{!brandV3\} \/>/);
});

test("the route draws 4.0 only behind the company's switch, after every check of the 3.0 page", () => {
  const route = readFileSync("src/app/m/tickets/[id]/page.tsx", "utf8"), gate = route.indexOf("if (relay && await pageBrandV4(session.orgId)) return <StaffRepairRouteV4 ");
  assert.ok(gate > route.indexOf("loadProxyAcceptanceContext(session")); assert.equal(route.split("<StaffRepairRouteV4").length, 2);
});

test("after the end: an open link can still be withdrawn, another reported amount is said, and an internal photo says so", () => {
  const closed = { relay: relay(null), detail: { ...detail("closed"), ticket: { ...detail("closed").ticket, final_cost: "0" } } as P["detail"] };
  const open = page({ ...closed, dispatch: with_({ linkOpen: true }) });
  assert.match(open, /data-testid="vendor-revoke"/); assert.doesNotMatch(open, /sheet=link|sheet=sharing/);
  assert.doesNotMatch(page({ ...closed, dispatch: with_({ linkOpen: false }) }), /vendor-revoke/);
  assert.doesNotMatch(page({ ...closed, dispatch: with_({ linkOpen: true }), can: { write: false, post: false, photos: true, progress: false } }), /vendor-revoke/);
  // Closed with 0 although the vendor reported NT$1,800.
  assert.match(page({ ...closed, dispatch: with_({ reported: true, reportedCost: "180000", linkOpen: false, cost: "done" }) }), /data-testid="vendor-reported">.*?NT\$1,800/);
  const photo = { id: "f1", name: "secret-name.jpg", path: "", mime: null }, photos = (internal: boolean) => page({ detail: { ...detail(), photos: [{ ...photo, internal }] } as P["detail"] });
  const mark = (view: string) => /<img[^>]*data-testid="repair-photo-preview"[^>]*\/><span class="b4-m">/.test(view);
  assert.equal(mark(photos(true)), true); assert.equal(mark(photos(false)), false);
  // 更新進度 of a declined job opens the list's panel, which is 派工 then.
  const route = readFileSync("src/components/v4/staff-repair-route.tsx", "utf8");
  assert.ok(route.includes('if (panel?.state === "ready" && panel.kind === "dispatch") redirect(`/m/tickets?panel=progress&ticket=${ticket.id}`);'));
});
