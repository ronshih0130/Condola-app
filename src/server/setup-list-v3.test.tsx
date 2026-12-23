import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TodayPage } from "../components/v3/m/today/today";
import { propertyNewCopy } from "../i18n/lanes/brand-v3-property-new";
import type { SetupProgress } from "./onboarding-progress";
import { setupChecklist, type SetupDone } from "./onboarding-progress-rules";
import { can, PERMS, type PermKey } from "./perms";
import type { Session } from "./types";

// MGT-54-AC8 to AC10 on 今天 of a Brand 3.0 company (frames R19-SETUP-0, R19-SETUP-0-PH, R19-SETUP-2).
(globalThis as typeof globalThis & { React?: typeof React }).React = React;
type Role = "admin" | "manager";
const INVITE = "/m/leases/11111111-1111-4111-8111-111111111111#tenant-invite";
const session = (role: Role, locale: "zh-TW" | "en"): Session => ({ kind: "staff", role, orgId: "org", liveOrgId: "org", userId: "user", sessionId: "session", name: "王怡君", email: "", locale,
  environment: "live", calendar: "gregorian", leaseId: null }) as Session;
function setup(done: SetupDone, permitted: (key: PermKey) => boolean): SetupProgress {
  const step = done.indexOf(false);
  return { v3: true, step: (step < 0 ? 4 : step) as SetupProgress["step"], checklistOn: true, hasUnits: done[0], inviteMode: done[1] ? "lease" : "no_lease", inviteHref: done[1] ? INVITE : "/m/leases/new",
    unmappedEntryOk: true, customAuthority: false, tenantJoined: done[3], permissions: PERMS.flatMap(([key]) => permitted(key) ? [key] : []), checklist: setupChecklist(done, null, permitted, true) };
}
const page = (done: SetupDone, role: Role = "admin", locale: "zh-TW" | "en" = "zh-TW") => renderToStaticMarkup(<TodayPage session={session(role, locale)}
  turns={{ payments: { state: "ready", counts: [], yourTurn: 0, mine: [], others: [] }, rentals: { state: "ready", counts: { vacant: 0, renewalAsk: 0, earlyVacancy: 0 }, mine: [] }, overdue: { state: "ready", count: 0, others: [] }, roomUnits: {} }}
  setup={setup(done, key => can(role, key))} query={{}} />);
const part = (html: string, id: string) => html.split(`data-testid="${id}"`)[1] ?? "";
const buttons = (html: string) => [...html.matchAll(/<a class="btn pri" href="([^"]*)">([^<]*)</g)].map(m => [m[2], m[1]]);

test("the four steps, the same for administrators and managers", () => {
  for (const role of ["admin", "manager"] as const) {
    const html = page([false, false, false, false], role);
    const names = [...html.matchAll(/<\/span><span>([^<]*)<\/span><\/li>/g)].map(m => m[1]);
    assert.deepEqual(names, ["新增物件", "建立租約", "邀請租客", "租客加入"], `SETUP_STEPS ${role}`);
    assert.match(html, /<h2>開始使用 <span>0／4<\/span><\/h2>/); assert.match(html, /<h1[^>]*>王怡君，還有 4 個設定步驟尚未完成。<\/h1>/);
  }
});
test("0／4: a phone starts with 新增物件 and names the computer for many; a computer starts with the import", () => {
  const html = page([false, false, false, false]);
  const phone = part(html, "setup-start-phone"), wide = part(html, "setup-start-wide").split("setup-start-phone")[0];
  assert.deepEqual(buttons(phone), [["新增物件", "/m/properties/new"]], "SETUP_PHONE_BUTTON");
  assert.match(phone, /新增物件<\/a><\/div><p>匯入多筆請用電腦開啟租多啦。<\/p>/, "SETUP_PHONE_LINE_UNDER");
  assert.deepEqual(buttons(wide), [["匯入物件與租約", "/m/import"]], "SETUP_WIDE_BUTTON");
  assert.match(wide, /href="\/m\/properties\/new">手動新增</); assert.match(wide, /先看看範例公司/);
  assert.doesNotMatch(html, /先建立第一個單位|填公司資料|建立單位|today-mine|today-clear/, "only the list during set-up");
  const css = readFileSync("public/brand/v3/today.css", "utf8");
  assert.match(css, /\n[^\n]*\.v3-today-setup-phone \{ display: none; \}/);
  assert.match(css, /@media \(max-width: 63\.99em\) \{[^@]*\.v3-today-setup-wide \{ display: none; \}[^@]*\.v3-today-setup-phone \{ display: block; \}/);
});
test("1／4 to 3／4: one button, for the next step", () => {
  assert.deepEqual(buttons(page([true, false, false, false])), [["建立租約", "/m/leases/new"]]);
  assert.deepEqual(buttons(page([true, true, false, false])), [["邀請租客", INVITE]], "SETUP_INVITE_TARGET");
  const waiting = page([true, true, true, false]);
  assert.deepEqual(buttons(waiting), [["邀請租客", INVITE]]); assert.match(waiting, /等租客用邀請加入/);
});
test("English uses the words it already has", () => {
  const html = page([false, false, false, false], "admin", "en");
  assert.deepEqual(buttons(part(html, "setup-start-phone")), [["Add a property", "/m/properties/new"]]);
  assert.doesNotMatch(html, /[\u4e00-\u9fff]{5,}/);
});
test("邀請租客 lands on the invitation card, and other addresses leave the page alone", async () => {
  const { landOnInvite } = await import("../components/v3/m/leases/invite-landing-rules");
  const seen: string[] = [], card = (id: string) => ({ scrollIntoView: () => { seen.push(id); } });
  const doc = { getElementById: (id: string) => id.startsWith("tenant-invite") ? card(id) : null };
  const one = "tenant-invite-22222222-2222-4222-8222-222222222222";
  assert.equal(landOnInvite(doc, "#tenant-invite"), true); assert.equal(landOnInvite(doc, `#${one}`), true);
  for (const hash of ["", "#lease-signing", "#tenant-invite-x"]) assert.equal(landOnInvite(doc, hash), false);
  assert.equal(landOnInvite({ getElementById: () => null }, "#tenant-invite"), false);
  assert.deepEqual(seen, ["tenant-invite", one]);
  assert.match(readFileSync("src/components/v3/m/leases/mgt180-page.tsx", "utf8"), /id="tenant-invite"[^>]*>\s*<InviteLanding \/>/);
});
test("新增物件 step 2: the skip button says what it does", () => {
  assert.equal(propertyNewCopy.skip, "先跳過屋主，建立物件");
});
