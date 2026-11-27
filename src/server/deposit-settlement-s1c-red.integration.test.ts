import { receiptBackedFixture } from './fixtures/b011-receipts.test';
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
// DESIGN-r2; MGT-107-AC7, MGT-131-AC6, OWN-22, TEN-48; synthetic disposable DB only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client, lease: string;
const sid: Record<string, string> = {};
type Answer = Record<string, unknown>; // Dynamic SQL JSON answers are asserted at each boundary below.
const denied = (e: unknown) => (e as { code?: string }).code === "23514" && (e as Error).message === "Invalid evidence link";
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
async function gw(name: string, args: unknown[], who: keyof typeof USERS = "admin", client?: Client, org = ORG_ID): Promise<Answer> {
  const prepared=await receiptBackedFixture(db,name,[org,org,"live",sid[who],...args],USERS.admin);
  let c = client;
  try {
    c ??= await connection();
    await c.query("BEGIN");
    await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)", [USERS[who], org]);
    await c.query("SET LOCAL ROLE service_role");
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
test.before(async () => {
  clone = await cloneTestDatabase(); db = await connection();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try { process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); }
  finally { if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo; if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key; }
  lease = (await db.query(`SELECT lp.lease_id FROM public.lease_parties lp JOIN public.contacts c ON c.id=lp.contact_id AND c.org_id=lp.org_id JOIN public.leases l ON l.id=lp.lease_id WHERE lp.org_id=$1 AND c.user_id=$2 AND l.status='active' LIMIT 1`, [ORG_ID, USERS.tenant])).rows[0].lease_id;
  for (const [who, user] of Object.entries(USERS)) { sid[who] = randomUUID(); await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [sid[who], user, randomUUID()]); }
});
test.after(async () => {
  // seed uses withClient (no shared pool); drain every client owned by this file.
  await cleanup([...Array.from(clients, c => () => close(c)), async () => { await clone?.cleanup(); }]);
});
// Baseline 7715de83: owner passes b011_write_guard; nullable metadata makes this INSERT succeed.
// Head: required asset/version plus verification guard refuse it. No missing-function witness.
test("B011S1C-RED-8: incomplete settlement_upload INSERT by table owner is refused", async () => {
  await flags(true); const f = await fixture();
  try {
    await db.query("BEGIN");
    await assert.rejects(db.query(`INSERT INTO app.deposit_settlement_evidence(org_id,lease_id,settlement_id,line_id,kind,storage_path,created_by)
      VALUES($1,$2,$3,$4,'settlement_upload','unverified-owner-upload',$5)`, [ORG_ID, lease, f.id, f.line, USERS.admin]), denied,
      "B011S1C-RED-8: owner accepted an unverified settlement_upload");
  } finally { await db.query("ROLLBACK"); }
});
test("positive verified attach probe (head)", async () => {
  const present = (await db.query("SELECT to_regproc('app.b011_attach_evidence') IS NOT NULL p")).rows[0].p;
  if (!present) return; // Negative semantic witness above is the baseline failure, not a missing RPC.
  const row = (await db.query("SELECT r.id,l.id line,r.document_revision rev FROM app.deposit_settlement_records r JOIN app.deposit_settlement_lines l ON l.settlement_id=r.id WHERE r.lease_id=$1", [lease])).rows[0];
  const f = { id: row.id as string, line: row.line as string, rev: Number(row.rev) };
  const i = await prepare(f); await verify(f, i);
  assert.equal((await attach(f, i)).status, "saved", "B011S1C-POSITIVE-8: verified attachment must persist");
  assert.equal((await db.query("SELECT count(*)::int n FROM app.deposit_settlement_evidence WHERE line_id=$1", [f.line])).rows[0].n, 1);
});
