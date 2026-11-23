import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { Client } from "pg";
import { disposableDbUrl, withDatabase } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { ORG2_ID, ORG_ID, USERS } from "./ids";
import {
  assertTenantHandoverAdmitted, discardHandoverUpload, discardTenantHandoverUpload, finalizeHandoverUpload, prepareHandoverUpload, prepareTenantHandoverUpload, publishHandover,
  readHandover, readTenantHandover, readTenantHandoverIntent, replyHandover, replyTenantHandover, tenantHandoverCards, uploadHandoverBytes,
} from "./handover";
import { recoverUpload, sendHandoverFile, type UploadItem, type UploadTransport } from "../components/v3/tenant/handover-upload";
import { tenantHandoverScreen } from "../components/v3/tenant/handover-screen";
import type { Session } from "./types";

// B-114 (TEN-58 tenant handover: RT-HO-CARD, RT-HO, RT-HO-DIS, R10-HO-PHASES, R10-HO-CAP). Stories: hub
// 07-brand/brand-3.0-1113/stories.md TEN-58-AC1…AC10 (AC3 ≤ 2000 Q10; AC7 404 and AC9 Round 10 batch; AC10 Q29).
// Design note r4 (Codex r3 PASS): provenance by the publish audit row, per-viewer tenant replies, the reply / prepare
// idempotency and the upload recovery ladder. A disposable database copied from DATABASE_URL; storage is a local stub.

const source = disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let admin: Client, db: Client, name: string, owned = false, previous: string | undefined;
let server: Server; const objects = new Map<string, Buffer>(); const deletes: string[] = []; let failPost = false;
let previousUrl: string | undefined, previousKey: string | undefined;
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 1, 2, 3]);

test.before(async () => {
  const template = decodeURIComponent(source.pathname.slice(1));
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(template)) throw new Error("Invalid template");
  name = `condola_b114_${randomUUID().replaceAll("-", "")}`;
  admin = new Client({ connectionString: withDatabase(source, "postgres") }); await admin.connect();
  await admin.query(`CREATE DATABASE "${name}" TEMPLATE "${template}"`); owned = true;
  db = new Client({ connectionString: withDatabase(source, name) }); await db.connect();
  previous = process.env.DATABASE_URL; process.env.DATABASE_URL = withDatabase(source, name);
  await resetAndSeed();
  await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"handover_records":true}'::jsonb WHERE id IN ($1,$2)`, [ORG_ID, ORG2_ID]);
  await db.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text,$2::text)) WHERE key='handover_records'`, [ORG_ID, ORG2_ID]);
  server = createServer(async (req, res) => {
    const key = req.url ?? "";
    if (req.method === "POST") {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      if (objects.has(key)) { res.writeHead(409).end(); return; }
      if (failPost) { failPost = false; res.destroy(); return; }
      objects.set(key, Buffer.concat(chunks)); res.writeHead(200).end(); return;
    }
    if (req.method === "GET") { const bytes = objects.get(key); if (!bytes) { res.writeHead(404).end(); return; } res.writeHead(200).end(bytes); return; }
    if (req.method === "DELETE") { deletes.push(key); objects.delete(key); res.writeHead(200).end(); return; }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  previousUrl = process.env.SUPABASE_URL; previousKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_URL = `http://127.0.0.1:${address.port}`; process.env.SUPABASE_SERVICE_ROLE_KEY = "synthetic-only";
});
test.after(async () => {
  server?.close();
  if (previousUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = previousUrl;
  if (previousKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = previousKey;
  if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
  await db?.end(); if (owned) await admin.query(`DROP DATABASE "${name}"`); await admin?.end();
});

// ---------- fixtures ----------
const base = { email: "", name: "Synthetic", locale: "zh-TW", calendar: "gregorian", environment: "live" } as const;
async function sessionFor(userId: string) {
  const id = randomUUID();
  await db.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')`, [id, userId, randomUUID()]);
  return id;
}
async function contactOf(org: string, userId: string) {
  const found = (await db.query<{ id: string }>(`SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant AND archived_at IS NULL LIMIT 1`, [org, userId])).rows[0]?.id;
  return found ?? (await db.query<{ id: string }>(`INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,'Synthetic tenant') RETURNING id`, [org, userId])).rows[0].id;
}
type World = { lease: string; staff: Session; tenant: Session; co: Session; mixedStaff: Session; mixedTenant: Session };
/** A fresh lease (Asia/Taipei) with the seeded tenant as primary, tenant2 as co-tenant and the admin also as a co-tenant. */
async function world(org = ORG_ID, adminUser: string = USERS.admin): Promise<World> {
  const property = (await db.query<{ id: string }>(`INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic B-114','TW','TWD','Asia/Taipei') RETURNING id`, [org])).rows[0].id;
  const unit = (await db.query<{ id: string }>(`INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'2F') RETURNING id`, [org, property])).rows[0].id;
  const lease = (await db.query<{ id: string }>(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','2026-01-01','TWD',0) RETURNING id`, [org, property, unit])).rows[0].id;
  await db.query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary'),($1,$2,$4,'co_tenant'),($1,$2,$5,'co_tenant')`,
    [org, lease, await contactOf(org, USERS.tenant), await contactOf(org, USERS.tenant2), await contactOf(org, adminUser)]);
  const staff = { ...base, userId: adminUser, sessionId: await sessionFor(adminUser), orgId: org, liveOrgId: org, kind: "staff", role: "admin", leaseId: null } as Session;
  const tenant = { ...base, userId: USERS.tenant, sessionId: await sessionFor(USERS.tenant), orgId: org, liveOrgId: org, kind: "tenant", role: null, leaseId: lease } as Session;
  const co = { ...tenant, userId: USERS.tenant2, sessionId: await sessionFor(USERS.tenant2) } as Session;
  const mixedTenant = { ...tenant, userId: adminUser, sessionId: await sessionFor(adminUser) } as Session;
  return { lease, staff, tenant, co, mixedStaff: staff, mixedTenant };
}
async function latestId(lease: string, phase: string) {
  return (await db.query<{ id: string }>(`SELECT v.id FROM app.handover_versions v JOIN app.handover_records r ON r.id=v.record_id WHERE v.lease_id=$1 AND r.phase=$2 ORDER BY v.revision DESC LIMIT 1`, [lease, phase])).rows[0]?.id ?? null;
}
async function publish(staff: Session, lease: string, phase: "move_in" | "move_out", note: string) {
  return (await publishHandover(staff, lease, phase, note, await latestId(lease, phase))).id;
}
/** Today's legacy upload path (staff or tenant): prepare on the latest version, PUT, finalize. */
async function legacyUpload(s: Session, lease: string, phase: string, fileName = "photo.jpg") {
  const intent = await prepareHandoverUpload(s, lease, (await latestId(lease, phase))!, { fileName, mime: "image/jpeg", size: JPEG.length });
  await uploadHandoverBytes(s, lease, intent.intentId, JPEG);
  return finalizeHandoverUpload(s, lease, intent.intentId);
}
/** The in-process transport: the same gateways the v3 actions and the /api/handover route call. */
function transport(s: Session, lease: string, phase: string, shown: () => string, hooks: { prepare?: (id: string) => Promise<void>; finalizeLost?: () => boolean; putFail?: () => boolean } = {}): UploadTransport & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    prepare: async (id, meta) => {
      calls.push("prepare");
      try { await hooks.prepare?.(id); await prepareTenantHandoverUpload(s, lease, phase, shown(), id, meta); return { ok: true }; }
      catch (error) { return { ok: false, reason: (error as { key?: string }).key === "errors.photoLimit" ? "photoLimit" : undefined }; }
    },
    status: async id => { calls.push("status"); return readTenantHandoverIntent(s, lease, id); },
    put: async (id, file) => { calls.push("put"); if (hooks.putFail?.()) return false; try { await uploadHandoverBytes(s, lease, id, new Uint8Array(await file.arrayBuffer())); return true; } catch { return false; } },
    finalize: async id => { calls.push("finalize"); try { await finalizeHandoverUpload(s, lease, id); return !hooks.finalizeLost?.(); } catch { return false; } },
    // The v3 client's discard route calls the session-bound tenant gateway (code r2 BLOCKING 2).
    discard: async id => { calls.push("discard"); try { await discardTenantHandoverUpload(s, lease, id); return true; } catch { return false; } },
    newId: () => randomUUID(),
  };
}
const file = (n = "condition.jpg") => new File([JPEG], n, { type: "image/jpeg" });
const count = async (sql: string, args: unknown[]) => (await db.query<{ n: number }>(sql, args)).rows[0].n;
const audits = (lease: string) => count(`SELECT count(*)::int AS n FROM audit_log WHERE new_row->>'lease_id'=$1`, [lease]);
const rowsFor = async (lease: string) => ({
  versions: await count(`SELECT count(*)::int AS n FROM app.handover_versions WHERE lease_id=$1`, [lease]),
  replies: await count(`SELECT count(*)::int AS n FROM app.handover_replies WHERE lease_id=$1`, [lease]),
  intents: await count(`SELECT count(*)::int AS n FROM app.handover_upload_intents WHERE lease_id=$1`, [lease]),
  attachments: await count(`SELECT count(*)::int AS n FROM app.handover_attachments WHERE lease_id=$1`, [lease]),
  audits: await audits(lease),
});

// ---------- provenance, card and buttons (TEN-58-AC1, AC2, AC4; design note "Which versions count") ----------
test("TEN-58-AC1/AC4 provenance: only a publish brings the card and buttons back; uploads, staff and co-tenant replies do not count; mixed role by session", async () => {
  const w = await world();
  const v1 = await publish(w.staff, w.lease, "move_in", "Synthetic move-in");
  // The publish audit row keeps the version id raw (the provenance rule reads it).
  assert.equal(await count(`SELECT count(*)::int AS n FROM audit_log WHERE org_id=$1 AND table_name='auth_events' AND row_id='handover_version_published' AND new_row->>'version_id'=$2 AND actor_user_id=$3`, [ORG_ID, v1, USERS.admin]), 1);
  let read = await readTenantHandover(w.tenant, w.lease, null);
  assert.deepEqual(read.phases.map(p => [p.phase, p.replied]), [["move_in", false]]);
  assert.equal(read.detail?.shownVersionId, v1); assert.equal(read.detail?.ordinal, 1); assert.equal(read.detail?.reply, null);
  assert.deepEqual(await tenantHandoverCards(w.tenant, w.lease), ["move_in"]);
  // A tenant 補照片 creates an upload version: not a publish; the photo shows on the record.
  await legacyUpload(w.tenant, w.lease, "move_in", "tenant.jpg");
  read = await readTenantHandover(w.tenant, w.lease, "move_in");
  assert.equal(read.detail?.shownVersionId, v1); assert.equal(read.detail?.ordinal, 1);
  assert.deepEqual(read.detail?.files.map(f => f.name), ["tenant.jpg"]);
  assert.deepEqual(await tenantHandoverCards(w.tenant, w.lease), ["move_in"]);
  // The tenant replies against what they saw (v1); the reply lands on the latest version (the upload version).
  await replyTenantHandover(w.tenant, w.lease, "move_in", v1, "confirm", "", randomUUID());
  const landed = (await db.query<{ version_id: string; actor_kind: string }>(`SELECT version_id,actor_kind FROM app.handover_replies WHERE lease_id=$1 AND actor_id=$2`, [w.lease, USERS.tenant])).rows;
  assert.deepEqual(landed, [{ version_id: await latestId(w.lease, "move_in"), actor_kind: "tenant" }]);
  assert.deepEqual(await tenantHandoverCards(w.tenant, w.lease), []);
  // A later upload by staff (legacy page) or by the tenant does not bring the buttons back.
  await legacyUpload(w.staff, w.lease, "move_in", "staff.jpg");
  await legacyUpload(w.tenant, w.lease, "move_in", "tenant2.jpg");
  read = await readTenantHandover(w.tenant, w.lease, "move_in");
  assert.equal(read.detail?.reply?.response, "confirm"); assert.deepEqual(await tenantHandoverCards(w.tenant, w.lease), []);
  assert.deepEqual(read.detail?.files.map(f => f.name), ["tenant.jpg", "staff.jpg", "tenant2.jpg"]);
  // A new publish: card and buttons return; the old reply stays on its version.
  const v2 = await publish(w.staff, w.lease, "move_in", "Synthetic move-in, revised");
  read = await readTenantHandover(w.tenant, w.lease, "move_in");
  assert.equal(read.detail?.shownVersionId, v2); assert.equal(read.detail?.ordinal, 2); assert.equal(read.detail?.reply, null);
  assert.deepEqual(await tenantHandoverCards(w.tenant, w.lease), ["move_in"]);
  assert.equal(await count(`SELECT count(*)::int AS n FROM app.handover_replies WHERE lease_id=$1 AND actor_id=$2`, [w.lease, USERS.tenant]), 1);
  // A staff reply and a co-tenant's reply do not hide this tenant's card.
  await replyHandover(w.staff, w.lease, v2, "confirm", "", randomUUID());
  await replyTenantHandover(w.co, w.lease, "move_in", v2, "disagree", "Synthetic co-tenant view", randomUUID());
  assert.deepEqual(await tenantHandoverCards(w.tenant, w.lease), ["move_in"]);
  assert.deepEqual(await tenantHandoverCards(w.co, w.lease), []);
  // Mixed role: the admin is also a co-tenant. Their staff-session reply does not count as their tenant reply…
  assert.deepEqual(await tenantHandoverCards(w.mixedTenant, w.lease), ["move_in"], "the staff-session reply above does not count");
  // …their tenant-session upload is not a publish…
  await legacyUpload(w.mixedTenant, w.lease, "move_in", "mixed.jpg");
  assert.equal((await readTenantHandover(w.tenant, w.lease, "move_in")).detail?.ordinal, 2);
  // …their tenant-session reply hides their own card only…
  await replyTenantHandover(w.mixedTenant, w.lease, "move_in", v2, "confirm", "", randomUUID());
  assert.deepEqual(await tenantHandoverCards(w.mixedTenant, w.lease), []);
  assert.deepEqual(await tenantHandoverCards(w.tenant, w.lease), ["move_in"]);
  // …and their staff-session publish is a publish.
  await publish(w.mixedStaff, w.lease, "move_in", "Synthetic third save");
  assert.equal((await readTenantHandover(w.tenant, w.lease, "move_in")).detail?.ordinal, 3);
  assert.deepEqual(await tenantHandoverCards(w.mixedTenant, w.lease), ["move_in"]);
});

// ---------- the reply (TEN-58-AC3/AC4; ≤ 2000; S1 idempotency) ----------
test("TEN-58-AC3 reply: ≤ 2000, 說明 required for 有不同意見, tenant only, refused after a newer publish; a lost response is retried safely across an upload", async () => {
  const w = await world();
  const v1 = await publish(w.staff, w.lease, "move_out", "Synthetic move-out");
  const before = await rowsFor(w.lease);
  for (const note of ["", "   ", "\n\t"]) await assert.rejects(replyTenantHandover(w.tenant, w.lease, "move_out", v1, "disagree", note, randomUUID()), { key: "errors.required" });
  await assert.rejects(replyTenantHandover(w.tenant, w.lease, "move_out", v1, "disagree", "x".repeat(2001), randomUUID()));
  await assert.rejects(replyTenantHandover(w.staff, w.lease, "move_out", v1, "confirm", "", randomUUID()), { key: "errors.forbidden" });
  await assert.rejects(replyTenantHandover(w.tenant, w.lease, "move_out", v1, "maybe", "", randomUUID()));
  assert.deepEqual(await rowsFor(w.lease), before, "refusals write nothing and audit nothing");
  // The legacy gateway is unchanged: it still accepts a blank disagree (design note O-8).
  const legacy = await world();
  const lv = await publish(legacy.staff, legacy.lease, "move_in", "Legacy");
  assert.ok(await replyHandover(legacy.tenant, legacy.lease, lv, "disagree", "", randomUUID()));
  // Exactly 2000 characters are accepted (the existing CHECK, TEN-58-AC3 as amended).
  const co = await replyTenantHandover(w.co, w.lease, "move_out", v1, "disagree", "說".repeat(2000), randomUUID());
  assert.equal((await db.query(`SELECT char_length(note) AS n FROM app.handover_replies WHERE id=$1`, [co])).rows[0].n, 2000);
  // S1: the reply commits, the response is lost, an upload advances the version, then the same request is retried.
  const request = randomUUID();
  const first = await replyTenantHandover(w.tenant, w.lease, "move_out", v1, "disagree", "  牆上兩處釘孔入住就有  ", request);
  await legacyUpload(w.tenant, w.lease, "move_out", "after.jpg");
  assert.equal(await replyTenantHandover(w.tenant, w.lease, "move_out", v1, "disagree", "牆上兩處釘孔入住就有", request), first);
  assert.equal(await count(`SELECT count(*)::int AS n FROM app.handover_replies WHERE lease_id=$1 AND actor_id=$2`, [w.lease, USERS.tenant]), 1);
  await assert.rejects(replyTenantHandover(w.tenant, w.lease, "move_out", v1, "disagree", "changed", request), { key: "errors.generic" });
  await assert.rejects(replyTenantHandover(w.tenant, w.lease, "move_out", v1, "confirm", "", request), { key: "errors.generic" });
  // A newer publish than the version the tenant saw: refused (the page reloads to the new version).
  const t2 = await world();
  const s1 = await publish(t2.staff, t2.lease, "move_in", "One");
  await publish(t2.staff, t2.lease, "move_in", "Two");
  await assert.rejects(replyTenantHandover(t2.tenant, t2.lease, "move_in", s1, "confirm", "", randomUUID()), { key: "errors.generic" });
  // A blank confirm is accepted.
  assert.ok(await replyTenantHandover(t2.tenant, t2.lease, "move_in", (await latestId(t2.lease, "move_in"))!, "confirm", "", randomUUID()));
});

// ---------- uploads (TEN-58-AC5/AC9; design note "Upload protocol", r3 step 0) ----------
test("TEN-58-AC5 upload protocol: two files in sequence, a partial failure, a lost finalize response and a stale intent each end with one intent and one attachment per file", async () => {
  const w = await world();
  const v1 = await publish(w.staff, w.lease, "move_in", "Synthetic");
  const t = transport(w.tenant, w.lease, "move_in", () => v1);
  // Two files, one after the other; each binds to the latest version at its turn.
  const a: UploadItem = { intentId: randomUUID(), started: false }, b: UploadItem = { intentId: randomUUID(), started: false };
  assert.equal(await sendHandoverFile(a, file("a.jpg"), t), "done");
  assert.equal(await sendHandoverFile(b, file("b.jpg"), t), "done");
  assert.deepEqual((await readTenantHandover(w.tenant, w.lease, "move_in")).detail?.files.map(f => f.name), ["a.jpg", "b.jpg"]);
  // Partial failure: file c's PUT fails; file a and b stay; the retry attaches c once.
  const c: UploadItem = { intentId: randomUUID(), started: false };
  failPost = true;
  assert.equal(await sendHandoverFile(c, file("c.jpg"), t), "failed");
  assert.deepEqual((await readTenantHandover(w.tenant, w.lease, "move_in")).detail?.files.map(f => f.name), ["a.jpg", "b.jpg"]);
  assert.equal(await sendHandoverFile(c, file("c.jpg"), t), "done");
  assert.equal(await count(`SELECT count(*)::int AS n FROM app.handover_attachments WHERE intent_id=$1`, [c.intentId]), 1);
  // Lost finalize response: finalize commits, the client sees a failure; the ladder reads `attached` (no PUT, no 2nd version).
  let lose = true;
  const lossy = transport(w.tenant, w.lease, "move_in", () => v1, { finalizeLost: () => { const l = lose; lose = false; return l; } });
  const d: UploadItem = { intentId: randomUUID(), started: false };
  assert.equal(await sendHandoverFile(d, file("d.jpg"), lossy), "failed");
  const versions = await count(`SELECT count(*)::int AS n FROM app.handover_versions WHERE lease_id=$1`, [w.lease]);
  lossy.calls.length = 0;
  assert.equal(await sendHandoverFile(d, file("d.jpg"), lossy), "done");
  assert.deepEqual(lossy.calls, ["status"], "attached: no re-PUT, no finalize");
  assert.equal(await count(`SELECT count(*)::int AS n FROM app.handover_versions WHERE lease_id=$1`, [w.lease]), versions);
  assert.equal(await count(`SELECT count(*)::int AS n FROM app.handover_upload_intents WHERE id=$1`, [d.intentId]), 1);
  assert.equal(await count(`SELECT count(*)::int AS n FROM app.handover_attachments WHERE intent_id=$1`, [d.intentId]), 1);
  // Stale intent: prepared, then a co-tenant's upload advances the version; the ladder discards it and a fresh intent succeeds.
  const e: UploadItem = { intentId: randomUUID(), started: true };
  assert.deepEqual(await t.prepare(e.intentId, { fileName: "e.jpg", mime: "image/jpeg", size: JPEG.length }), { ok: true });
  await legacyUpload(w.co, w.lease, "move_in", "co.jpg");
  assert.deepEqual(await readTenantHandoverIntent(w.tenant, w.lease, e.intentId), { status: "pending", current: false });
  const stale = e.intentId;
  assert.equal(await recoverUpload(e, file("e.jpg"), t), "done");
  assert.notEqual(e.intentId, stale);
  assert.equal((await db.query(`SELECT status FROM app.handover_upload_intents WHERE id=$1`, [stale])).rows[0].status, "discarded");
  assert.equal(await count(`SELECT count(*)::int AS n FROM app.handover_attachments a JOIN app.handover_upload_intents i ON i.id=a.intent_id WHERE i.lease_id=$1 AND i.file_name='e.jpg'`, [w.lease]), 1);
});

test("TEN-58-AC5 r3 step 0: a prepare that did not commit, and one that committed but lost its response, each give exactly one intent and one attachment", async () => {
  const w = await world();
  const v1 = await publish(w.staff, w.lease, "move_out", "Synthetic");
  // Did not commit: the first prepare's transaction rolls back (an audit trigger aborts it once).
  await db.query(`CREATE FUNCTION app.test_b114_abort_prepare() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='handover_upload_started' THEN RAISE EXCEPTION 'synthetic abort'; END IF; RETURN NEW; END $$`);
  await db.query(`CREATE TRIGGER test_b114_abort_prepare BEFORE INSERT ON public.audit_log FOR EACH ROW EXECUTE FUNCTION app.test_b114_abort_prepare()`);
  const t = transport(w.tenant, w.lease, "move_out", () => v1);
  const a: UploadItem = { intentId: randomUUID(), started: false };
  try { assert.equal(await sendHandoverFile(a, file("rolled.jpg"), t), "failed"); }
  finally { await db.query(`DROP TRIGGER test_b114_abort_prepare ON public.audit_log`); await db.query(`DROP FUNCTION app.test_b114_abort_prepare()`); }
  assert.deepEqual(await readTenantHandoverIntent(w.tenant, w.lease, a.intentId), { status: "none", current: false });
  const firstId = a.intentId;
  assert.equal(await sendHandoverFile(a, file("rolled.jpg"), t), "done");
  assert.equal(a.intentId, firstId, "replayed with the same intent id");
  assert.equal(await count(`SELECT count(*)::int AS n FROM app.handover_upload_intents WHERE id=$1`, [firstId]), 1);
  assert.equal(await count(`SELECT count(*)::int AS n FROM app.handover_attachments WHERE intent_id=$1`, [firstId]), 1);
  // Committed, response lost: the replay returns the same intent with no second insert or second audit.
  const b: UploadItem = { intentId: randomUUID(), started: true };
  await prepareTenantHandoverUpload(w.tenant, w.lease, "move_out", v1, b.intentId, { fileName: "lost.jpg", mime: "image/jpeg", size: JPEG.length });
  const started = () => count(`SELECT count(*)::int AS n FROM audit_log WHERE event_type='handover_upload_started' AND new_row->>'intent_id'=$1`, [b.intentId]);
  assert.equal(await started(), 1);
  assert.deepEqual(await prepareTenantHandoverUpload(w.tenant, w.lease, "move_out", v1, b.intentId, { fileName: "lost.jpg", mime: "image/jpeg", size: JPEG.length }), { intentId: b.intentId, mime: "image/jpeg" });
  assert.equal(await started(), 1);
  assert.equal(await recoverUpload(b, file("lost.jpg"), t), "done");
  assert.equal(await count(`SELECT count(*)::int AS n FROM app.handover_upload_intents WHERE id=$1`, [b.intentId]), 1);
  assert.equal(await count(`SELECT count(*)::int AS n FROM app.handover_attachments WHERE intent_id=$1`, [b.intentId]), 1);
  // A different binding under the same id is refused.
  await assert.rejects(prepareTenantHandoverUpload(w.tenant, w.lease, "move_out", v1, b.intentId, { fileName: "other.jpg", mime: "image/jpeg", size: JPEG.length }), { key: "errors.generic" });
  await assert.rejects(prepareTenantHandoverUpload(w.co, w.lease, "move_out", v1, b.intentId, { fileName: "lost.jpg", mime: "image/jpeg", size: JPEG.length }), { key: "errors.generic" });
  // `none` for a never-prepared id and for another actor's id (the authorized status lookup writes nothing).
  const quiet = await rowsFor(w.lease);
  assert.deepEqual(await readTenantHandoverIntent(w.tenant, w.lease, randomUUID()), { status: "none", current: false });
  assert.deepEqual(await readTenantHandoverIntent(w.co, w.lease, b.intentId), { status: "none", current: false });
  assert.deepEqual(await readTenantHandoverIntent(w.tenant, w.lease, "not-a-uuid"), { status: "none", current: false });
  assert.deepEqual(await rowsFor(w.lease), quiet);
});

test("TEN-58-AC9 the shared 8-file cap: prepare is refused with errors.photoLimit and nothing is written; a replayed 8th intent is still returned", async () => {
  const w = await world();
  const v1 = await publish(w.staff, w.lease, "move_in", "Synthetic");
  for (let i = 0; i < 6; i++) await legacyUpload(w.staff, w.lease, "move_in", `staff-${i}.jpg`);
  await legacyUpload(w.tenant, w.lease, "move_in", "tenant-7.jpg");
  // The 8th is a pending intent whose response was lost (counts toward the cap until it expires).
  const eighth = randomUUID();
  await prepareTenantHandoverUpload(w.tenant, w.lease, "move_in", v1, eighth, { fileName: "eighth.jpg", mime: "image/jpeg", size: JPEG.length });
  assert.equal((await readTenantHandover(w.tenant, w.lease, "move_in")).detail?.photoCount, 8);
  const before = await rowsFor(w.lease);
  await assert.rejects(prepareTenantHandoverUpload(w.tenant, w.lease, "move_in", v1, randomUUID(), { fileName: "ninth.jpg", mime: "image/jpeg", size: JPEG.length }), { key: "errors.photoLimit" });
  assert.deepEqual(await rowsFor(w.lease), before, "nothing is uploaded");
  // The replay of the 8th is not refused by its own pending row.
  assert.deepEqual(await prepareTenantHandoverUpload(w.tenant, w.lease, "move_in", v1, eighth, { fileName: "eighth.jpg", mime: "image/jpeg", size: JPEG.length }), { intentId: eighth, mime: "image/jpeg" });
  const t = transport(w.tenant, w.lease, "move_in", () => v1);
  assert.equal(await recoverUpload({ intentId: eighth, started: true }, file("eighth.jpg"), t), "done");
  assert.equal(await sendHandoverFile({ intentId: randomUUID(), started: false }, file("ninth.jpg"), t), "photoLimit");
});

// ---------- security (design note S3) ----------
test("S3 security: other leases, other orgs, a revoked session, an archived tenant and the gate OFF are refused with nothing written; output carries no staff or co-tenant data", async () => {
  const w = await world(), other = await world(), far = await world(ORG2_ID, USERS.coastAdmin);
  const v = await publish(w.staff, w.lease, "move_in", "Synthetic");
  const ov = await publish(other.staff, other.lease, "move_in", "Other");
  const fv = await publish(far.staff, far.lease, "move_in", "Far");
  const att = await legacyUpload(other.staff, other.lease, "move_in", "other.jpg");
  const otherIntent = randomUUID();
  await prepareTenantHandoverUpload(other.tenant, other.lease, "move_in", ov, otherIntent, { fileName: "o.jpg", mime: "image/jpeg", size: JPEG.length });
  const snapshot = async () => [await rowsFor(w.lease), await rowsFor(other.lease), await rowsFor(far.lease)];
  const before = await snapshot();
  const meta = { fileName: "x.jpg", mime: "image/jpeg", size: JPEG.length };
  // The tenant's session is for w.lease; every call naming another lease is refused (same org and another org).
  for (const [lease, version] of [[other.lease, ov], [far.lease, fv]] as const) {
    await assert.rejects(readTenantHandover(w.tenant, lease, null), { key: "errors.notFound" });
    await assert.rejects(assertTenantHandoverAdmitted(w.tenant, lease), { key: "errors.notFound" });
    await assert.rejects(tenantHandoverCards(w.tenant, lease), { key: "errors.notFound" });
    await assert.rejects(replyTenantHandover(w.tenant, lease, "move_in", version, "confirm", "", randomUUID()), { key: "errors.notFound" });
    await assert.rejects(prepareTenantHandoverUpload(w.tenant, lease, "move_in", version, randomUUID(), meta), { key: "errors.notFound" });
    await assert.rejects(readTenantHandoverIntent(w.tenant, lease, otherIntent), { key: "errors.notFound" });
  }
  // Today's routes with another lease's ids, using the tenant's own lease in the path.
  await assert.rejects(uploadHandoverBytes(w.tenant, w.lease, otherIntent, JPEG), { key: "errors.notFound" });
  await assert.rejects(finalizeHandoverUpload(w.tenant, w.lease, otherIntent), { key: "errors.notFound" });
  await assert.rejects(discardHandoverUpload(w.tenant, w.lease, otherIntent), { key: "errors.notFound" });
  await assert.rejects(replyTenantHandover(w.tenant, w.lease, "move_in", ov, "confirm", "", randomUUID()), { key: "errors.generic" });
  // The authorized status lookup answers `none` for another actor's intent (no error, nothing written).
  assert.deepEqual(await readTenantHandoverIntent(w.tenant, w.lease, otherIntent), { status: "none", current: false });
  const { downloadHandoverAttachment } = await import("./handover");
  await assert.rejects(downloadHandoverAttachment(w.tenant, w.lease, att.id), { key: "errors.notFound" });
  assert.deepEqual(await snapshot(), before, "no write and no audit on any lease");
  // A revoked session: every gateway refuses.
  const revoked = { ...w.tenant, sessionId: await sessionFor(USERS.tenant) } as Session;
  await db.query(`UPDATE auth_sessions SET revoked_at=now() WHERE id=$1`, [revoked.sessionId]);
  for (const call of [() => readTenantHandover(revoked, w.lease, null), () => tenantHandoverCards(revoked, w.lease), () => assertTenantHandoverAdmitted(revoked, w.lease),
    () => replyTenantHandover(revoked, w.lease, "move_in", v, "confirm", "", randomUUID()), () => prepareTenantHandoverUpload(revoked, w.lease, "move_in", v, randomUUID(), meta),
    () => readTenantHandoverIntent(revoked, w.lease, randomUUID())]) await assert.rejects(call(), { key: "errors.notFound" });
  // An archived tenant contact.
  const archived = await world();
  await publish(archived.staff, archived.lease, "move_in", "Synthetic");
  await db.query(`UPDATE contacts SET archived_at=now() WHERE org_id=$1 AND user_id=$2`, [ORG_ID, USERS.tenant2]);
  try {
    await assert.rejects(readTenantHandover(archived.co, archived.lease, null), { key: "errors.notFound" });
    await assert.rejects(replyTenantHandover(archived.co, archived.lease, "move_in", (await latestId(archived.lease, "move_in"))!, "confirm", "", randomUUID()), { key: "errors.notFound" });
  } finally { await db.query(`UPDATE contacts SET archived_at=NULL WHERE org_id=$1 AND user_id=$2`, [ORG_ID, USERS.tenant2]); }
  // The handover gate OFF.
  await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"handover_records":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  try {
    await assert.rejects(readTenantHandover(w.tenant, w.lease, null), { key: "errors.notFound" });
    await assert.rejects(tenantHandoverCards(w.tenant, w.lease), { key: "errors.notFound" });
  } finally { await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"handover_records":true}'::jsonb WHERE id=$1`, [ORG_ID]); }
  // Serialized output: seeded staff display name, staff and co-tenant reply notes, ids and storage paths are absent.
  await db.query(`UPDATE profiles SET display_name='STAFF-NAME-B114' WHERE id=$1`, [USERS.admin]);
  await db.query(`UPDATE profiles SET display_name='CO-TENANT-NAME-B114' WHERE id=$1`, [USERS.tenant2]);
  await replyHandover(w.staff, w.lease, v, "disagree", "STAFF-NOTE-B114", randomUUID());
  await replyTenantHandover(w.co, w.lease, "move_in", v, "disagree", "CO-TENANT-NOTE-B114", randomUUID());
  await legacyUpload(w.staff, w.lease, "move_in", "evidence.jpg");
  const out = JSON.stringify([await readTenantHandover(w.tenant, w.lease, null), await readTenantHandover(w.tenant, w.lease, "move_in"), await tenantHandoverCards(w.tenant, w.lease)]);
  for (const secret of ["STAFF-NAME-B114", "CO-TENANT-NAME-B114", "STAFF-NOTE-B114", "CO-TENANT-NOTE-B114", USERS.admin, USERS.tenant2, "storage", "org/", "sealed"])
    assert.ok(!out.includes(secret), `serialized tenant output leaks ${secret}`);
  // The legacy reader (flag OFF page) still returns them, unchanged.
  assert.match(JSON.stringify(await readHandover(w.tenant, w.lease)), /STAFF-NOTE-B114/);
});

// ---------- two phases (TEN-58-AC10, R10-HO-PHASES) ----------
test("TEN-58-AC10 routing and rows: one phase opens directly; both phases list newest first by record creation; status per viewer in the property timezone; navigation after both cards are gone", async () => {
  const w = await world();
  const screen = async (phase: string | null) => tenantHandoverScreen(await readTenantHandover(w.tenant, w.lease, phase), phase);
  assert.equal((await screen(null)).kind, "empty");
  const vin = await publish(w.staff, w.lease, "move_in", "Move-in");
  // One phase: no phase opens it directly, and equals ?phase=move_in.
  assert.deepEqual(await screen(null), await screen("move_in"));
  assert.equal((await screen(null)).kind, "record");
  assert.equal((await screen("move_out")).kind, "empty", "a valid phase with no record");
  assert.deepEqual(await screen("garbage"), await screen(null), "an unknown phase value is treated as absent");
  // Both phases: the list, 退租 (newer record) first; republishing 入住 later does not reorder it.
  await new Promise(resolve => setTimeout(resolve, 20));
  const vout = await publish(w.staff, w.lease, "move_out", "Move-out");
  let list = await screen(null);
  assert.equal(list.kind, "list");
  assert.deepEqual(list.kind === "list" && list.phases.map(p => [p.phase, p.replied]), [["move_out", false], ["move_in", false]]);
  assert.equal((await readTenantHandover(w.tenant, w.lease, null)).detail, null, "the list carries no photos, notes or ids");
  await publish(w.staff, w.lease, "move_in", "Move-in again");
  list = await screen(null);
  assert.deepEqual(list.kind === "list" && list.phases.map(p => p.phase), ["move_out", "move_in"]);
  assert.deepEqual(await tenantHandoverCards(w.tenant, w.lease), ["move_out", "move_in"]);
  // Navigation after both cards are gone: reply to 退租 (disagree) and then 入住 (confirm).
  await replyTenantHandover(w.tenant, w.lease, "move_out", vout, "disagree", "釘孔入住就有", randomUUID());
  await replyTenantHandover(w.tenant, w.lease, "move_in", (await readTenantHandover(w.tenant, w.lease, "move_in")).detail!.shownVersionId, "confirm", "", randomUUID());
  assert.deepEqual(await tenantHandoverCards(w.tenant, w.lease), [], "首頁 has no handover card");
  await assertTenantHandoverAdmitted(w.tenant, w.lease); // 我的租約 still shows 「點交」
  list = await screen(null);
  assert.deepEqual(list.kind === "list" && list.phases.map(p => [p.phase, p.replied, typeof p.repliedOn]), [["move_out", true, "string"], ["move_in", true, "string"]]);
  const outPage = await screen("move_out"), inPage = await screen("move_in");
  assert.deepEqual(outPage.kind === "record" && outPage.detail.reply?.response, "disagree");
  assert.deepEqual(inPage.kind === "record" && inPage.detail.reply?.response, "confirm");
  // A new staff publish on 入住: its card returns and its row reads 待你看; 退租 stays replied.
  await publish(w.staff, w.lease, "move_in", "Move-in third");
  assert.deepEqual(await tenantHandoverCards(w.tenant, w.lease), ["move_in"]);
  list = await screen(null);
  assert.deepEqual(list.kind === "list" && list.phases.map(p => [p.phase, p.replied]), [["move_out", true], ["move_in", false]]);
  // Row status ignores staff and co-tenant replies (covered above) and uses the property's timezone: 23:30 UTC → next day in Taipei.
  const t = await world();
  const tv = await publish(t.staff, t.lease, "move_in", "TZ");
  await db.query(`INSERT INTO app.handover_replies(org_id,lease_id,version_id,actor_id,actor_kind,response,note,request_id,created_at) VALUES($1,$2,$3,$4,'tenant','confirm','',$5,'2026-05-01T23:30:00Z')`, [ORG_ID, t.lease, tv, USERS.tenant, randomUUID()]);
  assert.equal((await readTenantHandover(t.tenant, t.lease, null)).phases[0].repliedOn, "2026-05-02");
  // A tie in record creation lists 退租 first.
  const tie = await world();
  await db.query(`INSERT INTO app.handover_records(org_id,lease_id,phase,created_at) VALUES($1,$2,'move_in','2026-06-01T00:00:00Z'),($1,$2,'move_out','2026-06-01T00:00:00Z')`, [ORG_ID, tie.lease]);
  await publish(tie.staff, tie.lease, "move_in", "Tie in"); await publish(tie.staff, tie.lease, "move_out", "Tie out");
  assert.deepEqual((await readTenantHandover(tie.tenant, tie.lease, null)).phases.map(p => p.phase), ["move_out", "move_in"]);
  void vin;
});

// ---------- code r2 BLOCKING 2: the v3 discard is bound to the intent's own session ----------
test("code r2: the v3 discard only discards an intent this session prepared; another session of the same tenant, another actor, staff or another lease is refused with no storage delete, UPDATE or audit", async () => {
  const w = await world(), elsewhere = await world();
  const v1 = await publish(w.staff, w.lease, "move_in", "Synthetic");
  await publish(elsewhere.staff, elsewhere.lease, "move_in", "Elsewhere");
  const intentId = randomUUID();
  await prepareTenantHandoverUpload(w.tenant, w.lease, "move_in", v1, intentId, { fileName: "mine.jpg", mime: "image/jpeg", size: JPEG.length });
  await uploadHandoverBytes(w.tenant, w.lease, intentId, JPEG);
  const path = (await db.query<{ storage_path: string }>(`SELECT storage_path FROM app.handover_upload_intents WHERE id=$1`, [intentId])).rows[0].storage_path;
  const key = `/storage/v1/object/handover-attachments-private/${path}`;
  assert.equal(objects.has(key), true);
  const state = async () => ({
    status: (await db.query<{ status: string }>(`SELECT status FROM app.handover_upload_intents WHERE id=$1`, [intentId])).rows[0].status,
    audits: await count(`SELECT count(*)::int AS n FROM audit_log WHERE event_type='handover_upload_discarded' AND new_row->>'intent_id'=$1`, [intentId]),
    deletes: deletes.length, stored: objects.has(key), all: await rowsFor(w.lease),
  });
  const before = await state();
  const sameTenantOtherSession = { ...w.tenant, sessionId: await sessionFor(USERS.tenant) } as Session;
  for (const [label, who, lease] of [
    ["another session of the same tenant", sameTenantOtherSession, w.lease],
    ["a co-tenant", w.co, w.lease],
    ["the same user as staff", w.staff, w.lease],
    ["another lease's tenant session", elsewhere.tenant, elsewhere.lease],
    ["the right session naming another lease", w.tenant, elsewhere.lease],
  ] as const) {
    await assert.rejects(discardTenantHandoverUpload(who, lease, intentId), { key: "errors.notFound" }, label);
    assert.deepEqual(await state(), before, `${label}: no storage delete, no UPDATE, no audit`);
  }
  // The owning session discards it: object deleted, status discarded, one audit row.
  await discardTenantHandoverUpload(w.tenant, w.lease, intentId);
  const after = await state();
  assert.equal(after.status, "discarded"); assert.equal(after.audits, 1); assert.equal(after.stored, false);
  assert.ok(after.deletes > before.deletes);
  // Repeating the cleanup from the owning session stays allowed (an in-flight write may still land, as the legacy discard).
  await discardTenantHandoverUpload(w.tenant, w.lease, intentId);
  assert.equal((await state()).status, "discarded");
});
