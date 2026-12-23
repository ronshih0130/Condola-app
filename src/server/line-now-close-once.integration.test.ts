import assert from "node:assert/strict";
import test from "node:test";
import { cutOff, db, lineNowWorld, paidThenCutOff, rejected } from "./test-line-now";

// PLT-55 / G4: the run that ends messages asks for the kind of each waiting message once. How often doesn't depend on the
// statistics of the tables. Which messages it takes, and in which order, is what the rule says for each of them.
lineNowWorld();
const TABLES = ["app.b120_handoff_events", "app.b120_handoff_recipients", "app.b120_handoff_deliveries", "app.b033_push_reservations"];

/** How often closing one message asks for a kind, next to `more` copies of a waiting message. Nothing of it stays. */
async function asked(more: number) {
  await db.query("BEGIN");
  try {
    for (const table of TABLES.slice(0, 3)) await db.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
    await db.query("CREATE TEMP TABLE copies ON COMMIT DROP AS SELECT i,gen_random_uuid() event,gen_random_uuid() recipient FROM generate_series(1,$1::int) i", [more]);
    await db.query(`INSERT INTO app.b120_handoff_events(id,org_id,kind,source_table,source_id,actor_id,lease_id)
      SELECT c.event,e.org_id,e.kind,e.source_table,gen_random_uuid(),e.actor_id,e.lease_id FROM copies c CROSS JOIN (SELECT x.* FROM app.b120_handoff_events x
        JOIN app.b120_handoff_recipients r ON r.event_id=x.id JOIN app.b120_handoff_deliveries d ON d.recipient_id=r.id WHERE d.status='pending') e`);
    await db.query(`INSERT INTO app.b120_handoff_recipients(id,org_id,event_id,persona,contact_id,principal_id,preference_key)
      SELECT c.recipient,r.org_id,c.event,r.persona,r.contact_id,r.principal_id,r.preference_key FROM copies c CROSS JOIN (SELECT x.* FROM app.b120_handoff_recipients x
        JOIN app.b120_handoff_deliveries d ON d.recipient_id=x.id WHERE d.status='pending') r`);
    await db.query(`INSERT INTO app.b120_handoff_deliveries(org_id,recipient_id,close_at,checked)
      SELECT d.org_id,c.recipient,d.close_at,d.checked FROM copies c CROSS JOIN (SELECT * FROM app.b120_handoff_deliveries WHERE status='pending') d`);
    assert.equal(await waiting(), 1 + more);
    await db.query("SET LOCAL track_functions='all'");
    await db.query("SET LOCAL statement_timeout='60s'");
    await db.query("SELECT app.line_now_close(1)");
    return (await db.query("SELECT calls::int n FROM pg_stat_xact_user_functions WHERE schemaname='app' AND funcname='line_now_kind'")).rows[0].n as number;
  } finally { await db.query("ROLLBACK"); }
}
const waiting = async () => (await db.query("SELECT count(*)::int n FROM app.b120_handoff_deliveries WHERE status='pending'")).rows[0].n as number;

test("with statistics from one waiting message, closing asks for the kind of each message once", { timeout: 180_000 }, async () => {
  for (const table of TABLES) await db.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
  await paidThenCutOff();
  await db.query("ANALYZE");
  // One question for each, and a few for the one message that is looked at. For every pair of rows it would be about a million.
  const alone = await asked(0), many = await asked(1000);
  assert.ok(many >= 1000 && many <= 1000 + alone + 20, `${alone} alone, ${many} among 1001`);
});

test("the same messages in the same order: what is over first, then what was looked at longest ago, and never what only informs", { timeout: 120_000 }, async () => {
  const kind = (await db.query("SELECT pg_get_functiondef('app.line_now_kind(text)'::regprocedure) f")).rows[0].f as string;
  // For this test a refused payment stands for the messages that only inform.
  await db.query("ALTER FUNCTION app.line_now_kind(text) RENAME TO line_now_kind_real");
  try {
    await db.query(`CREATE FUNCTION app.line_now_kind(p_kind text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path=pg_catalog,pg_temp
      AS $$ SELECT CASE p_kind WHEN 'payment_rejected' THEN 'inform' ELSE app.line_now_kind_real(p_kind) END $$`);
    for (let i = 0; i < 12; i++) await paidThenCutOff();
    for (let i = 0; i < 6; i++) await cutOff(() => rejected());
    const all = (await db.query(`SELECT d.claim_id::text id,e.kind FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients r ON r.id=d.recipient_id
      JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE d.status='pending' ORDER BY e.kind,d.claim_id`)).rows as { id: string; kind: string }[];
    assert.equal(all.length, 18);
    const rows = all.map((row, i) => {
      const informs = row.kind === "payment_rejected";
      // Hours until it is over, and since somebody looked at it. Two of each kind of open message were never looked at.
      const over = i % 3 === 0 ? -(1 + (i * 7) % 5) : 5, looked = i % 3 === 1 ? null : 1 + (i * 5) % 7;
      return { ...row, informs, over, looked };
    });
    for (const row of rows) await db.query(`UPDATE app.b120_handoff_deliveries SET close_at=clock_timestamp()+make_interval(hours=>$2),
      looked_at=CASE WHEN $3::int IS NOT NULL THEN date_trunc('day',clock_timestamp())-make_interval(days=>1,hours=>$3) END WHERE claim_id=$1`, [row.id, row.over, row.looked]);
    const closing = new Map((await db.query("SELECT claim_id::text id,close_at::text at FROM app.b120_handoff_deliveries WHERE status='pending'")).rows.map(row => [row.id, row.at as string]));
    const expected = [
      ...rows.filter(row => row.over < 0).sort((a, b) => closing.get(a.id)! < closing.get(b.id)! ? -1 : 1),
      ...rows.filter(row => row.over > 0 && !row.informs).sort((a, b) => (b.looked ?? 99) - (a.looked ?? 99) || (a.id < b.id ? -1 : 1)),
    ].map(row => row.id);
    assert.equal(rows.filter(row => row.over > 0 && row.informs).length, 4, "these wait and aren't taken");
    assert.equal(expected.length, 14);
    for (const limit of [3, 9, 14, 200]) {
      await db.query("BEGIN");
      try {
        const before = (await db.query("SELECT clock_timestamp()::text t")).rows[0].t;
        await db.query("SELECT app.line_now_close($1)", [limit]);
        assert.deepEqual((await db.query("SELECT claim_id::text id FROM app.b120_handoff_deliveries WHERE looked_at>$1 ORDER BY looked_at", [before])).rows.map(row => row.id),
          expected.slice(0, limit), `limit ${limit}`);
      } finally { await db.query("ROLLBACK"); }
    }
  } finally {
    await db.query("DROP FUNCTION IF EXISTS app.line_now_kind(text)");
    await db.query("ALTER FUNCTION app.line_now_kind_real(text) RENAME TO line_now_kind");
    assert.equal((await db.query("SELECT pg_get_functiondef('app.line_now_kind(text)'::regprocedure) f")).rows[0].f, kind);
  }
});
