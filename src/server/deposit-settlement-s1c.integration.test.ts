import { receiptBackedFixture, clearReceiptFixtures } from './fixtures/b011-receipts';
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { captureHandoverBeforeDemoReset } from "./handover-demo-reset";
import { ownerSentSettlements, sentSettlement } from "./sent-settlement";
import { openSettlementEvidence } from "./deposit-settlement-evidence";
import type { Session } from "./types";
// DESIGN-r2; MGT-107-AC7, MGT-131-AC6, OWN-22, TEN-48; synthetic disposable DB only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client, lease: string;
const sid: Record<string, string> = {};
type Answer = Record<string, unknown>; // Dynamic SQL JSON answers are asserted at each boundary below.
const denied = (e: unknown) => ["42501", "23514", "23502", "23503"].includes((e as { code?: string }).code ?? "");
const clients = new Set<Client>();
async function close(c?: Client) {
  if (!c) return;
  try { await c.query("ROLLBACK"); }
  finally { await c.end(); clients.delete(c); }
}
async function cleanup(steps: (() => Promise<unknown>)[]) {
  const errors: unknown[] = [];
  for (const step of steps) { try { await step(); } catch (e) { errors.push(e); } }
  if (errors.length) throw new AggregateError(errors, "S1c cleanup failed");
}
async function connection() {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  clients.add(c);
  try { await c.connect(); return c; }
  catch (e) { try { await c.end(); clients.delete(c); } finally { throw e; } }
}
async function serviceRole(c: Client) { await c.query("SET LOCAL ROLE service_role"); }
async function gw(name: string, args: unknown[], who: keyof typeof USERS = "admin", client?: Client, org = ORG_ID, scope: { live?: string; env?: string; pin?: string; envPin?: string } = {}): Promise<Answer> {
  const prepared=await receiptBackedFixture(db,name,[org,scope.live??org,scope.env??"live",sid[who],...args],USERS.admin);
  let c = client;
  try {
    c ??= await connection();
    await c.query("BEGIN");
    await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env',$3,true)", [USERS[who], scope.pin ?? org, scope.envPin ?? scope.env ?? "live"]);
    await serviceRole(c);
    const all = prepared;
    const out = (await c.query(`SELECT app.${name}(${all.map((_, i) => `$${i + 1}`).join(",")}) r`, all)).rows[0].r;
    await c.query("COMMIT"); return out;
  } catch (e) { await c?.query("ROLLBACK"); throw e; }
  finally { if (!client) await close(c); }
}
async function flags(on: boolean) {
  await db.query("UPDATE public.organizations SET feature_flags=feature_flags||jsonb_build_object('deposit_settlement',$2::boolean) WHERE id=$1", [ORG_ID, on]);
  await db.query("UPDATE public.platform_settings SET value=jsonb_build_object('enabled',$1::boolean,'allowed_org_ids',jsonb_build_array($2::text)) WHERE key='deposit_settlement'", [on, ORG_ID]);
}
async function fixture() {
  const o = await gw("b011_open", [randomUUID(), lease, "1000"]);
  assert.equal(o.status, "saved");
  const l = await gw("b011_edit_draft", [randomUUID(), lease, o.settlementId, 1, "save_line", null, "cleaning", "100", "", null, null]);
  assert.equal(l.status, "saved"); return { id: o.settlementId as string, line: l.lineId as string, rev: Number(l.revision) };
}
type F = Awaited<ReturnType<typeof fixture>>;
async function prepare(f: F, who: keyof typeof USERS = "admin", request = randomUUID()) {
  const r = await gw("b011_prepare_evidence_upload", [request, lease, f.id, f.rev, f.line, "proof.pdf", "application/pdf", 9], who);
  assert.equal(r.status, "prepared"); return r.intentId as string;
}
const verify = (f: F, i: string, who: keyof typeof USERS = "admin") => gw("b011_evidence_bytes", [lease, f.id, f.line, i, "a".repeat(64)], who);
const attachArgs = (f: F, i: string, request = randomUUID(), evidence = randomUUID()) => [request, lease, f.id, f.rev, f.line, evidence, "settlement_upload", i, null, null, null];
const attach = (f: F, i: string, who: keyof typeof USERS = "admin") => gw("b011_attach_evidence", attachArgs(f, i), who);
const send = (f: F) => gw("b011_send", [randomUUID(), lease, f.id, f.rev, 1000, 100, 1]);
async function source(phase = "move_out") {
  const record = randomUUID(), version = randomUUID(), intent = randomUUID(), attachment = randomUUID();
  await db.query("INSERT INTO app.handover_records(id,org_id,lease_id,phase) VALUES($1,$2,$3,$4)", [record, ORG_ID, lease, phase]);
  await db.query("INSERT INTO app.handover_versions(id,org_id,lease_id,record_id,revision,note,created_by) VALUES($1,$2,$3,$4,1,'',$5)", [version, ORG_ID, lease, record, USERS.admin]);
  const path = `org/${ORG_ID}/handover/${record}/${intent}`;
  await db.query("INSERT INTO app.handover_upload_intents(id,org_id,lease_id,version_id,actor_id,session_id,file_name,mime,size_bytes,storage_path,status) VALUES($1,$2,$3,$4,$5,$6,'x.pdf','application/pdf',9,$7,'attached')", [intent, ORG_ID, lease, version, USERS.admin, sid.admin, path]);
  await db.query("INSERT INTO app.handover_attachments(id,org_id,lease_id,intent_id,file_name,mime,size_bytes,sha256,storage_path,created_by) VALUES($1,$2,$3,$4,'x.pdf','application/pdf',9,$5,$6,$7)", [attachment, ORG_ID, lease, intent, "a".repeat(64), path + "/sealed", USERS.admin]);
  await db.query("INSERT INTO app.handover_version_attachments(org_id,lease_id,version_id,attachment_id) VALUES($1,$2,$3,$4)", [ORG_ID, lease, version, attachment]);
  return { record, version, attachment };
}
const handover = (f: F, s: Awaited<ReturnType<typeof source>>, who: keyof typeof USERS = "admin") => gw("b011_attach_evidence", [randomUUID(), lease, f.id, f.rev, f.line, randomUUID(), "handover_attachment", null, s.record, s.version, s.attachment], who);
const tables = ["deposit_settlement_evidence", "b011_evidence_assets", "b011_settlement_upload_intents", "deposit_settlement_versions", "deposit_settlement_revisions", "b011_requests", "deposit_settlement_topups", "deposit_settlement_payments", "deposit_settlement_confirmations", "deposit_settlement_lines", "deposit_settlement_records", "handover_version_attachments", "handover_replies", "handover_attachments", "handover_upload_intents", "handover_versions", "handover_records"];
test.before(async () => {
  clone = await cloneTestDatabase(); db = await connection();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try { process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); }
  finally { if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo; if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key; }
  lease = (await db.query(`SELECT lp.lease_id FROM public.lease_parties lp JOIN public.contacts c ON c.id=lp.contact_id AND c.org_id=lp.org_id JOIN public.leases l ON l.id=lp.lease_id WHERE lp.org_id=$1 AND c.user_id=$2 AND l.status='active' LIMIT 1`, [ORG_ID, USERS.tenant])).rows[0].lease_id;
  for (const [who, user] of Object.entries(USERS)) { sid[who] = randomUUID(); await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [sid[who], user, randomUUID()]); }
});
test.beforeEach(async () => {
  await clearReceiptFixtures(db);
  try {
    await db.query("BEGIN"); await db.query("SET LOCAL session_replication_role=replica"); for (const t of tables) await db.query(`DELETE FROM app.${t}`); await db.query("COMMIT"); } catch(e) { await db.query("ROLLBACK"); throw e; }
  await flags(true);
});
test.after(async () => {
  // seed uses withClient (no shared pool); drain every client owned by this file.
  await cleanup([...Array.from(clients, c => () => close(c)), async () => { await clone?.cleanup(); }]);
});

test("E01 MGT-131-AC6: move-out membership only, exact source and a-prime authority", async () => {
  const f = await fixture(), s = await source();
  assert.equal((await handover(f, { ...s, version: randomUUID() })).status, "invalid");
  await assert.rejects(handover(f, s, "accountant"), denied);
  assert.equal((await handover(f, await source("move_in"))).status, "invalid");
  const bound = await handover(f, s);
  assert.equal(bound.status, "saved");
  assert.ok(await gw("b011_evidence_read", ["staff", lease, f.id, 1, f.line, bound.evidenceId], "accountant"));
  await assert.rejects(gw("b011_handover_evidence_picker", [lease, f.id, f.line], "accountant"), denied);
  assert.ok(Array.isArray(await gw("b011_handover_evidence_picker", [lease, f.id, f.line])));
});
test("E02: cross-line/version and direct incomplete owner INSERT are refused", async () => {
  const f = await fixture(), i = await prepare(f); await verify(f, i);
  assert.equal((await attach({ ...f, line: randomUUID() }, i)).status, "state");
  await assert.rejects(db.query("INSERT INTO app.deposit_settlement_evidence(org_id,lease_id,settlement_id,line_id,kind,storage_path,created_by) VALUES($1,$2,$3,$4,'settlement_upload','unverified',$5)", [ORG_ID, lease, f.id, f.line, USERS.admin]), denied);
});
test("E03: pending/foreign-session upload refused; verified metadata immutable; eight slots", async () => {
  const f = await fixture(), i = await prepare(f);
  assert.equal((await attach(f, i)).status, "invalid");
  await assert.rejects(verify(f, i, "accountant"), denied);
  await verify(f, i); assert.equal((await attach(f, i)).status, "saved");
  await assert.rejects(db.query("UPDATE app.b011_evidence_assets SET sha256=$1", ["b".repeat(64)]), denied);
  f.rev++;
  for (let j = 0; j < 7; j++) await prepare(f);
  assert.equal((await gw("b011_prepare_evidence_upload", [randomUUID(), lease, f.id, f.rev, f.line, "x", "application/pdf", 9])).status, "limit");
});
test("E04: prepare/attach ledger, exact replay and altered payload conflict", async () => {
  const f = await fixture(), request = randomUUID();
  const i = await prepare(f, "admin", request); assert.equal(await prepare(f, "admin", request), i); await verify(f, i);
  const args = attachArgs(f, i); const a = await gw("b011_attach_evidence", args); const b = await gw("b011_attach_evidence", args);
  assert.equal(a.status, "saved"); assert.equal(b.replayed, true); assert.equal(a.revision, b.revision);
  const changed = [...args]; changed[5] = randomUUID(); assert.equal((await gw("b011_attach_evidence", changed)).status, "conflict");
  assert.deepEqual((await db.query("SELECT op FROM app.b011_requests WHERE op LIKE '%evidence' ORDER BY op")).rows.map(r => r.op), ["attach_evidence", "prepare_evidence"]);
});
test("E05: send/correction shares assets and freezes old JSON", async () => {
  const f = await fixture(), i = await prepare(f); await verify(f, i); await attach(f, i); f.rev++;
  await send(f); f.rev++;
  const before = (await db.query("SELECT lines FROM app.deposit_settlement_versions WHERE settlement_id=$1", [f.id])).rows[0].lines;
  await gw("b011_edit_draft", [randomUUID(), lease, f.id, f.rev, "begin_correction", null, null, null, null, null, null]);
  assert.equal((await db.query("SELECT count(DISTINCT asset_id)::int n,count(*)::int links FROM app.deposit_settlement_evidence")).rows[0].n, 1);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.deposit_settlement_evidence")).rows[0].n, 2);
  const current = (await db.query("SELECT l.id,r.document_revision FROM app.deposit_settlement_lines l JOIN app.deposit_settlement_records r ON r.id=l.settlement_id WHERE l.settlement_id=$1 AND l.version_no=2", [f.id])).rows[0];
  const next = { id: f.id, line: current.id as string, rev: Number(current.document_revision) };
  const second = await prepare(next); await verify(next, second); assert.equal((await attach(next, second)).status, "saved"); next.rev++;
  assert.equal((await send(next)).status, "saved");
  assert.deepEqual((await db.query("SELECT lines FROM app.deposit_settlement_versions WHERE settlement_id=$1 AND version_no=1", [f.id])).rows[0].lines, before);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b011_evidence_assets")).rows[0].n, 2);
});
test("E06: audit failure rolls back asset/link/intent/revision; service DML denied", async () => {
  const f = await fixture(), i = await prepare(f); await verify(f, i);
  await db.query("CREATE FUNCTION public.s1c_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='deposit_settlement_evidence_attached' THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$");
  await db.query("CREATE TRIGGER s1c_fail_audit BEFORE INSERT ON public.audit_log FOR EACH ROW EXECUTE FUNCTION public.s1c_fail_audit()");
  try { await assert.rejects(attach(f, i)); } finally { await db.query("DROP TRIGGER s1c_fail_audit ON public.audit_log"); await db.query("DROP FUNCTION public.s1c_fail_audit()"); }
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b011_evidence_assets")).rows[0].n, 0);
  assert.equal((await db.query("SELECT status FROM app.b011_settlement_upload_intents WHERE id=$1", [i])).rows[0].status, "uploaded");
  for (const t of ["b011_evidence_assets", "b011_settlement_upload_intents", "deposit_settlement_evidence"])
    assert.equal((await db.query("SELECT has_table_privilege('service_role',$1,'INSERT,UPDATE,DELETE,TRUNCATE') ok", [`app.${t}`])).rows[0].ok, false);
});
test("E07 OWN-22/TEN-48: sent membership only; guarantor and occupant refuse photos", async () => {
  const f = await fixture(), i = await prepare(f); await verify(f, i); const attached = await attach(f, i); f.rev++;
  const args = ["tenant", lease, f.id, 1, f.line, attached.evidenceId];
  assert.equal(await gw("b011_evidence_read", args, "tenant"), null);
  await send(f);
  assert.ok((await gw("b011_evidence_read", args, "tenant")).path);
  const lp = (await db.query("SELECT lp.contact_id,lp.role FROM public.lease_parties lp JOIN public.contacts c ON c.id=lp.contact_id WHERE lp.lease_id=$1 AND c.user_id=$2", [lease, USERS.tenant])).rows[0];
  try {
    for (const role of ["guarantor", "occupant"]) {
      await db.query("UPDATE public.lease_parties SET role=$1 WHERE lease_id=$2 AND contact_id=$3", [role, lease, lp.contact_id]);
      await assert.rejects(gw("b011_evidence_read", args, "tenant"), denied);
      const v = await gw("b011_view", ["tenant", lease], "tenant"); assert.equal(JSON.stringify(v).includes(String(attached.evidenceId)), false);
    }
  } finally { await db.query("UPDATE public.lease_parties SET role=$1 WHERE lease_id=$2 AND contact_id=$3", [lp.role, lease, lp.contact_id]); }
});
// Spec-Change: 1124b #320 「Split by duty」: MGT-107-AC7 as amended — a manager uploads and attaches; the accountant is refused both and still reads.
test("E08 MGT-107-AC7: manager uploads, accountant reads (upload and attach refused); maintenance and wrong org refused", async () => {
  const f = await fixture();
  await assert.rejects(prepare(f, "accountant"), denied);
  const i = await prepare(f, "manager"); await verify(f, i, "manager");
  await assert.rejects(attach(f, i, "accountant"), denied);
  const a = await attach(f, i, "manager");
  assert.equal(a.status, "saved");
  assert.ok(await gw("b011_evidence_read", ["staff", lease, f.id, 1, f.line, a.evidenceId], "accountant"));
  await assert.rejects(gw("b011_attach_evidence", attachArgs(f, i), "maintenance"), denied);
  const counts = async () => (await db.query(`SELECT
    (SELECT count(*)::int FROM app.deposit_settlement_evidence) AS links,
    (SELECT count(*)::int FROM app.b011_evidence_assets) AS assets,
    (SELECT count(*)::int FROM public.audit_log) AS audit`)).rows[0];
  const before = await counts();
  // ORG2 is outside flags()'s allowlist: refusal precedes admission and all writes.
  const wrong = await gw("b011_attach_evidence", attachArgs(f, i), "admin", undefined, ORG2_ID);
  assert.equal(wrong.status, "disabled");
  assert.deepEqual(await counts(), before, "wrong-org attach must not write evidence links, assets or audit rows");
});
test("E09 MGT-107-AC2: no evidence or pending upload never blocks send", async () => {
  const f = await fixture(); await prepare(f); assert.equal((await send(f)).status, "saved");
});
test("E10: OFF prepare/bytes/attach/read makes no evidence mutation", async () => {
  const f = await fixture(); await flags(false);
  assert.equal((await gw("b011_prepare_evidence_upload", [randomUUID(), lease, f.id, f.rev, f.line, "x", "application/pdf", 9])).status, "disabled");
  assert.equal((await verify(f, randomUUID())).status, "disabled");
  assert.equal((await attach(f, randomUUID())).status, "disabled");
  assert.equal(await gw("b011_evidence_read", ["staff", lease, f.id, 1, f.line, randomUUID()]), null);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b011_settlement_upload_intents")).rows[0].n, 0);
});
test("E11: local demo reset with handover and upload assets preserves both tombstones", async () => {
  const f = await fixture(), s = await source(); await handover(f, s); f.rev++;
  const i = await prepare(f); await verify(f, i); await attach(f, i);
  const demo = process.env.DEMO_MODE; process.env.DEMO_MODE = "true";
  try {
    await db.query("BEGIN");
    await captureHandoverBeforeDemoReset(db);
    assert.equal((await db.query("SELECT count(*)::int n FROM app.b011_evidence_assets")).rows[0].n, 0);
    assert.ok((await db.query("SELECT storage_path FROM app.handover_gc_tombstones WHERE storage_path LIKE $1", [`%/${i}/sealed`])).rowCount);
  } finally { try { await db.query("ROLLBACK"); } finally { if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo; } }
});

test("R01: concurrent same request creates one link and revision", async () => {
  const f = await fixture(), i = await prepare(f); await verify(f, i); const args = attachArgs(f, i);
  const both = await Promise.all([gw("b011_attach_evidence", args), gw("b011_attach_evidence", args)]);
  assert.equal(both.filter(x => x.replayed).length, 1);
  f.rev++;
  const duplicate = await attach(f, i);
  assert.equal(duplicate.status, "saved"); assert.equal(Number(duplicate.revision), f.rev);
  assert.equal(duplicate.evidenceId, both[0].evidenceId);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.deposit_settlement_evidence")).rows[0].n, 1);
});
test("R02: attach vs send serializes on header; sent JSON cannot acquire a late link", async () => {
  const f = await fixture(), i = await prepare(f); await verify(f, i);
  const [a, s] = await Promise.all([attach(f, i), send(f)]);
  assert.equal([a, s].filter(x => x.status === "saved").length, 1);
  if (s.status === "saved") assert.equal((await db.query("SELECT count(*)::int n FROM app.deposit_settlement_evidence")).rows[0].n, 0);
});
async function hold(lock: string, params: unknown[], run: (c: Client) => Promise<Answer>, during: () => Promise<void>) {
  let blocker: Client | undefined, caller: Client | undefined;
  let pending: Promise<{ value: Answer } | { error: unknown }> | undefined;
  try {
    blocker = await connection(); caller = await connection();
    const pid = (await caller.query("SELECT pg_backend_pid() p")).rows[0].p;
    await blocker.query("BEGIN"); await blocker.query(lock, params);
    pending = run(caller).then(value => ({ value }), error => ({ error }));
    let waiting = false;
    for (let j = 0; j < 80; j++) { if ((await db.query("SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1", [pid])).rows[0]?.wait_event_type === "Lock") { waiting = true; break; } await new Promise(r => setTimeout(r, 20)); }
    assert.ok(waiting, "caller must reach a real lock wait"); await during(); await blocker.query("COMMIT"); return await pending;
  } finally { await cleanup([() => close(blocker), async () => { await pending; }, () => close(caller)]); }
}
test("R03: session expiry while waiting on header is rechecked", async () => {
  const f = await fixture(), i = await prepare(f); await verify(f, i);
  try {
    const r = await hold("SELECT 1 FROM app.deposit_settlement_records WHERE id=$1 FOR UPDATE", [f.id], c => gw("b011_attach_evidence", attachArgs(f, i), "admin", c),
      async () => { await db.query("UPDATE public.auth_sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [sid.admin]); });
    assert.ok("error" in r && denied(r.error));
  } finally { await db.query("UPDATE public.auth_sessions SET expires_at=clock_timestamp()+interval '2 hours' WHERE id=$1", [sid.admin]); }
});
test("R05: handover record row lock does not block binding; archived context stays writable/readable", async () => {
  const f = await fixture(), s = await source();
  let blocker: Client | undefined;
  const property = (await db.query("SELECT property_id FROM public.leases WHERE id=$1", [lease])).rows[0].property_id;
  try {
    blocker = await connection();
    await blocker.query("BEGIN");
    await blocker.query("SELECT 1 FROM app.handover_records WHERE id=$1 FOR UPDATE", [s.record]);
    await db.query("UPDATE public.properties SET archived_at=clock_timestamp() WHERE id=$1", [property]);
    assert.equal((await handover(f, s)).status, "saved");
  } finally { await cleanup([() => close(blocker), () => db.query("UPDATE public.properties SET archived_at=NULL WHERE id=$1", [property])]); }
});

test("E07 OWN-22: owner current relationship reads sent only; archived contact and foreign link denied", async () => {
  const f = await fixture(), i = await prepare(f); await verify(f, i); const a = await attach(f, i); f.rev++;
  const owner = (await db.query(`SELECT c.id,c.user_id FROM public.leases l JOIN public.property_owners po ON po.org_id=l.org_id AND po.property_id=l.property_id
    JOIN public.contacts c ON c.id=po.owner_contact_id AND c.org_id=po.org_id WHERE l.id=$1 AND c.user_id IS NOT NULL LIMIT 1`, [lease])).rows[0];
  const who = Object.keys(USERS).find(k => USERS[k as keyof typeof USERS] === owner.user_id) as keyof typeof USERS;
  assert.ok(who);
  const args = ["owner", lease, f.id, 1, f.line, a.evidenceId];
  assert.equal(await gw("b011_evidence_read", args, who), null);
  await send(f); assert.ok(await gw("b011_evidence_read", args, who));
  assert.equal(await gw("b011_evidence_read", ["owner", lease, f.id, 1, f.line, randomUUID()], who), null);
  try {
    await db.query("UPDATE public.contacts SET archived_at=clock_timestamp() WHERE id=$1", [owner.id]);
    await assert.rejects(gw("b011_evidence_read", args, who), denied);
  } finally { await db.query("UPDATE public.contacts SET archived_at=NULL WHERE id=$1", [owner.id]); }
});
test("E11: removed draft-only line never exposes evidence in portal history", async () => {
  const f = await fixture(), i = await prepare(f); await verify(f, i); const a = await attach(f, i); f.rev++;
  const removed = await gw("b011_edit_draft", [randomUUID(), lease, f.id, f.rev, "remove_line", f.line, null, null, null, null, null]);
  assert.equal(removed.status, "saved");
  assert.equal((await gw("b011_send", [randomUUID(), lease, f.id, removed.revision, 1000, 0, 0])).status, "saved");
  assert.equal(JSON.stringify(await gw("b011_view", ["tenant", lease], "tenant")).includes(String(a.evidenceId)), false);
  assert.equal(await gw("b011_evidence_read", ["tenant", lease, f.id, 1, f.line, a.evidenceId], "tenant"), null);
  assert.equal(await gw("b011_evidence_read", ["staff", lease, f.id, 1, f.line, a.evidenceId]), null);
});
test("R03: source version, attachment, membership and upload-intent waits recheck session expiry", async () => {
  const f = await fixture(), s = await source(), i = await prepare(f); await verify(f, i);
  const sourceArgs = [randomUUID(), lease, f.id, f.rev, f.line, randomUUID(), "handover_attachment", null, s.record, s.version, s.attachment];
  const cases: [string, unknown[], unknown[]][] = [
    ["SELECT 1 FROM app.handover_versions WHERE id=$1 FOR UPDATE", [s.version], sourceArgs],
    ["SELECT 1 FROM app.handover_attachments WHERE id=$1 FOR UPDATE", [s.attachment], sourceArgs],
    ["SELECT 1 FROM app.handover_version_attachments WHERE version_id=$1 AND attachment_id=$2 FOR UPDATE", [s.version, s.attachment], sourceArgs],
    ["SELECT 1 FROM app.b011_settlement_upload_intents WHERE id=$1 FOR UPDATE", [i], attachArgs(f, i)],
  ];
  for (const [sql, params, args] of cases) {
    try {
      const result = await hold(sql, params, c => gw("b011_attach_evidence", args, "admin", c), async () => {
        await db.query("UPDATE public.auth_sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [sid.admin]);
      });
      assert.ok("error" in result && denied(result.error), sql);
    } finally { await db.query("UPDATE public.auth_sessions SET expires_at=clock_timestamp()+interval '2 hours' WHERE id=$1", [sid.admin]); }
  }
  assert.equal((await db.query("SELECT count(*)::int n FROM app.deposit_settlement_evidence")).rows[0].n, 0);
});
test("R02: remove_line vs attach has no partial mutation", async () => {
  const f = await fixture(), i = await prepare(f); await verify(f, i);
  const results = await Promise.all([attach(f, i), gw("b011_edit_draft", [randomUUID(), lease, f.id, f.rev, "remove_line", f.line, null, null, null, null, null])]);
  assert.equal(results.filter(r => r.status === "saved").length, 1);
  assert.equal(results.filter(r => r.status === "stale").length, 1);
});

test("E08: bad pins, revoked session and suspended membership refuse evidence", async () => {
  const f = await fixture(), i = await prepare(f); await verify(f, i);
  for (const scope of [{ pin: ORG2_ID }, { pin: "" }, { envPin: "sandbox" }, { env: "sandbox" }, { live: ORG2_ID }])
    await assert.rejects(gw("b011_attach_evidence", attachArgs(f, i), "admin", undefined, ORG_ID, scope), denied);
  try {
    await db.query("UPDATE public.auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1", [sid.admin]);
    await assert.rejects(attach(f, i), denied);
  } finally { await db.query("UPDATE public.auth_sessions SET revoked_at=NULL WHERE id=$1", [sid.admin]); }
  // Spec-Change: 1124b #320 「Split by duty」: suspend a manager (an accountant is refused prepare anyway, which would make this vacuous).
  try {
    await db.query("UPDATE public.org_members SET status='suspended' WHERE org_id=$1 AND user_id=$2", [ORG_ID, USERS.manager]);
    await assert.rejects(prepare(f, "manager"), denied);
  } finally { await db.query("UPDATE public.org_members SET status='active' WHERE org_id=$1 AND user_id=$2", [ORG_ID, USERS.manager]); }
});
test("E08: valid sandbox evidence uses sandbox rows and live membership", async () => {
  const org = randomUUID(), property = randomUUID(), unit = randomUUID(), sandboxLease = randomUUID();
  await db.query(`INSERT INTO public.organizations SELECT (jsonb_populate_record(NULL::public.organizations,to_jsonb(o)||jsonb_build_object('id',$2::uuid,'environment','sandbox','live_org_id',o.id))).* FROM public.organizations o WHERE id=$1`, [ORG_ID, org]);
  await db.query("INSERT INTO public.properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Synthetic','TW','TWD','Asia/Taipei')", [property, org]);
  await db.query("INSERT INTO public.units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'Synthetic','whole_unit')", [unit, org, property]);
  await db.query("INSERT INTO public.leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,$4,'active',current_date,'TWD',1000)", [sandboxLease, org, property, unit]);
  await db.query("UPDATE public.platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text,$2::text)) WHERE key='deposit_settlement'", [ORG_ID, org]);
  const call = (fn: string, args: unknown[]) => gw(fn, args, "admin", undefined, org, { live: ORG_ID, env: "sandbox" });
  const o = await call("b011_open", [randomUUID(), sandboxLease, 1000]); assert.equal(o.status, "saved");
  const l = await call("b011_edit_draft", [randomUUID(), sandboxLease, o.settlementId, 1, "save_line", null, "cleaning", 100, "", null, null]); assert.equal(l.status, "saved");
  const p = await call("b011_prepare_evidence_upload", [randomUUID(), sandboxLease, o.settlementId, l.revision, l.lineId, "x.pdf", "application/pdf", 9]); assert.equal(p.status, "prepared");
  assert.equal((await call("b011_evidence_bytes", [sandboxLease, o.settlementId, l.lineId, p.intentId, "a".repeat(64)])).status, "ready");
  assert.equal((await call("b011_attach_evidence", [randomUUID(), sandboxLease, o.settlementId, l.revision, l.lineId, randomUUID(), "settlement_upload", p.intentId, null, null, null])).status, "saved");
  assert.equal((await db.query("SELECT org_id FROM app.b011_evidence_assets WHERE settlement_id=$1", [o.settlementId])).rows[0].org_id, org);
});

test("E08/R03: custom-role OFF/ON, denied grant and NOWAIT assignment lock", async () => {
  const f = await fixture(), role = randomUUID();
  let blocker: Client | undefined;
  const orgFlags = (await db.query("SELECT feature_flags FROM public.organizations WHERE id=$1", [ORG_ID])).rows[0].feature_flags;
  const platform = (await db.query("SELECT value FROM public.platform_settings WHERE key='custom_roles'")).rows[0];
  try {
    await db.query("BEGIN");
    await db.query("INSERT INTO app.b017_roles(org_id,id,current_revision) VALUES($1,$2,1)", [ORG_ID, role]);
    await db.query("INSERT INTO app.b017_role_revisions(org_id,role_id,revision,grants,created_by) VALUES($1,$2,1,ARRAY['dash.view'],$3)", [ORG_ID, role, USERS.admin]);
    await db.query("INSERT INTO app.b017_assignments(org_id,user_id,role_id,revision) VALUES($1,$2,$3,1) ON CONFLICT(org_id,user_id) DO UPDATE SET role_id=excluded.role_id,revision=1", [ORG_ID, USERS.manager, role]);
    await db.query("COMMIT");
    await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"custom_roles\":false}'::jsonb WHERE id=$1", [ORG_ID]);
    assert.equal((await db.query("SELECT app.b017_enabled($1) enabled", [ORG_ID])).rows[0].enabled, false, "durable custom-role admission must be OFF");
    await prepare(f, "manager"); // OFF: native pay.record still admits.
    await db.query("INSERT INTO public.platform_settings(key,value) VALUES('custom_roles',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [ORG_ID]);
    await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"custom_roles\":true}'::jsonb WHERE id=$1", [ORG_ID]);
    assert.equal((await db.query("SELECT app.b017_enabled($1) enabled", [ORG_ID])).rows[0].enabled, true, "durable custom-role admission must be ON");
    await assert.rejects(prepare(f, "manager"), denied);
    await db.query("BEGIN");
    await db.query("INSERT INTO app.b017_role_revisions(org_id,role_id,revision,grants,created_by) VALUES($1,$2,2,ARRAY['pay.record'],$3)", [ORG_ID, role, USERS.admin]);
    await db.query("UPDATE app.b017_roles SET current_revision=2 WHERE org_id=$1 AND id=$2", [ORG_ID, role]);
    await db.query("UPDATE app.b017_assignments SET revision=2 WHERE org_id=$1 AND user_id=$2", [ORG_ID, USERS.manager]);
    await db.query("COMMIT");
    // Spec-Change: 1124b #320 「Split by duty」: a custom role with pay.record alone is refused evidence prepare; it needs leases.edit too.
    await assert.rejects(prepare(f, "manager"), denied);
    await db.query("BEGIN");
    await db.query("INSERT INTO app.b017_role_revisions(org_id,role_id,revision,grants,created_by) VALUES($1,$2,3,ARRAY['pay.record','leases.edit'],$3)", [ORG_ID, role, USERS.admin]);
    await db.query("UPDATE app.b017_roles SET current_revision=3 WHERE org_id=$1 AND id=$2", [ORG_ID, role]);
    await db.query("UPDATE app.b017_assignments SET revision=3 WHERE org_id=$1 AND user_id=$2", [ORG_ID, USERS.manager]);
    await db.query("COMMIT");
    await prepare(f, "manager");
    blocker = await connection();
    await blocker.query("BEGIN");
    await blocker.query("SELECT 1 FROM app.b017_assignments WHERE org_id=$1 AND user_id=$2 FOR UPDATE", [ORG_ID, USERS.manager]);
    await assert.rejects(prepare(f, "manager"), (e: unknown) => (e as { code?: string }).code === "55P03");
  } finally {
    await cleanup([
      () => close(blocker),
      () => db.query("ROLLBACK"),
      () => db.query("UPDATE public.organizations SET feature_flags=$2 WHERE id=$1", [ORG_ID, orgFlags]),
      () => platform
        ? db.query("INSERT INTO public.platform_settings(key,value) VALUES('custom_roles',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [platform.value])
        : db.query("DELETE FROM public.platform_settings WHERE key='custom_roles'"),
      () => db.query("UPDATE app.b017_assignments SET role_id=NULL,revision=NULL WHERE org_id=$1 AND user_id=$2", [ORG_ID, USERS.manager]),
    ]);
  }
});

test("R03: intent deadline expiring behind header lock refuses attach", async () => {
  const f = await fixture(), i = await prepare(f); await verify(f, i);
  // Owner-only fixture clock setup, never a production expiry-mutating gateway.
  try {
    await db.query("BEGIN");
    await db.query("ALTER TABLE app.b011_settlement_upload_intents DISABLE TRIGGER USER");
    await db.query("UPDATE app.b011_settlement_upload_intents SET expires_at=clock_timestamp()+interval '300 milliseconds' WHERE id=$1", [i]);
    await db.query("ALTER TABLE app.b011_settlement_upload_intents ENABLE TRIGGER USER");
    await db.query("COMMIT");
  } catch (e) { await db.query("ROLLBACK"); throw e; }
  const result = await hold("SELECT 1 FROM app.deposit_settlement_records WHERE id=$1 FOR UPDATE", [f.id], c => gw("b011_attach_evidence", attachArgs(f, i), "admin", c), async () => { await new Promise(r => setTimeout(r, 400)); });
  assert.ok("value" in result); assert.equal(result.value.status, "invalid");
  assert.equal((await db.query("SELECT count(*)::int n FROM app.deposit_settlement_evidence")).rows[0].n, 0);
});

const guardError = (message: string) => (e: unknown) => (e as { code?: string }).code === "23514" && (e as Error).message === message;
test("LPQ-69 S3 MGT-107-AC7: owner asset INSERT requires uploaded intent and matching hash", async () => {
  assert.equal((await db.query("SELECT current_user=pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE oid='app.b011_open'::regproc")).rows[0].owner, true);
  const f = await fixture(), i = await prepare(f);
  const insert = () => db.query(`INSERT INTO app.b011_evidence_assets(org_id,lease_id,settlement_id,origin_line_id,kind,upload_intent_id,file_name,mime,size_bytes,sha256,storage_path,created_by,created_at,verified_at)
    SELECT org_id,lease_id,settlement_id,line_id,'settlement_upload',id,file_name,mime,size_bytes,$2,storage_path,actor_id,created_at,coalesce(verified_at,clock_timestamp())
    FROM app.b011_settlement_upload_intents WHERE id=$1`, [i, "b".repeat(64)]);
  await assert.rejects(insert(), guardError("Unverified upload asset"));
  await verify(f, i);
  await assert.rejects(insert(), guardError("Unverified upload asset"));
});
test("LPQ-69 S3: owner cannot delete/truncate sent links/assets or insert cross-version links", async () => {
  const f = await fixture(), i = await prepare(f); await verify(f, i); const a = await attach(f, i); f.rev++; await send(f);
  for (const table of ["deposit_settlement_evidence", "b011_evidence_assets"]) {
    await assert.rejects(db.query(`DELETE FROM app.${table} WHERE settlement_id=$1`, [f.id]), guardError("Evidence is immutable"));
    // Include referencing tables to reach the trigger rather than PostgreSQL's FK truncate check.
    await db.query("BEGIN");
    try { await assert.rejects(db.query(`TRUNCATE app.${table} CASCADE`), guardError(table === "deposit_settlement_evidence" ? "Deposit settlement history is append-only" : "Evidence is immutable")); }
    finally { await db.query("ROLLBACK"); }
  }
  const correction = await gw("b011_edit_draft", [randomUUID(), lease, f.id, f.rev + 1, "begin_correction", null, null, null, null, null, null]);
  assert.equal(correction.status, "saved");
  await assert.rejects(db.query(`INSERT INTO app.deposit_settlement_evidence(org_id,lease_id,settlement_id,line_id,version_no,asset_id,kind,created_by)
    VALUES($1,$2,$3,$4,1,$5,'settlement_upload',$6)`, [ORG_ID, lease, f.id, f.line, a.assetId, USERS.admin]), guardError("Invalid evidence link"));
});
test("LPQ-69 OWN-22/TEN-48: sent JSON hides staff and raw handover provenance", async () => {
  const f = await fixture(), s = await source(); await handover(f, s); f.rev++; await send(f);
  const tenant = JSON.stringify(await gw("b011_view", ["tenant", lease], "tenant"));
  for (const key of ["createdBy", "handoverRecordId", "handoverVersionId", "handoverAttachmentId"]) assert.equal(tenant.includes(key), false, key);
  const staff = JSON.stringify(await gw("b011_view", ["staff", lease]));
  assert.ok(staff.includes("createdBy")); assert.ok(staff.includes(s.record));
});
test("LPQ-69 MGT-131-AC6: picker omits superseded handover versions", async () => {
  const f = await fixture(), s = await source();
  assert.equal((await gw("b011_handover_evidence_picker", [lease, f.id, f.line]) as unknown as unknown[]).length, 1);
  await db.query("INSERT INTO app.handover_versions(org_id,lease_id,record_id,revision,note,created_by) VALUES($1,$2,$3,2,'',$4)", [ORG_ID, lease, s.record, USERS.admin]);
  assert.deepEqual(await gw("b011_handover_evidence_picker", [lease, f.id, f.line]), []);
});

// Exercise the actual upload adapter with real transactions, but no real storage/outbound.
async function adapterUpload(f: F, intentId: string, duringStorage: () => Promise<void>) {
  const { uploadSettlementEvidenceBytes } = await import("./deposit-settlement-evidence");
  const transaction: typeof import("./db").svc = async (userId, fn) => {
    const c = await connection();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('request.jwt.claim.sub',$1,true)", [userId]);
      await serviceRole(c);
      const out = await fn(c); await c.query("COMMIT"); return out;
    } catch (error) { await c.query("ROLLBACK"); throw error; }
    finally { await close(c); }
  };
  const session = { kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", sessionId: sid.admin, userId: USERS.admin } as import("./types").Session;
  return uploadSettlementEvidenceBytes(session, { leaseId: lease, settlementId: f.id, lineId: f.line, intentId }, Buffer.from("%PDF-test"), { transaction, seal: duringStorage });
}
test("LPQ-69 S1 MGT-107-AC7: slow storage permits org update/session revocation; final seal refuses", async () => {
  const f = await fixture(), i = await prepare(f); let changed = false;
  try {
    await assert.rejects(adapterUpload(f, i, async () => {
      await db.query("BEGIN");
      try {
        await db.query("SET LOCAL lock_timeout='500ms'");
        await db.query("UPDATE public.organizations SET name=name WHERE id=$1", [ORG_ID]);
        await db.query("UPDATE public.auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1", [sid.admin]);
        await db.query("COMMIT"); changed = true;
      } catch (error) { await db.query("ROLLBACK"); throw error; }
    }), (e: unknown) => (e as { code?: string }).code === "42501");
    assert.equal(changed, true, "both updates must finish while storage is pending");
    assert.equal((await db.query("SELECT status FROM app.b011_settlement_upload_intents WHERE id=$1", [i])).rows[0].status, "pending");
  } finally { await db.query("UPDATE public.auth_sessions SET revoked_at=NULL WHERE id=$1", [sid.admin]); }
});
test("LPQ-69 S1: line removed during storage cannot be sealed", async () => {
  const f = await fixture(), i = await prepare(f);
  await assert.rejects(adapterUpload(f, i, async () => {
    const r = await gw("b011_edit_draft", [randomUUID(), lease, f.id, f.rev, "remove_line", f.line, null, null, null, null, null]);
    assert.equal(r.status, "saved");
  }), (e: unknown) => (e as { code?: string }).code === "42501");
  assert.equal((await db.query("SELECT status FROM app.b011_settlement_upload_intents WHERE id=$1", [i])).rows[0].status, "pending");
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b011_evidence_assets WHERE settlement_id=$1", [f.id])).rows[0].n, 0);
});
test("LPQ-69 S1: concurrent hashes retain exactly one winning intent hash", async () => {
  const f = await fixture(), i = await prepare(f);
  const hashes = ["a".repeat(64), "b".repeat(64)];
  const results = await Promise.allSettled(hashes.map(hash => gw("b011_evidence_bytes", [lease, f.id, f.line, i, hash])));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  const loser = results.find(r => r.status === "rejected") as PromiseRejectedResult;
  assert.ok(guardError("Upload hash conflict")(loser.reason));
  const winner = results.findIndex(r => r.status === "fulfilled");
  assert.equal((await db.query("SELECT sha256 FROM app.b011_settlement_upload_intents WHERE id=$1", [i])).rows[0].sha256, hashes[winner]);
});

test("LPQ-69 NIT: owner portal projection also removes provenance from sent evidence", async () => {
  const f = await fixture(), s = await source(); await handover(f, s); f.rev++; await send(f);
  const owner = (await db.query(`SELECT c.user_id FROM public.leases l JOIN public.property_owners po ON po.org_id=l.org_id AND po.property_id=l.property_id
    JOIN public.contacts c ON c.id=po.owner_contact_id AND c.org_id=po.org_id WHERE l.id=$1 AND c.user_id IS NOT NULL LIMIT 1`, [lease])).rows[0];
  const who = Object.keys(USERS).find(k => USERS[k as keyof typeof USERS] === owner.user_id) as keyof typeof USERS;
  assert.ok(who);
  const view = JSON.stringify(await gw("b011_view", ["owner", lease], who));
  for (const key of ["createdBy", "handoverRecordId", "handoverVersionId", "handoverAttachmentId"]) assert.equal(view.includes(key), false, key);
  assert.ok(view.includes("evidenceId"));
});
test("LPQ-69 NIT: picker does not wait for settlement header or line row locks", async () => {
  const f = await fixture(); await source(); let blocker: Client | undefined;
  try {
    blocker = await connection(); await blocker.query("BEGIN");
    await blocker.query("SELECT 1 FROM app.deposit_settlement_records WHERE id=$1 FOR UPDATE", [f.id]);
    await blocker.query("SELECT 1 FROM app.deposit_settlement_lines WHERE id=$1 FOR UPDATE", [f.line]);
    const result = await gw("b011_handover_evidence_picker", [lease, f.id, f.line]);
    assert.ok(Array.isArray(result)); assert.equal(result.length, 1);
  } finally { await close(blocker); }
});
test("LPQ-69 S2: reset waiting on records leaves evidence readable (no inverted table lock)", async () => {
  const f = await fixture(), i = await prepare(f); await verify(f, i); await attach(f, i);
  let reader: Client | undefined, resetter: Client | undefined, pending: Promise<void> | undefined;
  const previous = process.env.DEMO_MODE; process.env.DEMO_MODE = "true";
  try {
    reader = await connection(); resetter = await connection();
    await reader.query("BEGIN");
    await reader.query("SELECT id FROM app.deposit_settlement_records WHERE id=$1", [f.id]);
    await resetter.query("BEGIN");
    await resetter.query("SET LOCAL statement_timeout='5s'");
    const pid = (await resetter.query("SELECT pg_backend_pid() p")).rows[0].p;
    pending = captureHandoverBeforeDemoReset(resetter);
    // Attach a handler immediately; still await the original promise for its verdict.
    void pending.catch(() => undefined);
    let waiting = false;
    for (let n = 0; n < 100; n++) {
      if ((await db.query("SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1", [pid])).rows[0]?.wait_event_type === "Lock") { waiting = true; break; }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(waiting, true);
    await reader.query("SET LOCAL lock_timeout='500ms'");
    assert.equal((await reader.query("SELECT id FROM app.deposit_settlement_evidence WHERE settlement_id=$1", [f.id])).rowCount, 1);
    await reader.query("COMMIT"); await pending;
  } finally {
    try { await cleanup([() => close(reader), async () => { await pending; }, () => close(resetter)]); }
    finally { if (previous === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = previous; }
  }
});

async function evidenceWriteCounts() {
  return (await db.query(`SELECT
    (SELECT count(*)::int FROM app.deposit_settlement_evidence) links,
    (SELECT count(*)::int FROM app.b011_evidence_assets) assets,
    (SELECT count(*)::int FROM app.b011_settlement_upload_intents) intents,
    (SELECT count(*)::int FROM app.deposit_settlement_revisions) revisions,
    (SELECT count(*)::int FROM app.b011_requests) requests,
    (SELECT count(*)::int FROM public.audit_log) audit`)).rows[0];
}
test("LPQ-69 E08: allowlisted ORG2 cannot attach ORG_ID evidence and writes nothing", async () => {
  const f = await fixture(), i = await prepare(f); await verify(f, i);
  const old = (await db.query("SELECT feature_flags FROM public.organizations WHERE id=$1", [ORG2_ID])).rows[0].feature_flags;
  try {
    await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"deposit_settlement\":true}'::jsonb WHERE id=$1", [ORG2_ID]);
    await db.query("UPDATE public.platform_settings SET value=jsonb_set(value,'{allowed_org_ids}',jsonb_build_array($1::text,$2::text)) WHERE key='deposit_settlement'", [ORG_ID, ORG2_ID]);
    const before = await evidenceWriteCounts();
    assert.equal((await gw("b011_attach_evidence", attachArgs(f, i), "coastAdmin", undefined, ORG2_ID)).status, "invalid");
    assert.deepEqual(await evidenceWriteCounts(), before);
  } finally {
    await db.query("UPDATE public.organizations SET feature_flags=$2::jsonb WHERE id=$1", [ORG2_ID, old]);
    await flags(true);
  }
});
test("LPQ-69 MGT-131-AC6: attach refuses superseded move-out version without writes", async () => {
  const f = await fixture(), s = await source();
  const version = randomUUID();
  await db.query("INSERT INTO app.handover_versions(id,org_id,lease_id,record_id,revision,note,created_by) VALUES($1,$2,$3,$4,2,'',$5)", [version, ORG_ID, lease, s.record, USERS.admin]);
  await db.query("INSERT INTO app.handover_version_attachments(org_id,lease_id,version_id,attachment_id) VALUES($1,$2,$3,$4)", [ORG_ID, lease, version, s.attachment]);
  const before = await evidenceWriteCounts();
  assert.equal((await handover(f, s)).status, "invalid");
  assert.deepEqual(await evidenceWriteCounts(), before);
  assert.equal((await handover(f, { ...s, version })).status, "saved");
});
test("LPQ-69 OWN-22/TEN-48: session revocation commits during GET and denies delivery", async () => {
  const { openSettlementEvidence } = await import("./deposit-settlement-evidence");
  const f = await fixture(), i = await prepare(f), bytes = Buffer.from("%PDF-test");
  await gw("b011_evidence_bytes", [lease, f.id, f.line, i, createHash("sha256").update(bytes).digest("hex")]);
  const attached = await attach(f, i);
  assert.equal(attached.status, "saved");
  let changed = false;
  const transaction: typeof import("./db").svc = async (userId, fn) => {
    const c = await connection();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('request.jwt.claim.sub',$1,true)", [userId]);
      await serviceRole(c);
      const out = await fn(c); await c.query("COMMIT"); return out;
    } catch (error) { await c.query("ROLLBACK"); throw error; }
    finally { await close(c); }
  };
  const session = { kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", sessionId: sid.admin, userId: USERS.admin } as import("./types").Session;
  try {
    await assert.rejects(openSettlementEvidence(session, { leaseId: lease, settlementId: f.id, lineId: f.line, versionNo: 1, evidenceId: attached.evidenceId as string }, { transaction, read: async () => {
      await db.query("BEGIN");
      try {
        await db.query("SET LOCAL lock_timeout='500ms'");
        await db.query("UPDATE public.auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1", [sid.admin]);
        await db.query("COMMIT"); changed = true;
      } catch (error) { await db.query("ROLLBACK"); throw error; }
      return bytes;
    } }), (e: unknown) => (e as { code?: string }).code === "42501");
    assert.equal(changed, true, "revocation must commit before GET returns bytes");
  } finally { await db.query("UPDATE public.auth_sessions SET revoked_at=NULL WHERE id=$1", [sid.admin]); }
});

// MGT-168-AC3 / R30-MO-EVID: real service-role gateways, no mocked DB transitions.
const changeLink = (f:F,evidence:unknown,op='detach_evidence',who:keyof typeof USERS='admin',request=randomUUID()) =>
 gw('b011_change_evidence',[request,lease,f.id,f.rev,f.line,evidence,op],who);
async function attachedFixture(){const f=await fixture(),i=await prepare(f);await verify(f,i);const a=await attach(f,i);f.rev=Number(a.revision);return {f,a};}
// LPQ-75 / MGT-168-AC3: each gateway call opens a fresh transaction, as after reload.
async function detachedHandoverFixture() {
  const f = await fixture(), s = await source(), a = await handover(f, s);
  assert.equal(a.status, "saved"); f.rev = Number(a.revision);
  const detached = await changeLink(f, a.evidenceId);
  assert.equal(detached.status, "saved"); f.rev = Number(detached.revision);
  return { f, s, a };
}
const reattachArgs = (f: F, s: Awaited<ReturnType<typeof source>>, evidence: string = randomUUID()) =>
  [randomUUID(), lease, f.id, f.rev, f.line, evidence, "handover_attachment", null, s.record, s.version, s.attachment];
test("LPQ-75 MGT-168-AC3: reload picker and re-attach restore identity, revision, snapshot and one audit; replay before stale", async () => {
  const { f, s, a } = await detachedHandoverFixture();
  const picks = await gw("b011_handover_evidence_picker", [lease, f.id, f.line]);
  assert.ok(Array.isArray(picks));
  assert.ok(picks.some(p => p.attachmentId === s.attachment && p.versionId === s.version));
  const before = await evidenceWriteCounts();
  const linkBefore = (await db.query("SELECT * FROM app.deposit_settlement_evidence WHERE id=$1", [a.evidenceId])).rows[0];
  const assetBefore = (await db.query("SELECT * FROM app.b011_evidence_assets WHERE id=$1", [a.assetId])).rows[0];
  const args = reattachArgs(f, s), restored = await gw("b011_attach_evidence", args);
  assert.equal(restored.status, "saved"); assert.equal(restored.replayed, false);
  assert.equal(restored.evidenceId, a.evidenceId); assert.equal(restored.assetId, a.assetId);
  assert.equal(Number(restored.revision), f.rev + 1);
  assert.deepEqual((await db.query("SELECT * FROM app.deposit_settlement_evidence WHERE id=$1", [a.evidenceId])).rows[0], { ...linkBefore, detached_at: null });
  assert.deepEqual((await db.query("SELECT * FROM app.b011_evidence_assets WHERE id=$1", [a.assetId])).rows[0], assetBefore);
  assert.deepEqual(await evidenceWriteCounts(), { ...before, revisions: before.revisions + 1, requests: before.requests + 1, audit: before.audit + 1 });
  const revision = (await db.query("SELECT operation,snapshot FROM app.deposit_settlement_revisions WHERE settlement_id=$1 AND revision=$2", [f.id, restored.revision])).rows[0];
  assert.equal(revision.operation, "attach_evidence");
  assert.ok(JSON.stringify(revision.snapshot).includes(String(a.evidenceId)));
  assert.equal(Number((await db.query("SELECT document_revision FROM app.deposit_settlement_records WHERE id=$1", [f.id])).rows[0].document_revision), f.rev + 1);
  const audit = (await db.query("SELECT action,event_type,row_id,old_row,new_row FROM public.audit_log WHERE request_id=$1", [args[0]])).rows;
  assert.equal(audit.length, 1); assert.equal(audit[0].action, "update");
  assert.equal(audit[0].event_type, "deposit_settlement_evidence_restored");
  assert.equal(audit[0].row_id, a.evidenceId); assert.ok(audit[0].old_row.detachedAt);
  assert.equal(audit[0].new_row.detachedAt, null);
  assert.equal(audit[0].new_row.assetId, a.assetId);
  assert.equal((await db.query("SELECT op FROM app.b011_requests WHERE request_id=$1", [args[0]])).rows[0].op, "attach_evidence");
  const after = await evidenceWriteCounts();
  assert.deepEqual(await gw("b011_attach_evidence", args), { ...restored, replayed: true });
  assert.equal((await gw("b011_attach_evidence", reattachArgs(f, s))).status, "stale");
  const conflict = [...args]; conflict[5] = randomUUID();
  assert.equal((await gw("b011_attach_evidence", conflict)).status, "conflict");
  assert.deepEqual(await evidenceWriteCounts(), after);
});
for (const pending of [false, true]) test(`LPQ-75 MGT-168-AC3: re-attach counts eight ${pending ? "pending reservations" : "live links"}`, async () => {
  const { f, s, a } = await detachedHandoverFixture();
  for (let n = 0; n < 8; n++) {
    const i = await prepare(f);
    if (!pending) { await verify(f, i); const added = await attach(f, i); assert.equal(added.status, "saved"); f.rev = Number(added.revision); }
  }
  const before = await evidenceWriteCounts();
  assert.equal((await gw("b011_attach_evidence", reattachArgs(f, s))).status, "limit");
  assert.deepEqual(await evidenceWriteCounts(), before);
  assert.ok((await db.query("SELECT detached_at FROM app.deposit_settlement_evidence WHERE id=$1", [a.evidenceId])).rows[0].detached_at);
});
test("LPQ-75 MGT-168-AC3 / LPQ-69: superseded detached source remains hidden and refused", async () => {
  const { f, s } = await detachedHandoverFixture(), version = randomUUID();
  await db.query("INSERT INTO app.handover_versions(id,org_id,lease_id,record_id,revision,note,created_by) VALUES($1,$2,$3,$4,2,'',$5)", [version, ORG_ID, lease, s.record, USERS.admin]);
  await db.query("INSERT INTO app.handover_version_attachments(org_id,lease_id,version_id,attachment_id) VALUES($1,$2,$3,$4)", [ORG_ID, lease, version, s.attachment]);
  const before = await evidenceWriteCounts(), picks = await gw("b011_handover_evidence_picker", [lease, f.id, f.line]);
  assert.ok(Array.isArray(picks)); assert.ok(!picks.some(p => p.versionId === s.version));
  assert.ok(picks.some(p => p.versionId === version));
  assert.equal((await gw("b011_attach_evidence", reattachArgs(f, s))).status, "invalid");
  assert.deepEqual(await evidenceWriteCounts(), before);
});
test("LPQ-75 MGT-168-AC3: foreign-line evidence identity and removed line stay refused", async () => {
  const { f, s, a } = await detachedHandoverFixture();
  const other = await gw("b011_edit_draft", [randomUUID(), lease, f.id, f.rev, "save_line", null, "cleaning", "100", "", null, null]);
  assert.equal(other.status, "saved"); f.rev = Number(other.revision);
  const before = await evidenceWriteCounts();
  // Existing attach refuses reuse of another line's evidence primary key.
  await assert.rejects(gw("b011_attach_evidence", reattachArgs({ ...f, line: other.lineId as string }, s, a.evidenceId as string)),
    (e: unknown) => (e as { code?: string }).code === "23505");
  assert.equal((await changeLink({ ...f, line: other.lineId as string }, a.evidenceId, "restore_evidence")).status, "invalid");
  assert.deepEqual(await evidenceWriteCounts(), before);
  assert.ok((await db.query("SELECT detached_at FROM app.deposit_settlement_evidence WHERE id=$1", [a.evidenceId])).rows[0].detached_at);
  const removed = await gw("b011_edit_draft", [randomUUID(), lease, f.id, f.rev, "remove_line", f.line, null, null, null, null, null]);
  assert.equal(removed.status, "saved"); f.rev = Number(removed.revision);
  const after = await evidenceWriteCounts();
  assert.equal((await gw("b011_attach_evidence", reattachArgs(f, s))).status, "state");
  assert.equal(await gw("b011_handover_evidence_picker", [lease, f.id, f.line]), null);
  assert.deepEqual(await evidenceWriteCounts(), after);
});
test("LPQ-75 MGT-168-AC3: re-attach authority, OFF and scope-before-flag make no writes", async () => {
  const { f, s } = await detachedHandoverFixture(), args = reattachArgs(f, s);
  const settlementAudit = async () => Number((await db.query("SELECT count(*) n FROM public.audit_log WHERE event_type LIKE 'deposit_settlement%'")).rows[0].n);
  const before = await evidenceWriteCounts(), auditBefore = await settlementAudit();
  await assert.rejects(gw("b011_attach_evidence", args, "accountant"), denied);
  await flags(false);
  assert.equal((await gw("b011_attach_evidence", args)).status, "disabled");
  assert.equal(await gw("b011_handover_evidence_picker", [lease, f.id, f.line]), null);
  for (const enabled of [false, true]) {
    await flags(enabled);
    await assert.rejects(gw("b011_attach_evidence", args, "admin", undefined, ORG_ID, { pin: ORG2_ID }), denied);
    await assert.rejects(gw("b011_handover_evidence_picker", [lease, f.id, f.line], "admin", undefined, ORG_ID, { pin: ORG2_ID }), denied);
  }
  // flags() itself writes organization/platform-setting audit rows; the refusals must write no settlement row or audit.
  assert.deepEqual({ ...(await evidenceWriteCounts()), audit: before.audit }, before);
  assert.equal(await settlementAudit(), auditBefore);
});
test("LPQ-75 MGT-168-AC3: failed restore audit rolls back detached metadata, revision and request", async () => {
  const { f, s, a } = await detachedHandoverFixture(), before = await evidenceWriteCounts();
  const linkBefore = (await db.query("SELECT * FROM app.deposit_settlement_evidence WHERE id=$1", [a.evidenceId])).rows[0];
  await db.query("CREATE FUNCTION public.lpq75_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='deposit_settlement_evidence_restored' THEN RAISE EXCEPTION 'lpq75 injected'; END IF; RETURN NEW; END $$");
  await db.query("CREATE TRIGGER lpq75_fail_audit BEFORE INSERT ON public.audit_log FOR EACH ROW EXECUTE FUNCTION public.lpq75_fail_audit()");
  try { await assert.rejects(gw("b011_attach_evidence", reattachArgs(f, s)), /lpq75 injected/); }
  finally { await db.query("DROP TRIGGER lpq75_fail_audit ON public.audit_log"); await db.query("DROP FUNCTION public.lpq75_fail_audit()"); }
  assert.deepEqual(await evidenceWriteCounts(), before);
  assert.deepEqual((await db.query("SELECT * FROM app.deposit_settlement_evidence WHERE id=$1", [a.evidenceId])).rows[0], linkBefore);
  assert.equal(Number((await db.query("SELECT document_revision FROM app.deposit_settlement_records WHERE id=$1", [f.id])).rows[0].document_revision), f.rev);
});
test('MGT-168-AC3 detach/restore retains link and asset; audit, replay, conflict and stale',async()=>{
 const {f,a}=await attachedFixture(),request=randomUUID(),before={...f};
 const d=await changeLink(f,a.evidenceId,'detach_evidence','admin',request);assert.equal(d.status,'saved');
 const replay=await changeLink(before,a.evidenceId,'detach_evidence','admin',request);assert.equal(replay.replayed,true);assert.equal(replay.revision,d.revision);
 assert.equal((await changeLink(before,randomUUID(),'detach_evidence','admin',request)).status,'conflict');
 assert.equal((await changeLink(before,a.evidenceId,'restore_evidence')).status,'stale');
 assert.equal((await db.query('SELECT detached_at IS NOT NULL detached,asset_id FROM app.deposit_settlement_evidence WHERE id=$1',[a.evidenceId])).rows[0].detached,true);
 assert.equal((await db.query('SELECT count(*)::int n FROM app.b011_evidence_assets WHERE id=$1',[a.assetId])).rows[0].n,1);
 assert.equal(await gw('b011_evidence_read',['staff',lease,f.id,1,f.line,a.evidenceId]),null);
 f.rev=Number(d.revision);const restoreRequest=randomUUID();const restoreBefore={...f};const r=await changeLink(f,a.evidenceId,'restore_evidence','admin',restoreRequest);assert.equal(r.status,'saved');
 const restoredReplay=await changeLink(restoreBefore,a.evidenceId,'restore_evidence','admin',restoreRequest);assert.equal(restoredReplay.replayed,true);assert.equal(restoredReplay.revision,r.revision);assert.equal(r.assetId,a.assetId);assert.equal(r.evidenceId,a.evidenceId);
 assert.ok(await gw('b011_evidence_read',['staff',lease,f.id,1,f.line,a.evidenceId]));
 assert.equal((await db.query("SELECT count(*)::int n FROM public.audit_log WHERE row_id=$1 AND event_type IN ('deposit_settlement_evidence_detached','deposit_settlement_evidence_restored')",[a.evidenceId])).rows[0].n,2);
 f.rev=Number(r.revision);const noop=await changeLink(f,a.evidenceId,'restore_evidence');assert.equal(noop.revision,r.revision);
});
test('MGT-168-AC3 restore refuses removed line and a full eight-file line',async()=>{
 const {f,a}=await attachedFixture();const d=await changeLink(f,a.evidenceId);f.rev=Number(d.revision);
 for(let n=0;n<8;n++){const i=await prepare(f);await verify(f,i);const attached=await attach(f,i);assert.equal(attached.status,'saved');f.rev=Number(attached.revision);}
 assert.equal((await changeLink(f,a.evidenceId,'restore_evidence')).status,'limit');
 const removed=await gw('b011_edit_draft',[randomUUID(),lease,f.id,f.rev,'remove_line',f.line,null,null,null,null,null]);assert.equal(removed.status,'saved');f.rev=Number(removed.revision);
 assert.equal((await changeLink(f,a.evidenceId,'restore_evidence')).status,'state');
});
test('MGT-168-AC3 sent version and sent link never change; correction detaches only its own link',async()=>{
 const {f,a}=await attachedFixture();const sent=await send(f);assert.equal(sent.status,'saved');f.rev=Number(sent.revision);
 const snapshot=(await db.query('SELECT lines FROM app.deposit_settlement_versions WHERE settlement_id=$1',[f.id])).rows;
 assert.equal((await changeLink(f,a.evidenceId)).status,'state');
 const corrected=await gw('b011_edit_draft',[randomUUID(),lease,f.id,f.rev,'begin_correction',null,null,null,null,null,null]);assert.equal(corrected.status,'saved');
 const copy=(await db.query('SELECT line_id,id FROM app.deposit_settlement_evidence WHERE copied_from_evidence_id=$1',[a.evidenceId])).rows[0];
 const draft={...f,line:copy.line_id,rev:Number(corrected.revision)};assert.equal((await changeLink(draft,copy.id)).status,'saved');
 assert.deepEqual((await db.query('SELECT lines FROM app.deposit_settlement_versions WHERE settlement_id=$1',[f.id])).rows,snapshot);
 assert.equal((await db.query('SELECT detached_at FROM app.deposit_settlement_evidence WHERE id=$1',[a.evidenceId])).rows[0].detached_at,null);
});
test('MGT-168-AC3 role matrix, handover authority, cross-scope and OFF',async()=>{
 const {f,a}=await attachedFixture();
 for(const who of ['maintenance','tenant','owner'] as const)await assert.rejects(changeLink(f,a.evidenceId,'detach_evidence',who),denied);
 // Spec-Change: 1124b #320 「Split by duty」: admin and manager detach/restore; the accountant is refused both.
 for(const op of ['detach_evidence','restore_evidence'])await assert.rejects(changeLink(f,a.evidenceId,op,'accountant'),denied);
 for(const who of ['admin','manager'] as const){for(const op of ['detach_evidence','restore_evidence']){const r=await changeLink(f,a.evidenceId,op,who);assert.equal(r.status,'saved');f.rev=Number(r.revision);}}
 const bound=await handover(f,await source());assert.equal(bound.status,'saved');f.rev=Number(bound.revision);
 await assert.rejects(changeLink(f,bound.evidenceId,'detach_evidence','accountant'),denied);
 const d=await changeLink(f,bound.evidenceId,'detach_evidence','manager');assert.equal(d.status,'saved');f.rev=Number(d.revision);
 await assert.rejects(changeLink(f,bound.evidenceId,'restore_evidence','accountant'),denied);
 await flags(false);
 assert.equal((await changeLink(f,a.evidenceId)).status,'disabled');
 await assert.rejects(gw('b011_change_evidence',[randomUUID(),lease,f.id,f.rev,f.line,a.evidenceId,'detach_evidence'],'admin',undefined,ORG_ID,{pin:ORG2_ID}),denied);
});

test('MGT-168-AC3 restoring excludes stale drafts and respects pending upload reservations',async()=>{
 const {f,a}=await attachedFixture();const d=await changeLink(f,a.evidenceId);f.rev=Number(d.revision);
 for(let n=0;n<8;n++)await prepare(f);
 assert.equal((await changeLink(f,a.evidenceId,'restore_evidence')).status,'limit');
 const sent=await send(f);assert.equal(sent.status,'saved');f.rev=Number(sent.revision);
 assert.equal((await changeLink(f,a.evidenceId,'restore_evidence')).status,'state');
 const correction=await gw('b011_edit_draft',[randomUUID(),lease,f.id,f.rev,'begin_correction',null,null,null,null,null,null]);assert.equal(correction.status,'saved');f.rev=Number(correction.revision);
 assert.equal((await changeLink(f,a.evidenceId,'restore_evidence')).status,'state');
 assert.equal((await db.query('SELECT count(*)::int n FROM app.deposit_settlement_evidence WHERE copied_from_evidence_id=$1',[a.evidenceId])).rows[0].n,0);
});

// Spec-Change: 1124b #320 「Split by duty」 (Ron 2026-12-02): evidence prepare/attach/detach/restore are settlement-terms edits and need leases.edit
// at the gateways too, not only in TS. Readers, the picker and refund proofs are unchanged; the byte-upload verifier (b011_evidence_bytes) also needs leases.edit (review r2) and is bound to the preparing actor and session.
test("1124b #320: an accountant calling app.b011_prepare_evidence_upload, b011_attach_evidence and b011_change_evidence directly is refused (42501) and writes nothing", async () => {
  const authority = (e: unknown) => (e as { code?: string }).code === "42501" && /B017 native authority denied/.test(String((e as Error).message));
  const f = await fixture();
  let before = await evidenceWriteCounts();
  await assert.rejects(gw("b011_prepare_evidence_upload", [randomUUID(), lease, f.id, f.rev, f.line, "proof.pdf", "application/pdf", 9], "accountant"), authority,
    "split by duty: accountant evidence prepare was not refused");
  assert.deepEqual(await evidenceWriteCounts(), before, "a refused prepare writes nothing");
  const i = await prepare(f, "manager"); await verify(f, i, "manager");
  before = await evidenceWriteCounts();
  await assert.rejects(attach(f, i, "accountant"), authority, "split by duty: accountant evidence attach was not refused");
  assert.deepEqual(await evidenceWriteCounts(), before, "a refused attach writes nothing");
  const a = await attach(f, i, "manager");
  assert.equal(a.status, "saved"); f.rev = Number(a.revision);
  before = await evidenceWriteCounts();
  await assert.rejects(changeLink(f, a.evidenceId, "detach_evidence", "accountant"), authority, "split by duty: accountant evidence detach was not refused");
  assert.deepEqual(await evidenceWriteCounts(), before, "a refused detach writes nothing");
  assert.equal((await db.query("SELECT detached_at FROM app.deposit_settlement_evidence WHERE id=$1", [a.evidenceId])).rows[0].detached_at, null);
  const detached = await changeLink(f, a.evidenceId, "detach_evidence", "manager");
  assert.equal(detached.status, "saved"); f.rev = Number(detached.revision);
  before = await evidenceWriteCounts();
  await assert.rejects(changeLink(f, a.evidenceId, "restore_evidence", "accountant"), authority, "split by duty: accountant evidence restore was not refused");
  assert.deepEqual(await evidenceWriteCounts(), before, "a refused restore writes nothing");
  assert.ok((await db.query("SELECT detached_at FROM app.deposit_settlement_evidence WHERE id=$1", [a.evidenceId])).rows[0].detached_at);
  const restored = await changeLink(f, a.evidenceId, "restore_evidence", "manager");
  assert.equal(restored.status, "saved");
  // Reading stays pay.record: the accountant still opens the manager's evidence.
  assert.ok(await gw("b011_evidence_read", ["staff", lease, f.id, 1, f.line, a.evidenceId], "accountant"));
});

// TEN-48 / OWN-22 / TEN-52-AC3: the page's own readers, person by person.
test("the sent settlement: the tenant who signs and the current owner read it, nobody else does", async () => {
  const as = (who: keyof typeof USERS, kind: Session["kind"]): Session => ({ kind, role: null, orgId: ORG_ID, liveOrgId: ORG_ID, userId: USERS[who], sessionId: sid[who],
    name: "Synthetic", email: "", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null });
  const deps = { v3: async () => true };
  const read = (who: keyof typeof USERS, kind: Session["kind"]) => sentSettlement(as(who, kind), lease, deps);
  const listed = async (who: keyof typeof USERS) => (await ownerSentSettlements(as(who, "owner"), deps)).map(row => row.leaseId);
  const f = await fixture(), i = await prepare(f); await verify(f, i); const attached = await attach(f, i); f.rev++;
  const file = (who: keyof typeof USERS, kind: Session["kind"]) => openSettlementEvidence(as(who, kind), { leaseId: lease, settlementId: f.id, lineId: f.line, versionNo: 1, evidenceId: attached.evidenceId as string },
    { read: async () => { throw new Error("storage reached"); } });
  // A draft is nobody's business yet.
  for (const [who, kind] of [["tenant", "tenant"], ["owner", "owner"]] as const) {
    assert.equal((await read(who, kind)).state, "none"); assert.equal(await file(who, kind), null);
  }
  // Nor is it said to a stranger that there is nothing yet.
  for (const [who, kind] of [["tenant2", "tenant"], ["owner2", "owner"]] as const) assert.deepEqual(await read(who, kind), { state: "forbidden" });
  assert.deepEqual(await listed("owner"), []);
  await send(f); f.rev++;
  // A correction in the making stays with the company too.
  assert.equal((await gw("b011_edit_draft", [randomUUID(), lease, f.id, f.rev, "begin_correction", null, null, null, null, null, null])).status, "saved");
  const tenant = await read("tenant", "tenant"), owner = await read("owner", "owner");
  assert.ok(tenant.state === "ready" && owner.state === "ready");
  assert.deepEqual(tenant.view, owner.view, "one version for both, and the same home in the heading");
  // The home is the one of the settlement's own lease, whichever lease the tenant has chosen at the top.
  const home = async (id: string) => (await db.query("SELECT p.name||' '||u.label||coalesce(' '||r.label,'') AS place FROM public.leases l JOIN public.properties p ON p.id=l.property_id JOIN public.units u ON u.id=l.unit_id LEFT JOIN public.rooms r ON r.id=l.target_room_id WHERE l.id=$1", [id])).rows[0].place as string;
  const other = (await db.query("SELECT l.id::text AS id FROM public.leases l WHERE l.org_id=$1 AND l.unit_id<>(SELECT x.unit_id FROM public.leases x WHERE x.id=$2) ORDER BY l.id LIMIT 1", [ORG_ID, lease])).rows[0].id as string;
  assert.notEqual(await home(other), await home(lease));
  const chosenOther = await sentSettlement({ ...as("tenant", "tenant"), leaseId: other }, lease, deps);
  assert.ok(chosenOther.state === "ready"); assert.equal(chosenOther.view.place, await home(lease)); assert.ok(owner.view.firm);
  assert.deepEqual(tenant.view.versions.map(v => [v.versionNo, v.depositMinor, v.totalMinor, v.lines.map(l => [l.category, l.amountMinor, l.files])]),
    [[1, "1000", "100", [["cleaning", "100", [attached.evidenceId]]]]]);
  for (const id of [USERS.admin, USERS.manager, "createdBy", "sourceLeaseCharge", "draft", "custod", "storage"]) assert.equal(JSON.stringify(owner.view).includes(id), false, id);
  await assert.rejects(file("tenant", "tenant"), /storage reached/); await assert.rejects(file("owner", "owner"), /storage reached/);
  assert.deepEqual(await listed("owner"), [lease]);
  // The day the tenant leaves is the day in the notice, not the last day of the lease; a notice taken back doesn't count.
  const left = async () => (await ownerSentSettlements(as("owner", "owner"), deps))[0].leftOn, last = (await db.query("SELECT end_date::text AS d FROM public.leases WHERE id=$1", [lease])).rows[0].d;
  assert.equal(await left(), last);
  await db.query("BEGIN");
  await db.query("INSERT INTO app.lease_move_out_notices(org_id,lease_id,current_revision) VALUES($1,$2,1)", [ORG_ID, lease]);
  await db.query("INSERT INTO app.lease_move_out_notice_versions(org_id,lease_id,revision,status,planned_move_out_on,source,notice_on,recorder_user_id) VALUES($1,$2,1,'active',$3::date-20,'staff','2026-11-20',$4)", [ORG_ID, lease, last, USERS.admin]);
  await db.query("COMMIT");
  assert.equal(await left(), new Date(Date.parse(last) - 20 * 86400000).toISOString().slice(0, 10));
  await db.query("BEGIN");
  await db.query("INSERT INTO app.lease_move_out_notice_versions(org_id,lease_id,revision,status,planned_move_out_on,source,notice_on,recorder_user_id,predecessor) SELECT org_id,lease_id,2,'withdrawn',planned_move_out_on,source,notice_on,recorder_user_id,1 FROM app.lease_move_out_notice_versions WHERE org_id=$1 AND lease_id=$2", [ORG_ID, lease]);
  await db.query("UPDATE app.lease_move_out_notices SET current_revision=2 WHERE org_id=$1 AND lease_id=$2", [ORG_ID, lease]);
  await db.query("COMMIT");
  assert.equal(await left(), last);
  const refused = async (label: string, who: keyof typeof USERS, kind: Session["kind"]) => {
    assert.deepEqual(await read(who, kind), { state: "forbidden" }, label);
    await assert.rejects(file(who, kind), (e: unknown) => denied(e) || denied((e as { cause?: unknown }).cause ?? {}) || (e as { key?: string }).key === "errors.forbidden", label);
    if (kind === "owner") assert.deepEqual(await listed(who), [], label);
  };
  await refused("the tenant of another lease", "tenant2", "tenant");
  await refused("the owner of another property", "owner2", "owner");
  await refused("the tenant asking as an owner", "tenant", "owner");
  await refused("the owner asking as a tenant", "owner", "tenant");
  await refused("somebody of another company", "coastAdmin", "tenant");
  assert.deepEqual(await sentSettlement(as("maintenance", "vendor" as Session["kind"]), lease, deps), { state: "forbidden" });
  const party = (await db.query("SELECT lp.contact_id,lp.role FROM public.lease_parties lp JOIN public.contacts c ON c.id=lp.contact_id WHERE lp.lease_id=$1 AND c.user_id=$2", [lease, USERS.tenant])).rows[0];
  // "role" is the person's part in the lease, a column; quoted, so that it can't be read as a switch of the database role.
  const role = (value: string) => db.query(`UPDATE public.lease_parties SET "role"=$1 WHERE lease_id=$2 AND contact_id=$3`, [value, lease, party.contact_id]);
  try {
    for (const value of ["occupant", "guarantor"]) { await role(value); await refused(value, "tenant", "tenant"); }
    await role("co_tenant"); assert.equal((await read("tenant", "tenant")).state, "ready", "a co-tenant signs too");
  } finally { await role(party.role); }
  const held = (await db.query(`SELECT po.id,po.effective_from::text AS since FROM public.property_owners po JOIN public.leases l ON l.org_id=po.org_id AND l.property_id=po.property_id
    JOIN public.contacts c ON c.id=po.owner_contact_id WHERE l.id=$1 AND c.user_id=$2`, [lease, USERS.owner])).rows;
  try {
    await db.query("UPDATE public.property_owners SET effective_from=current_date-400,effective_to=current_date-30 WHERE id=ANY($1::uuid[])", [held.map(h => h.id)]);
    await refused("a former owner", "owner", "owner");
  } finally { for (const h of held) await db.query("UPDATE public.property_owners SET effective_from=$2::date,effective_to=NULL WHERE id=$1", [h.id, h.since]); }
  // The tenancy is over: both still read it.
  const was = (await db.query("SELECT status::text FROM public.leases WHERE id=$1", [lease])).rows[0].status;
  const status = async (value: string) => {
    await db.query("BEGIN"); await db.query("ALTER TABLE public.leases DISABLE TRIGGER USER");
    await db.query("UPDATE public.leases SET status=$2 WHERE id=$1", [lease, value]);
    await db.query("ALTER TABLE public.leases ENABLE TRIGGER USER"); await db.query("COMMIT");
  };
  try {
    await status("ended");
    assert.equal((await read("tenant", "tenant")).state, "ready"); assert.equal((await read("owner", "owner")).state, "ready"); assert.deepEqual(await listed("owner"), [lease]);
  } finally { await status(was); }
  await flags(false);
  assert.deepEqual(await read("tenant", "tenant"), { state: "off" }); assert.deepEqual(await listed("owner"), []);
});
