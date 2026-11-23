// B-124 S1 (MGT-157-AC6, Ron 2026-11-22 Q4/Q6, PR-057 (a)): on the legacy cron path the
// move-out rule is enforced by the loader and the planner, each with its own org-local date;
// the legacy claim fence (app.b010_fence_legacy_reminders) is unchanged. One transaction per
// test, rolled back. The store's transport is a mock: nothing is sent.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID } from "./ids";
import { disposableDbUrl } from "./test-disposable-db";
import { deliverReminders, legacyReminderStore, loadLegacyOverdueRows, planOverdueReminders, taipeiToday, type ReminderPlan } from "./reminders";
import type { query } from "./db";
import type { MailMessage, MailResult } from "./mail";

const STOP = "B-124 dunned after lease end:";
// 2026-10-31T20:00Z: 2026-10-31 in America/Los_Angeles, 2026-11-01 in Asia/Taipei.
const NOW = new Date("2026-10-31T20:00:00Z");
const staff = [{ name: "B124 Admin", email: "b124-admin@example.test", prefs: {} }];

type Ctx = { c: Client; execute: typeof query; property: string };

async function withTx(fn: (ctx: Ctx) => Promise<void>) {
  const c = new Client({ connectionString: disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE).href });
  await c.connect();
  const execute = ((sql: string, params?: unknown[]) => c.query(sql, params)) as unknown as typeof query;
  try {
    await c.query("BEGIN");
    await c.query(`UPDATE organizations SET environment='live', timezone='America/Los_Angeles' WHERE id=$1`, [ORG_ID]);
    const property = (await c.query<{ id: string }>(`INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'B124 legacy','TW','TWD','Asia/Taipei') RETURNING id::text`, [ORG_ID])).rows[0].id;
    await fn({ c, execute, property });
  } finally {
    await c.query("ROLLBACK").catch(() => undefined);
    await c.end();
  }
}

async function makeLease(ctx: Ctx, o: { status?: string; end?: string | null; terminatedOn?: string | null; movedOutOn?: string | null } = {}) {
  const unit = (await ctx.c.query<{ id: string }>(`INSERT INTO units(org_id,property_id,label) VALUES($1,$2,$3) RETURNING id::text`, [ORG_ID, ctx.property, `B124-${randomUUID().slice(0, 8)}`])).rows[0].id;
  return (await ctx.c.query<{ id: string }>(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,terminated_on,moved_out_on,currency,rent_amount_minor)
    VALUES($1,$2,$3,$3,$4,'2026-01-01',$5,$6,$7,'TWD',1800000) RETURNING id::text`,
  [ORG_ID, ctx.property, unit, o.status ?? "active", o.end === undefined ? "2026-12-31" : o.end, o.terminatedOn ?? null, o.movedOutOn ?? null])).rows[0].id;
}

async function makeInvoice(ctx: Ctx, lease: string, due: string) {
  const id = (await ctx.c.query<{ id: string }>(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,status,total_minor)
    VALUES($1,$2,$3,$4,'TWD',$5,'open',1800000) RETURNING id::text`, [ORG_ID, ctx.property, lease, `B124-${randomUUID()}`, due])).rows[0].id;
  await ctx.c.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','B124 rent',1800000,1800000)`, [ORG_ID, id]);
  return id;
}

type Row = Awaited<ReturnType<typeof loadLegacyOverdueRows>>[number];
/** The same mapping runDueReminders uses, with the planner's own instant. */
function plan(row: Row, at: Date): ReminderPlan[] {
  return planOverdueReminders({
    orgId: row.org_id, invoiceId: row.invoice_id, environment: row.environment, dueDate: row.due_date,
    periodStart: row.period_start, balanceMinor: row.balance_minor, orgName: row.org_name,
    contactEmail: row.contact_email, contactPhone: row.contact_phone, settings: row.settings,
    propertyName: row.property_name, address: row.address, unitLabel: row.unit_label, roomLabel: row.room_label,
    tenants: row.tenants, staff, origin: "https://app.condola.app", leaseStatus: row.lease_status,
    leaseTerminatedOn: row.lease_terminated_on, leaseMovedOutOn: row.lease_moved_out_on,
    orgTimeZone: row.org_timezone, orgToday: row.org_today,
  }, taipeiToday(at), at);
}

function mockSend() {
  const sent: MailMessage[] = [];
  return { sent, send: async (m: MailMessage): Promise<MailResult> => { sent.push(m); return { ok: true, messageId: `mock-${sent.length}`, provider: "resend" }; } };
}

test("B-124 F0: the legacy claim fence is byte-identical to main (PR-057 (a))", async () => {
  await withTx(async ({ c }) => {
    const sql = readFileSync(new URL("../../supabase/migrations/20261106160000_b028_legacy_claim_invoice_fence.sql", import.meta.url), "utf8");
    const head = sql.indexOf("CREATE OR REPLACE FUNCTION app.b010_fence_legacy_reminders()");
    const open = sql.indexOf("AS $$", head) + "AS $$".length;
    const close = sql.indexOf("$$;", open);
    assert.ok(head >= 0 && open > head && close > open);
    const fence = (await c.query<{ src: string; cfg: string[]; secdef: boolean; strict: boolean; h: string }>(
      `SELECT prosrc src, proconfig cfg, prosecdef secdef, proisstrict strict, encode(sha256(convert_to(prosrc,'UTF8')),'hex') h
         FROM pg_proc WHERE oid='app.b010_fence_legacy_reminders()'::regprocedure`)).rows[0];
    assert.equal(fence.src, sql.slice(open, close), "fence body equals 20261106160000");
    assert.equal(fence.h, "99e290eec5a0b9754f87eb7b1878c28e395b9fc7faeaa3158ee82cd2bf179351");
    assert.deepEqual([fence.cfg, fence.secdef, fence.strict], [["search_path=pg_catalog, public"], true, false]);
    assert.doesNotMatch(fence.src, /moved_out_on|public\.leases/);
    const trg = (await c.query<{ def: string }>(`SELECT pg_get_triggerdef(t.oid) def FROM pg_trigger t WHERE t.tgrelid='public.email_log'::regclass AND t.tgname='b010_fence_legacy_reminders'`)).rows[0].def;
    assert.match(trg, /BEFORE INSERT OR (UPDATE OR DELETE|DELETE OR UPDATE) ON public\.email_log FOR EACH ROW EXECUTE FUNCTION app\.b010_fence_legacy_reminders\(\)/);
  });
});

test("B-124 L1/L2: the loader excludes ended leases and leases past their move-out date; keeps the move-out day and future dates", async () => {
  await withTx(async (ctx) => {
    const due = "2026-10-30"; // day 1 on the LA date 2026-10-31
    const cases = {
      control: await makeLease(ctx),
      future: await makeLease(ctx, { movedOutOn: "2026-11-05" }),
      moveOutDay: await makeLease(ctx, { movedOutOn: "2026-10-31" }),
      dayAfter: await makeLease(ctx, { movedOutOn: "2026-10-30" }),
      ended: await makeLease(ctx, { status: "ended", end: "2026-10-29" }),
      terminated: await makeLease(ctx, { status: "terminated", terminatedOn: "2026-10-20" }),
      cancelled: await makeLease(ctx, { status: "cancelled" }),
    };
    const invoice: Record<string, string> = {};
    for (const [k, lease] of Object.entries(cases)) invoice[k] = await makeInvoice(ctx, lease, due);
    const mine = new Set(Object.values(invoice));
    const got = new Set((await loadLegacyOverdueRows(NOW, ctx.execute)).filter((r) => mine.has(r.invoice_id)).map((r) => r.invoice_id));
    for (const k of ["control", "future", "moveOutDay"]) assert.ok(got.has(invoice[k]), `still dunned: ${k}`);
    assert.equal(got.has(invoice.dayAfter), false, `${STOP} loader day after move-out`);
    for (const k of ["ended", "terminated", "cancelled"]) assert.equal(got.has(invoice[k]), false, `ended lease loaded: ${k}`);
  });
});

test("B-124 L3: loader time-zone edge, the same instant is the move-out day in LA and the day after in Taipei", async () => {
  await withTx(async (ctx) => {
    const la = await makeInvoice(ctx, await makeLease(ctx, { movedOutOn: "2026-10-31" }), "2026-10-30"); // LA day 1
    const tp = await makeInvoice(ctx, await makeLease(ctx, { movedOutOn: "2026-10-31" }), "2026-10-31"); // Taipei day 1
    const tpControl = await makeInvoice(ctx, await makeLease(ctx), "2026-10-31");
    const ids = new Set([la, tp, tpControl]);
    const load = async () => new Set((await loadLegacyOverdueRows(NOW, ctx.execute)).filter((r) => ids.has(r.invoice_id)).map((r) => r.invoice_id));
    assert.ok((await load()).has(la), "LA org: move-out day, still dunned");
    await ctx.c.query(`UPDATE organizations SET timezone='Asia/Taipei' WHERE id=$1`, [ORG_ID]);
    const taipei = await load();
    assert.ok(taipei.has(tpControl), "Taipei control on day 1");
    assert.equal(taipei.has(tp), false, `${STOP} loader Taipei edge`);
  });
});

test("B-124 L4: one run crossing org-local midnight, loader before and planner after: nothing reaches the store", async () => {
  await withTx(async (ctx) => {
    await ctx.c.query(`UPDATE organizations SET timezone='Asia/Taipei' WHERE id=$1`, [ORG_ID]);
    const invoice = await makeInvoice(ctx, await makeLease(ctx, { movedOutOn: "2026-10-31" }), "2026-10-30");
    // One clock for the run: the loader reads 23:59:59 Taipei, the planner 00:00:00.2 the next day.
    const ticks = [new Date("2026-10-31T15:59:59.000Z"), new Date("2026-10-31T16:00:00.200Z")];
    let i = 0;
    const clock = () => ticks[Math.min(i++, ticks.length - 1)];
    const rows = (await loadLegacyOverdueRows(clock(), ctx.execute)).filter((r) => r.invoice_id === invoice);
    assert.equal(rows.length, 1, "loaded on the move-out day (day 1)");
    const plans = rows.flatMap((r) => plan(r, clock()));
    const mail = mockSend();
    await deliverReminders(plans, legacyReminderStore(ctx.execute, mail.send));
    assert.equal(mail.sent.length, 0, `${STOP} run across midnight sent mail`);
    assert.equal((await ctx.c.query(`SELECT 1 FROM email_log WHERE target_id=$1`, [invoice])).rowCount, 0);
  });
});

test("B-124 L5: a holdover lease (end date passed, no move-out) keeps its overdue reminder (Ron Q6)", async () => {
  await withTx(async (ctx) => {
    const invoice = await makeInvoice(ctx, await makeLease(ctx, { end: "2026-09-30" }), "2026-10-30");
    const rows = (await loadLegacyOverdueRows(NOW, ctx.execute)).filter((r) => r.invoice_id === invoice);
    assert.equal(rows.length, 1);
    const mail = mockSend();
    assert.equal(await deliverReminders(rows.flatMap((r) => plan(r, NOW)), legacyReminderStore(ctx.execute, mail.send)), 1);
    assert.deepEqual(mail.sent.map((m) => m.to), ["b124-admin@example.test"]);
  });
});

test("B-124 L6: accepted residual (PR-057 a): a move-out committed after planning does not stop that one email", async () => {
  await withTx(async (ctx) => {
    const lease = await makeLease(ctx);
    const invoice = await makeInvoice(ctx, lease, "2026-10-30");
    const rows = (await loadLegacyOverdueRows(NOW, ctx.execute)).filter((r) => r.invoice_id === invoice);
    const plans = rows.flatMap((r) => plan(r, NOW));
    assert.equal(plans.length, 1);
    await ctx.c.query(`UPDATE leases SET moved_out_on='2026-10-01' WHERE id=$1`, [lease]);
    const mail = mockSend();
    assert.equal(await deliverReminders(plans, legacyReminderStore(ctx.execute, mail.send)), 1, "the unchanged fence lets the planned claim through");
    // The next run's loader stops it.
    assert.equal((await loadLegacyOverdueRows(NOW, ctx.execute)).filter((r) => r.invoice_id === invoice).length, 0, `${STOP} next run still loads it`);
  });
});
