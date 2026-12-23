import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { query } from "./db";
import { updateOwner, updateProperty } from "./portfolio";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// B-077 r3.1 lock-inversion regression (Codex r3 BLOCKING). Two real sessions run the real portfolio writers:
//   T1 updateProperty(P, owner C) locks link (P,B) with its is_primary update (portfolio.ts:606), then inserts (P,C);
//   T2 updateOwner(B, [Q]) inserts (Q,B), then deletes B's omitted links (portfolio.ts:372), waiting on T1's (P,B).
// The order is forced by a test-only BEFORE INSERT gate on property_owners (disposable DB only): T1's insert of
// (P,C) waits on an advisory lock this test holds until T2 is seen waiting on T1. With the append-only event trigger
// both commit. Control 1: r3's counter-row trigger in its place must deadlock (40P01). Control 2: no B-077 trigger at
// all (base) commits both, so head adds no failure mode. Synthetic fixtures only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const GATE_KEY = 77_190_001;
const EVENT_TRIGGER = `CREATE TRIGGER b077_owner_link_event
 AFTER INSERT OR DELETE OR UPDATE OF org_id, property_id, owner_contact_id, effective_from, effective_to
 ON public.property_owners FOR EACH ROW EXECUTE FUNCTION app.b077_owner_link_event()`;

async function setup() {
  const orgId = (await query<{ id: string }>(`INSERT INTO organizations (name, country_code, default_currency, timezone, plan_tier)
    VALUES ('Lock synthetic', 'TW', 'TWD', 'Asia/Taipei', 'beta') RETURNING id::text`)).rows[0].id;
  const userId = randomUUID();
  await query(`INSERT INTO auth.users (id, email, raw_user_meta_data, email_confirmed_at, role, aud) VALUES ($1, $2, '{}'::jsonb, now(), 'authenticated', 'authenticated')`,
    [userId, `${userId}@example.test`]);
  await query(`INSERT INTO org_members (org_id, user_id, role, status) VALUES ($1, $2, 'admin', 'active')`, [orgId, userId]);
  const sessionId = randomUUID();
  await query(`INSERT INTO auth_sessions (id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, clock_timestamp() + interval '1 hour')`, [sessionId, userId, randomUUID()]);
  const admin: Session = { userId, sessionId, orgId, liveOrgId: orgId, environment: "live", kind: "staff", role: "admin", locale: "zh-TW", calendar: "gregorian",
    leaseId: null, name: "Synthetic", email: "" };
  const property = async (name: string) => (await query<{ id: string }>(`INSERT INTO properties (org_id, name, country_code, currency, timezone, address)
    VALUES ($1, $2, 'TW', 'TWD', 'Asia/Taipei', '{}'::jsonb) RETURNING id::text`, [orgId, name])).rows[0].id;
  const owner = async () => {
    const email = `${randomUUID()}@example.test`;
    const id = (await query<{ id: string }>(`INSERT INTO contacts (org_id, is_owner, display_name, email) VALUES ($1, true, 'Synthetic owner', $2) RETURNING id::text`, [orgId, email])).rows[0].id;
    return { id, email };
  };
  const P = await property("信義路"), Q = await property("松仁路");
  const B = await owner(), C = await owner();
  // B's time on P has ended: while it runs, a second owner is refused and the two writes could never meet.
  await query(`INSERT INTO property_owners (org_id, property_id, owner_contact_id, is_primary, effective_from, effective_to)
    VALUES ($1, $2, $3, true, current_date - 30, current_date - 1)`, [orgId, P, B.id]);
  return { orgId, admin, P, Q, B, C };
}

async function installGate(owner: string) {
  await query(`CREATE TABLE IF NOT EXISTS public.b077_test_gates (owner uuid PRIMARY KEY, lock_key bigint NOT NULL)`);
  await query(`DELETE FROM public.b077_test_gates`);
  await query(`INSERT INTO public.b077_test_gates VALUES ($1, $2)`, [owner, GATE_KEY]);
  await query(`CREATE OR REPLACE FUNCTION public.b077_test_gate() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
    DECLARE k bigint; BEGIN
      SELECT lock_key INTO k FROM public.b077_test_gates WHERE owner = NEW.owner_contact_id;
      IF k IS NOT NULL THEN PERFORM pg_advisory_lock_shared(k); PERFORM pg_advisory_unlock_shared(k); END IF;
      RETURN NEW; END $$`);
  await query(`DROP TRIGGER IF EXISTS b077_test_gate ON public.property_owners`);
  await query(`CREATE TRIGGER b077_test_gate BEFORE INSERT ON public.property_owners FOR EACH ROW EXECUTE FUNCTION public.b077_test_gate()`);
}
async function dropGate() {
  await query(`DROP TRIGGER IF EXISTS b077_test_gate ON public.property_owners`);
  await query(`DROP FUNCTION IF EXISTS public.b077_test_gate()`);
  await query(`DROP TABLE IF EXISTS public.b077_test_gates`);
}
/** r3's rejected design: one shared per-org counter row, UPDATEd by the trigger (test-only objects). */
async function installCounter() {
  await query(`DROP TRIGGER IF EXISTS b077_owner_link_event ON public.property_owners`);
  await query(`CREATE TABLE IF NOT EXISTS public.b077_test_revisions (org_id uuid PRIMARY KEY, revision bigint NOT NULL)`);
  await query(`CREATE OR REPLACE FUNCTION public.b077_test_counter() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
    BEGIN INSERT INTO public.b077_test_revisions AS r (org_id, revision) VALUES (coalesce(NEW.org_id, OLD.org_id), 1)
      ON CONFLICT (org_id) DO UPDATE SET revision = r.revision + 1; RETURN NULL; END $$`);
  await query(`CREATE TRIGGER b077_test_counter AFTER INSERT OR DELETE OR UPDATE OF org_id, property_id, owner_contact_id, effective_from, effective_to
    ON public.property_owners FOR EACH ROW EXECUTE FUNCTION public.b077_test_counter()`);
}
async function restoreEventTrigger() {
  await query(`DROP TRIGGER IF EXISTS b077_test_counter ON public.property_owners`);
  await query(`DROP FUNCTION IF EXISTS public.b077_test_counter()`);
  await query(`DROP TABLE IF EXISTS public.b077_test_revisions`);
  await query(`DROP TRIGGER IF EXISTS b077_owner_link_event ON public.property_owners`);
  await query(EVENT_TRIGGER);
}

type Outcome = { t1: "ok" | string; t2: "ok" | string };
async function interleave(): Promise<Outcome & { orgId: string; links: string[][] }> {
  const f = await setup();
  await installGate(f.C.id);
  const control = new Client({ connectionString: process.env.DATABASE_URL });
  await control.connect();
  try {
    await control.query("SELECT pg_advisory_lock($1)", [GATE_KEY]);
    const code = (e: unknown) => { const x = e as { code?: string; cause?: { code?: string } }; return x?.cause?.code ?? x?.code ?? String(e); };
    // T1 starts first and stops at the gate, holding (P,B) from its is_primary update.
    const t1 = updateProperty(f.admin, f.P, { name: "信義路", city: "台北市", district: "信義區", street: "信義路五段 7 號", ownerContactId: f.C.id,
      electricity: { serial: "", split: "", bill: "", usage: "", rate: "" } }).then(() => "ok", code);
    await waitFor(control, `SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=$1 AND NOT granted`, [GATE_KEY], "T1 at the gate");
    // T2 inserts (Q,B) and then waits on T1 at its delete of (P,B).
    const t2 = updateOwner(f.admin, f.B.id, { name: "Synthetic owner", email: f.B.email, phone: "", propertyIds: [f.Q], shownPropertyIds: [f.P] }).then(() => "ok", code);
    await waitFor(control, `SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query ILIKE 'DELETE FROM property_owners%'`, [], "T2 waiting on T1");
    // Release T1: it inserts (P,C) and fires the B-077 trigger while T2 still holds what T2 holds.
    await control.query("SELECT pg_advisory_unlock($1)", [GATE_KEY]);
    const [r1, r2] = await Promise.all([t1, t2]);
    const links = (await query<{ property: string; owner: string }>(`SELECT property_id::text AS property, owner_contact_id::text AS owner FROM property_owners WHERE org_id=$1 ORDER BY 1, 2`,
      [f.orgId])).rows.map(r => [r.property === f.P ? "P" : "Q", r.owner === f.B.id ? "B" : "C"]).sort((a, b) => a.join().localeCompare(b.join()));
    return { t1: r1, t2: r2, orgId: f.orgId, links };
  } finally {
    await control.query("SELECT pg_advisory_unlock_all()").catch(() => undefined);
    await control.end();
    await dropGate();
  }
}
async function waitFor(c: Client, sql: string, args: unknown[], what: string) {
  for (let i = 0; i < 400; i++) {
    if ((await c.query(sql, args)).rowCount) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

test("B-077 lock inversion (Codex r3): with the append-only event trigger, the forced T1/T2 interleaving commits both", { timeout: 120000 }, async () => {
  await restoreEventTrigger();
  const result = await interleave();
  assert.deepEqual([result.t1, result.t2], ["ok", "ok"], "no 40P01 and no error on head");
  assert.deepEqual(result.links, [["P", "C"], ["Q", "B"]], "T2's delete of (P,B) took effect after T1");
  const events = Number((await query<{ n: string }>("SELECT count(*) AS n FROM app.b077_owner_link_events WHERE org_id=$1", [result.orgId])).rows[0].n);
  assert.equal(events, 4, "setup (P,B), T1 (P,C), T2 (Q,B), T2 delete (P,B)");
});

test("B-077 lock inversion control 1: r3's counter-row trigger in its place deadlocks the same interleaving (40P01)", { timeout: 120000 }, async () => {
  await installCounter();
  try {
    const result = await interleave();
    assert.ok([result.t1, result.t2].includes("40P01"), `expected a deadlock, got ${JSON.stringify([result.t1, result.t2])}`);
  } finally {
    await restoreEventTrigger();
  }
});

test("B-077 lock inversion control 2: with no B-077 trigger at all (base), the same interleaving commits both", { timeout: 120000 }, async () => {
  await query(`DROP TRIGGER IF EXISTS b077_owner_link_event ON public.property_owners`);
  try {
    const result = await interleave();
    assert.deepEqual([result.t1, result.t2], ["ok", "ok"]);
  } finally {
    await restoreEventTrigger();
  }
});
