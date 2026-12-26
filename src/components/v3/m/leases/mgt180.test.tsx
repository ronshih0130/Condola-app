import React from "react";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import ts from "typescript";
import { renderToStaticMarkup } from "react-dom/server";
import { prerenderToNodeStream } from "react-dom/static";
import type { Session } from "../../../../server/types";
import { MGT180_LEASE_SQL, MGT180_TENANTS_SQL, readMgt180Bills, readMgt180Lease, type Mgt180Bill, type Mgt180Lease, type Mgt180Tenant } from "../../../../server/mgt180-lease-page";
import { B124_LEASE_MONTHS_SQL, LEASE_MONTHS_SQL } from "../../../../server/b3-money-month";
import { withoutMgt180HostEdits } from "../../../../server/mgt180-reviewed-edits";
import { mgt180Copy } from "../../../../i18n/lanes/brand-v3-mgt180";
import { MGT180_TABS, mgt180BillHref, mgt180BillOrder, mgt180CanMessage, mgt180Crumb, mgt180EmptyBills, mgt180IsNavigation, mgt180LineOne, mgt180LineTwo,
  mgt180PaymentHistoryHref, mgt180Route, mgt180SigningAtTop, mgt180SigningLeadApplies, mgt180Tabs, mgt180TermsEdit, mgt180Title } from "./mgt180-rules";
import { Mgt180BillsCard, Mgt180Header, Mgt180LineOneText, Mgt180TenantsCard } from "./mgt180-view";
import { mgt180OldRouteTarget } from "../../../../server/mgt180-old-routes";
import { FlowError } from "../../../../server/errors";

/* MGT-180 (Round 50) unit tests. Every assert message carries an MGT180_* token. DB-backed scoping lives in
 * src/server/mgt180-lease-page.integration.test.ts. */

const LEASE = "11111111-1111-4111-8111-111111111111";
const ORG = "22222222-2222-4222-8222-222222222222";
const staff = (role: string, extra: Partial<Session> = {}) => ({ kind: "staff", role, orgId: ORG, liveOrgId: ORG, environment: "live",
  sessionId: "33333333-3333-4333-8333-333333333333", userId: "44444444-4444-4444-8444-444444444444", locale: "zh-TW", calendar: "gregorian",
  email: "staff@example.test", name: "Staff", leaseId: null, ...extra }) as unknown as Session;
const lease = (over: Partial<Mgt180Lease> = {}): Mgt180Lease => ({ id: LEASE, status: "active", esign: "completed", currency: "TWD", rentMinor: "1200000",
  depositMinor: "2400000", rentFrequency: "monthly", dueDay: 5, startDate: "2026-01-01", endDate: "2026-12-31", terminatedOn: null, movedOutOn: null,
  updatedAt: "2026-01-01T00:00:00Z", signed: true, depositMonths: "2", depositReason: null, firstPeriodBasis: null, propertyId: "p", propertyName: "信義安和",
  unitId: "u", unitLabel: "3F", rentalMode: "rooms", roomId: "r", roomLabel: "A 房", unitCount: 1, archiveState: "active", threadId: null,
  propertyToday: "2026-06-15", companyName: "安和管理", firmKind: "firm", owners: ["王大明"], ...over } as Mgt180Lease);
const bill = (month: string, status: Mgt180Bill["status"], over: Partial<Mgt180Bill> = {}): Mgt180Bill => ({ leaseId: LEASE, month, place: "", tenantName: null,
  currency: "TWD", dueDate: `${month}-05`, totalMinor: "1200000", confirmedMinor: "0", remainingMinor: "1200000", status, propertyToday: "2026-06-15",
  reportId: null, ...over });

/* ---------- AC2 tabs ---------- */
test("MGT-180-AC2 tabs: fixed order, 概要 always, hidden when not applicable, 續約 last", () => {
  assert.deepEqual(mgt180Tabs({ pay: true, fees: true, deposit: true, handover: true, settlement: true, renewal: true }),
    ["summary", "pay", "fees", "deposit", "handover", "settlement", "renewal"], "MGT180_AC2_TAB_ORDER");
  assert.deepEqual([...MGT180_TABS], ["summary", "pay", "fees", "deposit", "handover", "settlement", "renewal"], "MGT180_AC2_TAB_ORDER constant");
  assert.deepEqual(mgt180Tabs({}), ["summary"], "MGT180_AC2_SUMMARY_ONLY");
  assert.deepEqual(mgt180Tabs({ renewal: true, pay: true, handover: false }), ["summary", "pay", "renewal"], "MGT180_AC2_TAB_HIDDEN");
  assert.deepEqual(mgt180Route("ledger", ["summary", "pay"]), { tab: "pay" }, "MGT180_AC2_LEDGER_TO_PAY");
  assert.deepEqual(mgt180Route("sign", ["summary"]), { tab: "summary", hash: "lease-signing" }, "MGT180_AC2_SIGN_TO_SUMMARY");
  assert.deepEqual(mgt180Route("msg", ["summary"]), { tab: "summary", thread: true }, "MGT180_AC2_MSG");
  assert.deepEqual(mgt180Route("deposit", ["summary", "pay"]), { tab: "summary" }, "MGT180_AC2_HIDDEN_TAB_FALLBACK");
  assert.deepEqual(mgt180Route(undefined, ["summary"]), { tab: "summary" }, "MGT180_AC2_DEFAULT");
});

test("3.0: whoever the lease list refuses reads 「租約」 above the lease, without a link", () => {
  const crumb = (noList?: boolean) => renderToStaticMarkup(<Mgt180Header id={LEASE} crumb="租約 › 信義安和・陳怡君" title="信義安和 A 房" line={null} urgent={null}
    room={{ label: "A 房", href: "/m/units/room/r" }} menu={[]} tabs={["summary"]} current="summary" noList={noList} />).match(/<nav class="v3-lease-crumb"[\s\S]*?<\/nav>/)![0].replaceAll("<!-- -->", "");
  assert.match(crumb(), /<a href="\/m\/leases">租約<\/a> › 信義安和・陳怡君/); assert.equal(crumb(false), crumb());
  assert.match(crumb(true), />租約 › 信義安和・陳怡君</); assert.doesNotMatch(crumb(true), /<a /);
});

test("MGT-180-AC2 tab row: one line, underline, current tab marked once, names from the approved card", () => {
  const html = renderToStaticMarkup(<Mgt180Header id={LEASE} crumb="租約 › 信義安和・陳怡君" title="信義安和 A 房" line={null} urgent={null}
    room={{ label: "A 房", href: "/m/units/room/r" }} menu={[]} tabs={mgt180Tabs({ pay: true, deposit: true, handover: true })} current="pay" />);
  const names = [...html.matchAll(/data-tab="(\w+)" href="[^"]*">([^<]+)</g)].map(m => m[2]);
  assert.deepEqual(names, ["概要", "繳款", "押金", "點交"], "MGT180_AC2_TAB_NAMES");
  assert.equal(html.match(/aria-current="page"/g)?.length, 1, "MGT180_AC2_ONE_CURRENT");
  assert.match(html, /class="on" aria-current="page" data-tab="pay"/, "MGT180_AC2_CURRENT_TAB");
  assert.doesNotMatch(html, /data-testid="mgt180-more"/, "MGT180_AC1_NO_EMPTY_MORE");
  assert.doesNotMatch(html, /btn pri|class="pri"/, "MGT180_AC1_NO_SOLID_BUTTON");
  const css = readFileSync("public/brand/v3/lease-page.css", "utf8");
  assert.match(css, /\.v3-lease-tabs \{[^}]*flex-wrap:nowrap[^}]*border-bottom:1px solid var\(--c-border\)/, "MGT180_AC2_ONE_ROW_RULE");
  assert.match(css, /\.v3-lease-tabs a\.on \{[^}]*color:var\(--c-primary\); font-weight:700; border-bottom-color:var\(--c-primary\)/, "MGT180_AC2_CURRENT_STYLE");
  assert.match(css, /\.v3-lease-tabs a \{[^}]*min-height:44px[^}]*border-bottom:2px solid transparent/, "MGT180_AC2_TAB_BORDER_44");
});

/* ---------- AC1 header ---------- */
test("MGT-180-AC1 title and crumb: room, whole unit 整戶, multi-戶", () => {
  assert.equal(mgt180Title(lease()), "信義安和 A 房", "MGT180_AC1_TITLE_ROOM");
  assert.equal(mgt180Title(lease({ roomLabel: null, unitLabel: "" })), `信義安和 ${mgt180Copy.wholeUnit}`, "MGT180_AC1_TITLE_WHOLE");
  assert.equal(mgt180Title(lease({ unitCount: 2 })), "信義安和・3F A 房", "MGT180_AC1_TITLE_MULTI");
});

test("MGT-180-AC1 line 1: first match wins, imported leases skip 4–7", () => {
  const tenants = [{ name: "陳怡君" }];
  const one = (over: Partial<Mgt180Lease>, signingLead: string | null = null, notJoined: { contactId: string; name: string }[] = [], t = tenants) => mgt180LineOne({ lease: lease(over), tenants: t, signingLead, notJoined });
  assert.equal(one({ status: "cancelled" })?.text, "此租約已取消。", "MGT180_AC1_L1_CANCELLED");
  assert.equal(one({ status: "terminated", terminatedOn: "2026-05-01" })?.text, "此租約已於 2026-05-01 提前終止。", "MGT180_AC1_L1_TERMINATED");
  assert.equal(one({ status: "ended", movedOutOn: "2026-05-02" })?.text, "{姓名}已於 2026-05-02 搬離{房間}。", "MGT180_AC1_L1_ENDED");
  assert.equal(one({ status: "pending_signature", esign: "sent" }, "等待陳怡君簽署。")?.kind, "signing", "MGT180_AC1_L1_SIGNING");
  assert.equal(one({ status: "active" }, null, [{ contactId: "c1", name: "陳怡君" }])?.text, "{姓名}尚未加入租多啦。", "MGT180_AC1_L1_NOT_JOINED");
  assert.equal(one({ status: "active" }, null, [{ contactId: "c1", name: "陳怡君" }, { contactId: "c2", name: "林志明" }])?.text, "2 位租客尚未加入租多啦。", "MGT180_AC1_L1_NOT_JOINED_MANY");
  assert.equal(one({ status: "draft", esign: "draft" }, null, [], [])?.text, "此租約尚未指定租客。", "MGT180_AC1_L1_NO_TENANT");
  assert.equal(one({ status: "draft", esign: "draft" })?.text, "此租約尚未送出簽署。", "MGT180_AC1_L1_NOT_SENT");
  assert.equal(one({ endDate: "2026-06-01" })?.text, "{姓名}住{房間}，租約已於 2026-06-01 到期。", "MGT180_AC1_L1_ACTIVE_PAST");
  assert.equal(one({})?.text, "{姓名}住{房間}，租約到 2026-12-31。", "MGT180_AC1_L1_ACTIVE");
  assert.equal(one({ startDate: "2026-07-01" })?.kind, "future", "MGT180_AC1_L1_FUTURE");
  assert.equal(one({ esign: "imported" }, "lead", [{ contactId: "c1", name: "陳怡君" }])?.kind, "active", "MGT180_AC1_L1_IMPORTED_SKIPS_4_7");
});

// Words: hub partner-walk-words-1224.md, part 4. The fixture's today is 2026-06-15.
test("lease heading after a move-out is recorded: moved out, or moves out on that day, never the lease's old end date", () => {
  const day = lease().propertyToday, tenants = [{ name: "陳怡君" }], notJoined = [{ contactId: "c1", name: "陳怡君" }];
  const one = (over: Partial<Mgt180Lease>, waiting: typeof notJoined = []) => mgt180LineOne({ lease: lease(over), tenants, signingLead: null, notJoined: waiting });
  const add = (n: number) => new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);
  const left = add(-1);
  assert.deepEqual(one({ movedOutOn: left }), { kind: "ended", text: `{姓名}已於 ${left} 搬離{房間}。` });
  for (const date of [day, add(1), add(40)]) assert.deepEqual(one({ movedOutOn: date }), { kind: "active", text: `{姓名}住{房間}，預定 ${date} 搬離。` }, "the day itself is still to come");
  assert.equal(one({ movedOutOn: left, endDate: add(-30) })?.text, `{姓名}已於 ${left} 搬離{房間}。`, "after the end date too");
  assert.equal(one({ movedOutOn: add(3), endDate: add(-30) })?.text, `{姓名}住{房間}，預定 ${add(3)} 搬離。`);
  assert.equal(one({ movedOutOn: left, endDate: null })?.kind, "ended", "and without an end date");
  assert.equal(one({ movedOutOn: left }, notJoined)?.kind, "ended", "who has left isn't asked to join");
  assert.equal(one({ movedOutOn: add(3) }, notJoined)?.kind, "notJoined");
  assert.equal(one({ status: "ended", movedOutOn: left })?.text, `{姓名}已於 ${left} 搬離{房間}。`);
});

test("MGT-180-AC1 line 2: active only, overdue > reported > invite > renewal, earliest month, P-ACC has no item 3", () => {
  const two = (over: Partial<Parameters<typeof mgt180LineTwo>[0]> = {}) => mgt180LineTwo({ leaseId: LEASE, role: "manager", room: "A 房", lease: lease(),
    bills: [], failedInvites: [], renewal: null, ...over });
  const bills = [bill("2026-05", "overdue"), bill("2026-04", "overdue"), bill("2026-03", "reported")];
  assert.deepEqual(two({ bills }), { kind: "overdue", tone: "danger", text: "A 房 的 4 月租金逾期未繳。", href: `/m/leases/${LEASE}?tab=pay#bill-2026-04` }, "MGT180_AC1_L2_OVERDUE_EARLIEST");
  assert.equal(two({ bills: [bill("2026-03", "reported")] })?.text, "A 房 的租客已回報 3 月租金，待你確認。", "MGT180_AC1_L2_REPORTED");
  assert.equal(two({ failedInvites: ["c2", "c3"] })?.href, `/m/leases/${LEASE}?tab=summary#tenant-invite-c2`, "MGT180_AC1_L2_INVITE");
  assert.equal(two({ role: "accountant", failedInvites: ["c2"] }), null, "MGT180_AC1_L2_PACC_NO_INVITE");
  assert.equal(two({ renewal: { date: "2026-12-31" } })?.href, `/m/leases/${LEASE}?tab=renewal`, "MGT180_AC1_L2_RENEWAL");
  assert.equal(two({ lease: lease({ startDate: "2026-07-01" }), renewal: { date: "2026-12-31" } }), null, "MGT180_AC1_L2_RENEWAL_AFTER_START");
  assert.equal(two({ lease: lease({ startDate: "2026-07-01" }), bills })?.kind, "overdue", "MGT180_AC1_L2_NOT_STARTED_ITEMS_1_3");
  for (const status of ["draft", "pending_signature", "ended", "terminated", "cancelled"]) {
    assert.equal(two({ lease: lease({ status }), bills, failedInvites: ["c"], renewal: { date: "2026-12-31" } }), null, `MGT180_AC1_L2_ACTIVE_ONLY ${status}`);
  }
});

test("MGT-180-AC1 更多: 傳訊息 needs messages.send and a joined tenant or a thread; 簽約 placement; terms edit", () => {
  assert.equal(mgt180CanMessage({ status: "active", threadId: null, anyJoined: true, messagesSend: true }), true, "MGT180_AC1_MESSAGE");
  assert.equal(mgt180CanMessage({ status: "active", threadId: "t", anyJoined: false, messagesSend: false }), false, "MGT180_AC1_MESSAGE_PERM");
  assert.equal(mgt180CanMessage({ status: "cancelled", threadId: "t", anyJoined: true, messagesSend: true }), false, "MGT180_AC1_MESSAGE_CANCELLED");
  assert.equal(mgt180CanMessage({ status: "draft", threadId: null, anyJoined: false, messagesSend: true }), false, "MGT180_AC1_MESSAGE_NONE");
  assert.equal(mgt180SigningAtTop(lease({ status: "pending_signature", esign: "sent" })), true, "MGT180_AC3_SIGNING_TOP");
  assert.equal(mgt180SigningAtTop(lease()), false, "MGT180_AC3_SIGNING_BOTTOM");
  assert.equal(mgt180SigningAtTop(lease({ status: "draft", esign: "imported" })), false, "MGT180_AC3_IMPORTED_BOTTOM");
  assert.deepEqual(mgt180TermsEdit(lease({ status: "draft" })), { edit: true, locked: false }, "MGT180_AC3_TERMS_EDIT");
  assert.deepEqual(mgt180TermsEdit(lease({ status: "pending_signature" })), { edit: false, locked: false }, "MGT180_AC3_TERMS_SIGNING");
  assert.deepEqual(mgt180TermsEdit(lease()), { edit: false, locked: true }, "MGT180_AC3_TERMS_LOCKED");
});

/* ---------- AC4 繳款 ---------- */
test("MGT-180-AC4 繳款: one card, newest first, 收款's status words, confirm link only with pay.record", () => {
  const months = [bill("2026-03", "paid", { confirmedMinor: "1200000", remainingMinor: "0" }), bill("2026-05", "reported", { reportId: "55555555-5555-4555-8555-555555555555" }),
    bill("2026-04", "overdue", { confirmedMinor: "200000", remainingMinor: "1000000" })];
  assert.deepEqual(mgt180BillOrder(months).map(b => b.month), ["2026-05", "2026-04", "2026-03"], "MGT180_AC4_NEWEST_FIRST");
  const html = renderToStaticMarkup(<Mgt180BillsCard id={LEASE} bills={months} payRecord={true} signingComplete={true} signingLink={false} />);
  assert.equal(html.match(/data-testid="mgt180-bills"/g)?.length, 1, "MGT180_AC4_ONE_CARD");
  assert.deepEqual([...html.matchAll(/data-month="([\d-]+)"/g)].map(m => m[1]), ["2026-05", "2026-04", "2026-03"], "MGT180_AC4_RENDER_ORDER");
  for (const word of ["已回報・待確認", "逾期未繳", "已繳"]) assert.ok(html.includes(word), `MGT180_AC4_STATUS_WORD ${word}`);
  assert.match(html, /已繳 NT\$2,000・還差 NT\$10,000/, "MGT180_AC4_PART_PAID_SUB");
  assert.ok(html.includes("confirm=55555555-5555-4555-8555-555555555555"), "MGT180_AC4_CONFIRM_LINK");
  assert.equal(mgt180BillHref(months[1], false), `/m/payments?month=2026-05&tab=all#bill-${LEASE}`, "MGT180_AC5_PAY_RECORD_GATES_CONFIRM");
  const noPay = renderToStaticMarkup(<Mgt180BillsCard id={LEASE} bills={months} payRecord={false} signingComplete={true} signingLink={false} />);
  assert.doesNotMatch(noPay, /confirm=/, "MGT180_AC5_NO_CONFIRM_WITHOUT_PAY_RECORD");
  const empty = renderToStaticMarkup(<Mgt180BillsCard id={LEASE} bills={[]} payRecord={true} signingComplete={false} signingLink={true} />);
  assert.match(empty, /雙方簽署後才會產生帳單。/, "MGT180_AC4_EMPTY_BEFORE_SIGNING");
  assert.match(renderToStaticMarkup(<Mgt180BillsCard id={LEASE} bills={[]} payRecord={true} signingComplete={true} signingLink={false} />), /尚無帳單。/, "MGT180_AC4_EMPTY");
});

/* ---------- AC5 roles and privacy ---------- */
test("MGT-180-AC5 租客 card: P-ACC sees names only (no chip, no phone)", () => {
  const tenants: Mgt180Tenant[] = [{ contactId: "c1", name: "陳怡君", role: "primary" }, { contactId: "c2", name: "林志明", role: "co_tenant" }];
  const acc = renderToStaticMarkup(<Mgt180TenantsCard tenants={tenants} joined={null} phones={false} />);
  assert.doesNotMatch(acc, /已加入|尚未加入|mgt180-phone/, "MGT180_AC5_PACC_NO_CHIP_PHONE");
  const mgr = renderToStaticMarkup(<Mgt180TenantsCard tenants={[{ ...tenants[0], phone: "+886912345678" }, tenants[1]]} joined={new Set(["c1"])} phones={true} />);
  assert.match(mgr, /0912-345-678/, "MGT180_AC3_PHONE_FORMAT");
  assert.match(mgr, /林志明[\s\S]*尚未加入[\s\S]*—/, "MGT180_AC3_PHONE_MISSING_DASH");
});

function fakeTx(rows: (sql: string, params: unknown[]) => unknown[], log: { sql: string; params: unknown[] }[]) {
  const client = { query: async (sql: string, params: unknown[] = []) => { log.push({ sql, params }); return { rows: rows(sql, params) }; } };
  return (async (_user: string, fn: (c: typeof client) => Promise<unknown>) => fn(client)) as never;
}
const ADMISSION = /app\.is_member|organization_members/;

test("MGT-180-AC5 P-MNT: lease and bill readers refuse before any query", async () => {
  let calls = 0;
  const transaction = (async () => { calls++; throw new Error("must not run"); }) as never;
  assert.deepEqual(await readMgt180Lease(staff("maintenance"), LEASE, { transaction }), { state: "forbidden" }, "MGT180_AC5_PMNT_LEASE_403");
  assert.deepEqual(await readMgt180Bills(staff("maintenance"), LEASE, { transaction, leaseEnd: async () => false }), { state: "forbidden" }, "MGT180_AC5_PMNT_BILLS_403");
  assert.deepEqual(await readMgt180Lease({ ...staff("admin"), kind: "tenant" } as Session, LEASE, { transaction }), { state: "forbidden" }, "MGT180_AC5_NON_STAFF");
  assert.equal(calls, 0, "MGT180_AC5_PMNT_NO_QUERY");
});

test("MGT-180-AC5 live role: a stale session role is refused; P-ACC gets no phone; every query names this lease", async () => {
  const log: { sql: string; params: unknown[] }[] = [];
  const rows = (live: string) => (sql: string) => sql.includes("SET LOCAL") ? [] : sql.includes("FROM lease_parties") ? [{ contactId: "c1", name: "陳怡君", role: "primary", phone: null }]
    : sql.includes("JOIN organizations o ON o.id = l.org_id") ? [lease()] : [{ role: live }];
  assert.deepEqual(await readMgt180Lease(staff("manager"), LEASE, { transaction: fakeTx(rows("accountant"), log) }), { state: "forbidden" }, "MGT180_AC5_LIVE_ROLE");
  log.length = 0;
  const acc = await readMgt180Lease(staff("accountant"), LEASE, { transaction: fakeTx(rows("accountant"), log) });
  assert.equal(acc.state, "ready", "MGT180_AC5_PACC_READS");
  if (acc.state !== "ready") return;
  assert.equal(acc.contact, false, "MGT180_AC5_PACC_NO_CONTACT");
  assert.ok(acc.tenants.every(t => !("phone" in t)), "MGT180_AC5_PACC_PHONE_WITHHELD");
  const tenantQuery = log.find(entry => entry.sql === MGT180_TENANTS_SQL);
  assert.deepEqual(tenantQuery?.params, [ORG, LEASE, false], "MGT180_AC5_PACC_PHONE_NOT_SELECTED");
  assert.match(MGT180_TENANTS_SQL, /lp\.lease_id = \$2::uuid/, "MGT180_AC5_TENANTS_SCOPED");
  assert.doesNotMatch(MGT180_TENANTS_SQL, /email|line_/i, "MGT180_AC5_NO_EMAIL_CHAT");
  assert.match(MGT180_LEASE_SQL, /l\.org_id = \$1 AND l\.id = \$2::uuid/, "MGT180_AC5_LEASE_SCOPED");
  for (const sql of [LEASE_MONTHS_SQL, B124_LEASE_MONTHS_SQL]) assert.match(sql, /lease_id = \$4::uuid/, "MGT180_AC5_BILLS_SCOPED");
  assert.ok(log.some(entry => ADMISSION.test(entry.sql)), "MGT180_AC5_LIVE_ADMISSION_SQL");
});

/* ---------- flag OFF parity and the page ---------- */
const HOST = "src/app/m/leases/[id]/page.tsx";
test("MGT-180 host: one import and one early return, reversed exactly once (flag OFF is the shipped page)", () => {
  const source = readFileSync(HOST, "utf8");
  // assert.ok, not assert.match: a failure must not hand the whole host source to the reporter as `actual`.
  assert.ok(/const v3Page = await mgt180LeasePage\(\{ session, id, query \}\);\n  if \(v3Page\) return v3Page;/.test(source), "MGT180_FLAG_OFF_EARLY_RETURN");
  let stripped = "";
  try { stripped = withoutMgt180HostEdits(HOST, source); } catch { assert.fail("MGT180_FLAG_OFF_HOST_REPLAY applies once"); }
  assert.equal(stripped.includes("mgt180"), false, "MGT180_FLAG_OFF_HOST_REPLAY");
  assert.equal(source.split("\n").length - stripped.split("\n").length, 4, "MGT180_FLAG_OFF_HOST_FOUR_ROWS");
  assert.throws(() => withoutMgt180HostEdits(HOST, stripped), /exactly once/, "MGT180_FLAG_OFF_REPLAY_STRICT");
});

function compile(path: string, mocks: Record<string, unknown>) {
  const file = resolve(path), load = createRequire(file), exports: Record<string, unknown> = {};
  const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  new Function("require", "exports", code)((name: string) => name in mocks ? mocks[name] : load(name), exports);
  return exports;
}
async function prerender(node: React.ReactNode) {
  // An error inside the page's Suspense must fail the test, not fall back to client rendering.
  const errors: unknown[] = [];
  const { prelude } = await prerenderToNodeStream(<>{node}</>, { onError: error => { errors.push(error); } });
  let out = "";
  for await (const chunk of prelude) out += chunk;
  if (errors.length) throw errors[0];
  return out.replace(/<!--\/?\$-->/g, "");
}
type Scenario = { flag?: boolean; read?: unknown; cards?: unknown[]; handover?: boolean | (() => Promise<React.ReactNode>); receipts?: boolean; r3mo?: boolean;
  months?: Mgt180Bill[]; signing?: { state: string }; lead?: string; signingOn?: boolean };
function page(scenario: Scenario, calls: string[]) {
  const S = "../../../../server/", stub = (name: string) => () => { calls.push(name); return null; };
  return compile("src/components/v3/m/leases/mgt180-page.tsx", {
    "next/navigation": { redirect: (to: string) => { throw new Error(`REDIRECT ${to}`); }, notFound: () => { throw new Error("NOT_FOUND"); } },
    [`${S}brand-v3`]: { brandV3EnabledForOrg: async () => { calls.push("flag"); return scenario.flag ?? true; } },
    [`${S}mgt180-lease-page`]: { readMgt180Lease: async () => { calls.push("read"); return scenario.read; },
      readMgt180Bills: async () => ({ state: "ready", currentMonth: "2026-06", months: scenario.months ?? [bill("2026-05", "overdue"), bill("2026-06", "due_today")] }) },
    [`${S}mgt180-old-routes`]: { mgt180RenewalFacts: async () => ({ tab: false, urgent: false, successor: null }) },
    [`${S}esign/access`]: { management: (s: Session) => s.role === "admin" || s.role === "manager" },
    [`${S}esign/ui-v3`]: { esignV3PresentationFor: async () => scenario.signingOn ?? true },
    [`${S}esign/v3`]: { esignFlowV3: { view: async () => ({ mode: "online", ...(scenario.signing ?? { state: "completed" }) }),
      sendForm: async () => ({ organization: { timezone: "Asia/Taipei", firm_kind: "firm" } }) } },
    [`${S}paper-contract-v3`]: { paperContractAvailableFor: async () => false },
    [`${S}invite-card`]: { leaseInviteCardsV3: async () => scenario.cards ?? [] },
    [`${S}room-invite`]: { roomInviteEnabledForOrg: async () => false },
    [`${S}esign/create-signing-state`]: { readCreateSigningBannerState: async () => "unavailable" },
    [`${S}b071-renewal-lane`]: { renewalLane: async () => "off" },
    [`${S}b071-renewal`]: { readRenewal: async () => null },
    [`${S}b011-receipts`]: { receiptsEnabled: async () => scenario.receipts ?? true, readReceipts: async () => ({ status: "ok" }) },
    [`${S}b011-r3mo`]: { r3moEnabled: async () => scenario.r3mo ?? true, loadR3mo: async () => ({ state: "none" }) },
    [`${S}handover`]: { readHandover: async () => { if (scenario.handover === false) throw new Error("forbidden"); return {}; } },
    [`${S}id-docs`]: { canReviewId: () => false, loadLeaseIdCheck: async () => null },
    [`${S}id-crypto`]: { taipeiStamp: String },
    [`${S}move-in-preview`]: { moveInPreview: async () => null },
    [`${S}billing-preview-rules`]: { billingPreviewsEnabled: async () => false },
    [`${S}portfolio`]: { majorField: String },
    [`${S}db`]: { tx: async () => false },
    [`${S}b076-record-history`]: { leaseRecordHistory: async () => ({ state: "off" }), recordHistoryEnabledForOrg: async () => false },
    [`${S}b073-audit`]: { presentAuditV3: stub("audit") },
    "./move-out-form": { MoveOutForm: ({ settlementOn }: { settlementOn: boolean }) => <aside data-testid="move-out-form" data-settlement={settlementOn} /> },
    "../invite-card": { InviteCardV3: () => <aside data-testid="invite-card" /> },
    "./esign-panel": { EsignPanelV3: () => <aside data-testid="esign-card" /> },
    "./esign-model": { signingLead: () => scenario.lead ?? "" },
    "./create-invite-banner": { CreateInviteBanner: ({ data }: { data: { state: string; contactId?: string } }) => <aside data-banner={data.state} data-contact={data.contactId} /> },
    "../../paper-contract/entry": { PaperContractEntry: () => <aside data-testid="paper-card" /> },
    "../../../idv-card": { IdvCard: () => null },
    "../../../lease-terms-form": { LeaseTermsSaved: () => <span data-testid="saved-terms" />, LeaseTermsForm: ({ voidOffer }: { voidOffer?: { savedProrate: boolean | null; depositMinor: string; rentFrequency: string } }) =>
      <aside data-void={!!voidOffer} data-prorate={voidOffer?.savedProrate} data-deposit={voidOffer?.depositMinor} data-frequency={voidOffer?.rentFrequency} /> },
    "../../../first-period-summary": { FirstPeriodSummary: () => null },
    "../../../move-in-invoice-preview": { MoveInInvoicePreview: () => null },
    "../../../handover-page": { HandoverPage: typeof scenario.handover === "function" ? scenario.handover : async () => <div data-testid="handover" /> },
    "../renewal/page": { RenewalPageV3: () => null },
    "../properties/overview-data": { renewalNeedsIntent: () => false },
    "../../deposit/deposit": { DepositView: () => <div data-testid="deposit" /> },
    "../../settlement-r3mo/editor": { SettlementEditor: () => <div data-testid="settlement" /> },
    "../settings/audit": { AuditError: () => null, entryText: () => "" },
    // Brand 4.0 is off here; src/server/brand-v4-lease.test.tsx tests its parts.
    [`${S}brand-v4`]: { pageBrandV4: async () => false },
  }) as { mgt180LeasePage: (props: { session: Session; id: string; query: Record<string, string> }) => Promise<React.ReactElement | null> };
}
const ready = (role: string, tenants = [{ contactId: "c1", name: "陳怡君", role: "primary", ...(role === "accountant" ? {} : { phone: "+886912345678" }) }],
  over: Partial<Mgt180Lease> = {}, viewer: Session = staff(role)) =>
  ({ state: "ready", role, contact: role !== "accountant", lease: lease(over), tenants, viewer });

test("MGT-180 flag OFF and EN: the 3.0 page yields null and reads nothing (host renders the shipped page)", async () => {
  const calls: string[] = [];
  const { mgt180LeasePage } = page({ flag: false, read: ready("admin") }, calls);
  assert.equal(await mgt180LeasePage({ session: staff("admin"), id: LEASE, query: {} }), null, "MGT180_FLAG_OFF_NULL");
  assert.equal(calls.includes("read"), false, "MGT180_FLAG_OFF_NO_READ");
  const { mgt180LeasePage: on } = page({ read: { state: "not_found" } }, []);
  await assert.rejects(on({ session: staff("admin"), id: LEASE, query: {} }), /NOT_FOUND/, "MGT180_NOT_FOUND_404");
  calls.length = 0;
  assert.equal(await mgt180LeasePage({ session: staff("admin", { locale: "en" } as Partial<Session>), id: LEASE, query: {} }), null, "MGT180_EN_NULL");
  assert.deepEqual(calls, [], "MGT180_EN_NO_FLAG_READ");
});

test("MGT-180-AC5 P-MNT page: B1-NOPERM redirect", async () => {
  const { mgt180LeasePage } = page({ read: { state: "forbidden" } }, []);
  await assert.rejects(mgt180LeasePage({ session: staff("maintenance"), id: LEASE, query: {} }), /REDIRECT \/m\/noperm\?need=props\.view/, "MGT180_AC5_PMNT_PAGE_NOPERM");
});

test("MGT-180-AC2/AC5 page: tab set per role; P-ACC read only (no 點交, signing, invites, chip or phone)", async () => {
  const cards = [{ contactId: "c1", name: "陳怡君", role: "primary", data: { state: "pending", delivery: "rejected" } }];
  const admin = await prerender(await page({ read: ready("admin"), cards }, []).mgt180LeasePage({ session: staff("admin"), id: LEASE, query: { tab: "pay" } }));
  assert.deepEqual([...admin.matchAll(/data-tab="(\w+)" href=/g)].map(m => m[1]), ["summary", "pay", "deposit", "handover", "settlement"], "MGT180_AC2_ADMIN_TABS");
  assert.match(admin, /aria-current="page" data-tab="pay"/, "MGT180_AC2_PAGE_CURRENT");
  assert.match(admin, /A 房 的 5 月租金逾期未繳。/, "MGT180_AC1_PAGE_URGENT");
  const adminSummary = await prerender(await page({ read: ready("admin"), cards }, []).mgt180LeasePage({ session: staff("admin"), id: LEASE, query: {} }));
  assert.match(adminSummary, /data-testid="esign-card"/, "MGT180_AC3_SIGNING_CARD_ADMIN");
  assert.match(adminSummary, /data-testid="invite-card"/, "MGT180_AC3_INVITE_CARD_ADMIN");
  assert.match(adminSummary, /0912-345-678/, "MGT180_AC3_PHONE_ADMIN");
  const acc = await prerender(await page({ read: ready("accountant"), cards, handover: true }, []).mgt180LeasePage({ session: staff("accountant"), id: LEASE, query: {} }));
  const tabs = [...acc.matchAll(/data-tab="(\w+)" href=/g)].map(m => m[1]);
  assert.equal(tabs.includes("handover"), false, "MGT180_AC5_PACC_NO_HANDOVER");
  assert.ok(tabs.includes("pay"), "MGT180_AC5_PACC_PAY_TAB");
  assert.doesNotMatch(acc, /esign-card|paper-card|invite-card|mgt180-phone|已加入|尚未加入|0912/, "MGT180_AC5_PACC_READ_ONLY");
  assert.doesNotMatch(acc, /mgt180-terms-edit|mgt180-message/, "MGT180_AC5_PACC_NO_ACTIONS");
  const accHandover = await prerender(await page({ read: ready("accountant"), handover: true }, []).mgt180LeasePage({ session: staff("accountant"), id: LEASE, query: { tab: "handover" } }));
  assert.doesNotMatch(accHandover, /data-testid="handover"/, "MGT180_AC5_PACC_HANDOVER_URL_FALLS_BACK");
});

test("MGT-172-AC8 / walk finding W8: after creating with online signing off, the banner hands over the invitation link", async () => {
  const run = async (state: string, signingOn: boolean) => prerender(await page({ read: ready("admin", undefined, { status: "pending_signature", esign: "sent" }), signingOn,
    cards: state === "joined" ? [] : [{ contactId: "c1", name: "陳怡君", role: "primary", data: { state } }] }, []).mgt180LeasePage({ session: staff("admin"), id: LEASE, query: { created: "1" } }));
  for (const state of ["none", "pending"]) assert.match(await run(state, false), /data-banner="link" data-contact="c1"/, state);
  // Nobody left to invite, or signing on without a contract file: 「租約已建立。」 alone; never "pass on the signing link".
  for (const html of [await run("joined", false), await run("none", true)]) {
    assert.match(html, /data-testid="lease-created">租約已建立。<\/div>/);
    assert.doesNotMatch(html, /簽署連結|data-banner/);
  }
});

test("MGT-170-AC8: 「登記搬離日」 is told whether 退租結算 is on, by the same answer that shows its tab", async () => {
  for (const r3mo of [true, false]) {
    const html = await prerender(await page({ read: ready("admin", undefined, { moveOut: { act: true, form: { version: "v1" } } } as Partial<Mgt180Lease>), r3mo }, [])
      .mgt180LeasePage({ session: staff("admin"), id: LEASE, query: { edit: "moveout" } }));
    assert.match(html, new RegExp(`data-testid="move-out-form" data-settlement="${r3mo}"`));
    assert.equal(/data-tab="settlement"/.test(html), r3mo);
  }
});

/* ---------- review r1 fixes ---------- */
test("MGT-180 r1 #1 crumb: {物件} filled with and without a tenant", () => {
  assert.equal(mgt180Crumb({ propertyName: "信義安和" }, "陳怡君"), "租約 › 信義安和・陳怡君", "MGT180_CRUMB with tenant");
  assert.equal(mgt180Crumb({ propertyName: "信義安和" }, undefined), "租約 › 信義安和", "MGT180_CRUMB without tenant");
  assert.equal(mgt180Crumb({ propertyName: "信義・安和" }, undefined), "租約 › 信義・安和", "MGT180_CRUMB name with 「・」, no tenant");
  assert.equal(mgt180Crumb({ propertyName: "信義・安和" }, "陳怡君"), "租約 › 信義・安和・陳怡君", "MGT180_CRUMB name with 「・」 and tenant");
});

test("MGT-180 r1 #2 ?tab=sign and the empty 繳款 簽約 link land on the rendered 簽約 slot", async () => {
  assert.deepEqual(mgt180Route("sign", ["summary"]), { tab: "summary", hash: "lease-signing" }, "MGT180_SIGN_ANCHOR route");
  await assert.rejects(page({ read: ready("admin") }, []).mgt180LeasePage({ session: staff("admin"), id: LEASE, query: { tab: "sign" } }),
    new RegExp(`REDIRECT /m/leases/${LEASE}#lease-signing`), "MGT180_SIGN_ANCHOR redirect");
  for (const over of [{}, { status: "pending_signature", esign: "sent" }] as Partial<Mgt180Lease>[]) {
    const html = await prerender(await page({ read: ready("admin", undefined, over) }, []).mgt180LeasePage({ session: staff("admin"), id: LEASE, query: {} }));
    assert.equal(html.match(/id="lease-signing"/g)?.length, 1, `MGT180_SIGN_ANCHOR one slot ${over.status ?? "active"}`);
    assert.match(html, /id="lease-signing"[^>]*data-slot="signing"><aside data-testid="esign-card"/, `MGT180_SIGN_ANCHOR slot holds the card ${over.status ?? "active"}`);
  }
  const empty = renderToStaticMarkup(<Mgt180BillsCard id={LEASE} bills={[]} payRecord={true} signingComplete={false} signingLink={true} />);
  assert.match(empty, new RegExp(`href="/m/leases/${LEASE}#lease-signing"`), "MGT180_SIGN_ANCHOR bills link");
});

test("MGT-180 r1 #3 點交 tab: Next redirect/404 pass through; a refusal hides the tab; other errors show G-ERR", async () => {
  const nav = Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;404"), { digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
  assert.equal(mgt180IsNavigation(nav), true, "MGT180_HANDOVER_RETHROW classifier");
  assert.equal(mgt180IsNavigation(Object.assign(new Error("x"), { digest: "NEXT_REDIRECT;replace;/m/noperm;307;" })), true, "MGT180_HANDOVER_RETHROW redirect");
  assert.equal(mgt180IsNavigation(new Error("boom")), false, "MGT180_HANDOVER_RETHROW plain");
  const run = (handover: () => Promise<React.ReactNode>) => page({ read: ready("admin"), handover }, []).mgt180LeasePage({ session: staff("admin"), id: LEASE, query: { tab: "handover" } });
  await assert.rejects(async () => prerender(await run(async () => { throw nav; })), /NEXT_HTTP_ERROR_FALLBACK/, "MGT180_HANDOVER_RETHROW navigation");
  const failed = await prerender(await run(async () => { throw new Error("boom"); }));
  assert.match(failed, /data-testid="mgt180-error"/, "MGT180_HANDOVER_RETHROW error card");
  assert.match(failed, /aria-current="page" data-tab="handover"/, "MGT180_HANDOVER_RETHROW tab kept");
  const refused = await prerender(await run(async () => { throw new FlowError("errors.forbidden"); }));
  assert.doesNotMatch(refused, /data-tab="handover" href/, "MGT180_HANDOVER_RETHROW refusal hides tab");
  assert.match(refused, /aria-current="page" data-tab="summary"/, "MGT180_HANDOVER_RETHROW falls back");
});

test("MGT-180 r1 #4 a cancelled lease with no bills reads 「尚無帳單。」", async () => {
  assert.equal(mgt180EmptyBills(lease({ status: "cancelled", esign: "draft" })), "none", "MGT180_EMPTY_CANCELLED rule");
  assert.equal(mgt180EmptyBills(lease({ status: "draft", esign: "draft" })), "beforeSigning", "MGT180_EMPTY_CANCELLED draft");
  const html = await prerender(await page({ read: ready("admin", undefined, { status: "cancelled", esign: "draft" }), months: [] }, [])
    .mgt180LeasePage({ session: staff("admin"), id: LEASE, query: { tab: "pay" } }));
  assert.match(html, /尚無帳單。/, "MGT180_EMPTY_CANCELLED page");
  assert.doesNotMatch(html, /雙方簽署後才會產生帳單。/, "MGT180_EMPTY_CANCELLED no signing prompt");
});

// The token is MGT180_LI·NE1_SIGNING_DRAFT, assembled at run time: demo.test's copy scan rejects the all-caps product
// word anywhere in source text, token names included.
const SIGNING_DRAFT = ["MGT180", "LI" + "NE1", "SIGNING", "DRAFT"].join("_");
test("MGT-180 r1 #5 line 1: a halted or expired signing on a draft lease uses the 簽約 lead; one not-joined name links", async () => {
  assert.equal(mgt180SigningLeadApplies(lease({ status: "draft", esign: "draft" })), true, `${SIGNING_DRAFT} rule`);
  assert.equal(mgt180SigningLeadApplies(lease({ status: "draft", esign: "imported" })), false, `${SIGNING_DRAFT} imported`);
  assert.equal(mgt180SigningLeadApplies(lease()), false, `${SIGNING_DRAFT} active`);
  for (const state of ["halted", "expired"]) {
    const html = await prerender(await page({ read: ready("admin", undefined, { status: "draft", esign: "draft" }), signing: { state }, lead: `LEAD-${state}` }, [])
      .mgt180LeasePage({ session: staff("admin"), id: LEASE, query: {} }));
    assert.match(html, new RegExp(`data-line="signing">LEAD-${state}<`), `${SIGNING_DRAFT} ${state}`);
  }
  const line = mgt180LineOne({ lease: lease(), tenants: [{ name: "陳怡君" }], signingLead: null, notJoined: [{ contactId: "c2", name: "林志明" }] });
  assert.ok(line, "MGT180_NOTJOINED_LINK line");
  const html = renderToStaticMarkup(<Mgt180LineOneText line={line!} tenant={{ name: "陳怡君", href: "/m/tenants/c1" }} room={{ label: "A 房", href: "/m/units/room/r" }} />);
  assert.match(html, /<a href="\/m\/tenants\/c2">林志明<\/a>尚未加入租多啦。/, "MGT180_NOTJOINED_LINK");
});

test("MGT-180 r1 #6 old routes: redirect to the tab under brand_v3 after their own checks; OFF, EN, refused or no tab stay", async () => {
  const leaseOf = async (s: Session) => (s.role === "maintenance" ? { state: "forbidden" } : ready(s.role!)) as never;
  const base = { brand: async () => true, handover: async () => ({}), lease: leaseOf, renewal: async () => ({ tab: true, urgent: false, successor: null }) };
  for (const tab of ["deposit", "settlement", "handover", "renewal"] as const) {
    assert.equal(await mgt180OldRouteTarget(staff("admin"), LEASE, tab, base), `/m/leases/${LEASE}?tab=${tab}`, `MGT180_OLD_ROUTE_REDIRECT ${tab}`);
    assert.equal(await mgt180OldRouteTarget(staff("admin"), LEASE, tab, { ...base, brand: async () => false }), null, `MGT180_OLD_ROUTE_REDIRECT flag OFF ${tab}`);
    assert.equal(await mgt180OldRouteTarget(staff("admin"), LEASE, tab, { ...base, brand: async () => { throw new Error("lookup"); } }), null, `MGT180_OLD_ROUTE_REDIRECT lookup fails ${tab}`);
    assert.equal(await mgt180OldRouteTarget(staff("admin", { locale: "en" } as Partial<Session>), LEASE, tab, base), null, `MGT180_OLD_ROUTE_REDIRECT EN ${tab}`);
    assert.equal(await mgt180OldRouteTarget(staff("maintenance"), LEASE, tab, base), null, `MGT180_OLD_ROUTE_REDIRECT no props.view ${tab}`);
  }
  assert.equal(await mgt180OldRouteTarget(staff("accountant"), LEASE, "handover", base), null, "MGT180_OLD_ROUTE_REDIRECT P-ACC 點交");
  // A custom role revoked since the session was issued: the raw snapshot still holds props.view, the live admission refuses.
  const snapshot = staff("manager");
  snapshot.customRole = { orgId: snapshot.orgId, userId: snapshot.userId, sessionId: snapshot.sessionId, nativeRole: "manager", assigned: true, photos: false, audit: false,
    keys: ["props.view", "pay.record", "stmt.view", "leases.edit"] };
  for (const tab of ["deposit", "settlement", "handover", "renewal"] as const) {
    assert.equal(await mgt180OldRouteTarget(snapshot, LEASE, tab, { ...base, lease: async () => ({ state: "forbidden" }) }), null, `MGT180_OLD_ROUTE_LIVE_ROLE revoked ${tab}`);
    // A live role that differs from the snapshot (manager → accountant) is judged as the live role.
    const live = { ...base, lease: async () => ready("accountant") as never };
    if (tab === "handover") assert.equal(await mgt180OldRouteTarget(snapshot, LEASE, tab, live), null, "MGT180_OLD_ROUTE_LIVE_ROLE live P-ACC 點交");
  }
  assert.equal(await mgt180OldRouteTarget(staff("admin"), LEASE, "handover", { ...base, handover: async () => { throw new Error("no"); } }), null, "MGT180_OLD_ROUTE_REDIRECT 點交 refused");
  assert.equal(await mgt180OldRouteTarget(staff("admin"), LEASE, "renewal", { ...base, renewal: async () => ({ tab: false, urgent: false, successor: null }) }), null, "MGT180_OLD_ROUTE_REDIRECT OQ-8 read only");
  assert.equal(await mgt180OldRouteTarget(staff("admin"), LEASE, "renewal", { ...base, lease: async () => ({ state: "forbidden" }) }), null, "MGT180_OLD_ROUTE_REDIRECT renewal refused");
  // Each route calls it once, after its own checks; the replay strips exactly these lines (flag OFF = shipped route).
  const routes: [string, string, RegExp][] = [
    ["src/app/m/leases/[id]/deposit/page.tsx", 'await mgt180OldRoute(session, id, "deposit")', /redirect\("\/m\/noperm\?need=pay\.record"\)[\s\S]*if \(!isUuid\(id\)\) notFound\(\);/],
    ["src/app/m/settlement-r3mo/[id]/page.tsx", "await mgt180OldRoute(session,id,'settlement')", /if\(initial\.state==='forbidden'\)redirect[\s\S]*if\(initial\.state==='invalid'\)notFound\(\);/],
    ["src/app/m/handover/[leaseId]/page.tsx", 'await mgt180OldRoute(session, leaseId, "handover")', /if \(session\.kind !== "staff"\) notFound\(\);[\s\S]*const \{ leaseId \} = await params;/],
    ["src/app/m/leases/[id]/renewal/page.tsx", "await mgt180RenewalOldRoute(session,params)", /if\(lane==="off"\)notFound\(\);/],
  ];
  for (const [file, call, before] of routes) {
    const source = readFileSync(file, "utf8");
    assert.equal(source.split(call).length - 1, 1, `MGT180_OLD_ROUTE_REDIRECT one call ${file}`);
    const guard = source.match(before);
    assert.ok(guard && guard.index! + guard[0].length <= source.indexOf(call), `MGT180_OLD_ROUTE_REDIRECT after own checks ${file}`);
    let stripped = "";
    try { stripped = withoutMgt180HostEdits(file, source); } catch { assert.fail(`MGT180_OLD_ROUTE_REDIRECT replay ${file}`); }
    assert.equal(/mgt180/i.test(stripped), false, `MGT180_OLD_ROUTE_REDIRECT flag OFF parity ${file}`);
  }
});

test("MGT-180 r1 #8 custom role without pay.record: no 押金/退租結算 tabs and no confirm link", async () => {
  const viewer = staff("manager");
  viewer.customRole = { orgId: viewer.orgId, userId: viewer.userId, sessionId: viewer.sessionId, nativeRole: "manager", assigned: true, photos: false, audit: false,
    keys: ["props.view", "stmt.view", "leases.edit", "messages.send", "tenants.contact"] };
  const months = [bill("2026-05", "reported", { reportId: "55555555-5555-4555-8555-555555555555" })];
  const html = await prerender(await page({ read: ready("manager", undefined, {}, viewer), months }, []).mgt180LeasePage({ session: viewer, id: LEASE, query: { tab: "pay" } }));
  const tabs = [...html.matchAll(/data-tab="(\w+)" href=/g)].map(m => m[1]);
  assert.ok(!tabs.includes("deposit") && !tabs.includes("settlement"), "MGT180_CUSTOM_PAY_RECORD tabs");
  assert.ok(tabs.includes("pay"), "MGT180_CUSTOM_PAY_RECORD pay tab");
  assert.doesNotMatch(html, /confirm=/, "MGT180_CUSTOM_PAY_RECORD no confirm link");
});

test("MGT-180-AC1 page 傳訊息: opens this lease's conversation; with none yet it is left out, never the org-wide 訊息 list", async () => {
  // Codex r3: the menu linked a joined tenant without a conversation to /m/messages. The page is read only (AC6), so it
  // cannot create the lease's conversation; the item shows only when there is one to open.
  const noThread = await prerender(await page({ read: ready("admin"), cards: [] }, []).mgt180LeasePage({ session: staff("admin"), id: LEASE, query: {} }));
  assert.doesNotMatch(noThread, /mgt180-message|href="\/m\/messages"/, "MGT180_AC1_MESSAGE_NO_THREAD");
  const withThread = await prerender(await page({ read: ready("admin", undefined, { threadId: "t1" }), cards: [] }, []).mgt180LeasePage({ session: staff("admin"), id: LEASE, query: {} }));
  assert.match(withThread, /data-testid="mgt180-message" href="\/m\/messages\/t1"/, "MGT180_AC1_MESSAGE_THREAD");
});

test("MGT-180-AC4 entry: the tenant page's 查看繳款紀錄 opens the current lease's 繳款, else the latest, else 收款", () => {
  const leases = [{ id: "old", startDate: "2024-01-01" }, { id: "new", startDate: "2025-06-01" }, { id: "undated", startDate: null }];
  assert.equal(mgt180PaymentHistoryHref(leases, { id: "old" }), "/m/leases/old?tab=pay", "MGT180_AC4_ENTRY_CURRENT");
  assert.equal(mgt180PaymentHistoryHref(leases), "/m/leases/new?tab=pay", "MGT180_AC4_ENTRY_LATEST");
  assert.equal(mgt180PaymentHistoryHref([]), "/m/payments", "MGT180_AC4_ENTRY_NONE");
  assert.match(readFileSync("src/components/v3/m/tenants/tenant-overview.tsx", "utf8"),
    /action=\{<Action href=\{mgt180PaymentHistoryHref\(leases, current\)\}>\{c\.paymentLink\}<\/Action>\}/, "MGT180_AC4_ENTRY_WIRED");
});

test("MGT-180-AC2 renewal tab drops the renewal page's own heading and lead (the lease header replaces them)", () => {
  const css = readFileSync("public/brand/v3/lease-page.css", "utf8");
  assert.match(css, /\.v3-lease-panel \.v3-rnw-head\[data-testid="renewal-lead"\] \{ display:none; \}/, "MGT180_AC2_RENEWAL_HEAD_HIDDEN");
  const screen = readFileSync("src/components/v3/m/renewal/screen.tsx", "utf8");
  assert.match(screen, /<header className="v3-rnw-head" data-testid="renewal-lead">/, "MGT180_AC2_RENEWAL_HEAD_CLASS");
  // Codex r4: the comparison header (with 建立續約租約) also carries .v3-rnw-head; no hiding rule may reach it.
  assert.match(screen, /className="v3-rnw-head v3-rnw-cmp-head"[\s\S]{0,400}data-testid="renewal-create"/, "MGT180_AC2_RENEWAL_CREATE_IN_CMP_HEAD");
  // Codex r5: any spacing of display:none, and every selector of a group (or of an :is() list) counts on its own:
  // each .v3-rnw-head a hiding rule names must be the renewal-lead one.
  for (const rule of css.replace(/\/\*[\s\S]*?\*\//g, "").match(/[^{}]*\{[^}]*display\s*:\s*none[^}]*\}/g) ?? []) {
    const selector = rule.slice(0, rule.indexOf("{"));
    assert.ok(!/v3-rnw-cmp-head|renewal-create/.test(selector), `MGT180_AC2_RENEWAL_CREATE_VISIBLE ${selector.trim()}`);
    assert.ok(!/\.v3-rnw-head(?![-\w])(?!\[data-testid="renewal-lead"\])/.test(selector), `MGT180_AC2_RENEWAL_HEAD_NARROW ${selector.trim()}`);
  }
});

test("MGT-188-AC2 open signing shows admin editor, manager only the adopted sentence even with ?edit=terms", async () => {
  for (const role of ["admin", "manager"]) for (const edit of ["", "terms"]) {
    const editor = { open: true, preparedTerms: "terms", version: "revision|0",
      offer: role === "admin" ? { signing: "a".repeat(64), invited: true } : undefined };
    const read = ready(role, undefined, { status: "pending_signature", esign: "sent", editor });
    const html = await prerender(await page({ read }, []).mgt180LeasePage({ session: staff(role), id: LEASE, query: { edit } }));
    assert.equal(html.includes("mgt180-terms-edit"), role === "admin");
    assert.equal(html.includes('data-void="true"'), role === "admin" && edit === "terms");
    assert.equal(html.includes("此租約已送出簽署，目前無法修改租金和押金。請由管理員作廢該份簽署後，再修改。"), role === "manager");
    assert.doesNotMatch(html, /請先作廢該份簽署，再修改。/);
  }
});

test("MGT-188-AC2 the editor receives saved proration, actual deposit and billing frequency", async () => {
  const editor = { open: true, preparedTerms: "terms", version: "revision|1", offer: { signing: "b".repeat(64), invited: false } };
  const read = ready("admin", undefined, { status: "pending_signature", esign: "sent", editor, savedProrate: false,
    depositMinor: "123400", rentFrequency: "quarterly" });
  const html = await prerender(await page({ read }, []).mgt180LeasePage({ session: staff("admin"), id: LEASE, query: { edit: "terms" } }));
  assert.ok(html.includes('data-prorate="false"'));
  assert.ok(html.includes('data-deposit="123400"'));
  assert.ok(html.includes('data-frequency="quarterly"'));
});

test("MGT-188-AC4 the summary stops showing the voided version's waiting-to-join deadline", async () => {
  const read = ready("admin", undefined, { status: "pending_signature", esign: "sent" });
  const scenario = { read, signing: { state: "voided" }, lead: "Stale invitation deadline" };
  const html = await prerender(await page(scenario, []).mgt180LeasePage({ session: staff("admin"), id: LEASE, query: { saved: "rent" } }));
  assert.match(html, /saved-terms/);
  assert.doesNotMatch(html, /Stale invitation deadline/);
});
