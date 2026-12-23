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
import ManagerLayout from "@/app/m/layout";
import DashboardPage from "@/app/m/page";
import { UrgentItemsSection } from "@/components/v3/m/urgent/urgent-items";
import { TodayPage } from "@/components/v3/m/today/today";
import { monthlyBillTotals } from "../lib/b3-today";
import { SNOOZE_CHOICES } from "../lib/b077-today-snooze";
import { saveTodaySnooze, snoozeCandidates } from "./b077-today-snooze";
import { OVERDUE_TURNS_SQL } from "./b3-overdue-turns";
import { RENTAL_TURNS_SQL } from "./b3-rental-turns";
import { buildStoredConsent } from "./consent";
import { query } from "./db";
import { EsignFlowV3 } from "./esign/v3";
import { testMailCatalog } from "./esign/mail-v3-fixture";
import { FlowError } from "./errors";
import { companySigningsToday3 } from "./esign/signer-ui";
import { readUrgentItems } from "./helper-urgent";
import { ORG_ID } from "./ids";
import { dashboard } from "./queries";
import { sessionTokenHash } from "./session";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { readTodayPage, type TodayPageData } from "./today-page-load";
import { readTodayMonthly, readTodayTurn, readTodayTurns } from "./today-v3";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
Object.assign(globalThis, { React });
const FLAGS = ["today_home", "today_dash", "bank_matching", "tenant_thread_create", "vendor_link", "room_invite_v1", "billing_previews",
  "payment_results_v2", "photo_repair_v1", "maint_unit_assign", "pricing_trial", "move_out_notice", "lease_renewal"];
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
async function bill(at: { org: string; property: string; lease: string }, due: string) {
  const id = (await query<{ id: string }>(`INSERT INTO invoices (org_id, property_id, lease_id, invoice_number, currency, issue_date, due_date, period_start, status)
    VALUES ($1, $2, $3, $4, 'TWD', current_date, ${due}, date_trunc('month', current_date)::date, 'open') RETURNING id::text`, [at.org, at.property, at.lease, randomUUID()])).rows[0].id;
  await query(`INSERT INTO invoice_lines (org_id, invoice_id, line_no, charge_type, description, quantity, unit_amount_minor, amount_minor)
    VALUES ($1, $2, 1, 'rent', 'Synthetic rent', 1, 1200000, 1200000)`, [at.org, id]);
}
/** Every list of 今天 has rows: bills late, payment reports, rentals ending, repairs, a message, bank lines, month close,
 * a signing for the administrator and a failed signing invitation. */
async function fill() {
  const admin = staff.admin.session, manager = staff.manager.session;
  for (let i = 0; i < 3; i++) await bill(await rental(`晴光路 ${i}`, "current_date - 300", "current_date + 200"), "current_date - 9");
  const ending = await rental("民生東路", "current_date - 300", "current_date + 20");
  await query(`INSERT INTO payments (org_id, property_id, lease_id, payer_contact_id, currency, amount_minor, method, paid_on, source, status, submitted_at)
    VALUES ($1, $2, $3, $4, 'TWD', 1200000, 'bank_transfer', current_date, 'tenant_portal', 'submitted', now())`, [ORG_ID, ending.property, ending.lease, ending.contact]);
  for (const status of ["open", "triaged", "in_progress"]) await query(`INSERT INTO maintenance_tickets (org_id, ticket_number, property_id, status, title, created_at)
    VALUES ($1, (SELECT coalesce(max(ticket_number), 0) + 1 FROM maintenance_tickets WHERE org_id = $1), $2, $3::ticket_status, '浴室天花板滴水', now() - interval '3 days')`, [ORG_ID, ending.property, status]);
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

type Counted<T> = { value: T; statements: string[]; peak: number; dbMs: number; wallMs: number; connections: number };
/** Every statement the app sends through the pg client, and the highest number open at the same moment. */
async function counted<T>(run: () => Promise<T>): Promise<Counted<T>> {
  const statements: string[] = [], original = Client.prototype.query, connect = Client.prototype.connect;
  let open = 0, peak = 0, dbMs = 0, connections = 0;
  const watched = mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
    statements.push(String((args[0] as { text?: string })?.text ?? args[0]));
    open += 1; peak = Math.max(peak, open);
    const started = performance.now();
    const result = Reflect.apply(original, this, args) as Promise<unknown>;
    const done = () => { open -= 1; dbMs += performance.now() - started; };
    result.then(done, done);
    return result;
  } as never);
  const connected = mock.method(Client.prototype, "connect", function (this: Client, ...args: unknown[]) { connections += 1; return Reflect.apply(connect, this, args); } as never);
  const started = performance.now();
  try { const value = await run(); return { value, statements, peak, dbMs, wallMs: performance.now() - started, connections }; }
  finally { watched.mock.restore(); connected.mock.restore(); }
}
/** The page as the server renders it: the shell and the page side by side, then the page's own async section. */
async function open(as: Actor) {
  token = as.token; process.env.CONDOLA_ENV = "staging";
  return counted(() => inRequest(async () => {
    const [layout, page] = await Promise.all([
      ManagerLayout({ children: null }),
      DashboardPage({ searchParams: Promise.resolve({}) }),
    ]);
    const parts = React.Children.toArray((page as React.ReactElement<{ children: React.ReactNode }>).props.children) as React.ReactElement<Record<string, unknown>>[];
    const urgent = parts.find(part => part.type === UrgentItemsSection);
    if (urgent) await UrgentItemsSection(urgent.props as { session: Session });
    return { layout: layout as React.ReactElement<Record<string, unknown>>, today: parts.at(-1)! };
  }));
}

const LIMIT = 40, AT_ONCE = 4;
type Turns = TodayPageData["turns"];
type Load = { turns: Turns; interim: TodayPageData["interim"]; signings: unknown; monthly: unknown; urgent: unknown; html: string };
/** A refusal or a database failure is an answer to compare; anything else is a broken test and is thrown. */
const outcome = async <T,>(read: () => Promise<T>) => { try { return { value: await read() }; } catch (error) { if (error instanceof FlowError) return { error: error.key }; throw error; } };
const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never;
/** What the page shows, in one comparable value; the money figure by its totals, because the old reader also returned empty rooms. */
function shown(session: Session, load: Pick<TodayPageData, "turns" | "monthly" | "interim" | "signings">, urgent: unknown): Load {
  const { turns, monthly, interim, signings } = load;
  return { turns, interim, signings, urgent,
    monthly: monthly && { month: monthly.month, currency: monthly.defaultCurrency, noBills: monthly.noBills, totals: monthlyBillTotals(monthly.rows, monthly.defaultCurrency) },
    html: renderToStaticMarkup(<AppRouterContext.Provider value={router}><TodayPage session={session} turns={turns} monthly={monthly} interim={interim} query={{}}
      setupFailed={signings.state === "unavailable"} signing={signings.state === "ready" && signings.rows.length ? <p>{signings.rows.length}</p> : undefined} /></AppRouterContext.Provider>) };
}
/** The page before this change: every reader for itself, as in the old src/app/m/page.tsx. */
const separate = (session: Session) => inRequest(async () => {
  const turns = await readTodayTurns(session), monthly = await readTodayMonthly(session);
  const legacy = await readTodayTurn(async () => ({ state: "ready" as const, data: await dashboard(session) }));
  const signings = await readTodayTurn(() => companySigningsToday3(session));
  const interim = legacy.state === "ready" ? { tickets: legacy.data.tickets, rooms: legacy.data.rooms, occupied: legacy.data.occupied } : undefined;
  return shown(session, { turns, monthly, interim, signings }, await outcome(() => readUrgentItems(session)));
});
const together = (session: Session) => inRequest(async () => {
  const load = await readTodayPage(session);
  return shown(session, load, await outcome(() => load.urgent ? load.urgent() : readUrgentItems(session)));
});
async function same(session: Session, label: string) {
  const before = await separate(session), after = await together(session);
  assert.ok(before.html.length > 0);
  assert.deepEqual(after, before, label);
  return after;
}
const states = (load: Load) => Object.fromEntries(Object.entries(load.turns).filter(([key]) => key !== "roomUnits").map(([key, value]) => [key, (value as { state: string }).state]));

test("一次開頁：40 句以內、同時最多 4 句，每張清單都有資料", async () => {
  for (const role of ["admin", "manager", "accountant"] as const) {
    const load = await open(staff[role]);
    console.log(role, `${load.statements.length} statements, ${load.peak} at once, ${load.connections} connections, db ${Math.round(load.dbMs)} ms, wall ${Math.round(load.wallMs)} ms`);
    assert.ok(load.statements.length <= LIMIT, `${role}: ${load.statements.length} statements\n${load.statements.map(s => s.replace(/\s+/g, " ").slice(0, 120)).join("\n")}`);
    assert.ok(load.peak <= AT_ONCE, `${role}: ${load.peak} at once`);
    const { turns } = load.value.today.props as { turns: Turns };
    assert.ok(turns.payments.state === "ready" && turns.payments.mine.length > 0);
    assert.ok(turns.overdue.state === "ready" && turns.overdue.others.length > 0);
    if (role !== "manager") assert.ok(turns.bank?.state === "ready" && turns.bank.count > 0 && turns.monthClose?.state === "ready" && turns.monthClose.row);
    if (role === "accountant") continue;
    assert.ok(turns.rentals.state === "ready" && turns.rentals.mine.some(row => row.kind === "renewal_ask"));
    assert.ok(turns.repairs?.state === "ready" && turns.repairs.mine.length > 0);
    assert.ok(turns.reply?.state === "ready" && turns.reply.threads > 0);
    assert.ok(turns.inviteFailures?.state === "ready" && turns.inviteFailures.rows.length > 0);
    assert.ok(turns.snoozes?.state === "ready" && turns.snoozes.today);
    if (role === "admin") assert.ok((load.value.today.props as { signing?: unknown }).signing, "the signing card");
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
async function broken<T>(match: (text: string, values: unknown[]) => boolean, instead: string, run: () => Promise<T>): Promise<T> {
  const original = Client.prototype.query;
  let hits = 0;
  const watched = mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
    if (match(String(args[0]), (args[1] as unknown[]) ?? [])) { hits += 1; return Reflect.apply(original, this, [instead]); }
    return Reflect.apply(original, this, args);
  } as never);
  try { const value = await run(); assert.ok(hits > 0, "the statement was not sent"); return value; } finally { watched.mock.restore(); }
}
const unavailable = { state: "unavailable" };
const NUMBERS = 'AS "monthClose"', number = (at: number) => (text: string, values: unknown[]) => text.includes(NUMBERS) && values[at] === true;
const esignLists = (at: number) => (text: string, values: unknown[]) => text.includes("AS invites") && values[at] === true;
/** Each list's own statement, and the only thing that may change on the page when it fails. */
const FAULTS: Record<string, { match: (text: string, values: unknown[]) => boolean; change: (load: Load) => Partial<Omit<Load, "turns">> & { turns?: Partial<Turns> } }> = {
  payments: { match: text => text.includes("p.counts, p.rows"), change: () => ({ turns: { payments: unavailable as never } }) },
  overdue: { match: text => text === OVERDUE_TURNS_SQL, change: () => ({ turns: { overdue: unavailable as never } }) },
  rentals: { match: text => text === RENTAL_TURNS_SQL, change: () => ({ turns: { rentals: unavailable as never, roomUnits: {} } }) },
  bank: { match: number(2), change: () => ({ turns: { bank: unavailable as never } }) },
  monthClose: { match: number(3), change: () => ({ turns: { monthClose: unavailable as never } }) },
  reply: { match: number(4), change: () => ({ turns: { reply: unavailable as never } }) },
  interim: { match: number(5), change: () => ({ interim: undefined }) },
  monthly: { match: text => text.includes("coalesce(inv.received, 0)::text AS received"), change: () => ({ monthly: undefined }) },
  repairs: { match: text => text.includes("app.b3_staff_repair_turns("), change: () => ({ turns: { repairs: unavailable as never } }) },
  signings: { match: esignLists(2), change: () => ({ signings: unavailable }) },
  invites: { match: esignLists(3), change: () => ({ turns: { inviteFailures: unavailable as never } }) },
  snoozes: { match: text => text.includes("app.b077_snooze_list("), change: () => ({ turns: { snoozes: unavailable as never } }) },
  urgent: { match: text => text.includes("app.helper_urgent_list("), change: () => ({ urgent: { error: "errors.generic" } }) },
};
const data = ({ turns, interim, signings, monthly, urgent }: Load) => ({ turns, interim, signings, monthly, urgent });
async function onlyItself(name: string, instead: string) {
  const healthy = await together(staff.admin.session);
  assert.deepEqual(new Set(Object.values(states(healthy))), new Set(["ready"]));
  const load = data(await broken(FAULTS[name].match, instead, () => together(staff.admin.session)));
  const { turns: changed, ...rest } = FAULTS[name].change(healthy), before = data(healthy);
  const turns = { ...before.turns, ...changed };
  // 「稍後再說」 is asked for the rows that are there: a list that failed takes its own snoozed rows along.
  if (turns.snoozes?.state === "ready") {
    const keys = new Set(snoozeCandidates(turns).map(x => x.candidate.key));
    turns.snoozes = { ...turns.snoozes, matched: turns.snoozes.matched.filter(row => keys.has(row.key)) };
  }
  assert.deepEqual(load, { ...before, ...rest, turns }, name);
}
test("MGT-193-AC1：一張清單出錯，其他清單照常", async () => {
  for (const name of Object.keys(FAULTS)) await onlyItself(name, "SELECT 1/0");
});
test("MGT-193-AC1：一張清單超過時間上限，只有它讀不到，整頁仍在期限內", async () => {
  // One of each way a list is read: a statement of its own, a shared one, the gateway, and the last read.
  for (const name of ["payments", "bank", "monthly", "repairs", "signings", "snoozes"]) {
    const started = Date.now();
    await onlyItself(name, "SELECT pg_sleep(60)");
    const took = Date.now() - started;
    // Its own limit (2 s, repairs 5 s; a number shares one statement first, then asks alone) plus the healthy load before it.
    assert.ok(took < (name === "repairs" ? 8_000 : 7_000), `${name} took ${took} ms`);
  }
});

test("有自訂角色的公司：仍用原本的讀法，同時最多 4 句", async () => {
  await query(`INSERT INTO platform_settings (key, value) VALUES ('custom_roles', jsonb_build_object('enabled', true, 'allowed_org_ids', jsonb_build_array($1::text)))
    ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [ORG_ID]);
  await query("UPDATE organizations SET feature_flags = feature_flags || '{\"custom_roles\":true}' WHERE id = $1", [ORG_ID]);
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID]);
  try {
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
