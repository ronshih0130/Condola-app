// MGT-218: a repair cost is booked for whoever is chosen, once, by the button or by the draft. Real writers, form actions and pages on a
// disposable clone, up to the owner's report and both income reports. Only the request's cookies are test ones.
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import React from "react";
import { prerenderToNodeStream } from "react-dom/static";
import ExpensePage from "../app/m/expenses/[id]/page";
import StaffRepairPage from "../app/m/tickets/[id]/page";
import TenantRepairPage from "../app/t/repair/page";
import VendorPage from "../app/v/[token]/page";
import { actionConfirmVendor } from "./actions";
import { actionApproveExpense, actionVoidExpense } from "./auth-actions";
import { incomeExpenseExportData } from "./b3-income-report";
import { buildStoredConsent } from "./consent";
import { query, tx } from "./db";
import { generateStatement } from "./domain";
import { approveExpense, updateExpense, voidExpense } from "./expenses";
import { ORG_ID, USERS } from "./ids";
import { loadIncomeExpense } from "./income-expense";
import { closeStatus, monthCloseReadiness } from "./b3-month-close";
import { ticketDetail } from "./queries";
import { saveRepairRecord } from "./repairs";
import { getSession } from "./session";
import { calculateStatement } from "./statement-calculation";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { confirmVendorCost, loadVendorDispatch, loadVendorJob, submitVendorReport } from "./vendor-repair";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
const spies: { mock: { restore(): void } }[] = [], jar = new Map<string, string>();
const runtime = globalThis as typeof globalThis & { React?: typeof React }, previousReact = runtime.React;
const staffOf = (role: "admin" | "accountant"): Session => ({ userId: USERS[role], sessionId: randomUUID(), email: `${role}@example.invalid`, name: "Synthetic", kind: "staff", role,
  orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null });
const admin = staffOf("admin"), accountant = staffOf("accountant");
const cookies: Record<string, string> = {};
/** This month and the next one, and today, in Taipei. */
let now: string, next: string, today: string, company: string;

const one = async (sql: string, values: unknown[] = []) => (await query<{ v: string }>(sql, values)).rows[0]?.v;
const insert = (sql: string, values: unknown[]) => one(`${sql} RETURNING id::text AS v`, values);
const refused = (key: string) => (error: unknown) => (error as { key?: string }).key === key;

async function signIn(userId: string, sessionId: string, source: "signup" | "portal") {
  const token = randomUUID(), consent = buildStoredConsent(source);
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 day')", [sessionId, userId, createHash("sha256").update(token).digest("hex")]);
  await query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
    [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  return token;
}
const as = (token: string, role: "staff" | "tenant") => { jar.clear(); jar.set("condola_session", token); jar.set("condola_org", ORG_ID); jar.set("condola_portal_role", role); };
const brand = (v3: boolean) => query("UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object('brand_v3',$2::boolean) WHERE id=$1", [ORG_ID, v3]);

test.before(async () => {
  clone = await cloneTestDatabase();
  runtime.React = React;
  cookies.admin = await signIn(admin.userId, admin.sessionId, "signup");
  cookies.accountant = await signIn(accountant.userId, accountant.sessionId, "signup");
  await query(`UPDATE organizations SET plan_tier='beta',feature_flags=feature_flags||'{"vendor_dispatch":true,"vendor_link":true,"brand_v2":true,"brand_v3":true,"vendor_job_v3":true,"repair_approvals":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  for (const key of ["vendor_link", "vendor_job_v3"]) await query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)))
    ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [key, ORG_ID]);
  spies.push(mock.method(nextHeaders, "cookies", async () => ({ get: (key: string) => jar.has(key) ? { value: jar.get(key)! } : undefined,
    set() {}, delete() {}, has: (key: string) => jar.has(key), getAll: () => [] }) as never),
    mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/m/tickets" }) as never));
  [now, next, today] = Object.values((await query<Record<string, string>>(`SELECT to_char(d,'YYYY-MM') AS a, to_char(d+interval '1 month','YYYY-MM') AS b, to_char(t,'YYYY-MM-DD') AS c
    FROM (SELECT (clock_timestamp() AT TIME ZONE 'Asia/Taipei') AS t, date_trunc('month', clock_timestamp() AT TIME ZONE 'Asia/Taipei') AS d) x`)).rows[0]);
  company = (await one("SELECT name AS v FROM organizations WHERE id=$1", [ORG_ID]))!;
});
test.after(async () => {
  for (const spy of spies) spy.mock.restore();
  runtime.React = previousReact;
  await clone?.cleanup();
});

type Home = { property: string; owner: string };
async function home(from = "2020-01-01"): Promise<Home> {
  const property = (await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [ORG_ID, `Synthetic ${randomUUID()}`]))!;
  const owner = (await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true)", [ORG_ID]))!;
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,$4)", [ORG_ID, property, owner, from]);
  return { property, owner };
}
async function giveOut(ticket: string) {
  const token = newVendorToken();
  const vendor = await insert("INSERT INTO contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade) VALUES($1,true,'Synthetic vendor','+886900000218','plumbing')", [ORG_ID]);
  await query("UPDATE maintenance_tickets SET assigned_vendor_contact_id=$2 WHERE id=$1", [ticket, vendor]);
  const job = (await insert(`INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,scope,sharing_approved_at,shared_description,vendor_contact_id,created_at)
    VALUES($1,$2,'Synthetic vendor','+886900000218','daytime',$3,now()+interval '1 day','case_collaboration',now(),'Synthetic repair',$4,clock_timestamp())`, [ORG_ID, ticket, hashVendorToken(token), vendor]))!;
  await query("INSERT INTO repair_vendor_secrets(job_id,token) VALUES($1,$2)", [job, token]);
  await query("INSERT INTO app.b105_vendor_job_decisions(vendor_job_id,org_id,ticket_id,decision,request_id) VALUES($1,$2,$3,'accepted',$4)", [job, ORG_ID, ticket, randomUUID()]);
  const file = randomUUID();
  await query("INSERT INTO files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes) VALUES($1,$2,'ticket-photos-private',$3,'after.jpg','image/jpeg',100)", [file, ORG_ID, `org/${ORG_ID}/tickets/${ticket}/${file}.jpg`]);
  await query("INSERT INTO ticket_attachments(org_id,ticket_id,file_id,is_internal,vendor_job_id,phase) VALUES($1,$2,$3,false,$4,'after')", [ORG_ID, ticket, file, job]);
  return { job, token };
}
/** 「核對費用」 pressed on a page opened just now. As in confirm-cost-fixture.ts, but this file also runs on the code before MGT-218. */
async function confirmCost(session: Session, ticket: string, id: string, payer = "owner", ownerPart = "") {
  const job = await card(ticket);
  await confirmVendorCost(session, ticket, id, { payer, ownerPart, seenPayer: job?.savedPayer ?? "", seenCost: job?.savedCost ?? job?.reportedCost ?? "" });
}
type Repair = Home & { ticket: string; job: string; token: string };
/** A repair whose vendor has accepted and reported NT$1,800; `before` runs between the two. */
async function reported(before: (ticket: string) => Promise<unknown> = async () => {}, at?: Home): Promise<Repair> {
  const place = at ?? await home();
  const ticket = (await insert(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,category,priority,status,title,currency)
    VALUES($1,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$1),$2,'other','normal','assigned','Synthetic repair','TWD')`, [ORG_ID, place.property]))!;
  const given = await giveOut(ticket);
  await before(ticket);
  await submitVendorReport(given.token, { done: true, cost: "1800" });
  return { ...place, ticket, ...given };
}
const save = (ticket: string, finalCost: string, costBearer: string, more: { status?: string; postExpense?: boolean; note?: string } = {}) =>
  saveRepairRecord(admin, ticket, { status: "resolved", note: "", internal: false, estimated: "", finalCost, costBearer, scheduledOn: "", completedOn: "", postExpense: false, ...more });
const draftOf = async (f: { ticket: string }, cost: string, payer: string) => {
  await save(f.ticket, cost, payer, { postExpense: true });
  return (await expenseOf(f.ticket))!.id;
};
type Expense = { id: string; amount: string; status: string; bill_to: string; month: string | null; day: string; ledger: boolean };
const expensesOf = async (ticket: string) => (await query<Expense>(`SELECT id::text, amount_minor::text AS amount, status::text, bill_to::text, to_char(report_month,'YYYY-MM') AS month,
  incurred_on::text AS day, ledger_transaction_id IS NOT NULL AS ledger FROM expenses WHERE org_id=$1 AND ticket_id=$2 AND status<>'void' ORDER BY created_at`, [ORG_ID, ticket])).rows;
const expenseOf = async (ticket: string) => { const rows = await expensesOf(ticket); assert.ok(rows.length < 2, "never two expenses"); return rows[0]; };
const booked = async (ticket: string) => { const row = await expenseOf(ticket); return row ? [row.amount, row.status, row.bill_to, row.ledger] : null; };
/** [payer, whole cost] on the repair. */
const saved = async (ticket: string) => { const r = (await query<{ p: string; c: string | null }>("SELECT cost_bearer::text AS p, final_cost_minor::text AS c FROM maintenance_tickets WHERE id=$1", [ticket])).rows[0]; return [r.p, r.c]; };
/** What the owner's report, 收支報表 and the older income report of a month count, in minor units. */
async function reports(f: Home, month = now) {
  const own = await tx(admin.userId, client => calculateStatement(client, ORG_ID, f.owner, month), { orgId: ORG_ID, environment: "live" });
  const v3 = await incomeExpenseExportData(admin, { mode: "month", month, property: f.property });
  const end = (await one("SELECT ($1::date+interval '1 month - 1 day')::date::text AS v", [`${month}-01`]))!;
  const old = (await loadIncomeExpense(admin, { start: `${month}-01`, end, propertyId: f.property })).filter(row => row.property_id === f.property);
  return [own.expenses.reduce((n, e) => n + Number(e.amount_minor), 0), v3.totals.reduce((n, t) => n + Number(t.expenseMinor), 0), old.reduce((n, r) => n + Number(r.expense_minor), 0)];
}
const billed = () => one("SELECT concat_ws('/',(SELECT count(*) FROM invoices),(SELECT count(*) FROM invoice_lines),(SELECT count(*) FROM payments)) AS v");
const card = async (ticket: string) => (await loadVendorDispatch(admin, ticket, "https://example.invalid"))?.job;
const checked = async (token: string) => (await loadVendorJob(token))?.costSent;

async function html(node: React.ReactNode | Promise<React.ReactNode>) {
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never;
  const { prelude } = await prerenderToNodeStream(<AppRouterContext.Provider value={router}>{await node}</AppRouterContext.Provider>);
  let out = ""; for await (const chunk of prelude) out += chunk.toString();
  return out.replaceAll("<!-- -->", "").replaceAll("&#x27;", "'");
}
const params = (address: string) => { const url = new URL(address, "http://127.0.0.1:43124"); return { id: url.pathname.split("/")[3], search: Promise.resolve(Object.fromEntries(url.searchParams)) }; };
const repairPage = (address: string) => { as(cookies.admin, "staff"); const p = params(address); return html(StaffRepairPage({ params: Promise.resolve({ id: p.id }), searchParams: p.search } as never)); };
const expensePage = (address: string, who = "admin") => { as(cookies[who], "staff"); const p = params(address); return html(ExpensePage({ params: Promise.resolve({ id: p.id }), searchParams: p.search } as never)); };
const vendorPage = (token: string) => html(VendorPage({ params: Promise.resolve({ token }), searchParams: Promise.resolve({}) } as never));
const textOf = (page: string, id: string) => new RegExp(`data-testid="${id}"[^>]*>([\\s\\S]*?)</(?:p|div|span|a|button)>`).exec(page)?.[1].replace(/<[^>]*>/g, "");
/** Sends a form and returns the address the browser is sent to. */
async function press(action: (form: FormData) => Promise<unknown>, values: Record<string, string>, who = "admin") {
  as(cookies[who], "staff");
  const form = new FormData(); for (const [name, value] of Object.entries(values)) form.set(name, value);
  try { await action(form); } catch (error) {
    const [kind, , address] = String((error as { digest?: string }).digest).split(";");
    if (kind === "NEXT_REDIRECT") return address;
    throw error;
  }
  return assert.fail("no redirect");
}

test("AC4: 月結 names a reported cost until it is booked, and again once that is voided", async () => {
  const close = async (who = accountant) => (await monthCloseReadiness(who, now))!;
  const before = await close(), n = before.unbooked!.count, f = await reported();
  const waiting = await close();
  assert.equal(waiting.unbooked!.count, n + 1);
  assert.deepEqual(closeStatus(waiting), closeStatus(before), "it holds nothing");
  await confirmCost(admin, f.ticket, f.job, "manager");
  assert.equal((await close()).unbooked!.count, n, "booked, whoever pays");
  await voidExpense(admin, (await expenseOf(f.ticket))!.id, "Synthetic");
  assert.equal((await close(admin)).unbooked!.count, n + 1, "voided, so it waits again");
  assert.equal((await card(f.ticket))?.cost, "check", "as on the repair");
  await draftOf(f, "1800", "owner");
  assert.equal((await close()).unbooked!.count, n, "a draft is named as a cost that isn't confirmed yet");
});

// Cost NT$1,800; of a split cost the owner pays NT$1,000. The table in the PR.
const table = [
  { payer: "owner", part: "", expense: ["180000", "posted", "owner", true], reports: [180000, 180000, 180000], says: "已記入屋主支出" },
  { payer: "tenant", part: "", expense: ["180000", "posted", "tenant", false], reports: [0, 0, 0], says: "已確認費用，由租客負擔" },
  { payer: "split", part: "1,000", expense: ["100000", "posted", "owner", true], reports: [100000, 100000, 100000], says: "已確認費用，屋主負擔 NT$1,000" },
  { payer: "manager", part: "", expense: ["180000", "posted", "manager", false], reports: [0, 180000, 0], says: "已確認費用，由管理公司負擔" },
];

for (const row of table) for (const way of ["button", "draft"] as const) test(`${row.payer} by the ${way}: one expense, the right reports, and the repair says so`, async () => {
  const f = await reported(), bills = await billed();
  if (way === "button") {
    assert.equal(await press(actionConfirmVendor, { ticketId: f.ticket, jobId: f.job, payer: row.payer, ownerPart: row.part, seenPayer: "undecided", seenCost: "180000" }), `/m/tickets/${f.ticket}`);
  } else {
    const draft = await draftOf(f, "1800", row.payer);
    assert.deepEqual([await reports(f), await booked(f.ticket)], [[0, 0, 0], ["180000", "draft", row.payer, false]], "a draft is in no report");
    assert.equal(await press(actionApproveExpense, { expenseId: draft, seenPayer: row.payer, ownerPart: row.part }), `/m/expenses/${draft}?approved=1`);
    // The button closes the repair, an approval doesn't, and the older income report counts a repair's cost once it is closed.
    assert.equal((await reports(f))[2], 0);
    await save(f.ticket, "1800", row.payer, { status: "closed" });
  }
  assert.deepEqual([await booked(f.ticket), await saved(f.ticket), await reports(f)], [row.expense, [row.payer, "180000"], row.reports], "booked for the one who was chosen");
  assert.equal(await billed(), bills, "nothing on a bill");
  // Pressed again: nothing more.
  await assert.rejects(confirmCost(admin, f.ticket, f.job, row.payer, row.part), refused("errors.expenseState"));
  assert.deepEqual([await booked(f.ticket), await reports(f)], [row.expense, row.reports]);

  const expense = (await expenseOf(f.ticket))!, page = await repairPage(`/m/tickets/${f.ticket}`);
  assert.ok(page.includes(`<p>${row.says}</p>`), row.says);
  assert.deepEqual([textOf(page, "repair-final"), textOf(page, "repair-bearer"), textOf(page, "repair-cost-month")],
    ["NT$1,800", { owner: "屋主", tenant: "租客", split: "分攤", manager: "管理公司" }[row.payer], undefined]);
  assert.doesNotMatch(page, /name="(finalCost|costBearer|postExpense|payer)"|data-testid="vendor-confirm"/);
  assert.match(page, /要更改費用負擔，請先作廢這筆支出，再重新確認費用。/);
  assert.ok(page.includes(`href="/m/expenses/${expense.id}"`));
  assert.equal(page.includes("這筆費用不會計入屋主報表，也不會自動加入租客帳單，請另行向租客收取。"), row.payer === "tenant");
  assert.equal(page.includes("其餘 NT$800 不會計入屋主報表，請另行處理。"), row.payer === "split");
  if (way === "button") assert.equal((await one("SELECT (new_row->>'payer')||' '||(new_row->>'bookedMinor') AS v FROM audit_log WHERE table_name='auth_events' AND row_id='repair_cost_confirm' AND new_row->>'ticketId'=$1", [f.ticket])),
    `${row.payer} ${row.expense[0]}`);
});

test("尚未決定, or a wrong part for the owner: refused with a sentence, and nothing changes", async () => {
  const f = await reported(), before = await saved(f.ticket);
  const send = (payer: string, ownerPart = "") => press(actionConfirmVendor, { ticketId: f.ticket, jobId: f.job, payer, ownerPart, seenPayer: "undecided", seenCost: "180000" });
  for (const payer of ["undecided", "", "someone"]) assert.equal(new URL(await send(payer), "http://x").searchParams.get("error"), "errors.expensePayer", payer);
  for (const part of ["", "0", "1800", "1801", "-1"]) {
    const address = await send("split", part);
    assert.equal(new URL(address, "http://x").searchParams.get("error"), "errors.ownerPart", part);
    assert.equal(textOf(await repairPage(address), "error-banner"), "請輸入大於 0、且小於 NT$1,800 的金額。");
  }
  assert.deepEqual([await saved(f.ticket), await booked(f.ticket), (await card(f.ticket))?.cost], [before, null, "check"]);
});

test("payer or amount changed after the page was opened: refused, and nothing is booked", async () => {
  const f = await reported(), send = (seenPayer: string, seenCost: string) => confirmVendorCost(admin, f.ticket, f.job, { payer: "owner", seenPayer, seenCost });
  await save(f.ticket, "1800", "tenant");
  await assert.rejects(send("undecided", "180000"), refused("errors.expensePayerChanged"));
  await save(f.ticket, "2000", "undecided");
  await assert.rejects(send("undecided", "180000"), refused("errors.joinChanged"));
  assert.deepEqual([await saved(f.ticket), await booked(f.ticket)], [["undecided", "200000"], null]);
  const page = await repairPage(`/m/tickets/${f.ticket}?error=errors.expensePayerChanged`);
  assert.equal(textOf(page, "error-banner"), "費用負擔剛被修改，請確認後再送出。");
  assert.deepEqual([textOf(page, "repair-cost-saved"), textOf(page, "vendor-reported")?.includes("NT$1,800")], ["實際費用 NT$2,000", true]);
  await send("undecided", "200000");
  assert.deepEqual([await saved(f.ticket), await booked(f.ticket)], [["owner", "200000"], ["200000", "posted", "owner", true]]);
});

test("two people at the same time, with different payers: one expense, and the repair says the same payer", async () => {
  for (let round = 0; round < 3; round++) {
    const f = await reported(), send = (payer: string) => confirmVendorCost(admin, f.ticket, f.job, { payer, seenPayer: "undecided", seenCost: "180000" });
    const results = await Promise.allSettled([send("owner"), send("tenant"), send("manager")]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    assert.equal((await expenseOf(f.ticket))!.bill_to, (await saved(f.ticket))[0]);
  }
  // Two approvals of one draft, and an approval while the record form is saved with another payer and cost.
  for (let round = 0; round < 3; round++) {
    const f = await reported(), draft = await draftOf(f, "1800", "tenant");
    await Promise.allSettled([approveExpense(accountant, draft, { seenPayer: "tenant" }), approveExpense(admin, draft, { seenPayer: "tenant" }), save(f.ticket, "1700", "manager")]);
    const [payer, cost] = await saved(f.ticket), row = (await expenseOf(f.ticket))!;
    if (row.status === "posted") assert.deepEqual([row.bill_to, row.amount], [payer, cost]);
    else assert.deepEqual([row.status, payer, cost], ["draft", "manager", "170000"]);
  }
});

test("draft and repair differ: approval books nothing and says both amounts; the same after either is changed", async () => {
  for (const [payer, part, amount] of [["owner", "", "150000"], ["split", "1000", "100000"], ["tenant", "", "150000"]]) for (const change of ["the draft", "the repair"]) {
    const f = await reported(), draft = await draftOf(f, "1800", payer), row = `${payer}, ${change}`;
    await save(f.ticket, "1500", payer);
    const before = [await saved(f.ticket), await booked(f.ticket)];
    const address = await press(actionApproveExpense, { expenseId: draft, seenPayer: payer, ownerPart: part });
    assert.equal(new URL(address, "http://x").searchParams.get("error"), "errors.repairCostDiffers", row);
    const page = await expensePage(address);
    assert.match(textOf(page, "error-banner")!, /^這筆草稿是 NT\$1,800，報修儲存的實際費用是 NT\$1,500。請先改成相同金額，再核准並記帳。/);
    assert.match(page, new RegExp(`href="/m/tickets/${f.ticket}"[^>]*data-testid="expense-differs-ticket"|data-testid="expense-differs-ticket"[^>]*href="/m/tickets/${f.ticket}"`));
    assert.deepEqual([[await saved(f.ticket), await booked(f.ticket)], await reports(f)], [before, [0, 0, 0]], row);
    if (change === "the draft") await updateExpense(accountant, draft, { propertyId: f.property, category: "repair", amountText: "1500", incurredOn: today, description: "Synthetic repair" });
    else await save(f.ticket, "1800", payer);
    assert.deepEqual((await saved(f.ticket))[1], change === "the draft" ? "150000" : "180000", `${row}: a draft's amount doesn't change the repair`);
    assert.equal(await press(actionApproveExpense, { expenseId: draft, seenPayer: payer, ownerPart: part }), `/m/expenses/${draft}?approved=1`, row);
    const whole = change === "the draft" ? amount : payer === "split" ? "100000" : "180000";
    assert.deepEqual([(await booked(f.ticket))![0], await saved(f.ticket)], [whole, [payer, change === "the draft" ? "150000" : "180000"]], row);
  }
});

test("approval: the payer the page showed counts, nobody chosen is refused, and a repair without a cost takes the draft's", async () => {
  const f = await reported(), draft = await draftOf(f, "1800", "owner");
  await save(f.ticket, "1800", "manager");
  const address = await press(actionApproveExpense, { expenseId: draft, seenPayer: "owner", ownerPart: "" });
  assert.equal(textOf(await expensePage(address), "error-banner"), "費用負擔剛被修改，請確認後再送出。");
  await save(f.ticket, "1800", "undecided");
  await assert.rejects(approveExpense(admin, draft, { seenPayer: "undecided" }), refused("errors.expensePayerApprove"));
  assert.deepEqual([(await expenseOf(f.ticket))!.status, await reports(f)], ["draft", [0, 0, 0]]);
  for (const [payer, part, amount] of [["split", "1000", "100000"], ["manager", "", "180000"]]) {
    const g = await reported(), empty = await draftOf(g, "1800", payer);
    await save(g.ticket, "", payer);
    assert.deepEqual(await saved(g.ticket), [payer, null]);
    // The accountant may approve, and may not save the repair itself.
    await approveExpense(accountant, empty, { seenPayer: payer, ownerPart: part });
    assert.deepEqual([await saved(g.ticket), (await booked(g.ticket))![0]], [[payer, "180000"], amount]);
  }
});

test("作廢: back to the repair, every choice open, the whole cost again, and the vendor's page stays as it was", async () => {
  for (const way of ["button", "draft"]) for (const who of ["admin", "accountant"]) {
    const f = await reported(), row = `${way}, ${who}`;
    assert.deepEqual(await checked(f.token), { company, checked: false }, row);
    if (way === "button") await confirmCost(admin, f.ticket, f.job, "split", "1000");
    else {
      const draft = await draftOf(f, "1800", "split");
      assert.deepEqual(await checked(f.token), { company, checked: false }, `${row}: a draft isn't checked yet`);
      await approveExpense(accountant, draft, { seenPayer: "split", ownerPart: "1000" });
    }
    assert.deepEqual(await checked(f.token), { company, checked: true }, row);
    const { id } = (await expenseOf(f.ticket))!;
    const address = await press(actionVoidExpense, { expenseId: id, reason: "Synthetic" }, who);
    assert.equal(address, who === "admin" ? `/m/tickets/${f.ticket}?voided=1` : `/m/expenses/${id}?voided=1`, "an accountant can't open the repair");
    assert.deepEqual([await booked(f.ticket), await reports(f), await saved(f.ticket), await checked(f.token)], [null, [0, 0, 0], ["split", "180000"], { company, checked: true }], row);
    const page = await repairPage(`/m/tickets/${f.ticket}?voided=1`);
    assert.equal(textOf(page, "expense-voided"), "已作廢這筆支出。它不會再計入之後的屋主報表。");
    assert.match(page, /name="seenCost" value="180000"/);
    assert.match(page, /name="ownerPart"/);
    assert.doesNotMatch(page, /已記入屋主支出|已確認費用|NT\$1,000/);
    // Confirmed again for 管理公司; a note saved afterwards, by a form that says something else, changes neither.
    await confirmCost(admin, f.ticket, f.job, "manager");
    await save(f.ticket, "", "", { status: "closed", note: "Synthetic note" });
    assert.deepEqual([await booked(f.ticket), await saved(f.ticket), await reports(f), await checked(f.token)],
      [["180000", "posted", "manager", false], ["manager", "180000"], [0, 180000, 0], { company, checked: true }], row);
  }
  // A job given to another vendor after the voiding: nobody has checked that one's cost.
  const f = await reported(), draft = await draftOf(f, "1800", "owner");
  await approveExpense(admin, draft, { seenPayer: "owner" });
  await voidExpense(admin, draft, "Synthetic");
  await query("UPDATE repair_vendor_jobs SET active=false, revoked_at=clock_timestamp() WHERE id=$1", [f.job]);
  await query("UPDATE maintenance_tickets SET status='in_progress' WHERE id=$1", [f.ticket]);
  const second = await giveOut(f.ticket);
  await submitVendorReport(second.token, { done: true, cost: "900" });
  assert.deepEqual(await checked(second.token), { company, checked: false });
});

test("the vendor reports after staff booked: the booked cost stays, and staff see the other amount", async () => {
  const f = await reported(async ticket => { await approveExpense(admin, await draftOf({ ticket }, "1500", "owner"), { seenPayer: "owner" }); });
  assert.deepEqual([await booked(f.ticket), await saved(f.ticket), await reports(f)], [["150000", "posted", "owner", true], ["owner", "150000"], [150000, 150000, 0]]);
  assert.deepEqual([(await card(f.ticket))?.cost, (await card(f.ticket))?.reportedCost], ["done", "180000"]);
  for (const v3 of [true, false]) {
    await brand(v3);
    try {
      const page = await repairPage(`/m/tickets/${f.ticket}`);
      assert.equal(textOf(page, "repair-final"), "NT$1,500");
      assert.match(textOf(page, "vendor-reported")!, /NT\$1,800/);
      assert.doesNotMatch(page, /data-testid="vendor-confirm"/);
      if (v3) assert.deepEqual(relayOf(page), { check: "done", now: undefined, solved: true });
      const vendor = await vendorPage(f.token);
      assert.ok(vendor.includes(checkedLine()) && !vendor.includes(sentLine()), `${v3}: checked`);
    } finally { await brand(true); }
  }
});

test("the expense is corrected by an accountant: the cost of that repair follows, nothing else, with its line in the record", async () => {
  const f = await reported(), other = await reported(undefined, f), split = await reported();
  for (const g of [f, other]) await confirmCost(admin, g.ticket, g.job, "tenant");
  await confirmCost(admin, split.ticket, split.job, "split", "1000");
  const row = async (ticket: string) => JSON.parse((await one("SELECT (to_jsonb(t)-'updated_at'-'final_cost_minor')::text AS v FROM maintenance_tickets t WHERE id=$1", [ticket]))!);
  const before = [await row(f.ticket), await row(other.ticket)], { id } = (await expenseOf(f.ticket))!;
  const fields = { propertyId: f.property, category: "repair", incurredOn: today, description: "Synthetic repair" };
  await updateExpense(accountant, id, { ...fields, amountText: "1600" });
  assert.deepEqual([await saved(f.ticket), await booked(f.ticket), await saved(other.ticket)], [["tenant", "160000"], ["160000", "posted", "tenant", false], ["tenant", "180000"]]);
  assert.deepEqual([await row(f.ticket), await row(other.ticket)], before, "only the cost");
  const line = (await query("SELECT actor_user_id::text AS who, new_row FROM audit_log WHERE table_name='auth_events' AND row_id='repair_cost_from_expense' AND new_row->>'expenseId'=$1", [id])).rows;
  assert.deepEqual(line, [{ who: USERS.accountant, new_row: { event: "repair_cost_from_expense", ticketId: f.ticket, expenseId: id, fromMinor: 180000, costMinor: 160000 } }]);
  await assert.rejects(saveRepairRecord(accountant, f.ticket, { status: "resolved", note: "", internal: false, estimated: "", finalCost: "1", costBearer: "owner", scheduledOn: "", completedOn: "", postExpense: false }), "the repair itself stays closed to them");
  // 分攤: the expense is the owner's part and stays below the whole cost.
  const part = (await expenseOf(split.ticket))!.id, own = { ...fields, propertyId: split.property };
  for (const amountText of ["1800", "2000"]) await assert.rejects(updateExpense(accountant, part, { ...own, amountText }), refused("errors.ownerPart"));
  await updateExpense(accountant, part, { ...own, amountText: "1200" });
  assert.deepEqual([await saved(split.ticket), await booked(split.ticket), await reports(split)], [["split", "180000"], ["120000", "posted", "owner", true], [120000, 120000, 120000]]);
  assert.match(await repairPage(`/m/tickets/${split.ticket}`), /已確認費用，屋主負擔 NT\$1,200[\s\S]*其餘 NT\$600 不會計入屋主報表/);
});

test("the month: a delivered or later first report moves only the owner's cost, a closed month everybody's", async () => {
  // This month's report of the owner is delivered.
  for (const payer of ["owner", "split", "tenant", "manager"]) {
    const f = await reported(), owner = payer === "owner" || payer === "split";
    // Without the owner's fee a 3.0 report isn't issued; the month works the same in both.
    await brand(false);
    try { await generateStatement(admin, { ownerContactId: f.owner, month: now }); } finally { await brand(true); }
    await confirmCost(admin, f.ticket, f.job, payer, "1000");
    const row = (await expenseOf(f.ticket))!;
    assert.deepEqual([row.month, (await reports(f, next))[0]], [owner ? next : null, payer === "owner" ? 180000 : payer === "split" ? 100000 : 0], payer);
    const says = textOf(await repairPage(`/m/tickets/${f.ticket}`), "repair-cost-month");
    if (owner) assert.match(says!, /月的屋主報表不會再變動，此筆支出因此計入 .*月的報表。$/); else assert.equal(says, undefined, payer);
  }
  // The owner's first report is next month's.
  const later = await reported(undefined, await home(`${next}-05`));
  await confirmCost(admin, later.ticket, later.job);
  assert.equal((await expenseOf(later.ticket))!.month, next);
  assert.match(textOf(await repairPage(`/m/tickets/${later.ticket}`), "repair-cost-month")!, /^此屋主的報表從 .*月開始，此筆支出因此計入 .*月的報表。$/);
  const waiting: { payer: string; f: Repair }[] = [];
  for (const payer of ["owner", "tenant", "manager"]) waiting.push({ payer, f: await reported() });
  const dated = await draftOf(await reported(), "1800", "tenant");
  await query("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,$2,$3)", [ORG_ID, `${now}-01`, USERS.admin]);
  try {
    for (const { payer, f } of waiting) {
      await confirmCost(admin, f.ticket, f.job, payer);
      const row = (await expenseOf(f.ticket))!;
      assert.deepEqual([row.month, row.day], [next, today], `${payer}: the real date, in the first open month`);
    }
    await assert.rejects(approveExpense(admin, dated, { seenPayer: "tenant" }), refused("errors.monthClosed"), "a draft dated there is refused as before");
  } finally { await query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]); }
});

test("while a draft exists the repair leads to it and offers no second way to book", async () => {
  const f = await reported(), draft = await draftOf(f, "1800", "split");
  const page = await repairPage(`/m/tickets/${f.ticket}`);
  assert.doesNotMatch(page, /data-testid="vendor-confirm"|name="postExpense"/);
  assert.ok(page.includes(`href="/m/expenses/${draft}"`));
  assert.match(page, /name="costBearer"/);
  const own = await expensePage(`/m/expenses/${draft}`);
  assert.equal(textOf(own, "expense-payer"), "費用負擔 分攤");
  assert.match(own, /name="seenPayer" value="split"[\s\S]*name="ownerPart"/);
});

/** The steps of the relay on a repair page: 「核對費用」 with its state, and which step is the current one. */
function relayOf(page: string) {
  const steps = [...page.matchAll(/<li class="v3-st [^"]*" data-state="(\w+)"[\s\S]*?<\/li>/g)].map(m => [m[1], m[0]] as const);
  return { check: steps.find(([, step]) => step.includes("核對費用"))?.[0], now: ["核對費用", "處理中"].find(word => steps.some(([state, step]) => state === "now" && step.includes(word))),
    solved: steps.some(([state, step]) => state === "end" && step.includes("已解決")) };
}
const sentLine = () => `費用已送出，等${company}核對。`, checkedLine = () => `${company}已核對費用。`;

test("booked through a draft while the repair stays open: both pages know that the cost is checked", async () => {
  const f = await reported(), address = `/m/tickets/${f.ticket}`;
  const pages = async () => { const [vendor, staff] = [await vendorPage(f.token), await repairPage(address)];
    return { sent: vendor.includes(sentLine()), checked: vendor.includes(checkedLine()), report: vendor.includes('data-testid="vendor-case-report"'), relay: vendor.includes('data-testid="vendor-case-relay"'),
      ...relayOf(staff), button: staff.includes('data-testid="vendor-confirm"') }; };
  const waits = { sent: true, checked: false, report: false, relay: true, check: "now", now: "核對費用", solved: false };
  assert.deepEqual(await pages(), { ...waits, button: true }, "reported");
  const draft = await draftOf(f, "1800", "owner");
  assert.deepEqual(await pages(), { ...waits, button: false }, "a draft isn't booked");
  assert.equal(await press(actionApproveExpense, { expenseId: draft, seenPayer: "owner", ownerPart: "" }), `/m/expenses/${draft}?approved=1`);
  assert.equal(await one("SELECT status::text AS v FROM maintenance_tickets WHERE id=$1", [f.ticket]), "resolved", "the repair stays open");
  const over = { sent: false, checked: true, report: false, relay: false, check: "done", now: undefined, solved: true, button: false };
  assert.deepEqual(await pages(), over, "booked");
  assert.doesNotMatch(await repairPage(address), /已標成已解決，但還/);
  // Staff take the repair up again: the cost stays checked, the current step is the repair itself.
  await save(f.ticket, "1800", "owner", { status: "in_progress" });
  assert.deepEqual(await pages(), { ...over, now: "處理中", solved: false }, "in progress again");
  await save(f.ticket, "1800", "owner");
  // 作廢: staff check it again, the vendor's page doesn't go back.
  await press(actionVoidExpense, { expenseId: draft, reason: "Synthetic" });
  assert.deepEqual(await pages(), { ...waits, sent: false, checked: true, relay: false, button: true }, "voided");
  await confirmCost(admin, f.ticket, f.job, "tenant");
  assert.deepEqual(await pages(), { ...over, solved: false }, "booked again by the button, which closes the repair");
});

test("Brand 4.0: the same card, sent from the page itself, the draft, the booked cost and 作廢", async () => {
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v4":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  try {
    const open = async (ticket: string, search = "") => { const page = await repairPage(`/m/tickets/${ticket}${search}`); assert.match(page, /data-testid="staff-repair-v4"/); return page; };
    const f = await reported(), page = await open(f.ticket);
    const card = /<form[^>]*data-testid="repair-cost-check"[\s\S]*?<\/form>/.exec(page)![0];
    const shown = Object.fromEntries([...card.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)"/g)].map(m => [m[1], m[2]]));
    assert.deepEqual(shown, { ticketId: f.ticket, jobId: f.job, seenPayer: "undecided", seenCost: "180000" });
    assert.match(textOf(page, "ticket-relay-lead")!, /待你處理：核對費用/);
    // Somebody else changes the payer meanwhile: refused. From the page as it is then it goes through.
    await save(f.ticket, "", "tenant");
    const refusedAt = await press(actionConfirmVendor, { ...shown, payer: "split", ownerPart: "1000" });
    assert.equal(new URL(refusedAt, "http://x").searchParams.get("error"), "errors.expensePayerChanged");
    assert.equal(await booked(f.ticket), null);
    assert.equal(textOf(await open(f.ticket, "?error=errors.ownerPart"), "error-banner"), "請輸入大於 0、且小於 NT$1,800 的金額。");
    assert.equal(await press(actionConfirmVendor, { ...shown, seenPayer: "tenant", payer: "split", ownerPart: "1000" }), `/m/tickets/${f.ticket}`);
    assert.deepEqual([await booked(f.ticket), await saved(f.ticket)], [["100000", "posted", "owner", true], ["split", "180000"]]);
    const expense = (await expenseOf(f.ticket))!;
    for (const search of ["", "?sheet=record"]) {
      const done = await open(f.ticket, search);
      assert.ok(done.includes("<p>已確認費用，屋主負擔 NT$1,000</p>"), search);
      assert.match(done, /其餘 NT\$800 不會計入屋主報表，請另行處理。/);
      assert.ok(done.includes(`href="/m/expenses/${expense.id}"`));
      assert.doesNotMatch(done, /name="(finalCost|costBearer|postExpense|payer)"|data-testid="vendor-confirm"/);
    }
    // 作廢 leads back here: said, and the cost can be checked again.
    const again = await open(f.ticket, new URL(await press(actionVoidExpense, { expenseId: expense.id, reason: "Synthetic" }), "http://x").search);
    assert.equal(textOf(again, "expense-voided"), "已作廢這筆支出。它不會再計入之後的屋主報表。");
    assert.match(again, /name="seenPayer" value="split"/); assert.match(again, /data-testid="vendor-confirm"/); assert.match(again, /待你處理：核對費用/);
    // A draft: no second way to book, only the way to it. Approved, the page says who pays.
    const g = await reported(), draft = await draftOf(g, "1800", "tenant"), waits = await open(g.ticket);
    assert.doesNotMatch(waits, /data-testid="vendor-confirm"/); assert.ok(waits.includes(`href="/m/expenses/${draft}"`));
    await press(actionApproveExpense, { expenseId: draft, seenPayer: "tenant", ownerPart: "" });
    const over = await open(g.ticket);
    assert.ok(over.includes("<p>已確認費用，由租客負擔</p>")); assert.doesNotMatch(over, /待你處理：核對費用|data-testid="vendor-confirm"/);
  } finally { await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v4":false}'::jsonb WHERE id=$1`, [ORG_ID]); }
});

test("the vendor reads who checks the cost, in both designs, and never whose expense it is", async () => {
  for (const v3 of [true, false]) {
    await brand(v3);
    try {
      const f = await reported();
      const before = await vendorPage(f.token);
      assert.ok(before.includes(`費用已送出，等${company}核對。`), `${v3}: sent`);
      await confirmCost(admin, f.ticket, f.job, "tenant");
      const after = await vendorPage(f.token);
      assert.ok(after.includes(`${company}已核對費用。`), `${v3}: checked`);
      for (const page of [before, after]) assert.doesNotMatch(page, /屋主支出|由租客負擔/);
    } finally { await brand(true); }
  }
});

test("a tenant gets nothing about the expense, also one who owns the home", async () => {
  for (const owns of [false, true]) {
    const f = await reported(), userId = randomUUID();
    await query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [userId, `${userId}@example.test`]);
    const tenant = await insert("INSERT INTO contacts(org_id,is_tenant,display_name,user_id) VALUES($1,true,'Synthetic tenant',$2)", [ORG_ID, userId]);
    const unit = await insert("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'A')", [ORG_ID, f.property]);
    const lease = await insert("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2026-01-01','TWD',0)", [ORG_ID, f.property, unit]);
    await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, tenant]);
    if (owns) {
      await query("UPDATE contacts SET is_owner=true WHERE id=$1", [tenant]);
      await query("UPDATE property_owners SET owner_contact_id=$2 WHERE property_id=$1", [f.property, tenant]);
    }
    await query("UPDATE maintenance_tickets SET lease_id=$2, unit_id=$3, reported_by_user=$4, reported_by_contact_id=$5 WHERE id=$1", [f.ticket, lease, unit, userId, tenant]);
    await confirmCost(admin, f.ticket, f.job);
    const expense = (await expenseOf(f.ticket))!, columns = ["expense_payer", "expense_amount", "expense_day", "expense_month", "expense_start"] as const;
    const staff = (await ticketDetail(admin, f.ticket))!.ticket;
    assert.deepEqual([staff.expense_payer, staff.expense_amount, staff.expense_day], ["owner", "180000", today]);
    // What would have been read: the owner of a home may see its expenses.
    assert.equal(await tx(userId, async client => (await client.query("SELECT count(*)::int AS n FROM expenses WHERE id=$1", [expense.id])).rows[0].n, { orgId: ORG_ID, environment: "live" }), owns ? 1 : 0);
    const token = await signIn(userId, randomUUID(), "portal");
    for (const v3 of [false, true]) {
      await brand(v3);
      try {
        as(token, "tenant");
        const session = await getSession(), seen = (await ticketDetail(session, f.ticket))!.ticket;
        assert.deepEqual([session.kind, seen.id, ...columns.map(name => seen[name])], ["tenant", f.ticket, undefined, undefined, undefined, undefined, undefined], `owner ${owns}`);
        const page = await html(TenantRepairPage({ searchParams: Promise.resolve({ id: f.ticket }) } as never));
        assert.match(page, /Synthetic repair/);
        assert.doesNotMatch(page, /1,800|180000|支出|費用負擔|已核對/);
        assert.ok(!page.includes(expense.id), `owner ${owns}, 3.0 ${v3}`);
      } finally { await brand(true); }
    }
  }
});
