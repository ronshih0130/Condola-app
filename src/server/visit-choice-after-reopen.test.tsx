import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { TenantRepairProgressV3, type VisitControls } from "../components/v3/tenant/repair";
import { portalPageTarget, ticketInvitePageMatches } from "../lib/portal-page";
import { FlowError } from "./errors";
import type { TenantVisit } from "./b088-visit-rules";
import { tenantRepairView } from "./b090-tenant-lease-repair";
import type { StaffVisitAgain } from "./b095-vendor-visit";
import type { TenantInviteCard } from "./invite-card";
import type { Session } from "./types";

// The visit after a reopen: TEN-56-AC12, VEN-29-AC6, MGT-205-AC8. Synthetic names only.
const T1 = "11111111-1111-4111-8111-111111111111", RQ = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const LEASE = "22222222-2222-4222-8222-222222222222", C1 = "33333333-3333-4333-8333-333333333333", C2 = "44444444-4444-4444-8444-444444444444";
function compile(path: string, mocks: Record<string, unknown>) {
  const file = resolve(path), load = createRequire(file), exports: Record<string, unknown> = {};
  const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  new Function("require", "exports", code)((name: string) => name in mocks ? mocks[name] : load(name), exports);
  return exports;
}
const staff = { kind: "staff", role: "manager", locale: "zh-TW", orgId: "o", liveOrgId: "o", userId: "u", sessionId: "s", environment: "live" } as unknown as Session;
const tenant = { kind: "tenant", locale: "zh-TW", orgId: "o", userId: "u" } as unknown as Session;

const page = async (status: string, reopened: boolean, visit: Partial<TenantVisit>) => {
  const view = await tenantRepairView(tenant, "lease", T1, {
    repairs: (async () => [{ id: T1, number: "1", title: "廚房水龍頭漏水", category: "plumbing", status }]) as never,
    detail: (async () => ({ ticket: { id: T1, number: "1", title: "廚房水龍頭漏水", description: null, category: "plumbing", status, completed_on: null }, comments: [], photos: [] })) as never,
    recovery: (async () => null) as never, visitFlag: async () => true, recorded: async () => null, reopenPending: async () => reopened ? true : null,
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
    assert.ok(out.includes(`name="ticketId" value="${T1}"`) && out.includes(`name="requestId" value="${RQ}"`));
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
    const f = new FormData(); f.set("ticketId", ticket); f.set("requestId", RQ); for (const s of slots) f.append("slots", s);
    await assert.rejects(actionChooseVisitAgain(f), /r/);
    return Object.fromEntries(new URL(to.at(-1)!, "http://x").searchParams);
  } };
}
test("「送出」 saves the times once; a refusal comes back with the times kept", async () => {
  const ok = action("recorded");
  assert.deepEqual(await ok.send(["weekend", "weekday_day"]), { id: T1 });
  assert.deepEqual(ok.calls, [{ ticketId: T1, requestId: RQ, slots: ["weekday_day", "weekend"] }]);
  assert.deepEqual(await ok.send([]), { id: T1, error: "errors.required" });
  assert.deepEqual(await ok.send(["night"]), { id: T1, error: "errors.generic" });
  assert.deepEqual(await ok.send(["weekend"], "x"), { error: "errors.notFound" });
  assert.equal(ok.calls.length, 1, "nothing sent for a refused form");
  assert.deepEqual(await action("rejected_conflict").send(["weekend"]), { id: T1, failed: "1", slots: "weekend" });
  assert.deepEqual(await action(new Error("db")).send(["weekend"]), { id: T1, failed: "1", slots: "weekend" });
  assert.deepEqual(await action(new FlowError("errors.notFound")).send(["weekend"]), { error: "errors.notFound" });
});

const both = { leaseId: LEASE, tenants: [{ contactId: C1, name: "第一位租客" }, { contactId: C2, name: "第二位租客" }] };
const invite = (contactId: string, name: string): TenantInviteCard => ({ contactId, name, role: contactId === C1 ? "primary" : "co_tenant", data: { state: "none" } });
async function card(again: StaffVisitAgain | null | Error, cards: TenantInviteCard[] | null, locale: "zh-TW" | "en" = "zh-TW") {
  const hosted: unknown[] = [];
  const { VisitAgainCard } = compile("src/components/v3/m/tickets/visit-again.tsx", {
    "@/components/link": { default: (p: object) => <a {...p} />, __esModule: true },
    "../../../../server/b095-vendor-visit": { loadStaffVisitAgain: async () => { if (again instanceof Error) throw again; return again; } },
    "../../../../server/invite-card": { leaseInviteCardsV3: async (_s: unknown, lease: string) => { assert.equal(lease, LEASE); return cards; } },
    "../invite-card": { InviteCardV3: (p: Record<string, unknown>) => { hosted.push([p.contactId, p.leaseId, p.hostTicketId, p.inline]); return <i>invite</i>; } },
  }) as { VisitAgainCard: (p: object) => Promise<React.ReactElement | null> };
  const el = await VisitAgainCard({ session: { ...staff, locale }, ticketId: T1 });
  return { html: el ? renderToStaticMarkup(el) : "", hosted };
}
test("MGT-205-AC8: staff read who has to choose; the invitation is there only when nobody who can choose has joined", async () => {
  const joined = "本案已重開。請租客在報修頁重新選擇方便的時段，廠商才能約時間。";
  for (const cards of [[], [invite(C1, "第一位租客")], null]) {
    const out = await card(both, cards);
    assert.ok(out.html.includes(joined)); assert.deepEqual(out.hosted, []);
  }
  const waiting = await card(both, [invite(C1, "第一位租客"), invite(C2, "第二位租客")]);
  assert.ok(waiting.html.includes("本案已重開，須由租客在租多啦重新選擇方便的時段。第一位租客尚未加入，請把邀請連結傳給對方。"));
  assert.deepEqual(waiting.hosted, [[C1, LEASE, T1, true]]);
  assert.doesNotMatch(waiting.html, /記下/, "no control to answer for the tenant");
  const named = await card({ leaseId: LEASE, tenants: [both.tenants[1]] }, [invite(C1, "第一位租客"), invite(C2, "第二位租客")]);
  assert.deepEqual(named.hosted, [[C2, LEASE, T1, true]], "the invitation of the tenant whose repair it is");
  assert.match((await card(both, [invite(C1, "A"), invite(C2, "B")], "en")).html, /A hasn&#x27;t joined; send them the invitation link\./);
  assert.ok((await card({ leaseId: LEASE, tenants: [] }, [invite(C1, "A")])).html.includes(joined));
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
