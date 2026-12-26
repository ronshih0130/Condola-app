import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as vendorCloseLane from "../i18n/lanes/brand-v3-vendor-close";
import * as vendorVisitLane from "../i18n/lanes/brand-v3-vendor-visit";
import { TenantRepairProgressV3, type VisitControls } from "../components/v3/tenant/repair";
import { createPhoneAgreementController } from "../components/v3/vendor/vendor-visit-controller";
import { portalPageTarget, ticketInvitePageMatches } from "../lib/portal-page";
import { FlowError } from "./errors";
import type { TenantVisit } from "./b088-visit-rules";
import { tenantRepairView } from "./b090-tenant-lease-repair";
import { parsePhoneInput, parseStaffPhoneBody, type StaffVisitAgain } from "./b095-vendor-visit";
import type { TenantInviteCard } from "./invite-card";
import type { StaffAnswer } from "./staff-visit-answer";
import type { Session } from "./types";

// The visit after a reopen: TEN-56-AC12, VEN-29-AC6, MGT-205-AC8. Synthetic names only.
const T1 = "11111111-1111-4111-8111-111111111111", RQ = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", RO = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const LEASE = "22222222-2222-4222-8222-222222222222", C1 = "33333333-3333-4333-8333-333333333333", C2 = "44444444-4444-4444-8444-444444444444";
function compile(path: string, mocks: Record<string, unknown>) {
  const file = resolve(path), load = createRequire(file), exports: Record<string, unknown> = {};
  const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  new Function("require", "exports", code)((name: string) => name in mocks ? mocks[name] : load(name), exports);
  return exports;
}
const staff = { kind: "staff", role: "manager", locale: "zh-TW", orgId: "o", liveOrgId: "o", userId: "u", sessionId: "s", environment: "live" } as unknown as Session;
const tenant = { kind: "tenant", locale: "zh-TW", orgId: "o", userId: "u" } as unknown as Session;

const page = async (status: string, reopened: boolean, visit: Partial<TenantVisit>, jobV3 = true) => {
  const view = await tenantRepairView(tenant, "lease", T1, {
    repairs: (async () => [{ id: T1, number: "1", title: "廚房水龍頭漏水", category: "plumbing", status }]) as never,
    detail: (async () => ({ ticket: { id: T1, number: "1", title: "廚房水龍頭漏水", description: null, category: "plumbing", status, completed_on: null }, comments: [], photos: [] })) as never,
    recovery: (async () => null) as never, visitFlag: async () => true, recorded: async () => null, reopenPending: async () => jobV3 && reopened ? true : null, visitAsk: async () => ({ chooseAgain: reopened && !visit.choice ? RO : null, mayWithdraw: visit.choice === "authorised_entry", livesThere: true, byStaff: false }),
    visits: async () => [{ ticketId: T1, choice: null, slots: null, chosenAt: null, currentSlots: [], state: "none", appointmentId: null, start: null, end: null,
      timezone: "Asia/Taipei", ...visit }] });
  assert.ok(view.state === "progress");
  return view.repair;
};
const controls: VisitControls = { sheet: null, requestId: RQ, respond: "/respond" as never, withdraw: "/withdraw" as never, chooseAgain: "/again" as never, changeAnswer: "/change" as never };
const show = (repair: Awaited<ReturnType<typeof page>>, locale: "zh-TW" | "en" = "zh-TW") => renderToStaticMarkup(<TenantRepairProgressV3 repair={repair} locale={locale}
  calendar="gregorian" company="安居物業" notices={null} category={{ label: "", value: "" }} cancel={null} thread={null} controls={controls} />);

test("TEN-56-AC12: on a reopened repair the tenant chooses the times again, whatever open status staff gave it", async () => {
  for (const status of ["open", "triaged", "assigned", "in_progress", "on_hold"]) {
    const out = show(await page(status, true, {}));
    assert.match(out, /data-testid="tenant-repair-lead">安居物業已重開本案，將再安排處理。<\/h1>/, status);
    assert.match(out, /<form class="t-rp-card" data-testid="tenant-visit-again" action="\/again"><h2>師傅來的時候<\/h2><p>我會在家，請先與我約定時間<\/p>/, status);
    assert.ok(out.includes(`name="ticketId" value="${T1}"`) && out.includes(`name="requestId" value="${RQ}"`) && out.includes(`name="reopenId" value="${RO}"`));
    assert.equal((out.match(/type="checkbox" name="slots"/g) ?? []).length, 3);
    assert.doesNotMatch(out, /checked=""|授權進入/, "nothing chosen in advance; 授權進入 is not offered");
    assert.match(out, /方便的時段（可以多選）.*如到訪時無人在家，請聯絡安居物業安排。.*<button class="btn pri" type="submit">送出<\/button>/);
  }
  assert.match(show(await page("in_progress", true, {}), "en"), /If nobody will be home for the visit, contact 安居物業 to arrange it\./);
});

test("the chooser is there only while a reopened repair waits for it", async () => {
  for (const [status, reopened, visit] of [["in_progress", false, {}], ["closed", true, {}], ["cancelled", true, {}],
    ["in_progress", true, { choice: "home", slots: ["weekend"], currentSlots: ["weekend"] }]] as [string, boolean, Partial<TenantVisit>][]) {
    const repair = await page(status, reopened, visit);
    assert.equal(repair.visit?.chooseAgain, undefined);
    assert.doesNotMatch(show(repair), /tenant-visit-again/);
  }
});

test("TEN-56-AC12: the question needs only the tenant's visit choice, not the vendor's case page", async () => {
  const out = show(await page("in_progress", true, {}, false));
  assert.match(out, /data-testid="tenant-visit-again"/);
  assert.doesNotMatch(show(await page("in_progress", false, {}, false)), /tenant-visit-again/);
});

function action(result: string | Error) {
  const calls: unknown[] = [], to: string[] = [];
  const { actionChooseVisitAgain } = compile("src/server/b088-visit-actions.ts", {
    "next/navigation": { redirect: (url: string) => { to.push(url); throw Object.assign(new Error("r"), { digest: `NEXT_REDIRECT;${url}` }); } },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => s }, "./brand-v3": { brandV3EnabledForOrg: async () => true },
    "./consent-gate": { requireCurrentConsent: async () => {} }, "./domain": {}, "./session": { getSession: async () => tenant }, "./errors": { FlowError },
    "./b088-visit": { tenantVisitEnabledForOrg: async () => true, chooseVisitAgain: async (_s: unknown, input: unknown) => {
      calls.push(input); if (result instanceof Error) throw result; return result; } },
  }) as { actionChooseVisitAgain: (f: FormData) => Promise<void> };
  return { calls, to, send: async (slots: string[], ticket = T1) => {
    const f = new FormData(); f.set("ticketId", ticket); f.set("requestId", RQ); f.set("reopenId", RO); for (const s of slots) f.append("slots", s);
    await assert.rejects(actionChooseVisitAgain(f), /r/);
    return Object.fromEntries(new URL(to.at(-1)!, "http://x").searchParams);
  } };
}
test("「送出」 saves the times once; a refusal comes back with the times kept", async () => {
  const ok = action("recorded");
  assert.deepEqual(await ok.send(["weekend", "weekday_day"]), { id: T1 });
  assert.deepEqual(ok.calls, [{ ticketId: T1, requestId: RQ, reopenId: RO, slots: ["weekday_day", "weekend"] }]);
  assert.deepEqual(await ok.send([]), { id: T1, error: "errors.required" });
  assert.deepEqual(await ok.send(["night"]), { id: T1, error: "errors.generic" });
  assert.deepEqual(await ok.send(["weekend"], "x"), { error: "errors.notFound" });
  assert.equal(ok.calls.length, 1, "nothing sent for a refused form");
  assert.deepEqual(await action("rejected_conflict").send(["weekend"]), { id: T1, failed: "1", slots: "weekend" });
  assert.deepEqual(await action(new Error("db")).send(["weekend"]), { id: T1, failed: "1", slots: "weekend" });
  assert.deepEqual(await action(new FlowError("errors.notFound")).send(["weekend"]), { error: "errors.notFound" });
});

test("the phone record sends back the reopen its page was read with", async () => {
  const at = "2026-12-26T02:00:00Z", sent: Record<string, unknown>[] = [];
  for (const reopenId of [RO, undefined]) for (const scope of [{ type: "vendor" as const, token: "t" }, { type: "staff" as const, ticketId: T1 }]) {
    const ctl = createPhoneAgreementController({ onRecorded: () => {}, onConflict: () => {}, newId: () => RQ,
      fetch: async (_url, init) => { sent.push(JSON.parse(String(init.body))); return Response.json({ status: "recorded" }); } });
    assert.equal(await ctl.submit({ ...scope, reopenId }, at, true), "recorded");
  }
  assert.deepEqual(sent.map(b => b.reopenId), [RO, RO, undefined, undefined]);
  assert.deepEqual(parseStaffPhoneBody(sent[1]), { ticketId: T1, requestId: RQ, start: at, reopenId: RO });
  assert.deepEqual(parseStaffPhoneBody(sent[3]), { ticketId: T1, requestId: RQ, start: at });
  assert.equal(parseStaffPhoneBody({ ...sent[1], reopenId: "x" }), null);
  assert.deepEqual(parsePhoneInput({ requestId: RQ, start: at, reopenId: RO }), { requestId: RQ, start: at, reopenId: RO });
});

test("VEN-29-AC6: the vendor's time page offers no time and no phone while a reopened case waits for the tenant", async () => {
  const phone = { phone: "+886900000000" }, missing = new Error("not found");
  const visit = { choice: null, state: "none", start: null, slots: [], phoneAgreed: false, timezone: "Asia/Taipei", blocker: "no_choice" };
  const show = async (waits: boolean | Error, value: object | null, tel: typeof phone | null = phone, locale: "zh-TW" | "en" = "zh-TW", brand: object = {}) => {
    const { default: Page } = compile("src/app/v/[token]/time/page.tsx", {
      "next/navigation": { notFound: () => { throw missing; } },
      "@/components/v3/vendor/line-match-entry": {}, "@/components/v3/vendor/vendor-case": { CaseStyles: () => null },
      "@/components/v3/vendor/token-shell": { VendorTokenShell: (p: { caseView: React.ReactNode }) => <main>{p.caseView}</main> },
      "@/components/v3/vendor/vendor-visit-phone": { PhoneAgreementDialog: () => <i>phone record</i> },
      "@/components/v3/vendor/vendor-visit-time": { VendorVisitTimeForm: () => <i>picker</i> },
      "@/components/v3/vendor/vendor-done": { VendorTimeCard: () => <i>phone number</i> },
      "@/lib/b095-visit-time": {}, "@/i18n/lanes/brand-v3-vendor-visit": vendorVisitLane, "@/i18n/lanes/brand-v3-vendor-close": vendorCloseLane,
      "@/server/b095-vendor-visit": { loadVendorRecorded: async () => false, loadVendorVisit: async () => value, vendorVisitWaits: async () => { if (waits instanceof Error) throw waits; return waits; } },
      "@/server/b105-vendor-case": { loadVendorCase: async () => ({ state: "ready", value: {} }), vendorCaseStage: () => "open" },
      "@/server/b098-vendor-phone": { vendorTenantPhone: async () => tel }, "@/server/line/vendor-entry": { vendorLineEntryEnabled: async () => false },
      "@/server/session": { requestPrefs: async () => ({ locale }) }, "@/server/vendor-token-brand": { vendorTokenBrand: async () => brand },
      "@/server/vendor-repair": { loadVendorJob: async () => ({ vendorLink: { sharingApproved: true, capability: "write" } }) },
    }) as { default: (p: object) => Promise<React.ReactElement> };
    return renderToStaticMarkup(await Page({ params: Promise.resolve({ token: "t" }) }));
  };
  for (const [value, tel] of [[visit, phone], [visit, null], [null, phone]] as const) {
    const html = await show(true, value, tel);
    assert.match(html, /<p role="status">本案已重開。租客確認方便的時段後，即可再約時間。<\/p>/);
    assert.doesNotMatch(html, /<i>/);
  }
  assert.match(await show(true, visit, null, "en"), /This repair was reopened\. You can offer a time once the tenant has confirmed new times\./);
  // An answer that arrived between the two reads, and a case that doesn't wait, work as before.
  assert.match(await show(true, { ...visit, choice: "home", slots: ["weekend"], blocker: null }), /<\/div><i>picker<\/i>/);
  assert.match(await show(false, visit), /<\/div><i>phone number<\/i>/);
  await assert.rejects(show(false, visit, null), e => e === missing);
  assert.match(await show(new Error("db"), visit, null), /role="alert"/);
  // A failed read of the time leaves the number to call, which was read on its own, in 3.0 and in 4.0.
  for (const brand of [{}, { brandV4: true, company: "安禾租賃管理" }]) {
    assert.match(await show(new Error("db"), visit, phone, "zh-TW", brand), /role="alert"[^]*<i>phone number<\/i>/);
    assert.doesNotMatch(await show(new Error("db"), visit, null, "zh-TW", brand), /phone number/);
  }
});

const both = { leaseId: LEASE, tenants: [{ contactId: C1, name: "第一位租客" }, { contactId: C2, name: "第二位租客" }] };
const invite = (contactId: string, name: string): TenantInviteCard => ({ contactId, name, role: contactId === C1 ? "primary" : "co_tenant", data: { state: "none" } });
async function card(answer: Partial<StaffAnswer> | null | Error, cards: TenantInviteCard[] | null, locale: "zh-TW" | "en" = "zh-TW") {
  const hosted: unknown[] = [], dialogs: unknown[] = []; let asked = 0;
  const { VisitAgainCard } = compile("src/components/v3/m/tickets/visit-again.tsx", {
    "@/components/link": { default: (p: object) => <a {...p} />, __esModule: true },
    "../../../../server/b095-vendor-visit": { loadStaffVisitAgain: async () => answer === null ? null : { ...both, tenants: !(answer instanceof Error) && answer.tenants?.length === 0 ? [] : both.tenants } },
    "../../../../server/staff-visit-answer": { loadStaffAnswer: async () => { if (answer instanceof Error) throw answer; return { ...both, canRecord: true, reopened: true, reopenId: RO, recorded: null, joined: [], tenantLeft: false, waits: true, withdrawn: null, agreedByLeft: null, ...answer }; } },
    "../../../../server/staff-visit-actions": { actionRecordStaffAnswer: "/record" },
    "../../../../server/invite-card": { leaseInviteCardsV3: async (_s: unknown, lease: string) => { asked++; assert.equal(lease, LEASE); return cards; } },
    "../invite-card": { InviteCardV3: (p: Record<string, unknown>) => { hosted.push([p.contactId, p.leaseId, p.hostTicketId, p.inline]); return <i>invite</i>; } },
    "./record-answer": { RecordAnswerDialog: (p: Record<string, unknown>) => { assert.equal(p.reopenId, RO); dialogs.push([p.tenants, p.slots, p.action]); return <i>dialog</i>; } },
  }) as { VisitAgainCard: (p: object) => Promise<React.ReactElement | null> };
  const el = await VisitAgainCard({ session: { ...staff, locale }, ticketId: T1 });
  return { html: el ? renderToStaticMarkup(el) : "", hosted, dialogs, asked };
}
// Spec-Change: MGT-205-AC8 (Ron 2026-12-22, words adopted by the CoS): for a tenant who hasn't joined, staff call and write the answer down.
// The database decides who has joined, not the invitations.
// Spec-Change: MGT-205-AC8 (Ron 2026-12-22, 23:45 PT, 2A, words adopted by the CoS): staff record for a tenant who has joined too, under their own sentence.
test("MGT-205-AC8: a silent tenant who has joined can be asked by phone; for one who hasn't joined the invitation stays beside it", async () => {
  const invites = [invite(C1, "第一位租客"), invite(C2, "第二位租客")];
  const silent = await card({ tenants: [both.tenants[0]], joined: [C1] }, invites);
  assert.ok(silent.html.includes("本案已重開，先前的時段不再適用。第一位租客尚未重新選擇方便的時段。你也可以打電話詢問，再記下對方的回覆。"));
  assert.deepEqual([silent.dialogs, silent.hosted, silent.asked], [[[[both.tenants[0]], [], "/record"]], [], 0], "the same sheet, nothing filled in, no invitation");
  assert.match((await card({ joined: [C1] }, invites, "en")).html, /This repair was reopened, so the earlier times no longer count\. 第一位租客 hasn&#x27;t chosen times again yet\. You can also call them, then record their answer\./);
  assert.equal((await card({ canRecord: false, reopened: false }, invites)).html, "", "the tenant answered between the two reads");
  const waiting = await card({ tenants: [both.tenants[1]] }, invites);
  assert.ok(waiting.html.includes("本案已重開，先前的時段不再適用。第二位租客尚未加入租多啦，請打電話詢問，再記下對方的回覆。"));
  assert.deepEqual(waiting.dialogs, [[[both.tenants[1]], [], "/record"]], "the earlier times are not filled in");
  assert.deepEqual(waiting.hosted, [[C2, LEASE, T1, true]], "the invitation of the tenant whose repair it is");
  const unnamed = await card({}, invites);
  assert.deepEqual([unnamed.dialogs, unnamed.hosted], [[[both.tenants, [], "/record"]], [[C1, LEASE, T1, true]]]);
  // One of two has joined: the sheet asks whom staff spoke with (AC12), the sentence names the one who could have chosen.
  const one = await card({ joined: [C2] }, invites);
  assert.deepEqual([one.dialogs, one.hosted], [[[both.tenants, [], "/record"]], []]);
  assert.ok(one.html.includes("第二位租客尚未重新選擇方便的時段"));
  const left = await card({ joined: [C1], tenantLeft: true }, invites);
  assert.deepEqual([left.dialogs, left.hosted], [[[both.tenants, [], "/record"]], []]);
  assert.ok(left.html.includes("尚未確認租客何時在家。確認後，廠商才能約時間。"));
  for (const cards of [null, []]) {
    const out = await card({}, cards);
    assert.equal(out.dialogs.length, 1); assert.deepEqual(out.hosted, [], "no invitation to show");
  }
  assert.match((await card({}, [], "en")).html, /This repair was reopened, so the earlier times no longer count\. 第一位租客 hasn&#x27;t joined Condola\. Call them, then record their answer\./);
  // Spec-Change: MGT-205-AC8 (CoS 2026-12-22): with nobody who can answer the page says that, not that the tenant has to.
  for (const cards of [invites, [], null]) {
    const nobody = await card({ canRecord: false, tenants: [] }, cards);
    assert.match(nobody.html, /<p class="b095-visit-lead">目前沒有可以回覆的租客，請確認本案的租客資料。<\/p><\/section>$/);
    assert.deepEqual([nobody.hosted, nobody.dialogs, nobody.asked], [[], [], 0]);
  }
  assert.match((await card({ canRecord: false, tenants: [] }, [], "en")).html, />No tenant can answer right now\. Please check the tenant on this repair\.</);
  assert.equal((await card(null, [])).html, "");
  assert.match((await card(new Error("db"), [])).html, /role="alert"/);
});

test("the invitation link from a repair page is issued only for a tenant that repair waits for", async () => {
  let path = `/m/tickets/${T1}`, again: StaffVisitAgain | null = both;
  const issued: unknown[] = [];
  const { actionIssuePortalInvite } = compile("src/server/auth-actions.ts", {
    "next/headers": { headers: async () => new Headers({ "x-pathname": path, host: "example.invalid" }) },
    "./consent-gate": { requireCurrentConsent: async () => {} }, "./session": { getSession: async () => staff },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => s },
    "./b095-vendor-visit": { loadStaffVisitAgain: async (_s: Session, id: string) => { assert.equal(id, T1); return again; } },
    "./portal-invite": { issuePortalInvite: async (_s: Session, input: unknown) => { issued.push(input); return { activated: true, contactId: C1 }; } },
  }) as typeof import("./auth-actions");
  const valid = { kind: "tenant", contactId: C1, pageId: LEASE, leaseId: LEASE, hostTicketId: T1 };
  assert.equal((await actionIssuePortalInvite(valid)).ok, true);
  assert.deepEqual(issued, [{ kind: "tenant", contactId: C1, pageId: LEASE, leaseId: LEASE, rotate: false }]);
  const mismatch = { ok: false, error: "errors.portalMismatch" };
  for (const patch of [{ contactId: T1 }, { leaseId: T1, pageId: T1 }, { pageId: T1 }, { hostTicketId: undefined }, { hostTicketId: C1 }, { kind: "owner" }])
    assert.deepEqual(await actionIssuePortalInvite({ ...valid, ...patch }), mismatch, JSON.stringify(patch));
  again = null; assert.deepEqual(await actionIssuePortalInvite(valid), mismatch, "answered or not reopened");
  again = both; path = `/m/tickets/${C1}`; assert.deepEqual(await actionIssuePortalInvite(valid), mismatch, "another repair's page");
  assert.equal(issued.length, 1);
  assert.equal(ticketInvitePageMatches(`/m/tickets/${T1}/`, T1), true);
  assert.equal(portalPageTarget(`/m/tickets/${T1}`), null, "a repair page is no invitation page by itself");
});
