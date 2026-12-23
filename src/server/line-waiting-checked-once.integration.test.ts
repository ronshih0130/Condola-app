// Each waiting LINE message is checked once: how often the checks run doesn't depend on the statistics of the tables, and the
// messages, their order and the cursor are the same as with the functions before.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
let tenant: { contact: string; principal: string; lease: string; property: string; ticket: string };
const q = (sql: string, values: unknown[] = []) => db.query(sql, values);
const KINDS = ["payment_confirmed", "visit_proposed", "payment_rejected"];
const allowed = JSON.stringify({ payment_confirmed: "tenant", payment_rejected: "tenant", visit_proposed: "tenant" });

/** The three functions as they were, read from their migrations and created under other names. */
function before() {
  const read = (file: string) => readFileSync(`supabase/migrations/${file}.sql`, "utf8");
  const take = (sql: string, start: string, end: string) => { const from = sql.indexOf(start); assert.ok(from >= 0, start); return sql.slice(from, sql.indexOf(end, from) + end.length); };
  const line = read("20261231196000_b120_pending_line"), rest = read("20261231213000_f14_line_event_allowlist");
  return [take(line, "CREATE FUNCTION app.b120_pending_line(", "END $$;").replace("b120_pending_line(", "old_pending_line("),
    take(rest, "CREATE FUNCTION app.f14_b120_pending(", "\n$$;").replace("f14_b120_pending(", "old_f14_pending("),
    take(rest, "CREATE FUNCTION app.b120_close_stale_repairs(", "\n$$;").replace("b120_close_stale_repairs(", "old_close_stale(")].join("\n");
}

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  Object.assign(process.env, { DEMO_MODE: "true", ID_DOC_ENCRYPTION_KEY: randomBytes(32).toString("hex") });
  await resetAndSeed();
  // The statistics stay as the test collects them, and every call of a function is counted.
  for (const table of ["b120_handoff_deliveries", "b120_handoff_recipients", "b120_handoff_events", "b120_handoff_preferences"]) {
    await q(`ALTER TABLE app.${table} SET (autovacuum_enabled=false)`);
  }
  await q("ALTER TABLE payments SET (autovacuum_enabled=false)");
  await q("SET track_functions='all'");
  await q(before());
  const on = JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] });
  for (const key of ["line_platform", "line_push", "notification_delivery_v2", "payment_results_v2", "line_tenant_portal", "handoff_notifications_v3", "notification_events_v2"]) {
    await q("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, on]);
    await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
  }
  await q(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true}' WHERE id=$1`, [ORG_ID]);
  tenant = (await q(`SELECT c.id::text contact,c.user_id::text principal,l.id::text lease,l.property_id::text property,(SELECT id::text FROM maintenance_tickets WHERE org_id=$1 LIMIT 1) ticket
    FROM leases l JOIN lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role='primary' JOIN contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
    WHERE l.org_id=$1 AND c.user_id=$2 ORDER BY l.id LIMIT 1`, [ORG_ID, USERS.tenant])).rows[0];
});
test.after(async () => { await db.end(); await clone.cleanup(); });

/** may: may go out. no: refused by the check. stale: a visit question that is over. */
type Row = { state: "may" | "no" | "stale"; kind?: string; minutes?: number; attempted?: boolean; staff?: boolean };
/** Rows only, without what the app adds to them (documents, notices, money postings). */
async function plain(tables: string[], work: () => Promise<unknown>) {
  for (const table of tables) await q(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
  try { await work(); } finally { for (const table of tables) await q(`ALTER TABLE ${table} ENABLE TRIGGER USER`); }
}
async function wait(rows: Row[]) {
  await plain(["payments", "app.b120_handoff_events", "app.b120_handoff_recipients", "app.b120_handoff_deliveries"], async () => {
    for (const [i, row] of rows.entries()) {
      const payment = randomUUID(), event = randomUUID(), recipient = randomUUID(), visit = row.state === "stale";
      const kind = visit ? "visit_proposed" : row.kind ?? "payment_confirmed";
      await q(`INSERT INTO payments(id,org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,confirmed_by,confirmed_at)
        VALUES($1,$2,$3,$4,$5,'TWD',1,current_date,'bank_transfer',$6,'tenant_portal',$7,$8,now())`,
      [payment, ORG_ID, tenant.property, tenant.lease, tenant.contact, row.state === "no" ? "submitted" : "confirmed", tenant.principal, USERS.manager]);
      await q(`INSERT INTO app.b120_handoff_events(id,org_id,kind,source_table,source_id,actor_id,lease_id,ticket_id,admitted_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+$9::int*interval '1 minute'+$10::int*interval '1 microsecond')`,
        [event, ORG_ID, kind, visit ? "b013_repair_appointments" : "payments", payment, USERS.manager, tenant.lease, visit ? tenant.ticket : null, row.minutes ?? 0, row.minutes === undefined ? i : 0]);
      await q("INSERT INTO app.b120_handoff_recipients(id,org_id,event_id,persona,contact_id,principal_id,preference_key) VALUES($1,$2,$3,'tenant',$4,$5,'handoff_result')", [recipient, ORG_ID, event, tenant.contact, tenant.principal]);
      await q("INSERT INTO app.b120_handoff_deliveries(org_id,recipient_id,attempted_at) VALUES($1,$2,CASE WHEN $3 THEN now()-interval '1 minute' END)", [ORG_ID, recipient, row.attempted === true]);
    }
  });
}
const over = () => q("UPDATE app.b120_handoff_deliveries SET status='sent' WHERE status='pending'");
/** Runs the work in a transaction that is undone, and counts the calls of the functions in it. */
async function undone<T>(work: () => Promise<T>) {
  await q("BEGIN");
  try {
    await q("SELECT set_config('app.b120_env_v2','true',true),set_config('app.f14_line_events',$1,true)", [allowed]);
    const read = async () => new Map((await q("SELECT p.proname,pg_stat_get_xact_function_calls(p.oid)::int n FROM pg_proc p WHERE p.pronamespace='app'::regnamespace AND p.proname IN ('b120_authorized','b120_repair_fresh','b120_category_allowed')")).rows.map(row => [row.proname as string, (row.n as number | null) ?? 0]));
    const start = await read(), result = await work(), end = await read();
    return { result, calls: (name: string) => (end.get(name) ?? 0) - (start.get(name) ?? 0) };
  } finally { await q("ROLLBACK"); }
}
const page = (name: string, limit: number, kinds: string[] = KINDS) => q(`SELECT claim_id::text,recipient_id::text FROM app.${name}($1,true,$2,$3)`, [ORG_ID, kinds, limit]).then(r => r.rows);
const cursor = () => q("SELECT after_admitted_at::text,after_claim_id::text FROM app.b120_line_cursors ORDER BY allowed_kinds").then(r => r.rows);
const probe = (name: string, limit: number) => q(`SELECT * FROM app.${name}($1,true,$2)`, [ORG_ID, limit]).then(r => r.rows);
const close = (name: string) => q(`SELECT app.${name}($1,$2,$3::jsonb)`, [ORG_ID, KINDS, allowed]);
const closed = () => q("SELECT claim_id::text,status,reason,attempted_at IS NOT NULL AS attempted FROM app.b120_handoff_deliveries ORDER BY claim_id").then(r => r.rows);

test("with statistics from one row, 100 waiting messages are checked once each", async () => {
  await wait([{ state: "may" }]);
  await q("ANALYZE app.b120_handoff_deliveries, app.b120_handoff_recipients, app.b120_handoff_events, app.b120_handoff_preferences, payments");
  await wait([...Array(80).fill({ state: "no" }), ...Array(19).fill({ state: "may" })]);
  const line = await undone(() => page("b120_pending_line", 100));
  assert.equal(line.result.length, 20);
  assert.equal(line.calls("b120_authorized"), 100);
  const first = await undone(() => page("b120_pending_line", 1));
  assert.equal(first.calls("b120_authorized"), 1, "the page is full after the first one");
  const probed = await undone(() => probe("f14_b120_pending", 25));
  assert.equal(probed.result.length, 20);
  assert.equal(probed.calls("b120_authorized"), 100);
  assert.ok(probed.calls("b120_repair_fresh") <= 200, "once here and once inside the check");
  const discovery = await undone(() => probe("f14_b120_pending", 1));
  assert.equal(discovery.calls("b120_authorized"), 1);
  const settled = await undone(() => close("b120_close_stale_repairs"));
  assert.equal(settled.calls("b120_repair_fresh"), 100);
  await over();
});

test("when a page finds nothing after the cursor, the start of the list follows and nothing is checked twice", async () => {
  await wait([{ state: "may" }, ...Array(30).fill({ state: "no" })]);
  const wrapped = await undone(async () => {
    const [one] = await page("b120_pending_line", 1);
    assert.deepEqual(await page("b120_pending_line", 1), [one]);
  });
  assert.equal(wrapped.calls("b120_authorized"), 32, "1, then the 30 behind it, then 1 again");
  await over();
});

test("the same messages in the same order and the same cursor as before, over many situations", { timeout: 300_000 }, async () => {
  let seed = 20261223;
  const pick = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  let pages = 0, wraps = 0, closes = 0;
  for (let round = 0; round < 25; round++) {
    const refused = pick(10); // In some rounds nearly everybody is refused, in some nobody.
    await wait(Array.from({ length: 1 + pick(14) }, (): Row => ({ state: pick(10) < refused ? "no" : pick(4) === 0 ? "stale" : "may", minutes: pick(6) - 3, attempted: pick(3) === 0 })));
    if (round % 3 === 0) await q("ANALYZE app.b120_handoff_deliveries, app.b120_handoff_recipients, app.b120_handoff_events");
    // A row of cursors: the real one moves on from page to page, and the older function starts from the same place each time.
    for (let turn = 0; turn < 5; turn++) {
      const limit = 1 + pick(5), kinds = pick(4) ? KINDS : KINDS.slice(0, 1);
      const old = await undone(async () => ({ rows: await page("old_pending_line", limit, kinds), cursor: await cursor() }));
      const was = await cursor();
      const now = { rows: await page("b120_pending_line", limit, kinds), cursor: await cursor() };
      assert.deepEqual(now, old.result, `round ${round}, page ${turn}`);
      if (now.rows.length) pages++;
      if (JSON.stringify(was) > JSON.stringify(now.cursor)) wraps++;
      const probes = await undone(async () => [await probe("old_f14_pending", limit), await probe("f14_b120_pending", limit)]);
      assert.deepEqual(probes.result[1], probes.result[0]);
    }
    const old = await undone(async () => { await close("old_close_stale"); return closed(); });
    const now = await undone(async () => { await close("b120_close_stale_repairs"); return closed(); });
    assert.deepEqual(now.result, old.result);
    if (now.result.some(row => row.reason === "repair_handoff_stale")) closes++;
    if (round % 2) await over(); // Else they stay in front of the next round.
  }
  assert.ok(pages > 30 && wraps > 5 && closes > 5, `${pages} pages, ${wraps} wraps, ${closes} with a stale row`);
});

test("at most 25 are closed at once, a row that somebody else holds is left out, and an opted-out person is named as such", async () => {
  await over();
  await wait(Array(30).fill({ state: "stale" }));
  const other = new Client({ connectionString: clone.url });
  await other.connect();
  try {
    await other.query("BEGIN");
    await other.query(`SELECT 1 FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients r ON r.id=d.recipient_id JOIN app.b120_handoff_events e ON e.id=r.event_id
      WHERE d.status='pending' ORDER BY e.admitted_at,d.claim_id LIMIT 3 FOR UPDATE OF d`);
    for (const name of ["old_close_stale", "b120_close_stale_repairs"]) {
      const { result } = await undone(async () => { await close(name); return (await closed()).filter(row => row.status === "suppressed").length; });
      assert.equal(result, 25, name);
    }
    await other.query("ROLLBACK");
  } finally { await other.end(); }
  await q("INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,handoff_result) VALUES($1,'tenant',$2,false)", [ORG_ID, tenant.contact]);
  await close("b120_close_stale_repairs");
  assert.deepEqual((await q("SELECT DISTINCT reason,attempted_at IS NOT NULL AS attempted FROM app.b120_handoff_deliveries WHERE status='suppressed'")).rows, [{ reason: "suppressed_by_preference", attempted: false }]);
});

test("the server role alone may ask for the waiting messages, and only the functions themselves close stale ones", async () => {
  const rights = (await q(`SELECT p.oid::regprocedure::text AS name,p.prosecdef AS definer,p.proconfig AS config,has_function_privilege('service_role',p.oid,'EXECUTE') AS service,
    has_function_privilege('anon',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE') AS others FROM pg_proc p
    WHERE p.oid IN ('app.b120_pending_line(uuid,boolean,text[],integer)'::regprocedure,'app.f14_b120_pending(uuid,boolean,integer)'::regprocedure,'app.b120_close_stale_repairs(uuid,text[],jsonb)'::regprocedure) ORDER BY 1`)).rows;
  const config = ["search_path=pg_catalog, pg_temp", "lock_timeout=2s"];
  assert.deepEqual(rights.map(row => [row.name, row.definer, row.config, row.service, row.others]), [
    ["app.b120_close_stale_repairs(uuid,text[],jsonb)", true, config, false, false],
    ["app.b120_pending_line(uuid,boolean,text[],integer)", true, config, true, false],
    ["app.f14_b120_pending(uuid,boolean,integer)", true, config, true, false]]);
});
