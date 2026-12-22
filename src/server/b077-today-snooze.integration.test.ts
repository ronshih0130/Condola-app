import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { staffRepairTodayTurns } from "./b3-repair-turns";
import { todayRepairRows } from "./b3-today-repairs";
import { todayBankTurn, todayMonthCloseTurn } from "./b3-today-kinds";
import { readTodaySnoozes, saveTodaySnooze, snoozeFactDigest } from "./b077-today-snooze";
import { query, svc } from "./db";
import { disposableDbUrl } from "./test-disposable-db";
import { readTodayTurns } from "./today-v3";
import { rowKey, todayOverview, type TodayRow } from "../lib/b3-today";
import type { Session } from "./types";

// B-077 / MGT-142-AC1…AC9 on the Mac's disposable, fully migrated database (design note r3.1). Synthetic fixtures only;
// nothing outbound. The gateways, the source token and the property_owners event trigger, through the real 今天 readers.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const ON = { v3: async () => true };
const AFTER_5TH = { ...ON, now: () => new Date("2026-11-16T04:00:00Z") };
const off = { state: "off" } as const;
const denied = (e: unknown) => { const x = e as { code?: unknown; cause?: { code?: unknown } }; return x?.code === "42501" || x?.cause?.code === "42501"; };
const KEYS = ["bank_matching", "pricing_trial"];
const saved = new Map<string, unknown>();
test.before(async () => {
  for (const key of KEYS) {
    const row = (await query<{ value: unknown }>("SELECT value FROM platform_settings WHERE key = $1", [key])).rows[0];
    if (row) saved.set(key, row.value);
  }
});
test.after(async () => {
  for (const key of KEYS) {
    if (saved.has(key)) await query(`INSERT INTO platform_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [key, JSON.stringify(saved.get(key))]);
    else await query("DELETE FROM platform_settings WHERE key = $1", [key]);
  }
});

type Role = "admin" | "manager" | "accountant" | "maintenance";
type Org = { orgId: string; property: string; staff: Record<Role, Session> };
async function user() {
  const id = randomUUID();
  await query(`INSERT INTO auth.users (id, email, raw_user_meta_data, email_confirmed_at, role, aud)
    VALUES ($1, $2, '{}'::jsonb, now(), 'authenticated', 'authenticated')`, [id, `${id}@example.test`]);
  return id;
}
async function sessionFor(userId: string) {
  const sessionId = randomUUID();
  await query(`INSERT INTO auth_sessions (id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, clock_timestamp() + interval '1 hour')`, [sessionId, userId, randomUUID()]);
  return sessionId;
}
async function allow(key: string, orgId: string) {
  await query(`INSERT INTO platform_settings (key, value) VALUES ($1, jsonb_build_object('enabled', true, 'allowed_org_ids', jsonb_build_array($2::text)))
    ON CONFLICT (key) DO UPDATE SET value = jsonb_build_object('enabled', true, 'allowed_org_ids',
      coalesce(platform_settings.value->'allowed_org_ids', '[]'::jsonb) || jsonb_build_array($2::text))`, [key, orgId]);
}
async function makeOrg(): Promise<Org> {
  const orgId = (await query<{ id: string }>(`INSERT INTO organizations (name, country_code, default_currency, timezone, plan_tier, feature_flags)
    VALUES ('Snooze synthetic', 'TW', 'TWD', 'Asia/Taipei', 'beta', '{"bank_matching":true}'::jsonb) RETURNING id::text`)).rows[0].id;
  const staff = {} as Record<Role, Session>;
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) {
    const id = await user();
    await query(`INSERT INTO org_members (org_id, user_id, role, status) VALUES ($1, $2, $3::org_role, 'active')`, [orgId, id, role]);
    staff[role] = { userId: id, sessionId: await sessionFor(id), orgId, liveOrgId: orgId, environment: "live", kind: "staff", role, locale: "zh-TW",
      calendar: "gregorian", leaseId: null, name: "Synthetic", email: "" };
  }
  const property = (await query<{ id: string }>(`INSERT INTO properties (org_id, name, country_code, currency, timezone)
    VALUES ($1, '景興路套房', 'TW', 'TWD', 'Asia/Taipei') RETURNING id::text`, [orgId])).rows[0].id;
  await allow("bank_matching", orgId);
  return { orgId, property, staff };
}
async function call(s: Session, sql: string, args: unknown[]) {
  return svc(s.userId, async c => {
    await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [s.orgId, s.environment]);
    return (await c.query<{ result: Record<string, unknown> }>(sql, args)).rows[0]?.result;
  });
}
const tuple = (s: Session) => [s.orgId, s.liveOrgId, s.environment, s.sessionId];
const save = (s: Session, key: string, opts: { ref?: string | null; digest?: string; count?: number | null; choice?: string; due?: string | null } = {}) =>
  call(s, "SELECT app.b077_snooze_save($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS result",
    [...tuple(s), key, opts.ref ?? null, opts.digest ?? "a".repeat(64), opts.count === undefined ? (key === "bank" || key.startsWith("month-close:") ? 1 : null) : opts.count,
      opts.choice ?? "tomorrow", opts.due ?? null]);
type Candidate = { key: string; digest: string; count: number | null; ref: string | null };
const list = async (s: Session, candidates: Candidate[]) =>
  (await call(s, "SELECT app.b077_snooze_list($1,$2,$3,$4,$5::jsonb) AS result", [...tuple(s), JSON.stringify(candidates)])) as { today: string; matched: { key: string; until: string }[] } | undefined;
const clear = (s: Session, key: string) => call(s, "SELECT app.b077_snooze_clear($1,$2,$3,$4,$5) AS result", [...tuple(s), key]);
const orgToday = async () => (await query<{ d: string }>("SELECT ((clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date)::text AS d")).rows[0].d;
const plusDays = async (n: number) => (await query<{ d: string }>("SELECT (((clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date) + $1::int)::text AS d", [n])).rows[0].d;
const row = async (o: Org, s: Session, key: string) => (await query<{ invalidated_at: Date | null; until_date: string; fact_count: number | null }>(
  "SELECT invalidated_at, until_date::text, fact_count FROM app.b077_today_snoozes WHERE org_id=$1 AND user_id=$2 AND row_key=$3", [o.orgId, s.userId, key])).rows[0];

async function ticket(o: Org, status = "open") {
  return (await query<{ id: string }>(`INSERT INTO maintenance_tickets (org_id, ticket_number, property_id, status, title, created_at)
    VALUES ($1, (SELECT coalesce(max(ticket_number), 0) + 1 FROM maintenance_tickets WHERE org_id = $1), $2, $3::ticket_status, '浴室天花板滴水', '2026-11-10T00:00:00Z')
    RETURNING id::text`, [o.orgId, o.property, status])).rows[0].id;
}
async function account(o: Org) {
  return (await query<{ id: string }>(`INSERT INTO bank_accounts (org_id, nickname, currency) VALUES ($1, 'Synthetic account', 'TWD') RETURNING id::text`, [o.orgId])).rows[0].id;
}
async function bankLines(o: Org, n: number) {
  const acct = await account(o);
  const file = (await query<{ id: string }>(`INSERT INTO files (org_id, storage_bucket, storage_path, file_name, mime_type, size_bytes, uploaded_by)
    VALUES ($1, 'bank-imports', $2, 'synthetic.csv', 'text/csv', 10, $3) RETURNING id::text`, [o.orgId, `synthetic/${randomUUID()}.csv`, o.staff.admin.userId])).rows[0].id;
  const imp = (await query<{ id: string }>(`INSERT INTO bank_statement_imports (org_id, bank_account_id, file_id, status, row_count, uploaded_by)
    VALUES ($1, $2, $3, 'completed', $4, $5) RETURNING id::text`, [o.orgId, acct, file, n, o.staff.admin.userId])).rows[0].id;
  for (let i = 0; i < n; i++) await query(`INSERT INTO bank_transactions (org_id, bank_account_id, import_id, row_number, posted_on, amount_minor, currency, description,
      counterparty_account_last5, raw, dedupe_hash, status) VALUES ($1, $2, $3, $4, '2026-10-03', 1000, 'TWD', 'Synthetic memo', '12345', '{}'::jsonb, $5, 'unmatched')`,
    [o.orgId, acct, imp, i + 1, randomUUID()]);
}
async function matchLines(o: Org, n: number) {
  await query(`UPDATE bank_transactions SET status='matched' WHERE id IN (SELECT id FROM bank_transactions WHERE org_id=$1 AND status='unmatched' ORDER BY id LIMIT $2)`, [o.orgId, n]);
}
async function ownerContact(o: Org) {
  return (await query<{ id: string }>(`INSERT INTO contacts (org_id, is_owner, display_name, email) VALUES ($1, true, 'Synthetic owner', $2) RETURNING id::text`,
    [o.orgId, `${randomUUID()}@example.test`])).rows[0].id;
}
async function linkedOwner(o: Org) {
  const c = await ownerContact(o);
  await query(`INSERT INTO property_owners (org_id, property_id, owner_contact_id) VALUES ($1, $2, $3)`, [o.orgId, o.property, c]);
  return c;
}
// Spec-Change: MGT-193-AC2, 月結 asks only for a month with money recorded in it.
async function october(o: Org) {
  await query(`INSERT INTO expenses (org_id, property_id, category, currency, amount_minor, incurred_on, paid_by, bill_to, status)
    VALUES ($1, $2, 'other', 'TWD', 1000, '2026-10-15', 'manager_firm', 'owner', 'posted')`, [o.orgId, o.property]);
}
async function lease(o: Org) {
  const unit = (await query<{ id: string }>(`INSERT INTO units (org_id, property_id, label) VALUES ($1, $2, $3) RETURNING id::text`, [o.orgId, o.property, randomUUID().slice(0, 8)])).rows[0].id;
  const id = (await query<{ id: string }>(`INSERT INTO leases (org_id, property_id, unit_id, target_unit_id, status, start_date, end_date, currency, rent_amount_minor)
    VALUES ($1, $2, $3, $3, 'active', '2026-01-01', '2026-12-31', 'TWD', 100) RETURNING id::text`, [o.orgId, o.property, unit])).rows[0].id;
  const thread = (await query<{ id: string }>(`INSERT INTO message_threads (org_id, kind, lease_id, property_id) VALUES ($1, 'lease', $2, $3) RETURNING id::text`, [o.orgId, id, o.property])).rows[0].id;
  return { unit, lease: id, thread, key: `rental:renewal_ask:unit:${unit}` };
}

// The real 今天 readers for the kinds under test; everything else is absent.
const deps = { enabled: async () => true, payments: async () => off as never, rentals: async () => off as never, overdue: async () => off as never, roomUnits: async () => ({}),
  repairs: (s: Session) => todayRepairRows(s, { turns: x => staffRepairTodayTurns(x, ON) }), bank: (s: Session) => todayBankTurn(s, ON),
  monthClose: (s: Session) => todayMonthCloseTurn(s, AFTER_5TH), reply: async () => off, snoozes: readTodaySnoozes };
async function view(s: Session) {
  const turns = await readTodayTurns(s, deps);
  const overview = todayOverview(turns);
  assert.equal(overview.state, "ready");
  if (overview.state !== "ready") throw new Error("unreachable");
  return { turns, collapsed: overview.collapsed.map(x => rowKey(x.item)), mine: overview.mine.map(rowKey), mineCount: overview.mineCount };
}
const snooze = (s: Session, key: string, choice = "tomorrow") => saveTodaySnooze(s, { key, choice }, { turns: x => readTodayTurns(x, deps) });

test("B-077 privileges: both tables RLS on with no grants; gateways service-only; helpers and the trigger function granted to no one", async () => {
  for (const table of ["app.b077_today_snoozes", "app.b077_owner_link_events"]) {
    assert.equal((await query<{ r: boolean }>("SELECT relrowsecurity AS r FROM pg_class WHERE oid=$1::regclass", [table])).rows[0].r, true, table);
    for (const role of ["anon", "authenticated", "service_role"])
      assert.equal((await query<{ p: boolean }>("SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE') AS p", [role, table])).rows[0].p, false, `${role} ${table}`);
  }
  const fns = (await query<{ sig: string; secdef: boolean; config: string[] | null; svc: boolean; anon: boolean; auth: boolean }>(`SELECT p.oid::regprocedure::text AS sig, p.prosecdef AS secdef,
      p.proconfig AS config, has_function_privilege('service_role',p.oid,'EXECUTE') AS svc, has_function_privilege('anon',p.oid,'EXECUTE') AS anon,
      has_function_privilege('authenticated',p.oid,'EXECUTE') AS auth FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
     WHERE n.nspname='app' AND p.proname LIKE 'b077_%' ORDER BY 1`)).rows;
  assert.deepEqual(fns.map(f => f.sig), ["app.b077_actor(uuid,uuid,text,uuid)", "app.b077_owner_link_event()", "app.b077_snooze_clear(uuid,uuid,text,uuid,text)",
    "app.b077_snooze_list(uuid,uuid,text,uuid,jsonb)", "app.b077_snooze_save(uuid,uuid,text,uuid,text,uuid,text,integer,text,date)", "app.b077_source_token(uuid,text,uuid)"]);
  for (const f of fns) {
    assert.ok(f.secdef && JSON.stringify(f.config) === JSON.stringify(["search_path=pg_catalog, pg_temp"]), f.sig);
    assert.equal(f.anon || f.auth, false, f.sig);
    assert.equal(f.svc, /snooze_(list|save|clear)/.test(f.sig), f.sig);
  }
});

test("B-077 admission: revoked or expired session, wrong env tuple, maintenance, owner, paused member and another org are 42501", async () => {
  const o = await makeOrg();
  assert.equal((await save(o.staff.admin, "bank"))?.status, "saved");
  await assert.rejects(save(o.staff.maintenance, "bank"), denied);
  await assert.rejects(save({ ...o.staff.admin, environment: "sandbox" }, "bank"), denied);
  const other = await makeOrg();
  await assert.rejects(save({ ...o.staff.admin, orgId: other.orgId, liveOrgId: other.orgId }, "bank"), denied, "a member of another org");
  // An owner (b013_actor admits current owners without a member role) is refused.
  const ownerUser = await user();
  const c = await ownerContact(o);
  await query("UPDATE contacts SET user_id=$1 WHERE id=$2", [ownerUser, c]);
  await query("INSERT INTO property_owners (org_id, property_id, owner_contact_id) VALUES ($1,$2,$3)", [o.orgId, o.property, c]);
  await assert.rejects(save({ ...o.staff.admin, userId: ownerUser, sessionId: await sessionFor(ownerUser), role: null as never }, "bank"), denied);
  // Paused (B-056): the trial ended and the kept member is the admin, so the manager is paused.
  await allow("pricing_trial", o.orgId);
  await query(`UPDATE organizations SET feature_flags = feature_flags || '{"pricing_trial":true}'::jsonb WHERE id=$1`, [o.orgId]);
  const kept = (await query<{ id: string }>("SELECT id::text FROM org_members WHERE org_id=$1 AND user_id=$2", [o.orgId, o.staff.admin.userId])).rows[0].id;
  await query(`INSERT INTO app.b056_org_trials (org_id, trial_plan, trial_source, trial_ends_at, kept_member_id) VALUES ($1, 'standard', 'legacy', clock_timestamp() - interval '1 day', $2)`, [o.orgId, kept]);
  await assert.rejects(save(o.staff.manager, "bank"), denied);
  assert.equal((await save(o.staff.admin, "bank"))?.status, "saved", "the kept member is not paused");
  for (const sql of ["UPDATE auth_sessions SET revoked_at=now() WHERE id=$1", "UPDATE auth_sessions SET expires_at=now() - interval '1 minute' WHERE id=$1"]) {
    const s = { ...o.staff.admin, sessionId: await sessionFor(o.staff.admin.userId) };
    assert.equal((await save(s, "bank"))?.status, "saved");
    await query(sql, [s.sessionId]);
    await assert.rejects(save(s, "bank"), denied, sql);
    await assert.rejects(list(s, []), denied); await assert.rejects(clear(s, "bank"), denied);
  }
});

test("MGT-142-AC5/AC8: payment:, reply and overdue: are refused with no row; malformed input is invalid; the key CHECK forbids them", async () => {
  const o = await makeOrg(), s = o.staff.admin;
  for (const key of [`payment:${randomUUID()}`, "reply", `overdue:${randomUUID()}:TWD`]) assert.deepEqual(await save(s, key, { count: null }), { status: "refused" }, key);
  assert.equal((await query("SELECT 1 FROM app.b077_today_snoozes WHERE org_id=$1", [o.orgId])).rowCount, 0);
  const t = await ticket(o);
  for (const [key, opts] of [["repair:nope", {}], [`repair:${t}`, { digest: "x" }], ["bank", { count: null }], [`repair:${t}`, { count: 1 }], ["bank", { count: -1 }],
    [`repair:${t}`, { choice: "forever" }], [`repair:${t}`, { due: "2030-01-01" }], [`repair:${t}`, { choice: "before_due", due: "2030-01-01" }],
    ["month-close:2026-10", { choice: "before_due", due: "2030-01-01" }], [`rental:renewal_ask:unit:${randomUUID()}`, {}]] as const)
    assert.deepEqual(await save(s, key, opts as never), { status: "invalid" }, `${key} ${JSON.stringify(opts)}`);
  await assert.rejects(query(`INSERT INTO app.b077_today_snoozes (org_id,user_id,row_key,fact_digest,source_token,until_date) VALUES ($1,$2,'reply',$3,$4,'2030-01-01')`,
    [o.orgId, s.userId, "a".repeat(64), "b".repeat(32)]), /check/i);
  assert.deepEqual(await clear(s, "reply"), { status: "invalid" });
});

test("MGT-142-AC1/AC6, AC9 Q51: 明天 / 下週一 on the org calendar; 到期前 7 天 from 8 days out only; re-save resets an early return; expired rows pruned", async () => {
  const o = await makeOrg(), s = o.staff.admin;
  assert.deepEqual(await save(s, "bank", { choice: "tomorrow" }), { status: "saved", until: await plusDays(1) });
  const monday = (await query<{ d: string }>("SELECT (d + (8 - extract(isodow FROM d)::int))::text AS d FROM (SELECT (clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date AS d) x")).rows[0].d;
  assert.deepEqual(await save(s, "month-close:2026-10", { choice: "monday" }), { status: "saved", until: monday });
  const l = await lease(o);
  assert.deepEqual(await save(s, l.key, { ref: l.lease, choice: "before_due", due: await plusDays(7) }), { status: "invalid" }, "7 days away");
  assert.deepEqual(await save(s, l.key, { ref: l.lease, choice: "before_due", due: await plusDays(8) }), { status: "saved", until: await plusDays(1) }, "8 days away");
  const foreign = await lease(await makeOrg());
  assert.deepEqual(await save(s, l.key, { ref: foreign.lease }), { status: "invalid" }, "another org's lease");
  assert.deepEqual(await save(s, `rental:renewal_ask:unit:${foreign.unit}`, { ref: l.lease }), { status: "invalid" }, "a lease on another target");
  await query("UPDATE app.b077_today_snoozes SET invalidated_at=now() WHERE org_id=$1 AND row_key='bank'", [o.orgId]);
  await save(s, "bank");
  assert.equal((await row(o, s, "bank")).invalidated_at, null, "snoozing again clears an early return (AC9 Q52)");
  await query("UPDATE app.b077_today_snoozes SET until_date=$2::date WHERE org_id=$1 AND row_key='bank'", [o.orgId, await orgToday()]);
  assert.deepEqual((await list(s, [{ key: "bank", digest: "a".repeat(64), count: 1, ref: null }]))?.matched, [], "a row returns on its day");
  await save(s, "month-close:2026-10");
  assert.equal(await row(o, s, "bank"), undefined, "save prunes the viewer's expired rows");
  await clear(s, "month-close:2026-10");
  assert.equal(await row(o, s, "month-close:2026-10"), undefined);
  assert.deepEqual(await clear(s, "month-close:2026-10"), { status: "cleared" }, "idempotent");
});

test("MGT-142-AC2 personal and isolated: another viewer never matches; sandbox and live rows stay apart; only candidates are answered", async () => {
  const o = await makeOrg();
  await save(o.staff.admin, "bank", { count: 5 });
  const c = { key: "bank", digest: "a".repeat(64), count: 5, ref: null };
  assert.deepEqual((await list(o.staff.admin, [c]))?.matched.map(m => m.key), ["bank"]);
  assert.deepEqual((await list(o.staff.accountant, [c]))?.matched, [], "the accountant has no snooze of their own");
  // A stored row that is not a candidate is neither returned nor invalidated.
  await save(o.staff.admin, "month-close:2026-10", { count: 2 });
  assert.deepEqual((await list(o.staff.admin, [c]))?.matched.length, 1);
  assert.equal((await row(o, o.staff.admin, "month-close:2026-10")).invalidated_at, null);
  // Malformed or too many candidates fail the read (the page fails open).
  for (const bad of [[{ ...c, extra: 1 }], [c, c], [{ ...c, key: "reply" }], [{ ...c, count: null }], Array.from({ length: 201 }, () => ({ ...c, key: `repair:${randomUUID()}`, count: null }))])
    await assert.rejects(list(o.staff.admin, bad as Candidate[]), (e: unknown) => (e as { code?: string; cause?: { code?: string } })?.cause?.code === "22023" || (e as { code?: string }).code === "22023");
  // Sandbox: its own org id, so live and sandbox rows never meet.
  const sandbox = (await query<{ id: string }>(`INSERT INTO organizations (name, country_code, default_currency, timezone, plan_tier, environment, live_org_id)
    VALUES ('Snooze sandbox', 'TW', 'TWD', 'Asia/Taipei', 'beta', 'sandbox', $1) RETURNING id::text`, [o.orgId])).rows[0].id;
  await query(`INSERT INTO org_members (org_id, user_id, role, status) VALUES ($1, $2, 'admin', 'active')`, [sandbox, o.staff.admin.userId]);
  const sb: Session = { ...o.staff.admin, orgId: sandbox, liveOrgId: o.orgId, environment: "sandbox" };
  assert.deepEqual((await list(sb, [c]))?.matched, [], "the live snooze does not apply in the sandbox");
  await save(sb, "bank", { count: 5 });
  assert.equal((await query("SELECT 1 FROM app.b077_today_snoozes WHERE org_id=$1 AND user_id=$2 AND row_key='bank'", [sandbox, o.staff.admin.userId])).rowCount, 1);
});

test("MGT-142-AC3 repair, message only (r1 BLOCKING 1): a new ticket comment brings the row back with the turn facts unchanged, and it stays back", async () => {
  const o = await makeOrg(), s = o.staff.admin;
  const t = await ticket(o);
  const key = `repair:${t}`;
  const first = await view(s);
  assert.ok(first.mine.includes(key));
  const item = (await readTodayTurns(s, deps)).repairs;
  const before = item?.state === "ready" ? snoozeFactDigest({ type: "repair", row: item.mine.find(m => m.ticketId === t)! } as TodayRow) : null;
  assert.deepEqual(await snooze(s, key), { ok: true, status: "saved", until: await plusDays(1) });
  assert.ok((await view(s)).collapsed.includes(key));
  await query(`INSERT INTO ticket_comments (org_id, ticket_id, author_user_id, body) VALUES ($1, $2, $3, '師傅明天會到')`, [o.orgId, t, o.staff.manager.userId]);
  const after = await view(s);
  const again = (await readTodayTurns(s, deps)).repairs;
  assert.equal(again?.state === "ready" ? snoozeFactDigest({ type: "repair", row: again.mine.find(m => m.ticketId === t)! } as TodayRow) : null, before, "the turn facts did not change");
  assert.ok(!after.collapsed.includes(key) && after.mine.includes(key), "message-only change brings it back");
  assert.notEqual((await row(o, s, key)).invalidated_at, null);
  assert.ok((await view(s)).mine.includes(key), "and it stays back (AC9 Q52)");
  // Re-snooze collapses it again until the next change.
  await snooze(s, key);
  assert.ok((await view(s)).collapsed.includes(key));
});

test("MGT-142-AC3 repair, status change only: a status comment and a ticket update bring it back", async () => {
  const o = await makeOrg(), s = o.staff.admin;
  const t = await ticket(o);
  await snooze(s, `repair:${t}`);
  assert.ok((await view(s)).collapsed.includes(`repair:${t}`));
  await query(`INSERT INTO ticket_comments (org_id, ticket_id, author_user_id, status_from, status_to) VALUES ($1, $2, $3, 'open', 'open')`, [o.orgId, t, s.userId]);
  await query(`UPDATE maintenance_tickets SET priority='high' WHERE id=$1`, [t]);
  assert.ok(!(await view(s)).collapsed.includes(`repair:${t}`));
});

test("MGT-142-AC3 renewal: a lease-thread message or a payment report on that lease brings it back; another lease's message does not", async () => {
  const o = await makeOrg(), s = o.staff.admin;
  const one = await lease(o), two = await lease(o);
  const candidate = (l: { key: string; lease: string }) => ({ key: l.key, digest: "c".repeat(64), count: null, ref: l.lease });
  for (const l of [one, two]) assert.equal((await save(s, l.key, { ref: l.lease, digest: "c".repeat(64) }))?.status, "saved");
  const matched = async () => ((await list(s, [candidate(one), candidate(two)]))?.matched ?? []).map(m => m.key).sort();
  assert.deepEqual(await matched(), [one.key, two.key].sort());
  const tenant = (await query<{ id: string }>(`INSERT INTO contacts (org_id, is_tenant, display_name) VALUES ($1, true, 'Synthetic tenant') RETURNING id::text`, [o.orgId])).rows[0].id;
  await query(`INSERT INTO messages (org_id, thread_id, sender_contact_id, body) VALUES ($1, $2, $3, '我想續約')`, [o.orgId, two.thread, tenant]);
  assert.deepEqual(await matched(), [one.key], "the message came on lease two");
  await query(`INSERT INTO payments (org_id, property_id, lease_id, currency, amount_minor, paid_on, method, source, status)
    VALUES ($1, $2, $3, 'TWD', 100, '2026-11-20', 'bank_transfer', 'tenant_portal', 'submitted')`, [o.orgId, o.property, one.lease]);
  assert.deepEqual(await matched(), [], "a payment report on lease one");
});

test("MGT-142-AC8 待對帳 counts [5,3,4,6,5] (r1 BLOCKING 2): a decrease stays collapsed; any rise returns it, and it stays back", async () => {
  const o = await makeOrg(), s = o.staff.admin;
  await bankLines(o, 5);
  assert.equal((await snooze(s, "bank")).ok, true);
  const states: boolean[] = [];
  const step = async (fn: () => Promise<void>) => { await fn(); states.push((await view(s)).collapsed.includes("bank")); };
  await step(async () => {});
  await step(() => matchLines(o, 2));
  await step(() => bankLines(o, 1));
  await step(() => bankLines(o, 2));
  await step(() => matchLines(o, 1));
  assert.deepEqual(states, [true, true, false, false, false]);
  assert.equal((await row(o, s, "bank")).fact_count, 5);
  assert.notEqual((await row(o, s, "bank")).invalidated_at, null);
});

test("MGT-142-AC8 changes between two renders: increase → decrease and decrease → increase both bring 待對帳 back", async () => {
  for (const [name, changes] of [["increase → decrease", async (o: Org) => { await bankLines(o, 1); await matchLines(o, 1); }],
    ["decrease → increase", async (o: Org) => { await matchLines(o, 2); await bankLines(o, 1); }]] as const) {
    const o = await makeOrg(), s = o.staff.admin;
    await bankLines(o, 5);
    await snooze(s, "bank");
    assert.ok((await view(s)).collapsed.includes("bank"), name);
    await changes(o);
    assert.ok(!(await view(s)).collapsed.includes("bank"), name);
  }
});

test("MGT-142-AC8 月結: a new owner link returns it; a statement issued (count down) stays collapsed", async () => {
  const o = await makeOrg(), s = o.staff.admin;
  for (let i = 0; i < 3; i++) await linkedOwner(o);
  await october(o);
  const key = "month-close:2026-10";
  assert.ok((await view(s)).mine.includes(key));
  await snooze(s, key);
  const owners = (await query<{ id: string }>("SELECT owner_contact_id::text AS id FROM property_owners WHERE org_id=$1 ORDER BY id LIMIT 1", [o.orgId])).rows[0].id;
  await query(`INSERT INTO owner_statements (org_id, owner_contact_id, currency, period_start, period_end, status) VALUES ($1, $2, 'TWD', '2026-10-01', '2026-10-31', 'issued')`, [o.orgId, owners]);
  assert.ok((await view(s)).collapsed.includes(key), "a decrease stays collapsed");
  await linkedOwner(o);
  assert.ok(!(await view(s)).collapsed.includes(key), "a new owner link brings it back");
});

test("MGT-142-AC8 月結 link → unlink between renders (r2 BLOCKING 1, the Codex repro) through the real syncOwnerProperties path", async () => {
  const { updateOwner } = await import("./portfolio");
  const o = await makeOrg(), s = o.staff.admin;
  for (let i = 0; i < 5; i++) await linkedOwner(o);
  await october(o);
  const key = "month-close:2026-10";
  await snooze(s, key);
  assert.ok((await view(s)).collapsed.includes(key));
  const extra = await ownerContact(o);
  const email = (await query<{ email: string }>("SELECT email FROM contacts WHERE id=$1", [extra])).rows[0].email;
  // A property without an owner: a second current owner is refused (errors.ownerReplace).
  const free = (await query<{ id: string }>(`INSERT INTO properties (org_id, name, country_code, currency, timezone, address)
    VALUES ($1, 'Synthetic free', 'TW', 'TWD', 'Asia/Taipei', '{}'::jsonb) RETURNING id::text`, [o.orgId])).rows[0].id;
  // No render in between: link an existing active unlinked owner, then remove the link (counts 5 → 6 → 5).
  await updateOwner(s, extra, { name: "Synthetic owner", email, phone: "", propertyIds: [free] });
  await updateOwner(s, extra, { name: "Synthetic owner", email, phone: "", propertyIds: [], shownPropertyIds: [free] });
  const after = await view(s);
  assert.ok(!after.collapsed.includes(key) && after.mine.includes(key), "the rise is not lost");
  assert.notEqual((await row(o, s, key)).invalidated_at, null);
  assert.ok((await view(s)).mine.includes(key), "and it stays back (AC9 Q52)");
});

test("B-077 owner-link events: one per row on link columns only; other orgs untouched; rollback leaves none; org delete still works", async () => {
  const o = await makeOrg(), other = await makeOrg();
  const count = async (org: string) => Number((await query<{ n: string }>("SELECT count(*) AS n FROM app.b077_owner_link_events WHERE org_id=$1", [org])).rows[0].n);
  const c1 = await linkedOwner(o), c2 = await linkedOwner(o);
  assert.equal(await count(o.orgId), 2);
  await query("UPDATE property_owners SET is_primary = NOT is_primary, can_view_tenant_phone = NOT can_view_tenant_phone WHERE org_id=$1", [o.orgId]);
  assert.equal(await count(o.orgId), 2, "is_primary / can_view_tenant_phone append nothing");
  await query("UPDATE property_owners SET effective_from = effective_from - 1 WHERE org_id=$1", [o.orgId]);
  assert.equal(await count(o.orgId), 4, "a multi-row statement appends one per row");
  await query("DELETE FROM property_owners WHERE owner_contact_id=$1", [c1]);
  assert.equal(await count(o.orgId), 5); assert.equal(await count(other.orgId), 0);
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM property_owners WHERE owner_contact_id=$1", [c2]);
    await client.query("ROLLBACK");
  } finally { await client.end(); }
  assert.equal(await count(o.orgId), 5, "a rolled-back write leaves no event");
  await query("DELETE FROM organizations WHERE id=$1", [other.orgId]).catch(() => undefined);
  const doomed = (await query<{ id: string }>(`INSERT INTO organizations (name, country_code, default_currency, timezone, plan_tier) VALUES ('Doomed', 'TW', 'TWD', 'Asia/Taipei', 'beta') RETURNING id::text`)).rows[0].id;
  const p = (await query<{ id: string }>(`INSERT INTO properties (org_id, name, country_code, currency, timezone) VALUES ($1, 'x', 'TW', 'TWD', 'Asia/Taipei') RETURNING id::text`, [doomed])).rows[0].id;
  const oc = (await query<{ id: string }>(`INSERT INTO contacts (org_id, is_owner, display_name) VALUES ($1, true, 'x') RETURNING id::text`, [doomed])).rows[0].id;
  await query("INSERT INTO property_owners (org_id, property_id, owner_contact_id) VALUES ($1,$2,$3)", [doomed, p, oc]);
  await query("DELETE FROM property_owners WHERE org_id=$1", [doomed]);
  await query("DELETE FROM contacts WHERE org_id=$1", [doomed]); await query("DELETE FROM properties WHERE org_id=$1", [doomed]);
  await query("DELETE FROM organizations WHERE id=$1", [doomed]);
  assert.equal((await query("SELECT 1 FROM organizations WHERE id=$1", [doomed])).rowCount, 0, "no FK on the event table blocks the org delete");
});

test("B-077 late commit with a lower event id is still seen (count next to max(id))", async () => {
  const o = await makeOrg(), s = o.staff.admin;
  for (let i = 0; i < 2; i++) await linkedOwner(o);
  await october(o);
  const a = new Client({ connectionString: process.env.DATABASE_URL });
  await a.connect();
  try {
    // An already-linked owner gets a second property: the owner count stays 2, so only the event token can see it.
    const second = (await query<{ id: string }>(`INSERT INTO properties (org_id, name, country_code, currency, timezone) VALUES ($1, '第二棟', 'TW', 'TWD', 'Asia/Taipei') RETURNING id::text`, [o.orgId])).rows[0].id;
    const counted = (await query<{ id: string }>("SELECT owner_contact_id::text AS id FROM property_owners WHERE org_id=$1 LIMIT 1", [o.orgId])).rows[0].id;
    await a.query("BEGIN");
    await a.query("INSERT INTO property_owners (org_id, property_id, owner_contact_id) VALUES ($1,$2,$3)", [o.orgId, second, counted]); // event id n, uncommitted
    await linkedOwner(o);                                                                                                                  // event id n+1, committed (count 3)
    await snooze(s, "month-close:2026-10");
    assert.ok((await view(s)).collapsed.includes("month-close:2026-10"));
    await a.query("COMMIT");                                                                                                               // id n becomes visible
  } finally { await a.end(); }
  assert.ok(!(await view(s)).collapsed.includes("month-close:2026-10"));
});
