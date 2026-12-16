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
import { MGT180_TABS, mgt180BillHref, mgt180BillOrder, mgt180CanMessage, mgt180LineOne, mgt180LineTwo, mgt180Route, mgt180SigningAtTop,
  mgt180Tabs, mgt180TermsEdit, mgt180Title } from "./mgt180-rules";
import { Mgt180BillsCard, Mgt180Header, Mgt180TenantsCard } from "./mgt180-view";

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
  assert.deepEqual(mgt180Route("sign", ["summary"]), { tab: "summary", hash: "esign" }, "MGT180_AC2_SIGN_TO_SUMMARY");
  assert.deepEqual(mgt180Route("msg", ["summary"]), { tab: "summary", thread: true }, "MGT180_AC2_MSG");
  assert.deepEqual(mgt180Route("deposit", ["summary", "pay"]), { tab: "summary" }, "MGT180_AC2_HIDDEN_TAB_FALLBACK");
  assert.deepEqual(mgt180Route(undefined, ["summary"]), { tab: "summary" }, "MGT180_AC2_DEFAULT");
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
  const one = (over: Partial<Mgt180Lease>, signingLead: string | null = null, notJoined: string[] = [], t = tenants) => mgt180LineOne({ lease: lease(over), tenants: t, signingLead, notJoined });
  assert.equal(one({ status: "cancelled" })?.text, "此租約已取消。", "MGT180_AC1_L1_CANCELLED");
  assert.equal(one({ status: "terminated", terminatedOn: "2026-05-01" })?.text, "此租約已於 2026-05-01 提前終止。", "MGT180_AC1_L1_TERMINATED");
  assert.equal(one({ status: "ended", movedOutOn: "2026-05-02" })?.text, "{姓名}已於 2026-05-02 搬離{房間}。", "MGT180_AC1_L1_ENDED");
  assert.equal(one({ status: "pending_signature", esign: "sent" }, "等待陳怡君簽署。")?.kind, "signing", "MGT180_AC1_L1_SIGNING");
  assert.equal(one({ status: "active" }, null, ["陳怡君"])?.text, "陳怡君尚未加入租多啦。", "MGT180_AC1_L1_NOT_JOINED");
  assert.equal(one({ status: "active" }, null, ["陳怡君", "林志明"])?.text, "2 位租客尚未加入租多啦。", "MGT180_AC1_L1_NOT_JOINED_MANY");
  assert.equal(one({ status: "draft", esign: "draft" }, null, [], [])?.text, "此租約尚未指定租客。", "MGT180_AC1_L1_NO_TENANT");
  assert.equal(one({ status: "draft", esign: "draft" })?.text, "此租約尚未送出簽署。", "MGT180_AC1_L1_NOT_SENT");
  assert.equal(one({ endDate: "2026-06-01" })?.text, "{姓名}住{房間}，租約已於 2026-06-01 到期。", "MGT180_AC1_L1_ACTIVE_PAST");
  assert.equal(one({})?.text, "{姓名}住{房間}，租約到 2026-12-31。", "MGT180_AC1_L1_ACTIVE");
  assert.equal(one({ startDate: "2026-07-01" })?.kind, "future", "MGT180_AC1_L1_FUTURE");
  assert.equal(one({ esign: "imported" }, "lead", ["陳怡君"])?.kind, "active", "MGT180_AC1_L1_IMPORTED_SKIPS_4_7");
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
  const { prelude } = await prerenderToNodeStream(<>{node}</>);
  let out = "";
  for await (const chunk of prelude) out += chunk;
  return out.replace(/<!--\/?\$-->/g, "");
}
type Scenario = { flag?: boolean; read?: unknown; cards?: unknown[]; handover?: boolean; receipts?: boolean; r3mo?: boolean };
function page(scenario: Scenario, calls: string[]) {
  const S = "../../../../server/", stub = (name: string) => () => { calls.push(name); return null; };
  return compile("src/components/v3/m/leases/mgt180-page.tsx", {
    "next/navigation": { redirect: (to: string) => { throw new Error(`REDIRECT ${to}`); }, notFound: () => { throw new Error("NOT_FOUND"); } },
    [`${S}brand-v3`]: { brandV3EnabledForOrg: async () => { calls.push("flag"); return scenario.flag ?? true; } },
    [`${S}mgt180-lease-page`]: { readMgt180Lease: async () => { calls.push("read"); return scenario.read; },
      readMgt180Bills: async () => ({ state: "ready", currentMonth: "2026-06", months: [bill("2026-05", "overdue"), bill("2026-06", "due_today")] }) },
    [`${S}esign/access`]: { management: (s: Session) => s.role === "admin" || s.role === "manager" },
    [`${S}esign/ui-v3`]: { esignV3PresentationFor: async () => true },
    [`${S}esign/v3`]: { esignFlowV3: { view: async () => ({ mode: "online", state: "completed" }), sendForm: async () => ({}) } },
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
    "../invite-card": { InviteCardV3: () => <aside data-testid="invite-card" /> },
    "./esign-panel": { EsignPanelV3: () => <aside data-testid="esign-card" /> },
    "./esign-model": { signingLead: () => "" },
    "./create-invite-banner": { CreateInviteBanner: () => null },
    "../../paper-contract/entry": { PaperContractEntry: () => <aside data-testid="paper-card" /> },
    "../../../idv-card": { IdvCard: () => null },
    "../../../lease-terms-form": { LeaseTermsForm: () => null },
    "../../../first-period-summary": { FirstPeriodSummary: () => null },
    "../../../move-in-invoice-preview": { MoveInInvoicePreview: () => null },
    "../../../handover-page": { HandoverPage: async () => <div data-testid="handover" /> },
    "../renewal/page": { RenewalPageV3: () => null },
    "../properties/overview-data": { renewalNeedsIntent: () => false },
    "../../deposit/deposit": { DepositView: () => <div data-testid="deposit" /> },
    "../../settlement-r3mo/editor": { SettlementEditor: () => <div data-testid="settlement" /> },
    "../settings/audit": { AuditError: () => null, entryText: () => "" },
  }) as { mgt180LeasePage: (props: { session: Session; id: string; query: Record<string, string> }) => Promise<React.ReactElement | null> };
}
const ready = (role: string, tenants = [{ contactId: "c1", name: "陳怡君", role: "primary", ...(role === "accountant" ? {} : { phone: "+886912345678" }) }]) =>
  ({ state: "ready", role, contact: role !== "accountant", lease: lease(), tenants, viewer: staff(role) });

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
