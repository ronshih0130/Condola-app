import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { recordStaffPhone } from "./b095-vendor-visit";
import { confirmPayment } from "./domain";
import { ORG_ID, ORG2_ID } from "./ids";
import { admin, cutOff, db, LATE1, lineNowWorld, paid, paidThenCutOff, payment, propose, rejected, repair, run, shown } from "./test-line-now";

// PLT-55 / G4: the runs that end, find and hold messages take one waiting message after the other. How often they ask for a
// kind doesn't depend on the statistics of the tables, and which messages they take is what the rule says for each of them.
// What runs inside a person's save starts from what was saved instead: it reads a few rows, however many messages wait.
lineNowWorld();
const TABLES = ["app.b120_handoff_events", "app.b120_handoff_recipients", "app.b120_handoff_deliveries", "app.b033_push_reservations"];
const waiting = async () => (await db.query("SELECT count(*)::int n FROM app.b120_handoff_deliveries WHERE status='pending'")).rows[0].n as number;

/** Next to one waiting payment message: `more` copies of it, of these kinds in turn. Nothing of it stays after `work`.
 *  `only`: no other message was ever written, and the statistics are from this one. */
async function among<T>(more: number, kinds: string[], work: () => Promise<T>, only = false): Promise<T> {
  // The copies of an earlier round leave empty pages behind. A table with its first message has none.
  if (only) await db.query(`VACUUM FULL ${TABLES.slice(0, 3).join(",")}`);
  await db.query("BEGIN");
  try {
    if (only) {
      for (const table of TABLES.slice(0, 3)) await db.query(`ALTER TABLE ${table} DISABLE TRIGGER ALL`);
      await db.query("DELETE FROM app.b120_handoff_deliveries WHERE status<>'pending'");
      await db.query("DELETE FROM app.b120_handoff_recipients WHERE id NOT IN (SELECT recipient_id FROM app.b120_handoff_deliveries)");
      await db.query("DELETE FROM app.b120_handoff_events WHERE id NOT IN (SELECT event_id FROM app.b120_handoff_recipients)");
      await db.query(`ANALYZE ${TABLES.slice(0, 3).join(",")}`);
    }
    await copyMessage(more, kinds);
    // What the copies are about.
    await db.query("ALTER TABLE payments DISABLE TRIGGER USER");
    await db.query(`INSERT INTO payments SELECT (jsonb_populate_record(p,jsonb_build_object('id',c.source))).* FROM (SELECT DISTINCT source FROM copies) c CROSS JOIN sample s
      JOIN app.b120_handoff_events e ON e.id=s.event JOIN payments p ON p.id=e.source_id`);
    assert.equal(await waiting(), 1 + more);
    return await work();
  } finally { await db.query("ROLLBACK"); }
}
/** Inside a transaction. The two lists of what was copied go when it ends. */
async function copyMessage(more: number, kinds: string[]) {
  for (const table of TABLES.slice(0, 3)) await db.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
  // Two messages with different kinds are about the same payment, when there is more than one kind.
  await db.query(`CREATE TEMP TABLE copies ON COMMIT DROP AS SELECT i,gen_random_uuid() event,gen_random_uuid() recipient,gen_random_uuid() claim,($2::text[])[1+i%cardinality($2::text[])] kind,
    md5('payment'||i/cardinality($2::text[]))::uuid source FROM generate_series(1,$1::int) i`, [more, kinds]);
  await db.query(`CREATE TEMP TABLE sample ON COMMIT DROP AS SELECT d.claim_id,d.org_id,d.close_at,d.checked,r.id recipient,r.event_id event,r.persona,r.contact_id,r.principal_id,r.preference_key
    FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients r ON r.id=d.recipient_id WHERE d.status='pending'`);
  await db.query(`INSERT INTO app.b120_handoff_events(id,org_id,kind,source_table,source_id,actor_id,lease_id,ticket_id,admitted_at)
    SELECT c.event,e.org_id,c.kind,e.source_table,c.source,e.actor_id,e.lease_id,e.ticket_id,e.admitted_at+make_interval(secs=>c.i%7) FROM copies c CROSS JOIN sample s JOIN app.b120_handoff_events e ON e.id=s.event`);
  await db.query(`INSERT INTO app.b120_handoff_recipients(id,org_id,event_id,persona,contact_id,principal_id,preference_key)
    SELECT c.recipient,s.org_id,c.event,s.persona,s.contact_id,s.principal_id,s.preference_key FROM copies c CROSS JOIN sample s`);
  await db.query(`INSERT INTO app.b120_handoff_deliveries(org_id,recipient_id,claim_id,close_at,checked)
    SELECT s.org_id,c.recipient,c.claim,s.close_at,s.checked FROM copies c CROSS JOIN sample s`);
}
/** How often this statement asks for a kind. Where it reads pairs of rows, the time runs out or the count is about a million. */
async function asks(sql: string, values: unknown[] = []) {
  await db.query("SET LOCAL track_functions='all'");
  await db.query("SET LOCAL statement_timeout='20s'");
  // The counters of a connection also hold what it did before.
  const asked = async () => (await db.query("SELECT coalesce(sum(calls),0)::int n FROM pg_stat_xact_user_functions WHERE schemaname='app' AND funcname='line_now_kind'")).rows[0].n as number;
  const before = await asked();
  await db.query(sql, values);
  return await asked() - before;
}

/** How many rows of messages this statement reads. */
async function reads(sql: string) {
  const read = async () => (await db.query(`SELECT coalesce(sum(coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0)),0)::int n FROM pg_stat_xact_user_tables
    WHERE schemaname='app' AND relname LIKE 'b120\\_handoff\\_%'`)).rows[0].n as number;
  await db.query("SET LOCAL statement_timeout='20s'");
  const before = await read();
  await db.query(sql);
  return await read() - before;
}

// Among 1,000 waiting messages: for `each` of them one question, and a few for those that are looked at more closely.
const SAVE_REPAIR = "UPDATE maintenance_tickets SET status=status WHERE id=(SELECT id FROM maintenance_tickets WHERE org_id=(SELECT org_id FROM sample) LIMIT 1)";
const SAVED = "SELECT * FROM app.line_now_of('payment',(SELECT source FROM copies WHERE i=500))";
const STATEMENTS: [string, string, string[], number][] = [
  ["closing", "SELECT app.line_now_close(1)", ["payment_confirmed"], 1000],
  ["is anything due, when all of them only inform", "SELECT app.line_now_due()", ["tenant_joined"], 1000],
  ["holding 200 of them", "SELECT app.line_now_hold(ARRAY(SELECT claim FROM copies ORDER BY i LIMIT 200),'day_limit')", ["payment_confirmed"], 200],
  ["what to send next", "SELECT * FROM app.line_now_next(5)", ["payment_confirmed"], 1000],
  ["a save that changes a repair", SAVE_REPAIR, ["payment_confirmed"], 0],
  ["what one save has made", SAVED, ["payment_confirmed"], 0],
];
test("with statistics from one waiting message, every run asks for the kind of each message once", { timeout: 300_000 }, async () => {
  for (const table of TABLES) await db.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
  await paidThenCutOff();
  await db.query("UPDATE app.b120_handoff_deliveries SET checked=true WHERE status='pending'");
  await db.query("ANALYZE");
  for (const [name, sql, kinds, each] of STATEMENTS) {
    const count = async () => {
      // The first message that doesn't only inform would answer the question.
      if (kinds[0] === "tenant_joined") await db.query("UPDATE app.b120_handoff_deliveries SET status='suppressed',reason='test' WHERE claim_id=(SELECT claim_id FROM sample)");
      await db.query("SET CONSTRAINTS ALL IMMEDIATE");
      return asks(sql);
    };
    const alone = await among(0, kinds, count), many = await among(1000, kinds, count);
    assert.ok(many >= Math.min(each, 200) && many <= each + alone + 20, `${name}: ${alone} alone, ${many} among 1001`);
  }
});
for (const only of [false, true]) test(`what runs inside a save reads a few rows of messages, however many wait${only ? ", with statistics from the first message ever" : ""}`, { timeout: 120_000 }, async () => {
  // The payment is the one of the first message: the save closes it.
  const save = `UPDATE payments SET status='reversed' WHERE id='${await paidThenCutOff()}'`;
  await db.query("UPDATE app.b120_handoff_deliveries SET checked=true WHERE status='pending'");
  const id = "(SELECT gen_random_uuid())";
  for (const [name, sql] of [["a save that changes a repair", SAVE_REPAIR], ["a save that changes a payment", save], ["what one save has made", SAVED],
    ["what a time has made", `SELECT * FROM app.line_now_of('visit',${id})`], ["what a job has made", `SELECT * FROM app.line_now_of('vendor_job',${id})`]]) {
    const count = async () => {
      await db.query("SET CONSTRAINTS ALL IMMEDIATE");
      if (sql === save) await db.query("ALTER TABLE payments ENABLE TRIGGER line_now_overtaken");
      const n = await reads(sql);
      if (sql === save) assert.equal((await db.query("SELECT status||'/'||reason s FROM app.b120_handoff_deliveries WHERE claim_id=(SELECT claim_id FROM sample)")).rows[0].s, "suppressed/not_needed");
      return n;
    };
    const alone = await among(0, ["payment_confirmed"], count, only), many = await among(1000, ["payment_confirmed"], count, only);
    assert.ok(many <= alone + 5, `${name} reads ${alone} rows alone, ${many} among 1001`);
  }
});

// Before each request, and for the line under a page of payments or one repair. The older checks that a request asks as well are
// not counted: they read the messages' events (app.b120_recipient_current).
for (const only of [false, true]) test(`a request and the line of a page read the rows of their own messages, however many wait${only ? ", with statistics from the first message ever" : ""}`, { timeout: 180_000 }, async () => {
  await paidThenCutOff();
  await db.query("UPDATE app.b120_handoff_deliveries SET checked=true WHERE status='pending'");
  await db.query("ANALYZE");
  const note = (source: string, ids: string) => `SELECT * FROM app.line_now_staff_note((SELECT org_id FROM sample),'${source}',ARRAY(${ids}))`;
  for (const [name, few, lines, tables, sql] of [
    ["before a request", 0, 1, ["recipients", "deliveries"], "SELECT * FROM app.line_now_prepare((SELECT claim_id FROM sample),true)"],
    ["the words of a message", 0, 1, ["recipients", "deliveries"], "SELECT * FROM app.b129_handoff_labels((SELECT org_id FROM sample),(SELECT claim_id FROM sample),true)"],
    ["the line under 50 payments", 60, 50, ["events", "recipients", "deliveries"], note("payment", "SELECT source FROM copies ORDER BY i LIMIT 50")],
    ["the line under one payment", 60, 1, ["events", "recipients", "deliveries"], note("payment", "SELECT source FROM copies WHERE i=50")],
    ["the line under one repair", 60, 0, ["events", "recipients", "deliveries"], note("approval", "SELECT source FROM copies WHERE i=50")],
  ] as [string, number, number, string[], string][]) {
    const read = async () => (await db.query("SELECT coalesce(sum(coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0)),0)::int n FROM pg_stat_xact_user_tables WHERE relid=ANY($1::text[]::regclass[])",
      [tables.map(table => `app.b120_handoff_${table}`)])).rows[0].n as number;
    const count = async () => {
      await db.query("UPDATE app.b120_handoff_deliveries SET held_reason='day_limit' WHERE status='pending'");
      // Each copy is about a repair of its own.
      if (name.endsWith("repair")) {
        await db.query("ALTER TABLE app.b120_handoff_events DISABLE TRIGGER ALL");
        await db.query("UPDATE app.b120_handoff_events e SET ticket_id=c.source,kind='repair_approval_requested' FROM copies c WHERE e.id=c.event");
      }
      await db.query("SET LOCAL statement_timeout='20s'");
      const before = await read();
      assert.equal((await db.query(sql)).rows.length, lines, name);
      return await read() - before;
    };
    const alone = await among(few, ["payment_confirmed"], count, only), many = await among(3000, ["payment_confirmed"], count, only);
    assert.ok(alone > 0 && many <= alone + 5, `${name}: ${alone} rows with ${few} others, ${many} with 3000`);
  }
});

// The words are found by the message's own number, and the company is compared after that, for each of the three.
for (const [what, table, key] of [["message", "deliveries", "claim_id"], ["person", "recipients", "id"], ["event", "events", "id"]] as const) test(`the words of a message: nothing for either company if the ${what} is another company's`, async () => {
  const id = await paidThenCutOff();
  const one = (await db.query("SELECT d.claim_id::text,r.id::text recipient,e.id::text event FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients r ON r.id=d.recipient_id JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE e.source_id=$1", [id])).rows[0];
  const words = async (org: string) => (await db.query("SELECT * FROM app.b129_handoff_labels($1,$2,true)", [org, one.claim_id])).rows;
  await db.query("BEGIN");
  try {
    // The permission check stands beside the search. Here it always says yes, so that only the search answers.
    await db.query("CREATE OR REPLACE FUNCTION app.b120_authorized(p_org uuid,p_recipient uuid,p_env_v2 boolean) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app AS 'SELECT true'");
    assert.deepEqual([(await words(ORG_ID)).length, (await words(ORG2_ID)).length], [1, 0]);
    await db.query(`ALTER TABLE app.b120_handoff_${table} DISABLE TRIGGER ALL`);
    await db.query(`UPDATE app.b120_handoff_${table} SET org_id=$2 WHERE ${key}=$1`, [what === "message" ? one.claim_id : what === "person" ? one.recipient : one.event, ORG2_ID]);
    assert.deepEqual([await words(ORG_ID), await words(ORG2_ID)], [[], []]);
  } finally { await db.query("ROLLBACK"); }
});

/** The same copies, but every connection sees them for the time of `work`. */
async function amongSaved<T>(more: number, work: () => Promise<T>): Promise<T> {
  const triggers = async (how: "ENABLE" | "DISABLE") => { for (const table of TABLES.slice(0, 3)) await db.query(`ALTER TABLE ${table} ${how} TRIGGER USER`); };
  const saved = async (change: () => Promise<unknown>) => {
    await db.query("BEGIN");
    try { await change(); await triggers("ENABLE"); await db.query("COMMIT"); } catch (error) { await db.query("ROLLBACK"); throw error; }
  };
  await saved(async () => { await copyMessage(more, ["payment_confirmed"]); await db.query("CREATE TEMP TABLE kept AS SELECT event,recipient,claim FROM copies"); });
  try { return await work(); } finally {
    await saved(async () => {
      await triggers("DISABLE");
      for (const [table, id, copy] of [["deliveries", "claim_id", "claim"], ["recipients", "id", "recipient"], ["events", "id", "event"]])
        await db.query(`DELETE FROM app.b120_handoff_${table} WHERE ${id} IN (SELECT ${copy} FROM kept)`);
      await db.query("DROP TABLE kept");
    });
  }
}
/** The rows of messages that every connection has read so far. A connection of the app counts when it has ended. */
async function readByAll() {
  const others = "SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND backend_type='client backend'";
  for (let i = 0; (await db.query(others)).rows[0].n > 0; i++) { assert.ok(i < 500, "the app's connections end"); await new Promise(resolve => setTimeout(resolve, 10)); }
  await db.query("SELECT pg_stat_force_next_flush()");
  return (await db.query(`SELECT sum(coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0))::int n FROM pg_stat_user_tables WHERE schemaname='app' AND relname LIKE 'b120\\_handoff\\_%'`)).rows[0].n as number;
}
const SAVES: [string, () => Promise<() => Promise<unknown>>][] = [
  ["staff confirm a payment", async () => { const id = await payment(), recordedShown = await shown(id); return () => confirmPayment(admin, id, { recordedShown }); }],
  ["staff record a time", async () => { const r = await repair(); return () => recordStaffPhone(admin, { ticketId: r.ticket, requestId: randomUUID(), start: LATE1 }); }],
  ["the vendor asks for a time", async () => { const r = await repair(); return () => propose(r, LATE1); }],
];
for (const [name, prepare] of SAVES) test(`with statistics from one waiting message, a real save reads as many rows of messages next to 1,000 others: ${name}`, { timeout: 120_000 }, async () => {
  for (const table of TABLES) await db.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
  const read: number[] = [];
  for (const more of [0, 1000]) {
    await paidThenCutOff();
    await db.query("UPDATE app.b120_handoff_deliveries SET checked=true WHERE status='pending'");
    await db.query("ANALYZE");
    const save = await prepare();
    await amongSaved(more, async () => {
      const before = await readByAll();
      await cutOff(save);
      read.push(await readByAll() - before);
    });
    await db.query("UPDATE app.b120_handoff_deliveries SET close_at=clock_timestamp() WHERE status='pending'");
    await run();
  }
  assert.ok(read[0] > 0 && read[1] <= read[0] + 20, `${read[0]} rows alone, ${read[1]} next to 1,000`);
});

test("what another company's messages are about, or messages that can't go out yet, isn't read during a save", { timeout: 120_000 }, async () => {
  await paidThenCutOff();
  await db.query("UPDATE app.b120_handoff_deliveries SET checked=true WHERE status='pending'");
  const count = (sql: string) => async () => {
    await toSecondCompany("true");
    await db.query("UPDATE app.b120_handoff_deliveries d SET checked=false FROM copies c WHERE c.claim=d.claim_id");
    await db.query("SET CONSTRAINTS ALL IMMEDIATE");
    return asks(sql);
  };
  for (const sql of [SAVE_REPAIR, SAVED]) {
    const alone = await among(0, ["payment_confirmed"], count(sql)), many = await among(1000, ["payment_confirmed"], count(sql));
    assert.equal(many, alone);
  }
});
/** These copies belong to another company, with their person and their event. */
async function toSecondCompany(which: string) {
  for (const table of TABLES.slice(0, 3)) await db.query(`ALTER TABLE ${table} DISABLE TRIGGER ALL`);
  for (const [table, id, copy] of [["events", "id", "event"], ["recipients", "id", "recipient"], ["deliveries", "claim_id", "claim"]])
    await db.query(`UPDATE app.b120_handoff_${table} t SET org_id=$1 FROM copies c WHERE c.${copy}=t.${id} AND ${which}`, [ORG2_ID]);
}

/** The rule for each run in one plain statement, to compare with. */
const JOINED = `FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients h ON h.org_id=d.org_id AND h.id=d.recipient_id
  JOIN app.b120_handoff_events e ON e.org_id=h.org_id AND e.id=h.event_id LEFT JOIN app.b033_push_reservations x ON x.org_id=d.org_id AND x.claim_id=d.claim_id`;
const RULES = {
  due: `SELECT EXISTS(SELECT 1 ${JOINED} WHERE d.status='pending' AND (d.close_at<=clock_timestamp() OR app.line_now_kind(e.kind)<>'inform')) yes`,
  next: `SELECT d.claim_id,x.claim_id IS NULL OR x.status='released' AS needs_place ${JOINED} WHERE d.status='pending' AND d.checked AND NOT d.before_release AND d.close_at>clock_timestamp()
    AND app.line_now_kind(e.kind)='now' AND (d.next_try_at IS NULL OR d.next_try_at<=clock_timestamp()) AND coalesce(x.attempt_count,0)<6
    AND NOT coalesce(x.status='dispatching' AND x.started_at>clock_timestamp()-interval '15 seconds',false) ORDER BY d.limited_at NULLS FIRST,d.close_at,d.claim_id LIMIT $1`,
  of: `SELECT d.claim_id ${JOINED} JOIN payments p ON p.org_id=e.org_id AND p.id=e.source_id WHERE d.status='pending' AND d.checked AND d.first_request_at IS NULL AND d.next_try_at IS NULL AND d.close_at>clock_timestamp()
    AND app.line_now_kind(e.kind)='now' AND e.source_table='payments' AND e.source_id=$1 ORDER BY e.admitted_at,d.claim_id LIMIT 25`,
  claim: `SELECT d.claim_id ${JOINED} WHERE app.line_now_kind(e.kind)<>'inform' ORDER BY 1`,
  close: `SELECT d.claim_id ${JOINED} WHERE d.status='pending' AND d.org_id=$1 AND (d.close_at<=clock_timestamp() OR app.line_now_kind(e.kind)<>'inform')
    AND NOT coalesce(x.status='dispatching' AND x.started_at>clock_timestamp()-interval '15 seconds',false) ORDER BY 1`,
  hold: `SELECT d.claim_id ${JOINED} WHERE d.status='pending' AND d.checked AND d.close_at>clock_timestamp() AND app.line_now_kind(e.kind)<>'inform' ORDER BY 1`,
};
test("the same messages in the same order as the plain rule, over many situations", { timeout: 300_000 }, async () => {
  await paid();
  await paidThenCutOff();
  const ids = async (sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows;
  await among(240, ["payment_confirmed", "payment_rejected", "tenant_joined", "handover_published"], async () => {
    await db.query(`UPDATE app.b120_handoff_deliveries d SET status=CASE WHEN c.i%11=0 THEN 'suppressed' ELSE 'pending' END,reason=CASE WHEN c.i%11=0 THEN 'test' END,
        checked=c.i%5<>0,before_release=c.i%13=0,close_at=clock_timestamp()+make_interval(hours=>CASE WHEN c.i%6=0 THEN -1 ELSE 1+c.i%4 END),
        next_try_at=CASE c.i%7 WHEN 0 THEN clock_timestamp()+interval '1 hour' WHEN 1 THEN clock_timestamp()-interval '1 hour' END,
        limited_at=CASE WHEN c.i%9=0 THEN clock_timestamp()-make_interval(mins=>c.i) END,first_request_at=CASE WHEN c.i%8=0 THEN clock_timestamp()-interval '1 hour' END
      FROM copies c WHERE d.claim_id=c.claim`);
    await db.query(`INSERT INTO app.b033_push_reservations(claim_id,line_channel_id,org_id,notification_id,period_month,status,started_at,attempt_count,notification_deadline)
      SELECT c.claim,x.line_channel_id,x.org_id,x.notification_id,x.period_month,(ARRAY['released','unknown','dispatching','dispatching'])[1+c.i/3%4],
        clock_timestamp()-make_interval(secs=>CASE WHEN c.i/3%4=2 THEN 2 ELSE 60 END),1+c.i%6,clock_timestamp()+interval '1 day'
      FROM copies c CROSS JOIN (SELECT * FROM app.b033_push_reservations WHERE status='settled' LIMIT 1) x WHERE c.i%3=0`);
    // A second company, and what the tables' own rules don't allow: a message whose person belongs to another company. Nobody may take it.
    await toSecondCompany("c.i%10=1");
    await db.query("UPDATE app.b120_handoff_deliveries d SET org_id=$1 FROM copies c WHERE c.claim=d.claim_id AND c.i%17=3 AND c.i%6<>0 AND c.i%10<>1", [ORG2_ID]);
    for (const limit of [1, 7, 40, 200]) assert.deepEqual(await ids("SELECT claim_id,needs_place FROM app.line_now_next($1)", [limit]), await ids(RULES.next, [limit]), `next ${limit}`);
    assert.ok((await ids(RULES.next, [200])).length > 20);
    let found = 0;
    for (const { source } of await ids("SELECT DISTINCT source FROM copies")) {
      const rule = await ids(RULES.of, [source]);
      assert.deepEqual(await ids("SELECT claim_id FROM app.line_now_of('payment',$1)", [source]), rule);
      found += rule.length;
    }
    assert.ok(found > 20);
    assert.deepEqual(await ids("SELECT claim_id FROM app.b120_handoff_deliveries WHERE app.line_now_claim(claim_id) ORDER BY 1"), await ids(RULES.claim));
    assert.equal((await ids("SELECT app.line_now_claim(gen_random_uuid()) yes"))[0].yes, false);
    const held = await ids(RULES.hold);
    await db.query("SELECT app.line_now_hold(ARRAY(SELECT claim_id FROM app.b120_handoff_deliveries),'day_limit')");
    assert.deepEqual(await ids("SELECT claim_id FROM app.b120_handoff_deliveries WHERE held_reason='day_limit' ORDER BY 1"), held);
    assert.ok(held.length > 20 && held.length < 200);
    for (const org of [ORG_ID, ORG2_ID]) {
      await db.query("SAVEPOINT company");
      const rule = await ids(RULES.close, [org]), start = (await ids("SELECT clock_timestamp()::text t"))[0].t;
      await db.query("SELECT app.line_now_close(500,NULL,$1)", [org]);
      assert.deepEqual(await ids("SELECT claim_id FROM app.b120_handoff_deliveries WHERE looked_at>$1 ORDER BY 1", [start]), rule);
      assert.ok(rule.length > 5);
      await db.query("ROLLBACK TO SAVEPOINT company");
    }
    // Is anything due: with everything, with only what informs, with one of these that is over, and with nothing.
    for (const [change, expected] of [["SELECT 1", true], ["UPDATE app.b120_handoff_deliveries d SET status='suppressed',reason='test' WHERE status='pending' AND app.line_now_claim(claim_id)", true],
      ["UPDATE app.b120_handoff_deliveries SET close_at=clock_timestamp()+interval '1 hour' WHERE status='pending'", false], ["UPDATE app.b120_handoff_deliveries SET status='suppressed',reason='test' WHERE status='pending'", false]] as const) {
      await db.query(change);
      const [due] = await ids("SELECT app.line_now_due() yes");
      assert.deepEqual([due], await ids(RULES.due));
      assert.equal(due.yes, expected);
    }
  });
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
