import { inRequest } from "./test-request-cache";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test, { mock } from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import nextHeaders from "next/headers";
import { PDFDocument } from "pdf-lib";
import { Client } from "pg";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { prerenderToNodeStream } from "react-dom/static";
import ManagerLayout from "@/app/m/layout";
import DashboardPage from "@/app/m/page";
import PaymentsPage from "@/app/m/payments/page";
import { TodayPage } from "@/components/v3/m/today/today";
import { monthlyBillTotals, withLeaseTurns } from "../lib/b3-today";
import { SNOOZE_CHOICES } from "../lib/b077-today-snooze";
import { saveTodaySnooze, snoozeCandidates } from "./b077-today-snooze";
import { governCustomRole, resolveCustomRoleSession } from "./b017-custom-role-governance";
import { OVERDUE_TURNS_SQL } from "./b3-overdue-turns";
import { PAYMENT_TURNS_SQL } from "./b3-payment-turns";
import { RENTAL_TURNS_SQL } from "./b3-rental-turns";
import { buildStoredConsent } from "./consent";
import { query } from "./db";
import { EsignFlowV3 } from "./esign/v3";
import { testMailCatalog } from "./esign/mail-v3-fixture";
import { companySigningsToday3 } from "./esign/signer-ui";
import { ORG_ID } from "./ids";
import { LEASES_WITHOUT_BILL_SQL } from "./leases-without-bill";
import type { TodayMonthly } from "../lib/b3-today";
import { dashboard, rentRoll } from "./queries";
import { sessionTokenHash } from "./session";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { readTodayPage, type TodayPageData } from "./today-page-load";
import { readLeaseSteps } from "./today-lease-steps";
import { readTodayMonthlyTurn, readTodayTurn, readTodayTurns } from "./today-v3";
import { SharedRead, type Ask } from "./shared-read";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
Object.assign(globalThis, { React });
const FLAGS = ["today_home", "today_dash", "bank_matching", "tenant_thread_create", "vendor_link", "room_invite_v1", "billing_previews",
  "payment_results_v2", "photo_repair_v1", "maint_unit_assign", "pricing_trial", "move_out_notice", "lease_renewal", "today_pipeline", "rent_reminder_mail"];
const ENV = { ESIGN_ENABLED: "true", ESIGN_V3_MAIL_ENABLED: "true", MOVE_OUT_NOTICE_ENABLED: "true" };
type Role = "admin" | "manager" | "accountant" | "maintenance";
type Actor = { session: Session; token: string };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
const saved = Object.fromEntries(Object.keys(ENV).map(key => [key, process.env[key]]));
let token = "";
const staff = {} as Record<Role, Actor>;

async function person(name: string) {
  const id = randomUUID();
  await query(`INSERT INTO auth.users (id, email, raw_user_meta_data, email_confirmed_at, last_sign_in_at, role, aud)
    VALUES ($1, $2, '{}'::jsonb, now(), now(), 'authenticated', 'authenticated')`, [id, `${id}@example.invalid`]);
  await query("INSERT INTO profiles (id, display_name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET display_name = excluded.display_name", [id, name]);
  const c = buildStoredConsent("reconsent");
  await query("INSERT INTO consents (user_id, accepted_at, terms_version, privacy_version, source) VALUES ($1, $2, $3, $4, $5)",
    [id, c.accepted_at, c.terms_version, c.privacy_version, c.source]);
  return id;
}
async function actor(role: Role, orgId = ORG_ID): Promise<Actor> {
  const userId = await person(`Fixture ${role}`), raw = randomUUID(), sessionId = randomUUID();
  await query("INSERT INTO org_members (org_id, user_id, role, status) VALUES ($1, $2, $3::org_role, 'active')", [orgId, userId, role]);
  await query("INSERT INTO auth_sessions (id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [sessionId, userId, sessionTokenHash(raw)]);
  return { token: raw, session: { userId, sessionId, orgId, liveOrgId: orgId, environment: "live", kind: "staff", role, locale: "zh-TW",
    calendar: "gregorian", leaseId: null, name: `Fixture ${role}`, email: "", consent: buildStoredConsent("reconsent") } };
}
async function allOn(orgId: string) {
  await query("UPDATE organizations SET feature_flags = feature_flags || $2::jsonb WHERE id = $1", [orgId, JSON.stringify({
    ...Object.fromEntries(FLAGS.map(key => [key, true])), brand_v2: true, brand_v3: true, esign: true,
    today_dash_vacant: true, today_dash_msg_reply: true, helper_group_test: true })]);
  for (const key of FLAGS) await query(`INSERT INTO platform_settings (key, value) VALUES ($1, jsonb_build_object('enabled', true, 'allowed_org_ids', jsonb_build_array($2::text)))
    ON CONFLICT (key) DO UPDATE SET value = platform_settings.value || jsonb_build_object('enabled', true, 'allowed_org_ids',
      (CASE WHEN jsonb_typeof(platform_settings.value->'allowed_org_ids') = 'array' THEN platform_settings.value->'allowed_org_ids' ELSE '[]'::jsonb END) || jsonb_build_array($2::text))`, [key, orgId]);
}
async function rental(name: string, start: string, end: string, status = "active", org = ORG_ID) {
  const property = (await query<{ id: string }>(`INSERT INTO properties (org_id, name, country_code, currency, timezone)
    VALUES ($1, $2, 'TW', 'TWD', 'Asia/Taipei') RETURNING id::text`, [org, name])).rows[0].id;
  const unit = (await query<{ id: string }>("INSERT INTO units (org_id, property_id, label, rental_mode) VALUES ($1, $2, '2 樓', 'whole_unit') RETURNING id::text", [org, property])).rows[0].id;
  const lease = (await query<{ id: string }>(`INSERT INTO leases (org_id, property_id, unit_id, target_unit_id, status, start_date, end_date, currency, rent_amount_minor, deposit_amount_minor)
    VALUES ($1, $2, $3, $3, $4, ${start}, ${end}, 'TWD', 1200000, 0) RETURNING id::text`, [org, property, unit, status])).rows[0].id;
  const userId = await person("Synthetic tenant");
  const contact = (await query<{ id: string }>(`INSERT INTO contacts (org_id, user_id, email, is_tenant, display_name)
    VALUES ($1, $2, $3, true, 'Synthetic tenant') RETURNING id::text`, [org, userId, `${userId}@example.invalid`])).rows[0].id;
  await query("INSERT INTO lease_parties (org_id, lease_id, contact_id, role) VALUES ($1, $2, $3, 'primary')", [org, lease, contact]);
  return { org, property, unit, lease, contact };
}
async function bill(at: { org: string; property: string; lease: string }, due: string, monthsAgo = 0) {
  const id = (await query<{ id: string }>(`INSERT INTO invoices (org_id, property_id, lease_id, invoice_number, currency, issue_date, due_date, period_start, status)
    VALUES ($1, $2, $3, $4, 'TWD', current_date, ${due}, (date_trunc('month', (now() AT TIME ZONE 'Asia/Taipei')::date) - make_interval(months => ${monthsAgo}))::date, 'open') RETURNING id::text`, [at.org, at.property, at.lease, randomUUID()])).rows[0].id;
  await query(`INSERT INTO invoice_lines (org_id, invoice_id, line_no, charge_type, description, quantity, unit_amount_minor, amount_minor)
    VALUES ($1, $2, 1, 'rent', 'Synthetic rent', 1, 1200000, 1200000)`, [at.org, id]);
}
/** A tenant's report that waits for the company. */
const report = (at: { org: string; property: string; lease: string; contact: string }) => query(`INSERT INTO payments (org_id, property_id, lease_id, payer_contact_id, currency, amount_minor, method, paid_on, source, status, submitted_at)
  VALUES ($1, $2, $3, $4, 'TWD', 1200000, 'bank_transfer', current_date, 'tenant_portal', 'submitted', now())`, [at.org, at.property, at.lease, at.contact]);
const monthAgo = async (months: number) => (await query<{ month: string }>("SELECT to_char(date_trunc('month', (now() AT TIME ZONE 'Asia/Taipei')::date) - make_interval(months => $1), 'YYYY-MM') AS month", [months])).rows[0].month;
/** Every list of 今天 has rows: bills late, payment reports, rentals ending, repairs, a message, bank lines, month close,
 * a signing for the administrator and a failed signing invitation. */
async function fill() {
  const admin = staff.admin.session, manager = staff.manager.session;
  for (let i = 0; i < 3; i++) await bill(await rental(`晴光路 ${i}`, "current_date - 300", "current_date + 200"), "current_date - 9");
  const ending = await rental("民生東路", "current_date - 300", "current_date + 20");
  // Reported now, for the bill of two months ago.
  await bill(ending, "current_date - 40", 2);
  await report(ending);
  for (const status of ["open", "triaged", "in_progress"]) await query(`INSERT INTO maintenance_tickets (org_id, ticket_number, property_id, status, title, created_at, reported_by_contact_id)
    VALUES ($1, (SELECT coalesce(max(ticket_number), 0) + 1 FROM maintenance_tickets WHERE org_id = $1), $2, $3::ticket_status, '浴室天花板滴水', now() - interval '3 days', $4)`,
  [ORG_ID, ending.property, status, status === "open" ? ending.contact : null]);
  const thread = (await query<{ id: string }>("INSERT INTO message_threads (org_id, kind, lease_id, property_id) VALUES ($1, 'lease', $2, $3) RETURNING id::text", [ORG_ID, ending.lease, ending.property])).rows[0].id;
  await query("INSERT INTO messages (org_id, thread_id, sender_contact_id, body) VALUES ($1, $2, $3, 'Synthetic question')", [ORG_ID, thread, ending.contact]);
  const account = (await query<{ id: string }>("INSERT INTO bank_accounts (org_id, nickname, currency) VALUES ($1, 'Synthetic account', 'TWD') RETURNING id::text", [ORG_ID])).rows[0].id;
  const file = (await query<{ id: string }>(`INSERT INTO files (org_id, storage_bucket, storage_path, file_name, mime_type, size_bytes, uploaded_by)
    VALUES ($1, 'bank-imports', $2, 'synthetic.csv', 'text/csv', 10, $3) RETURNING id::text`, [ORG_ID, `synthetic/${randomUUID()}.csv`, admin.userId])).rows[0].id;
  const imported = (await query<{ id: string }>(`INSERT INTO bank_statement_imports (org_id, bank_account_id, file_id, status, row_count, uploaded_by)
    VALUES ($1, $2, $3, 'completed', 1, $4) RETURNING id::text`, [ORG_ID, account, file, admin.userId])).rows[0].id;
  await query(`INSERT INTO bank_transactions (org_id, bank_account_id, import_id, row_number, posted_on, amount_minor, currency, description, counterparty_account_last5, raw, dedupe_hash, status)
    VALUES ($1, $2, $3, 1, current_date - 40, 1000, 'TWD', 'Synthetic memo', '12345', '{}'::jsonb, $4, 'unmatched')`, [ORG_ID, account, imported, randomUUID()]);
  await query(`INSERT INTO expenses (org_id, property_id, category, currency, amount_minor, incurred_on, paid_by, bill_to, status)
    VALUES ($1, $2, 'other', 'TWD', 1000, current_date - 70, 'manager_firm', 'owner', 'posted')`, [ORG_ID, ending.property]);
  const flow = new EsignFlowV3({ secret: randomUUID(), catalog: { code: testMailCatalog.code, signing: null },
    font: () => readFile(new URL("../../public/fonts/DroidSansFallback-subset.ttf", import.meta.url)),
    mail: async () => ({ ok: true, provider: "cloudflare", messageId: randomUUID() }) });
  const signing = await rental("信義路", "current_date", "current_date + 365", "pending_signature");
  // A second tenant who has not joined yet: the signing waits for that invitation, and its mail did not go out.
  const invited = (await query<{ id: string }>("INSERT INTO contacts (org_id, is_tenant, display_name) VALUES ($1, true, 'Synthetic invited') RETURNING id::text", [ORG_ID])).rows[0].id;
  await query("INSERT INTO lease_parties (org_id, lease_id, contact_id, role) VALUES ($1, $2, $3, 'co_tenant')", [ORG_ID, signing.lease, invited]);
  const invitation = (await query<{ id: string }>(`INSERT INTO invitations (org_id, kind, contact_id, lease_id, code_hash, status, expires_at, invited_by)
    VALUES ($1, 'tenant', $2, $3, $4, 'pending', now() + interval '1 day', $5) RETURNING id::text`, [ORG_ID, invited, signing.lease, "a".repeat(64), manager.userId])).rows[0].id;
  const pdf = await PDFDocument.create(); pdf.addPage();
  const sent = await flow.send(manager, { leaseId: signing.lease, pair: "company_tenant", pdf: new Uint8Array(await pdf.save()), foreign: [],
    companySignerId: admin.userId } as never) as unknown as { caseId: string; versionId: string };
  await query(`INSERT INTO app.mgt172_create_signing (org_id, lease_id, request_id, input_digest, started_at, outcome, settled_at, case_id, version_id)
    VALUES ($1, $2, gen_random_uuid(), $3, now(), 'send_failed', now(), $4, $5)`, [ORG_ID, signing.lease, "b".repeat(64), sent.caseId, sent.versionId]);
  await query("INSERT INTO app.mgt172_invite_delivery (org_id, lease_id, invitation_id, state) VALUES ($1, $2, $3, 'rejected')", [ORG_ID, signing.lease, invitation]);
}

test.before(async () => {
  clone = await cloneTestDatabase();
  Object.assign(process.env, ENV);
  mock.method(nextHeaders, "cookies", async () => ({ get: (key: string) => token && key.endsWith("condola_session") ? { value: token } : undefined }));
  mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/m" }));
  await query("UPDATE organizations SET settings = coalesce(settings, '{}') || '{\"collect_id\":false,\"require_id_before_sign\":false}'::jsonb WHERE id = $1", [ORG_ID]);
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) staff[role] = await actor(role);
  await allOn(ORG_ID);
  await fill();
  const repair = snoozeCandidates(await readTodayTurns(staff.admin.session)).find(x => x.item.type === "repair")!.candidate.key;
  const saved = await saveTodaySnooze(staff.admin.session, { key: repair, choice: SNOOZE_CHOICES[0] }, { turns: readTodayTurns });
  assert.equal(saved.ok, true);
});
test.after(async () => {
  mock.restoreAll();
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  await clone?.cleanup();
});

type Counted<T> = { value: T; statements: string[]; peak: number; waits: number; dbMs: number; wallMs: number; connections: number };
/** Every statement the app sends through the pg client. `peak`: the highest number of connections with an unanswered
 * statement at the same moment, which is what runs at once in the database: one connection runs its statements one by one.
 * `waits`: how often a connection was sent something new after everything before it was answered, one trip each.
 * `trip`: milliseconds every answer arrives later, as from a database further away. */
async function counted<T>(run: () => Promise<T>, trip = 0): Promise<Counted<T>> {
  const statements: string[] = [], original = Client.prototype.query, connect = Client.prototype.connect;
  const unanswered = new Map<Client, number>();
  let peak = 0, waits = 0, dbMs = 0, connections = 0;
  const watched = mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
    statements.push(String((args[0] as { text?: string })?.text ?? args[0]));
    if (!unanswered.has(this)) waits += 1;
    unanswered.set(this, (unanswered.get(this) ?? 0) + 1); peak = Math.max(peak, unanswered.size);
    const started = performance.now();
    const answer = Reflect.apply(original, this, args) as Promise<unknown>, later = () => new Promise(resolve => setTimeout(resolve, trip));
    const result = trip ? answer.then(value => later().then(() => value), error => later().then(() => { throw error; })) : answer;
    const done = () => { const left = unanswered.get(this)! - 1; if (left) unanswered.set(this, left); else unanswered.delete(this); dbMs += performance.now() - started; };
    result.then(done, done);
    return result;
  } as never);
  const connected = mock.method(Client.prototype, "connect", function (this: Client, ...args: unknown[]) { connections += 1; return Reflect.apply(connect, this, args); } as never);
  const started = performance.now();
  try { const value = await run(); return { value, statements, peak, waits, dbMs, wallMs: performance.now() - started, connections }; }
  finally { watched.mock.restore(); connected.mock.restore(); }
}
/** The page as the server renders it: the shell and the page side by side. */
async function open(as: Actor, trip = 0) {
  token = as.token; process.env.CONDOLA_ENV = "staging";
  return counted(() => inRequest(async () => {
    const [layout, page] = await Promise.all([
      ManagerLayout({ children: null }),
      DashboardPage({ searchParams: Promise.resolve({}) }),
    ]);
    return { layout: layout as React.ReactElement<Record<string, unknown>>, today: page as React.ReactElement<Record<string, unknown>> };
  }), trip);
}

/** With billing_previews one more: the count of MGT-233, which must fail for itself alone. */
const LIMIT = 41, AT_ONCE = 4, CONNECTIONS = 6;
type Turns = TodayPageData["turns"];
type Load = { turns: Turns; interim: TodayPageData["interim"]; signings: unknown; leaseSteps: unknown; monthly: unknown; failed: TodayPageData["failed"]; html: string };
const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never;
/** What the page shows, in one comparable value; the money figure by its totals, because the old reader also returned empty rooms. */
function shown(session: Session, load: Pick<TodayPageData, "turns" | "monthly" | "interim" | "failed" | "signings" | "leaseSteps">): Load {
  const { turns, monthly, interim, failed, signings, leaseSteps } = load;
  return { turns, interim, failed, signings, leaseSteps,
    monthly: monthly && { month: monthly.month, currency: monthly.defaultCurrency, counts: monthly.counts, noBills: monthly.noBills, totals: monthlyBillTotals(monthly.rows, monthly.defaultCurrency),
      bills: (monthly.rows as { lease_id?: string | null; currency: string; due: unknown; received: unknown }[]).filter(row => row.lease_id).map(row => [row.lease_id, row.currency, String(row.due), String(row.received)]) },
    html: renderToStaticMarkup(<AppRouterContext.Provider value={router}><TodayPage session={session} turns={withLeaseTurns(turns, signings as never, leaseSteps as never)} monthly={monthly} interim={interim} figuresFailed={failed} query={{}}
      setupFailed={signings.state === "unavailable" || leaseSteps.state === "unavailable"} /></AppRouterContext.Provider>) };
}
/** The page before this change: every reader for itself, as in the old src/app/m/page.tsx. */
const separate = (session: Session) => inRequest(async () => {
  const turns = await readTodayTurns(session), monthly = await readTodayMonthlyTurn(session);
  const legacy = await readTodayTurn(async () => ({ state: "ready" as const, data: await dashboard(session) }));
  const signings = await readTodayTurn(() => companySigningsToday3(session)), leaseSteps = await readTodayTurn(() => readLeaseSteps(session));
  const interim = legacy.state === "ready" ? { tickets: legacy.data.tickets, rooms: legacy.data.rooms, occupied: legacy.data.occupied } : undefined;
  return shown(session, { turns, monthly: monthly.state === "ready" ? monthly.data : undefined, interim, signings, leaseSteps,
    failed: { monthly: monthly.state === "unavailable", interim: legacy.state === "unavailable" } });
});
const together = (session: Session) => inRequest(async () => {
  const load = await readTodayPage(session);
  return shown(session, load);
});
/** Whether the company's statements leave together (true) or one by one. */
const pipeline = (org: string, on: boolean) => query("UPDATE organizations SET feature_flags = feature_flags || jsonb_build_object('today_pipeline', $2::boolean) WHERE id = $1", [org, on]);
/** Three ways to read the same database: every list's own reader, one by one, and sent together. */
async function same(session: Session, label: string) {
  const before = await separate(session);
  assert.ok(before.html.length > 0);
  await pipeline(session.orgId, false);
  const single = await together(session);
  await pipeline(session.orgId, true);
  assert.deepEqual(single, before, `${label}, one by one`);
  const after = await together(session);
  assert.deepEqual(after, before, label);
  return after;
}
const states = (load: Load) => Object.fromEntries(Object.entries(load.turns).filter(([key]) => key !== "roomUnits").map(([key, value]) => [key, (value as { state: string }).state]));

test("一次開頁：41 句以內、同時最多 4 句，每張清單都有資料", async () => {
  for (const role of ["admin", "manager", "accountant"] as const) {
    const load = await open(staff[role]);
    console.log(role, `${load.statements.length} statements, ${load.peak} at once, ${load.connections} connections, db ${Math.round(load.dbMs)} ms, wall ${Math.round(load.wallMs)} ms`);
    assert.ok(load.statements.length <= LIMIT, `${role}: ${load.statements.length} statements\n${load.statements.map(s => s.replace(/\s+/g, " ").slice(0, 120)).join("\n")}`);
    assert.ok(load.peak <= AT_ONCE, `${role}: ${load.peak} at once`);
    // Session, brand, switches, the plan reminder, the setup card, and one for all of 今天's transactions.
    assert.ok(load.connections <= CONNECTIONS, `${role}: ${load.connections} connections`);
    const { turns } = load.value.today.props as { turns: Turns };
    assert.ok(turns.payments.state === "ready" && turns.payments.mine.length > 0);
    assert.deepEqual(turns.payments.mine[0].bill, { month: await monthAgo(2), only: true }, `${role}: the month its link opens`);
    assert.equal(load.statements.filter(text => text.includes("report_months")).length, 1);
    assert.ok(turns.overdue.state === "ready" && turns.overdue.others.length > 0);
    if (role !== "manager") assert.ok(turns.bank?.state === "ready" && turns.bank.count > 0 && turns.monthClose?.state === "ready" && turns.monthClose.row);
    if (role === "accountant") continue;
    assert.ok(turns.rentals.state === "ready" && turns.rentals.mine.some(row => row.kind === "renewal_ask"));
    assert.ok(turns.repairs?.state === "ready" && turns.repairs.mine.length > 0);
    const { rows: named } = await query<{ id: string; name: string | null }>(`SELECT t.id::text, c.display_name AS name FROM maintenance_tickets t
      LEFT JOIN contacts c ON c.org_id = t.org_id AND c.id = t.reported_by_contact_id WHERE t.id = ANY($1::uuid[])`, [turns.repairs.mine.map(row => row.ticketId)]);
    assert.deepEqual(new Map(turns.repairs.mine.map(row => [row.ticketId, row.tenant ?? null])), new Map(turns.repairs.mine.map(row => [row.ticketId, named.find(one => one.id === row.ticketId)!.name])), `${role}: each repair names its own tenant`);
    assert.ok(named.some(one => one.name === "Synthetic tenant") && named.some(one => !one.name), `${role}: one with a tenant, one without`);
    assert.ok(turns.reply?.state === "ready" && turns.reply.threads > 0);
    assert.ok(turns.inviteFailures?.state === "ready" && turns.inviteFailures.rows.length > 0);
    assert.ok(turns.snoozes?.state === "ready" && turns.snoozes.today);
    assert.equal(turns.reminders?.state, "ready"); // MGT-229: nobody is missing a reminder here, and the page asked.
    assert.ok(turns.leaseSteps?.state === "ready" && turns.leaseSteps.rows.length > 0, `${role}: a lease that needs a step`);
    // MGT-210: the administrator has to sign; the manager who sent it sees whom it waits for.
    assert.deepEqual(turns.signings?.rows.map(row => [row.mine, row.companySigner !== null, row.missing.length]), [[role === "admin", role !== "admin", 2]]);
  }
});

test("today_pipeline 開著：同樣的查詢，等資料庫回答的次數少三分之一以上", async () => {
  // Statements that must wait for an answer first; the rest of each group leaves with the one before it.
  const WAITS = { admin: 26, manager: 26, accountant: 20 };
  for (const role of ["admin", "manager", "accountant"] as const) {
    await pipeline(ORG_ID, false);
    const single = await open(staff[role], 20);
    await pipeline(ORG_ID, true);
    const load = await open(staff[role], 20);
    console.log(role, `20 ms trip: ${single.waits} waits, ${Math.round(single.wallMs)} ms; together ${load.waits} waits, ${Math.round(load.wallMs)} ms`);
    assert.deepEqual([...load.statements].sort(), [...single.statements].sort(), `${role}: the same statements`);
    assert.equal(load.connections, single.connections);
    assert.equal(single.waits, single.statements.length, `${role}: one by one`);
    assert.ok(load.waits <= WAITS[role], `${role}: ${load.waits} waits`);
  }
});

test("每個角色看到的和各清單自己讀時完全一樣", async () => {
  const admin = await same(staff.admin.session, "admin");
  assert.deepEqual(new Set(Object.values(states(admin))), new Set(["ready"]));
  assert.equal(admin.turns.snoozes?.state === "ready" && admin.turns.snoozes.matched.length, 1, "the snoozed repair");
  const manager = await same(staff.manager.session, "manager");
  assert.equal(manager.turns.bank?.state, "off");
  const accountant = await same(staff.accountant.session, "accountant");
  assert.deepEqual([accountant.turns.rentals.state, accountant.turns.repairs?.state, accountant.turns.reply?.state, accountant.turns.payments.state], ["off", "off", "off", "ready"]);
  const maintenance = await same(staff.maintenance.session, "maintenance");
  assert.equal(maintenance.turns.payments.state, "off");
  assert.deepEqual([maintenance.interim, maintenance.failed.interim], [undefined, false], "the page's numbers belong to 今天's own right");
  assert.ok(admin.interim && accountant.interim);
});

const ROLES = ["admin", "manager", "accountant", "maintenance"] as const;
test("角色在這家公司改了、停用、移除，或登入已失效：結果和以前一樣", async () => {
  const member = (sql: string, id: string, ...more: unknown[]) => query(sql, [ORG_ID, id, ...more]);
  for (const role of ROLES) {
    const { session } = staff[role];
    for (const now of ROLES) if (now !== role) {
      await member("UPDATE org_members SET status = 'active', role = $3::org_role WHERE org_id = $1 AND user_id = $2", session.userId, now);
      await same(session, `${role} is now ${now}`);
    }
    await member("UPDATE org_members SET status = 'active', role = $3::org_role WHERE org_id = $1 AND user_id = $2", session.userId, role);
    await member("UPDATE org_members SET status = 'suspended' WHERE org_id = $1 AND user_id = $2", session.userId);
    const removed = await same(session, `${role} suspended`);
    for (const list of Object.values(removed.turns) as { state?: string; mine?: unknown[] }[]) assert.notEqual(list.state === "ready" && (list.mine?.length ?? 0) > 0, true);
    await member("UPDATE org_members SET status = 'active' WHERE org_id = $1 AND user_id = $2", session.userId);
    await query("UPDATE auth_sessions SET revoked_at = now() WHERE id = $1", [session.sessionId]);
    await same(session, `${role} signed out`);
    await query("UPDATE auth_sessions SET revoked_at = NULL WHERE id = $1", [session.sessionId]);
  }
  await same(staff.admin.session, "restored");
});

test("別家公司的人看不到這家的任何一列", async () => {
  const other = (await query<{ id: string }>("SELECT id::text FROM organizations WHERE id <> $1 AND environment = 'live' ORDER BY id LIMIT 1", [ORG_ID])).rows[0].id;
  await allOn(other);
  const outsider = await actor("admin", other);
  await same(outsider.session, "own company");
  const inside = await same({ ...outsider.session, orgId: ORG_ID, liveOrgId: ORG_ID }, "a session naming this company");
  for (const key of ["payments", "rentals", "overdue", "repairs"] as const) assert.notEqual(inside.turns[key]?.state, "ready", key);
  assert.deepEqual(inside.interim, { tickets: 0, rooms: 0, occupied: 0 });
});

test("練習區，以及還沒開練習區的人：和以前一樣", async () => {
  const { session } = staff.admin;
  await same({ ...session, needsSandbox: true }, "no sandbox yet");
  const sandbox = (await query<{ id: string }>(`INSERT INTO organizations (name, country_code, default_currency, environment, live_org_id)
    VALUES ('Synthetic sandbox', 'TW', 'TWD', 'sandbox', $1) RETURNING id::text`, [ORG_ID])).rows[0].id;
  await allOn(sandbox);
  await query("INSERT INTO org_members (org_id, user_id, role, status) VALUES ($1, $2, 'admin', 'active')", [sandbox, session.userId]);
  await bill(await rental("練習路", "current_date - 300", "current_date + 20", "active", sandbox), "current_date - 9");
  const practice = await same({ ...session, orgId: sandbox, environment: "sandbox" }, "sandbox");
  assert.ok(practice.turns.overdue.state === "ready" && practice.turns.overdue.others.length === 1);
  await same({ ...session, orgId: sandbox }, "a session that names the wrong environment");
});

test("今天的開關關閉時和以前一樣；開關讀不到時每張清單自己說讀不到", async () => {
  await query("UPDATE platform_settings SET value = value || '{\"enabled\":false}' WHERE key = 'today_dash'");
  for (const role of ROLES) await same(staff[role].session, `${role}, off`);
  await query("UPDATE platform_settings SET value = value || '{\"enabled\":true}' WHERE key = 'today_dash'");
  for (const flag of ["today_dash_vacant", "lease_renewal", "room_invite_v1", "today_dash_msg_reply", "esign", "helper_group_test"]) {
    await query("UPDATE organizations SET feature_flags = feature_flags || jsonb_build_object($2::text, false) WHERE id = $1", [ORG_ID, flag]);
    await same(staff.admin.session, `${flag} off`);
    await query("UPDATE organizations SET feature_flags = feature_flags || jsonb_build_object($2::text, true) WHERE id = $1", [ORG_ID, flag]);
  }
  const load = await broken(text => text.includes("jsonb_object_agg(k.key"), "SELECT 1/0", () => together(staff.admin.session));
  const { payments, rentals, overdue, repairs, bank, monthClose, reply } = load.turns;
  for (const list of [payments, rentals, overdue, repairs, bank, monthClose, reply]) assert.equal(list?.state, "unavailable");
  assert.equal((load.signings as { state: string }).state, "ready");
});

/** Runs a load while the statement that matches is replaced by one that really fails in its transaction. */
async function broken<T>(match: (text: string, values: unknown[]) => boolean, instead: string | ((text: string) => string), run: () => Promise<T>): Promise<T> {
  const original = Client.prototype.query;
  let hits = 0;
  const watched = mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
    if (match(String(args[0]), (args[1] as unknown[]) ?? [])) { hits += 1; return Reflect.apply(original, this, typeof instead === "string" ? [instead] : [instead(String(args[0])), args[1]]); }
    return Reflect.apply(original, this, args);
  } as never);
  try { const value = await run(); assert.ok(hits > 0, "the statement was not sent"); return value; } finally { watched.mock.restore(); }
}
const unavailable = { state: "unavailable" };
const NUMBERS = 'AS "monthClose"', number = (at: number) => (text: string, values: unknown[]) => text.includes(NUMBERS) && values[at] === true;
const esignLists = (at: number) => (text: string, values: unknown[]) => text.includes("AS invites") && values[at] === true;
/** Each list's own statement, and the only thing that may change on the page when it fails. */
const FAULTS: Record<string, { match: (text: string, values: unknown[]) => boolean; change: (load: Load) => Partial<Omit<Load, "turns">> & { turns?: Partial<Turns> } }> = {
  payments: { match: text => text.includes(PAYMENT_TURNS_SQL), change: () => ({ turns: { payments: unavailable as never } }) },
  bills: { match: text => text.includes("report_months"), change: ({ turns: { payments } }) => ({ turns: { payments: payments.state !== "ready" ? payments
    : { ...payments, mine: payments.mine.map(row => ({ ...row, bill: null })), others: payments.others.map(row => ({ ...row, bill: null })) } } }) },
  overdue: { match: text => text.includes(OVERDUE_TURNS_SQL), change: () => ({ turns: { overdue: unavailable as never } }) },
  rentals: { match: text => text.includes(RENTAL_TURNS_SQL), change: () => ({ turns: { rentals: unavailable as never, roomUnits: {} } }) },
  bank: { match: number(2), change: () => ({ turns: { bank: unavailable as never } }) },
  monthClose: { match: number(3), change: () => ({ turns: { monthClose: unavailable as never } }) },
  reply: { match: number(4), change: () => ({ turns: { reply: unavailable as never } }) },
  interim: { match: number(5), change: () => ({ interim: undefined, failed: { monthly: false, interim: true } }) },
  monthly: { match: text => text.includes("coalesce(inv.received, 0)::text AS received"), change: () => ({ monthly: undefined, failed: { monthly: true, interim: false } }) },
  repairs: { match: text => text.includes("app.b3_staff_repair_turns("), change: () => ({ turns: { repairs: unavailable as never } }) },
  titles: { match: (text, values) => text.includes(NUMBERS) && values[6] !== null, change: () => ({ turns: { repairs: unavailable as never } }) },
  signingAdmission: { match: text => text.includes(" AS caller"), change: () => ({ signings: unavailable, leaseSteps: unavailable, turns: { inviteFailures: unavailable as never } }) },
  signings: { match: esignLists(2), change: () => ({ signings: unavailable }) },
  invites: { match: esignLists(3), change: () => ({ turns: { inviteFailures: unavailable as never } }) },
  steps: { match: esignLists(4), change: () => ({ leaseSteps: unavailable }) },
  reminders: { match: (text, values) => text.includes("AS invites") && values[5] != null, change: () => ({ turns: { reminders: unavailable as never } }) },
  snoozes: { match: text => text.includes("app.b077_snooze_list("), change: () => ({ turns: { snoozes: unavailable as never } }) },
};
const data = ({ turns, interim, failed, signings, leaseSteps, monthly }: Load) => ({ turns, interim, failed, signings, leaseSteps, monthly });
async function onlyItself(name: string, instead: string) {
  const healthy = await together(staff.admin.session);
  assert.deepEqual(new Set(Object.values(states(healthy))), new Set(["ready"]));
  const page = await broken(FAULTS[name].match, instead, () => together(staff.admin.session)), load = data(page);
  const { turns: changed, ...rest } = FAULTS[name].change(healthy), before = data(healthy);
  const turns = { ...before.turns, ...changed };
  // 「稍後再說」 is asked for the rows that are there: a list that failed takes its own snoozed rows along.
  if (turns.snoozes?.state === "ready") {
    const keys = new Set(snoozeCandidates(turns).map(x => x.candidate.key));
    turns.snoozes = { ...turns.snoozes, matched: turns.snoozes.matched.filter(row => keys.has(row.key)) };
  }
  assert.deepEqual(load, { ...before, ...rest, turns }, name);
  // Spec-Change: a failed figure used to be an empty place; now it is marked as failed and says so (MGT-193-AC1).
  // A figure that could not be read says so where it stands; a figure that was read never does.
  assert.equal(page.html.includes("帳單目前無法載入，請再試一次。"), name === "monthly", name);
  assert.equal(page.html.includes("報修、出租目前無法載入，請再試一次。"), name === "interim", name);
}
test("MGT-193-AC1：一張清單出錯，其他清單照常", async () => {
  for (const on of [false, true]) {
    await pipeline(ORG_ID, on);
    for (const name of Object.keys(FAULTS)) await onlyItself(name, "SELECT 1/0");
  }
});
test("MGT-193-AC1：一張清單超過時間上限，只有它讀不到，整頁仍在期限內", async () => {
  // One of each way a list is read: a statement of its own, a shared one, the gateway, and the last read.
  for (const name of ["payments", "overdue", "rentals", "bills", "bank", "monthly", "interim", "repairs", "signingAdmission", "signings", "snoozes"]) {
    const started = Date.now();
    await onlyItself(name, "SELECT pg_sleep(60)");
    const took = Date.now() - started;
    // Its own limit (2 s, repairs 5 s; a number shares one statement first, then asks alone) plus the healthy load before it.
    // Spec-Change: the month's figure and the small numbers may now take 5 s (MGT-193-AC1, they had no limit before).
    const limit = ({ repairs: 8_000, monthly: 8_000, interim: 10_000 } as Record<string, number>)[name] ?? 7_000;
    assert.ok(took < limit, `${name} took ${took} ms`);
  }
});

test("today_pipeline 關著：超過時間上限也一樣只影響自己", async () => {
  await pipeline(ORG_ID, false);
  try { for (const name of ["payments", "overdue", "bank", "monthly"]) await onlyItself(name, "SELECT pg_sleep(60)"); }
  finally { await pipeline(ORG_ID, true); }
});

test("當月帳單的大數字慢，但在 5 秒內讀到：照常顯示", async () => {
  const healthy = await together(staff.admin.session);
  const slow = await broken(FAULTS.monthly.match, text => `SELECT q.* FROM (SELECT pg_sleep(2.6)) s, LATERAL (${text}) q`, () => together(staff.admin.session));
  assert.ok(slow.monthly); assert.deepEqual(data(slow), data(healthy));
});
test("MGT-233：未產生帳單的份數讀不到或太慢，只少那一句，當月帳單和整頁照常", async () => {
  const healthy = await together(staff.admin.session);
  const { noBills: _said, ...rest } = healthy.monthly as TodayMonthly, { counts } = rest, figure = { ...rest, counts: undefined, noBills: undefined };
  assert.ok(counts, "the page reads both counts"); void _said;
  for (const on of [false, true]) {
    await pipeline(ORG_ID, on);
    for (const instead of ["SELECT 1/0", "SELECT pg_sleep(60)"]) {
      const started = Date.now(), page = await broken(text => text.includes(LEASES_WITHOUT_BILL_SQL), instead, () => together(staff.admin.session)), took = Date.now() - started;
      assert.deepEqual(data(page), { ...data(healthy), monthly: figure }, `${instead}, ${on}`);
      assert.doesNotMatch(page.html, /today-missing-bills|帳單目前無法載入/);
      assert.ok(took < 4_000, `${instead}, ${on}: ${took} ms`);
    }
    // Its limit is one second and stays on for nothing else: what comes after it may take longer than that.
    const after = await broken(FAULTS.bills.match, text => `SELECT q.* FROM (SELECT pg_sleep(1.4)) s, LATERAL (${text}) q`, () => together(staff.admin.session));
    assert.deepEqual(data(after), data(healthy), `after the count, ${on}`);
    // The amounts slow but in time, and the count too slow: the amounts stay.
    const slow = await broken(text => text.includes(LEASES_WITHOUT_BILL_SQL) || FAULTS.monthly.match(text, []),
      text => text.includes(LEASES_WITHOUT_BILL_SQL) ? "SELECT pg_sleep(60)" : `SELECT q.* FROM (SELECT pg_sleep(2.6)) s, LATERAL (${text}) q`, () => together(staff.admin.session));
    assert.deepEqual(data(slow), { ...data(healthy), monthly: figure }, `slow amounts, ${on}`);
  }
});
test("MGT-233：billing_previews 關著，不數，也不多送一句", async () => {
  await query("UPDATE organizations SET feature_flags = feature_flags || '{\"billing_previews\":false}' WHERE id = $1", [ORG_ID]);
  try {
    const load = await open(staff.admin);
    assert.equal(load.statements.filter(text => text.includes("'missing'")).length, 0);
    assert.ok(load.statements.length < LIMIT, `${load.statements.length} statements`);
    const page = await same(staff.admin.session, "billing_previews off");
    assert.ok(page.monthly); assert.equal((page.monthly as unknown as TodayMonthly).counts, undefined);
  } finally { await query("UPDATE organizations SET feature_flags = feature_flags || '{\"billing_previews\":true}' WHERE id = $1", [ORG_ID]); }
});
test("維修、數字、當月帳單都慢但讀到了，超過 10 秒：最後讀的簽約和稍後再說照常顯示", async () => {
  const healthy = await together(staff.admin.session);
  const sleeps: [match: (text: string, values: unknown[]) => boolean, seconds: number][] = [[FAULTS.repairs.match, 4.5], [text => text.includes(NUMBERS), 1.5], [FAULTS.monthly.match, 4.5]];
  const seconds = (text: string, values: unknown[] = []) => sleeps.find(([match]) => match(text, values))?.[1];
  const started = Date.now();
  const slow = await broken((text, values) => seconds(text, values) !== undefined,
    text => `SELECT q.* FROM (SELECT pg_sleep(${seconds(text)})) s, LATERAL (${text}) q`, () => together(staff.admin.session));
  const took = Date.now() - started;
  assert.ok(took > 10_000, `${took} ms`);
  assert.equal((slow.signings as { state: string }).state, "ready");
  assert.deepEqual(data(slow), data(healthy));
});
test("合併的數字讀取失敗、重讀前角色改了：每個數字照新角色決定", async () => {
  const cases: { now: Role; states: Partial<Record<keyof Turns, string>> }[] = [
    { now: "manager", states: { bank: "off", monthClose: "off", reply: "ready", repairs: "ready" } },
    // The repairs were admitted before the change; their titles are refused after it, which is a failure, not an absent list.
    { now: "accountant", states: { bank: "ready", monthClose: "ready", reply: "off", repairs: "unavailable" } },
  ];
  for (const { now, states: expected } of cases) {
    const { session } = await actor("admin"), original = Client.prototype.query;
    let changed = false;
    const watched = mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
      if (changed || !String(args[0]).includes(NUMBERS)) return Reflect.apply(original, this, args);
      changed = true;
      return query("UPDATE org_members SET status = 'active', role = $3::org_role WHERE org_id = $1 AND user_id = $2", [ORG_ID, session.userId, now])
        .then(() => Reflect.apply(original, this, ["SELECT 1/0"]));
    } as never);
    let load: Load;
    try { load = await together(session); } finally { watched.mock.restore(); }
    assert.ok(changed);
    const read = states(load);
    for (const [key, state] of Object.entries(expected)) assert.equal(read[key], state, `admin is now ${now}: ${key}`);
  }
});

test("維修和前面幾張清單慢到超過 10 秒：還沒開始的清單讀不到，數字和當月帳單照常，兩種送法一樣", async () => {
  const healthy = await together(staff.admin.session);
  // The repairs' answer arrives after 6.4 s and three lists take 1.4 s each: the last of them starts at about 9.2 s and
  // ends at about 10.6 s, so every limit here is at least half a second away.
  const lists = (text: string) => (["overdue", "payments", "rentals"] as const).some(name => FAULTS[name].match(text, []));
  for (const on of [false, true]) {
    await pipeline(ORG_ID, on);
    const original = Client.prototype.query;
    let late = 0;
    const watched = mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
      const answer = Reflect.apply(original, this, args);
      if (!FAULTS.repairs.match(String(args[0]), [])) return answer;
      late += 1;
      return (answer as unknown as Promise<unknown>).then(async value => { await new Promise(resolve => setTimeout(resolve, 6_400)); return value; });
    } as never);
    let load: Load;
    try {
      load = await broken(lists, text => `SELECT q.* FROM (SELECT pg_sleep(1.4)) s, LATERAL (${text}) q`, () => together(staff.admin.session));
    } finally { watched.mock.restore(); }
    assert.equal(late, 1);
    for (const key of ["payments", "overdue", "rentals"] as const) assert.deepEqual(load.turns[key], healthy.turns[key], `${key}, ${on}`);
    // Their time to start (10 s) had passed; the figures' (15 s) had not.
    for (const key of ["bank", "monthClose", "reply", "repairs"] as const) assert.equal(load.turns[key]?.state, "unavailable", `${key}, ${on}`);
    assert.deepEqual([load.interim, load.monthly, load.failed], [healthy.interim, healthy.monthly, healthy.failed], `${on}`);
    assert.deepEqual(load.signings, healthy.signings);
  }
});

test("連線中途換掉：出錯之後才回來的答案全部不用，重新問過，每張清單仍照這個人的身分", async () => {
  await pipeline(ORG_ID, true);
  const healthy = await together(staff.admin.session), original = Client.prototype.query;
  // Behind a pooler that lost its server connection, the rest of a batch may land on another one: no BEGIN, user or role.
  const other = new Client({ connectionString: process.env.DATABASE_URL });
  await other.connect();
  const lost = new WeakSet<Client>();
  let cut = false;
  const moved: string[] = [];
  const watched = mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
    const text = String(args[0]);
    if (lost.has(this) && text !== "ROLLBACK") { moved.push(text); return Reflect.apply(original, other, args); }
    if (!cut && FAULTS.overdue.match(text, [])) {
      cut = true; lost.add(this);
      return (Reflect.apply(original, this, ["SELECT 1/0"]) as unknown as Promise<unknown>)
        .catch(() => { throw Object.assign(new Error("terminating connection"), { code: "57P01" }); });
    }
    return Reflect.apply(original, this, args);
  } as never);
  let load: Load;
  try { load = await together(staff.admin.session); } finally { watched.mock.restore(); await other.end(); }
  assert.ok(moved.some(text => text.includes(RENTAL_TURNS_SQL)), "the rentals ran on the other connection");
  assert.deepEqual(load.turns.overdue, unavailable);
  assert.equal(load.turns.snoozes?.state, "ready");
  assert.deepEqual(data(load), { ...data(healthy), turns: { ...data(healthy).turns, overdue: unavailable, snoozes: load.turns.snoozes } });
});

test("出錯之後的答案不算數：後面的清單在新的交易再問一次，前面的留著", async () => {
  const sent: string[] = [];
  let transactions = 0;
  const shared = new SharedRead<string>(async work => {
    const at = ++transactions;
    const client = { pipeline: true, query: async (sql: string) => {
      const name = /one|two|three|four/.exec(sql)?.[0] ?? "";
      if (name) sent.push(`${name} ${at}`);
      if (at === 1 && name === "two") throw Object.assign(new Error("lost"), { code: "57P01" });
      if (at === 1 && name === "four") throw Object.assign(new Error("lost"), { code: "08006" });
      return { rows: [{ v: `${name} ${at}` }] };
    } } as unknown as Client;
    await work({ client, opening: client, opened: async () => {} });
  }, async () => "", Date.now() + 5_000);
  const list = (name: string): Ask<string, string> => ({ limit: "2s", seqscan: "on", ask: () => ({ sql: name, values: [] }), from: row => (row as { v: string }).v });
  const answers = await shared.all({ one: list("one"), two: list("two"), three: list("three"), four: list("four") });
  await shared.close();
  assert.deepEqual(sent, ["one 1", "two 1", "three 1", "four 1", "three 2", "four 2"]);
  assert.equal(answers.two?.status, "rejected");
  assert.deepEqual([answers.one, answers.three, answers.four].map(answer => answer?.status === "fulfilled" && answer.value), ["one 1", "three 2", "four 2"]);
});

/** The statements that read a list for someone the role check let through. The month's figure and the small
 * counts are not among them: they rest on row security, as in their own readers. */
const ROLE_LISTS = ["payments", "bills", "overdue", "rentals", "bank", "monthClose", "reply", "titles"] as const;
async function sentStatements(run: () => Promise<unknown>) {
  const original = Client.prototype.query, sent: [string, unknown[]][] = [];
  const watched = mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
    sent.push([String(args[0]), (args[1] as unknown[]) ?? []]);
    return Reflect.apply(original, this, args);
  } as never);
  try { await run(); return sent; } finally { watched.mock.restore(); }
}
const listsIn = (sent: [string, unknown[]][]) => ROLE_LISTS.filter(name => sent.some(([text, values]) => FAULTS[name].match(text, values)));
test("角色檢查沒過：那張清單的查詢根本沒有送到資料庫", async () => {
  const { session } = staff.admin;
  assert.deepEqual(listsIn(await sentStatements(() => together(session))), [...ROLE_LISTS], "with the role, each is sent");
  // The session still says administrator; the database says otherwise.
  const now: [label: string, sql: string, lists: string[]][] = [
    ["maintenance", "status = 'active', role = 'maintenance'", []], ["suspended", "status = 'suspended'", []],
    ["accountant", "status = 'active', role = 'accountant'", ["payments", "bills", "overdue", "bank", "monthClose"]],
    ["manager", "status = 'active', role = 'manager'", ["payments", "bills", "overdue", "rentals", "reply", "titles"]],
  ];
  try {
    for (const [label, change, lists] of now) {
      await query(`UPDATE org_members SET ${change} WHERE org_id = $1 AND user_id = $2`, [ORG_ID, session.userId]);
      assert.deepEqual(listsIn(await sentStatements(() => together(session))), lists, label);
    }
  } finally { await query("UPDATE org_members SET status = 'active', role = 'admin' WHERE org_id = $1 AND user_id = $2", [ORG_ID, session.userId]); }
  const other = (await query<{ id: string }>("SELECT id::text FROM organizations WHERE id <> $1 AND environment = 'live' ORDER BY id LIMIT 1", [ORG_ID])).rows[0].id;
  const outsider = await actor("admin", other);
  assert.deepEqual(listsIn(await sentStatements(() => together({ ...outsider.session, orgId: ORG_ID, liveOrgId: ORG_ID }))), [], "another company's person");
});

/** The statements that open the signed-in person's transaction, with its role check last. "for": the database role alone. */
const switches = (text: string, to: string) => text.startsWith("SET LOCAL") && text.endsWith(to);
const opens = (part: string) => (text: string) => part.startsWith("for ") ? switches(text, part.slice(4)) : text.includes(part);
const OPENING: Record<string, string> = { begin: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", person: "set_config('request.jwt.claim.sub', $1, true), set_config('statement_timeout'",
  company: "set_config('request.jwt.claim.role', 'authenticated', true)", role: "for authenticated", check: "AS money" };
test("開頭或角色檢查出錯：這個人的查詢一句都沒有送出", async () => {
  for (const [name, text] of Object.entries(OPENING)) {
    let load: Load | undefined;
    const sent = await sentStatements(async () => { load = await broken(opens(text), "SELECT 1/0", () => together(staff.admin.session)); });
    assert.deepEqual(listsIn(sent), [], name);
    assert.ok(!sent.some(([sql, values]) => FAULTS.monthly.match(sql, values) || sql.includes(NUMBERS)), `${name}: nor a figure`);
    for (const key of ["payments", "overdue", "rentals", "bank", "monthClose", "reply", "repairs"] as const) assert.equal(load!.turns[key]?.state, "unavailable", `${name}: ${key}`);
    assert.deepEqual(load!.failed, { monthly: true, interim: true }, name);
  }
});

/** The app's connections all run on `size` database sessions that stay open and go to whoever comes next, as behind a
 * transaction pooler. Nothing is reset between them: what a load leaves behind, the next one gets. */
async function onPooler<T>(run: (sessions: Client[]) => Promise<T>): Promise<T> {
  const { query: send, connect, end } = Client.prototype, sessions: Client[] = [], idle: Client[] = [], uses = new WeakMap<Client, Client>(), own = new WeakSet<Client>();
  const mocks = [
    mock.method(Client.prototype, "connect", async function (this: Client) {
      let session = idle.pop();
      if (!session) {
        session = new Client({ connectionString: process.env.DATABASE_URL, pipeline: true }); own.add(session);
        await (Reflect.apply(connect, session, []) as Promise<unknown>); sessions.push(session);
      }
      uses.set(this, session);
    } as never),
    mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) { return Reflect.apply(send, uses.get(this) ?? this, args); } as never),
    mock.method(Client.prototype, "end", async function (this: Client) { const session = uses.get(this); if (session && uses.delete(this)) idle.push(session); } as never),
  ];
  try { return await run(sessions); }
  finally { mocks.forEach(m => m.mock.restore()); for (const session of sessions) await (Reflect.apply(end, session, []) as Promise<unknown>); }
}
const LEFT_SQL = `SELECT current_user::text AS "user", session_user::text AS login, current_setting('role') AS role, current_setting('statement_timeout') AS statement_timeout, current_setting('lock_timeout') AS lock_timeout,
  current_setting('enable_seqscan') AS enable_seqscan, current_setting('transaction_read_only') AS read_only, ${["request.jwt.claim.sub", "request.jwt.claim.role", "app.active_org_id", "app.env", "app.session_id", "app.context_revision", "app.b120_env_v2"]
    .map(key => `coalesce(current_setting('${key}', true), '') AS "${key}"`).join(", ")}`;
test("一批查詢中途出錯後，資料庫連線上不留身分、角色或設定；下一個人只看到自己的", async () => {
  const other = (await query<{ id: string }>("SELECT id::text FROM organizations WHERE id <> $1 AND environment = 'live' ORDER BY id LIMIT 1", [ORG_ID])).rows[0].id;
  const outsider = await actor("admin", other);
  const expected = { admin: await together(staff.admin.session), outsider: await together(outsider.session) };
  const fresh = (await query(LEFT_SQL)).rows[0];
  assert.deepEqual([fresh.user, fresh.role, fresh["request.jwt.claim.sub"]], [fresh.login, "none", ""]);
  const faults: [string, (text: string, values: unknown[]) => boolean][] = [...Object.entries(FAULTS).map(([name, { match }]) => [name, match] as [string, typeof match]),
    ...Object.entries(OPENING).map(([name, text]) => [`opening: ${name}`, opens(text)] as [string, (text: string) => boolean]),
    ["opening: gateway", text => text.includes("'service_role', true)")], ["opening: gateway role", opens("for service_role")], ["opening: gateway limits", text => text.includes("set_config('lock_timeout', '1s', true)")]];
  await onPooler(async sessions => {
    const clean = async (name: string) => { for (const session of sessions) {
      assert.deepEqual((await session.query(LEFT_SQL)).rows[0], fresh, name);
      assert.equal(session.getTransactionStatus(), "I", `${name}: no transaction left open`);
    } };
    for (const on of [true, false]) {
      await pipeline(ORG_ID, on);
      for (const [name, match] of faults) {
        await broken(match, "SELECT 1/0", () => together(staff.admin.session));
        await clean(name);
      }
      await broken(FAULTS.overdue.match, "SELECT pg_sleep(60)", () => together(staff.admin.session));
      await clean("timeout");
      assert.deepEqual(data(await together(outsider.session)), data(expected.outsider), "the next person");
      assert.deepEqual(data(await together(staff.admin.session)), data(expected.admin));
    }
    assert.equal(sessions.length, 1, "every load ran on the same database session");
  });
});

/** Every connection of the app comes from a pool of `size`; the next one waits until one is given back. */
async function pooled<T>(size: number, run: () => Promise<T>): Promise<T> {
  const connect = Client.prototype.connect, end = Client.prototype.end, held = new WeakSet<Client>(), waiting: (() => void)[] = [];
  let free = size;
  const release = (client: Client) => { if (held.delete(client)) { const next = waiting.shift(); if (next) next(); else free += 1; } };
  const connected = mock.method(Client.prototype, "connect", async function (this: Client) {
    if (free) free -= 1; else await new Promise<void>(resolve => waiting.push(resolve));
    held.add(this);
    try { return await (Reflect.apply(connect, this, []) as Promise<unknown>); } catch (error) { release(this); throw error; }
  } as never);
  const ended = mock.method(Client.prototype, "end", async function (this: Client) {
    try { return await (Reflect.apply(end, this, []) as Promise<unknown>); } finally { release(this); }
  } as never);
  try { return await run(); } finally { connected.mock.restore(); ended.mock.restore(); }
}
const allRead = (turns: Turns) => (["payments", "rentals", "overdue", "repairs", "bank", "monthClose", "reply", "inviteFailures", "snoozes"] as const).every(key => turns[key]?.state === "ready");
test("只剩一條連線時，整頁照樣很快讀完，每張清單都有", async () => {
  const started = Date.now();
  const load = await pooled(1, () => open(staff.admin));
  const took = Date.now() - started;
  console.log(`one connection: ${load.statements.length} statements, ${took} ms`);
  const { turns, monthly, interim } = load.value.today.props as unknown as { turns: Turns; monthly: unknown; interim: unknown };
  assert.ok(allRead(turns)); assert.ok(monthly && interim && turns.signings?.rows.length);
  assert.ok(load.statements.length <= LIMIT, `${load.statements.length} statements`);
  assert.ok(took < 3_000, `${took} ms`);
  for (const role of ["manager", "accountant"] as const) {
    const page = await pooled(1, () => together(staff[role].session));
    assert.deepEqual(data(page), data(await together(staff[role].session)), role);
    assert.deepEqual(page.failed, { monthly: false, interim: false }, role);
  }
});
test("只剩一條連線時一張清單出錯：只有它讀不到，其他照常，不會卡住", async () => {
  // One for each way a transaction ends early: the gateway's first, the person's, the shared numbers, and the last one.
  for (const name of ["repairs", "overdue", "bank", "signingAdmission", "signings"]) {
    const started = Date.now();
    await pooled(1, () => onlyItself(name, "SELECT 1/0"));
    assert.ok(Date.now() - started < 5_000, `${name}: ${Date.now() - started} ms`);
  }
});
test("四十人同時開、連線只有十五條：每一頁都讀得完整", async () => {
  const started = Date.now();
  const loads = await pooled(15, () => Promise.all(Array.from({ length: 40 }, (_, i) => inRequest(() => readTodayPage(staff[i % 2 ? "admin" : "accountant"].session)))));
  console.log(`forty loads: ${Date.now() - started} ms`);
  loads.forEach((load, i) => { if (i % 2) assert.ok(allRead(load.turns), `load ${i}`); assert.deepEqual(load.failed, { monthly: false, interim: false }); assert.ok(load.monthly && load.interim); });
});
test("頁面還在讀簽約時，同一人的下一個點擊不用等", async () => {
  const { session } = staff.admin;
  let reading = () => {};
  const signingRead = new Promise<void>(resolve => { reading = resolve; });
  const load = broken((text, values) => { const hit = FAULTS.signings.match(text, values); if (hit) reading(); return hit; }, "SELECT pg_sleep(60)", () => together(session));
  await signingRead;
  const started = Date.now();
  await query("UPDATE auth_sessions SET last_active_at = now() WHERE id = $1", [session.sessionId]);
  assert.ok(Date.now() - started < 500, `${Date.now() - started} ms`);
  // The click changed the row the last read locks: it asks once more, and the list is there.
  assert.equal((await load).turns.snoozes?.state, "ready");
});
test("住在裡面的同住人傳的訊息，也算待你回覆", async () => {
  const count = async () => { const { reply } = (await together(staff.admin.session)).turns; return reply?.state === "ready" ? reply.threads : -1; };
  const before = await count();
  const at = await rental("同住路", "current_date - 30", "current_date + 200");
  const occupant = (await query<{ id: string }>("INSERT INTO contacts (org_id, is_tenant, display_name) VALUES ($1, true, 'Synthetic occupant') RETURNING id::text", [ORG_ID])).rows[0].id;
  await query("INSERT INTO lease_parties (org_id, lease_id, contact_id, role) VALUES ($1, $2, $3, 'occupant')", [ORG_ID, at.lease, occupant]);
  const thread = (await query<{ id: string }>("INSERT INTO message_threads (org_id, kind, lease_id, property_id) VALUES ($1, 'lease', $2, $3) RETURNING id::text", [ORG_ID, at.lease, at.property])).rows[0].id;
  await query("INSERT INTO messages (org_id, thread_id, sender_contact_id, body) VALUES ($1, $2, $3, 'Synthetic question')", [ORG_ID, thread, occupant]);
  assert.equal(await count(), before + 1);
  await same(staff.admin.session, "with an occupant's message");
});

const paid = (load: Load) => load.turns.payments.state === "ready" ? load.turns.payments.mine : assert.fail(load.turns.payments.state);
test("MGT-125：回報的帳單在較早的月份，連結打開那個月，和原本的讀法一樣；月份讀不到時也一樣", async () => {
  const { session } = staff.admin, month = await monthAgo(2), link = `href="/m/payments?month=${month}&amp;`;
  const page = await same(session, "a bill of two months ago");
  assert.deepEqual(paid(page).map(row => row.bill), [{ month, only: true }]);
  assert.ok(page.html.includes(link));
  // The month can't be read: the row and the count stay, and the link opens the list of reports.
  const before = await broken(FAULTS.bills.match, "SELECT 1/0", () => separate(session)), after = await broken(FAULTS.bills.match, "SELECT 1/0", () => together(session));
  assert.deepEqual(after, before);
  assert.deepEqual(paid(after).map(row => row.bill), [null]);
  assert.ok(!after.html.includes(link) && after.html.includes('href="/m/payments?tab=yours"'));
});
test("MGT-125：已結束租約的帳單月份，照 lease_end_invoices 的開關，和原本的讀法一樣", async () => {
  const { session } = staff.admin, KEY = "lease_end_invoices", month = await monthAgo(3);
  const ended = await rental("舊約路", "current_date - 400", "current_date - 30", "ended");
  await bill(ended, "current_date - 70", 3); await report(ended);
  const ofEnded = (load: Load) => paid(load).find(row => row.leaseId === ended.lease)?.bill;
  const company = (key: string, on: boolean) => query("UPDATE organizations SET feature_flags = feature_flags || jsonb_build_object($2::text, $3::boolean) WHERE id = $1", [ORG_ID, key, on]);
  assert.equal(ofEnded(await same(session, "off")), null);
  await query(`INSERT INTO platform_settings (key, value) VALUES ($1, jsonb_build_object('enabled', true, 'allowed_org_ids', jsonb_build_array($2::text)))
    ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [KEY, ORG_ID]);
  assert.equal(ofEnded(await same(session, "platform only")), null);
  await company(KEY, true);
  assert.deepEqual(ofEnded(await same(session, "on")), { month, only: true });
  await query("UPDATE platform_settings SET value = value || '{\"allowed_org_ids\":[]}' WHERE key = $1", [KEY]);
  assert.equal(ofEnded(await same(session, "not on the allow list")), null);
  await company(KEY, false);
});
/** 收款 at the address a row opens, as the server renders it. An error inside the page fails the test. */
async function moneyPage(as: Actor, href: string) {
  token = as.token; process.env.CONDOLA_ENV = "staging";
  return inRequest(async () => {
    const page = await PaymentsPage({ searchParams: Promise.resolve(Object.fromEntries(new URL(href, "http://127.0.0.1").searchParams)) });
    const errors: unknown[] = [];
    const { prelude } = await prerenderToNodeStream(<AppRouterContext.Provider value={router}>{page}</AppRouterContext.Provider>, { onError: error => { errors.push(error); } });
    let html = "";
    for await (const chunk of prelude) html += chunk;
    if (errors.length) throw errors[0];
    return html;
  });
}
test("MGT-210-AC3：新租客在十二月回報一月的第一張帳單（租金加押金），今天那一列打開一月的待確認繳款，確認面板已打開", async () => {
  const org = (await query<{ id: string }>(`INSERT INTO organizations (name, country_code, default_currency, timezone) VALUES ('Synthetic first bill', 'TW', 'TWD', 'Asia/Taipei') RETURNING id::text`)).rows[0].id;
  await allOn(org);
  await query("UPDATE organizations SET feature_flags = feature_flags || '{\"daily_ops_pay_confirm\":true}' WHERE id = $1", [org]);
  await query(`INSERT INTO platform_settings (key, value) VALUES ('daily_ops_pay_confirm', jsonb_build_object('enabled', true, 'allowed_org_ids', jsonb_build_array($1::text)))
    ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [org]);
  // Moves in on 1 January 2027; the first bill is January's, due in December, and is reported as paid in December.
  const home = await rental("新生南路", "'2027-01-01'", "'2027-12-31'", "active", org);
  const invoice = (await query<{ id: string }>(`INSERT INTO invoices (org_id, property_id, lease_id, invoice_number, currency, issue_date, due_date, period_start, period_end, status)
    VALUES ($1, $2, $3, $4, 'TWD', '2026-12-20', '2026-12-29', '2027-01-01', '2027-01-31', 'open') RETURNING id::text`, [org, home.property, home.lease, randomUUID()])).rows[0].id;
  await query(`INSERT INTO invoice_lines (org_id, invoice_id, line_no, charge_type, description, quantity, unit_amount_minor, amount_minor)
    VALUES ($1, $2, 1, 'rent', 'Synthetic rent', 1, 1200000, 1200000), ($1, $2, 2, 'deposit', 'Synthetic deposit', 1, 2400000, 2400000)`, [org, invoice]);
  const payment = (await query<{ id: string }>(`INSERT INTO payments (org_id, property_id, lease_id, payer_contact_id, currency, amount_minor, method, paid_on, source, status, submitted_at)
    VALUES ($1, $2, $3, $4, 'TWD', 3600000, 'bank_transfer', '2026-12-22', 'tenant_portal', 'submitted', '2026-12-22T04:00:00Z') RETURNING id::text`, [org, home.property, home.lease, home.contact])).rows[0].id;
  const href = `/m/payments?month=2027-01&tab=yours&confirm=${payment}`, row = `id="bill-${home.lease}"`, panel = 'data-testid="pay-confirm-rows"';
  for (const role of ["admin", "manager", "accountant"] as const) {
    const viewer = await actor(role, org);
    const today = await same(viewer.session, role);
    assert.deepEqual(paid(today).map(item => [item.id, item.bill]), [[payment, { month: "2027-01", only: true }]], role);
    assert.ok(today.html.includes(`href="${href.replaceAll("&", "&amp;")}"`), `${role}: the row's own link`);
    const load = await open(viewer);
    console.log(`first bill, ${role}`, `${load.statements.length} statements, ${load.peak} at once`);
    assert.ok(load.statements.length <= LIMIT && load.peak <= AT_ONCE, role);
    const january = await moneyPage(viewer, href);
    assert.ok(january.includes('data-month="2027-01"') && january.includes(row), `${role}: January lists the bill`);
    assert.match(january, /aria-current="page"[^>]*data-testid="money-tab-yours"/, role);
    assert.equal(january.split(panel).length, 2, `${role}: the confirm panel is open`);
    assert.match(january, new RegExp(`name="paymentId"[^>]*value="${payment}"`), `${role}: it confirms this report`);
    // Where the row used to lead: December does not list the bill, and no panel is open.
    const december = await moneyPage(viewer, "/m/payments?month=2026-12&tab=yours");
    assert.ok(december.includes('data-month="2026-12"') && !december.includes(row) && !december.includes(panel), role);
  }
});
test("沒有任何回報時，不多問帳單月份", async () => {
  const org = (await query<{ id: string }>(`INSERT INTO organizations (name, country_code, default_currency) VALUES ('Synthetic empty', 'TW', 'TWD') RETURNING id::text`)).rows[0].id;
  await allOn(org);
  const { session } = await actor("admin", org);
  const load = await counted(() => together(session));
  assert.deepEqual(paid(load.value), []);
  assert.ok(!load.statements.some(text => text.includes("report_months")));
  await same(session, "no reports");
});

test("資料多的公司：每個角色的列、順序和數字，三種讀法完全一樣", async () => {
  for (let i = 0; i < 14; i++) {
    const home = await rental(`松江路 ${i + 10}`, "current_date - 300", `current_date + ${[10, 25, 45, 80, 200][i % 5]}`);
    // Every third property keeps the calendar of another time zone.
    if (i % 3 === 1) await query("UPDATE properties SET timezone = 'America/Los_Angeles' WHERE id = $1", [home.property]);
    // Late, due today and not due yet; two of them late by the same number of days.
    for (let m = 0; m < 3; m++) await bill(home, `current_date - ${m * 30 + (i % 4) - 1}`, m);
    if (i % 3 === 0) await report(home);
    await query(`INSERT INTO maintenance_tickets (org_id, ticket_number, property_id, status, title, created_at)
      VALUES ($1, (SELECT coalesce(max(ticket_number), 0) + 1 FROM maintenance_tickets WHERE org_id = $1), $2, $3::ticket_status, $4, now() - make_interval(days => $5))`,
    [ORG_ID, home.property, ["open", "triaged", "in_progress"][i % 3], `Synthetic repair ${i}`, i % 5]);
    if (i % 4 === 0) {
      const thread = (await query<{ id: string }>("INSERT INTO message_threads (org_id, kind, lease_id, property_id) VALUES ($1, 'lease', $2, $3) RETURNING id::text", [ORG_ID, home.lease, home.property])).rows[0].id;
      await query("INSERT INTO messages (org_id, thread_id, sender_contact_id, body) VALUES ($1, $2, $3, 'Synthetic question')", [ORG_ID, thread, home.contact]);
    }
  }
  // Both tenants joined a room at 20:00 UTC on 10 November, and their lease there ended on the 10th. In Los Angeles that is
  // the same day, so nothing is left to do; in Taipei it is the 11th, so they need a new lease.
  const rejoined: Record<string, string> = {};
  for (const zone of ["America/Los_Angeles", "Asia/Taipei"]) {
    const home = await rental(`復興路 ${zone}`, "'2025-11-11'", "'2026-11-10'", "ended");
    rejoined[zone] = home.contact;
    await query("UPDATE properties SET timezone = $2 WHERE id = $1", [home.property, zone]);
    await query("UPDATE units SET rental_mode = 'by_room' WHERE id = $1", [home.unit]);
    const room = (await query<{ id: string }>("INSERT INTO rooms (org_id, unit_id, label) VALUES ($1, $2, 'A 室') RETURNING id::text", [ORG_ID, home.unit])).rows[0].id;
    await query("UPDATE leases SET target_unit_id = NULL, target_room_id = $2, esign_status = 'fully_signed', created_at = '2025-11-01T00:00:00Z' WHERE id = $1", [home.lease, room]);
    await query(`INSERT INTO invitations (org_id, kind, contact_id, target_room_id, code_hash, status, expires_at, created_at, accepted_at, accepted_by, invited_by)
      SELECT $1, 'tenant', $2, $3, $4, 'accepted', now() + interval '1 day', '2026-11-10T20:00:00Z', '2026-11-10T20:00:00Z', c.user_id, $5 FROM contacts c WHERE c.id = $2`,
    [ORG_ID, home.contact, room, randomUUID().replaceAll("-", "").repeat(2), staff.admin.session.userId]);
  }
  const admin = await same(staff.admin.session, "admin");
  assert.deepEqual(new Set(Object.values(states(admin))), new Set(["ready"]));
  const waiting = JSON.stringify(admin.leaseSteps);
  assert.deepEqual(Object.entries(rejoined).filter(([, contact]) => waiting.includes(contact)).map(([zone]) => zone), ["Asia/Taipei"]);
  const { payments, overdue, rentals, repairs } = admin.turns;
  assert.ok(payments.state === "ready" && payments.mine.length >= 5 && overdue.state === "ready" && overdue.others.length >= 8 && rentals.state === "ready" && rentals.mine.length >= 5 && repairs?.state === "ready" && repairs.mine.length >= 14);
  for (const role of ["manager", "accountant", "maintenance"] as const) await same(staff[role].session, role);
});

test("同名物件的同名房間：兩種讀法的順序一樣，照租約編號", async () => {
  const leases: string[] = [];
  for (let i = 0; i < 6; i++) leases.push((await rental("同名路", "current_date - 30", "current_date + 200")).lease);
  assert.deepEqual((await rentRoll(staff.admin.session)).filter(row => row.property_name === "同名路").map(row => row.lease_id), leases.sort());
  await same(staff.admin.session, "homes with the same name");
});

test("有自訂角色的公司：仍用原本的讀法，同時最多 4 句", async () => {
  await query(`INSERT INTO platform_settings (key, value) VALUES ('custom_roles', jsonb_build_object('enabled', true, 'allowed_org_ids', jsonb_build_array($1::text)))
    ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [ORG_ID]);
  await query("UPDATE organizations SET feature_flags = feature_flags || '{\"custom_roles\":true}' WHERE id = $1", [ORG_ID]);
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID]);
  try {
    // A person with a custom role of their own: some of the manager's keys.
    const { session } = await actor("manager"), admin = await resolveCustomRoleSession(staff.admin.session);
    const memberId = (await query<{ id: string }>("SELECT id::text FROM org_members WHERE org_id = $1 AND user_id = $2", [ORG_ID, session.userId])).rows[0].id;
    const { roleId } = await governCustomRole(admin, { operation: "create", grants: ["dash.view", "props.view", "leases.edit", "tickets.update"], requestId: randomUUID() });
    await governCustomRole(admin, { operation: "assign", roleId: roleId!, memberId, requestId: randomUUID() });
    const custom = await same(await resolveCustomRoleSession(session), "a custom role");
    assert.deepEqual([custom.turns.payments.state, custom.turns.rentals.state, custom.turns.repairs?.state], ["off", "ready", "ready"]);
    for (const role of ["admin", "manager", "accountant"] as const) await same(await resolveCustomRoleSession(staff[role].session), `${role}, resolved`);
    await assert.rejects(readTodayPage(staff.maintenance.session), { key: "errors.forbidden" }, "maintenance has no 今天 in such a company");
    for (const role of ["admin", "manager", "accountant"] as const) {
      await same(staff[role].session, `${role}, custom roles`);
      const load = await open(staff[role]);
      console.log(`custom roles, ${role}`, `${load.statements.length} statements, ${load.peak} at once, db ${Math.round(load.dbMs)} ms, wall ${Math.round(load.wallMs)} ms`);
      assert.ok(load.peak <= AT_ONCE, `${role}: ${load.peak} at once`);
    }
  } finally {
    delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
    await query("UPDATE organizations SET feature_flags = feature_flags - 'custom_roles' WHERE id = $1", [ORG_ID]);
  }
});
