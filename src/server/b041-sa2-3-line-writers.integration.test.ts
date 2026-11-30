import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import { Client } from "pg";
import { createSession } from "./auth";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { createLineFlow, exchangeLineSession, randomProof } from "./line/login-link";
import { lineHash } from "./line/login-token";
import { providerUserHash } from "./line/webhook";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { approveVendorSharing, dispatchVendor } from "./vendor-repair";

// PLT-34; B-041 S-a2.3; design r3 §3 (one lock and DB ownership enforcement), §8.2, §10
// (concurrency: two binders; ownership/lifecycle). The existing LINE gateways are called directly
// as the test DB owner with crafted flows, so barriers are plain open transactions. No outbound.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
let channelX = "", channelY = "", admin: Session;
const origin = "https://app.condola.app", meta = { ua: "b041-sa2-3", ip: null }, previous = { ...process.env };
const hex = () => randomBytes(32).toString("hex");
const CONSENT = "line.binding.v1";

async function flag(key: string, org: string, extra: Record<string, unknown> = {}) {
  await db.query("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID], ...extra })]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [org, key]);
}
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
});
test.after(async () => {
  await db?.end(); await clone?.cleanup();
  for (const key of ["DEMO_MODE", "ID_DOC_ENCRYPTION_KEY", "LINE_PLATFORM_ENABLED", "BRAND_V2", "LINE_CHANNEL_SECRETS"]) {
    if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
  }
});
test.beforeEach(async () => {
  process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  await resetAndSeed(); process.env.DEMO_MODE = "false"; process.env.LINE_PLATFORM_ENABLED = "true"; process.env.BRAND_V2 = "false";
  for (const org of [ORG_ID, ORG2_ID]) {
    for (const key of ["line_platform", "line_vendor_portal", "line_tenant_portal", "line_owner_portal", "vendor_link", "vendor_account", "vendor_line_match"]) await flag(key, org);
    await flag("line_unified_entry", org, { expires_at: "2026-12-31T23:59:59-08:00" });
    await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"vendor_dispatch":true,"vendor_link":true,"brand_v2":true,"brand_v3":true}' WHERE id=$1`, [org]);
  }
  channelX = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
  // Company B selects its own channel: same provider identity hash, a different channel.
  channelY = (await db.query(`INSERT INTO line_channels(org_id,mode,display_name,line_provider_id,messaging_channel_id,messaging_channel_secret_ref,messaging_access_token_ref,is_active)
    VALUES($1,'org_owned','B041 Y','b041-provider',$2,'ref:s','ref:t',true) RETURNING id`, [ORG2_ID, `b041-${randomUUID()}`])).rows[0].id;
  await db.query("UPDATE organizations SET line_channel_id=$2 WHERE id=$1", [ORG2_ID, channelY]);
  const token = await createSession(USERS.admin, false, meta);
  const sid = (await db.query("SELECT id FROM auth_sessions WHERE token_hash=$1", [lineHash(token)])).rows[0].id;
  admin = { userId: USERS.admin, sessionId: sid, orgId: ORG_ID, liveOrgId: ORG_ID, kind: "staff", role: "admin", environment: "live", locale: "zh-TW", calendar: "gregorian", email: "local@example.test", name: "Local", leaseId: null };
});

async function tenantContact(org: string, user: string) {
  const id = (await db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant ORDER BY id LIMIT 1", [org, user])).rows[0].id as string;
  await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [id]); // seeded legacy links would conflict
  return id;
}
type Lineage = { owner: string; generation: number };
async function bindFlow(org: string, contact: string, channel: string, hash: string, lineage?: Lineage) {
  return (await db.query(`INSERT INTO app.b033_line_flows(flow_hash,kind,line_channel_id,persona,state_hash,nonce_hash,expires_at,org_id,contact_id,verified_hash,verified_at,
      b041_auth_method,b041_owner_id,b041_owner_generation)
    VALUES($1,'bind',$2,'tenant',$1,$1,now()+interval '5 minutes',$3,$4,$5,now(),$6,$7,$8) RETURNING id`,
    [hex(), channel, org, contact, hash, lineage ? "line" : null, lineage?.owner ?? null, lineage?.generation ?? null])).rows[0].id as string;
}
async function vendorFlow(hash: string) {
  const ticket = randomUUID();
  await db.query(`INSERT INTO maintenance_tickets(id,org_id,property_id,ticket_number,category,title,description,status)
    SELECT $1,$2,id,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$2),'plumbing','B041 title','B041 description','open'
    FROM properties WHERE org_id=$2 AND archived_at IS NULL ORDER BY id LIMIT 1`, [ticket, ORG_ID]);
  const job = await dispatchVendor(admin, ticket, { vendorName: `B041-${randomUUID()}`, vendorPhone: "0912111222", vendorTrade: "plumbing", contactWindow: "Monday" }, origin);
  await approveVendorSharing(admin, ticket, job.jobId, { description: "Approved scoped repair", attachmentIds: [] });
  const j = (await db.query("SELECT vendor_contact_id,token_hash FROM repair_vendor_jobs WHERE id=$1", [job.jobId])).rows[0];
  const flow = (await db.query(`INSERT INTO app.b033_line_flows(flow_hash,kind,line_channel_id,persona,state_hash,nonce_hash,expires_at,org_id,verified_hash,verified_at,
      return_path,oauth_started_at,pkce_hash)
    VALUES($1,'login',$2,'vendor',$1,$1,now()+interval '5 minutes',$3,$4,now(),'/v/link',now(),$1) RETURNING id`, [hex(), channelX, ORG_ID, hash])).rows[0].id as string;
  await db.query("INSERT INTO app.b035_vendor_flows(flow_id,job_id,token_hash,b101_contact_id) VALUES($1,$2,$3,$4)", [flow, job.jobId, j.token_hash, j.vendor_contact_id]);
  return { flow, contact: j.vendor_contact_id as string };
}
async function owner(user: string, hash: string, state: "active" | "retired" = "active") {
  return (await db.query(`INSERT INTO app.line_identity_owners(provider_namespace,provider_user_hash,hash_version,principal_snapshot,live_user_id,state,retired_at)
    VALUES('line',$1,'v1',$2,$2,$3,CASE WHEN $3='retired' THEN now() END) RETURNING id`, [hash, user, state])).rows[0].id as string;
}
async function connect() { const c = new Client({ connectionString: clone!.url }); await c.connect(); return c; }
async function blocked(waiter: Client, settled: () => boolean) {
  const pid = (waiter as Client & { processID: number }).processID;
  for (let i = 0; i < 300; i++) {
    if (settled()) return false;
    if ((await db.query("SELECT cardinality(pg_blocking_pids($1))>0 b", [pid])).rows[0].b) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}
const codeOf = (e: unknown) => e === "ok" ? "ok" : (e as { code?: string; message?: string }).code;
async function snapshot(hash: string) {
  return (await db.query(`SELECT
      (SELECT coalesce(jsonb_agg(jsonb_build_array(line_channel_id,user_id,persona) ORDER BY line_channel_id),'[]') FROM app.b033_line_identities WHERE provider_user_hash=$1) identities,
      (SELECT count(*)::int FROM line_account_links l JOIN app.b033_line_identities i ON i.id=l.login_identity_id WHERE i.provider_user_hash=$1) links,
      (SELECT count(*)::int FROM app.b026_vendor_accounts) accounts,(SELECT count(*)::int FROM auth.users) users,
      (SELECT count(*)::int FROM app.b101_vendor_confirmations) confirmations,(SELECT count(*)::int FROM app.line_identity_owners) owners`, [hash])).rows[0];
}
async function expectRejected(sql: string, args: unknown[], code: string, message?: string) {
  await db.query("BEGIN");
  try {
    await assert.rejects(db.query(sql, args), (e: unknown) => {
      assert.equal((e as { code?: string }).code, code, String(e));
      if (message) assert.equal((e as { message?: string }).message, message);
      return true;
    });
  } finally { await db.query("ROLLBACK"); }
}
/** conn1 runs `first` and keeps its transaction open; conn2 runs `second`; both finish; no 40P01 either side. */
async function race(first: (c: Client) => Promise<unknown>, second: (c: Client) => Promise<unknown>) {
  const c1 = await connect(), c2 = await connect();
  let one: unknown, two: unknown, settled = false, waited = false;
  try {
    await c1.query("BEGIN"); await c2.query("BEGIN");
    one = await first(c1).then(() => "ok", (e: unknown) => e);
    const pending = second(c2).then(() => "ok", (e: unknown) => e).finally(() => { settled = true; });
    waited = await blocked(c2, () => settled);
    await c1.query(one === "ok" ? "COMMIT" : "ROLLBACK");
    two = await pending;
    await c2.query(two === "ok" ? "COMMIT" : "ROLLBACK");
  } finally {
    for (const c of [c1, c2]) { await c.query("ROLLBACK").catch(() => undefined); await c.end(); }
  }
  assert.ok(codeOf(one) !== "40P01" && codeOf(two) !== "40P01", `deadlock: ${String(one)} / ${String(two)}`);
  return { one, two, waited };
}

test("B-041 S-a2.3 catalog: gate and link guard are pinned definers with no client EXECUTE; the link guard trigger is bound", async () => {
  const rows = (await db.query(`SELECT p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('anon',p.oid,'EXECUTE') a,has_function_privilege('authenticated',p.oid,'EXECUTE') u,has_function_privilege('service_role',p.oid,'EXECUTE') s
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='app' AND p.proname IN ('line_owner_gate','line_link_owner_guard') ORDER BY 1`)).rows;
  assert.deepEqual(rows.map(r => [r.proname, r.prosecdef, r.a, r.u, r.s]), [["line_link_owner_guard", true, false, false, false], ["line_owner_gate", true, false, false, false]]);
  for (const r of rows) {
    assert.ok(r.proconfig.some((c: string) => /^search_path=pg_catalog, ?pg_temp$/.test(c)), r.proname);
    assert.ok(r.proconfig.includes("lock_timeout=3s"), r.proname);
  }
  assert.deepEqual((await db.query(`SELECT tgname,tgtype::int,tgenabled FROM pg_trigger WHERE tgrelid='public.line_account_links'::regclass AND tgfoid='app.line_link_owner_guard()'::regprocedure`)).rows,
    [{ tgname: "line_link_owner_guard", tgtype: 1 | 2 | 4 | 16, tgenabled: "O" }]);
  // Redefined gateways keep their service-only EXECUTE.
  for (const sig of ["app.b033_link(uuid,text,uuid,text)", "app.b101_match(uuid,boolean)", "app.b101_review(uuid,boolean,text,uuid,text)", "app.b033_liff_remember(text,uuid,uuid)"]) {
    const acl = (await db.query(`SELECT has_function_privilege('anon',$1::regprocedure,'EXECUTE') a,has_function_privilege('authenticated',$1::regprocedure,'EXECUTE') u,
      has_function_privilege('service_role',$1::regprocedure,'EXECUTE') s`, [sig])).rows[0];
    assert.deepEqual(acl, { a: false, u: false, s: true }, sig);
  }
});

test("no owner row: B-033 and B-101 results are unchanged and legacy traffic creates no owners", async () => {
  const h1 = hex(), contact = await tenantContact(ORG_ID, USERS.tenant);
  const link = (await db.query("SELECT app.b033_link($1,$2,$3,$4) id", [await bindFlow(ORG_ID, contact, channelX, h1), h1, USERS.tenant, CONSENT])).rows[0].id;
  assert.ok(link);
  // The same user binding again is idempotent: the established link is returned.
  assert.equal((await db.query("SELECT app.b033_link($1,$2,$3,$4) id", [await bindFlow(ORG_ID, contact, channelX, h1), h1, USERS.tenant, CONSENT])).rows[0].id, link);
  // A different user on the same identity is the legacy opaque conflict.
  const other = await tenantContact(ORG_ID, USERS.tenant2);
  await expectRejected("SELECT app.b033_link($1,$2,$3,$4)", [await bindFlow(ORG_ID, other, channelX, h1), h1, USERS.tenant2, CONSENT], "P0033", "identity_conflict");
  const h2 = hex(), v = await vendorFlow(h2);
  const matched = (await db.query("SELECT app.b101_match($1,false) r", [v.flow])).rows[0].r;
  assert.ok(matched.userId && matched.identityId);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.line_identity_owners")).rows[0].n, 0, "legacy traffic creates no owners");
});

test("owner present: a mismatched principal or missing proof lineage is refused opaquely with nothing written; the exact owner passes", async () => {
  const h = hex(), ht = hex(), contact = await tenantContact(ORG_ID, USERS.tenant);
  // Another principal owns ht: even a flow carrying that owner's lineage is refused.
  const theirs = await owner(USERS.tenant2, ht), beforeTheirs = await snapshot(ht);
  await expectRejected("SELECT app.b033_link($1,$2,$3,$4)", [await bindFlow(ORG_ID, contact, channelX, ht, { owner: theirs, generation: 1 }), ht, USERS.tenant, CONSENT], "P0033", "identity_conflict");
  assert.deepEqual(await snapshot(ht), beforeTheirs, "nothing partial");
  const mine = await owner(USERS.tenant, h);
  const before = await snapshot(h);
  await expectRejected("SELECT app.b033_link($1,$2,$3,$4)", [await bindFlow(ORG_ID, contact, channelX, h), h, USERS.tenant, CONSENT], "P0033", "identity_conflict"); // no lineage
  await expectRejected("SELECT app.b033_link($1,$2,$3,$4)", [await bindFlow(ORG_ID, contact, channelX, h, { owner: mine, generation: 2 }), h, USERS.tenant, CONSENT], "P0033", "identity_conflict"); // stale generation
  assert.deepEqual(await snapshot(h), before, "nothing partial");
  assert.ok((await db.query("SELECT app.b033_link($1,$2,$3,$4) id", [await bindFlow(ORG_ID, contact, channelX, h, { owner: mine, generation: 1 }), h, USERS.tenant, CONSENT])).rows[0].id);
  // B-101: an owner row for the hash refuses a principal that is not its owner (here a not-yet-provisioned vendor).
  const hv = hex();
  await owner(USERS.owner, hv);
  const v = await vendorFlow(hv), vb = await snapshot(hv);
  await expectRejected("SELECT app.b101_match($1,false)", [v.flow], "P0033", "identity_conflict");
  assert.deepEqual(await snapshot(hv), vb, "B-101 refusal writes nothing");
});

test("line_account_links guard: an owned identity's link insert/reactivation needs that owner; none or the exact owner passes; UPDATE never waits", async () => {
  const contact = await tenantContact(ORG_ID, USERS.tenant), h = hex();
  const identity = (await db.query("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'tenant') RETURNING id", [channelX, h, USERS.tenant])).rows[0].id;
  const insert = `INSERT INTO line_account_links(org_id,contact_id,line_channel_id,login_identity_id,persona,status,identity_verified_at,linked_at)
    VALUES($1,$2,$3,$4,'tenant','linked',now(),now()) RETURNING id`;
  const theirs = await owner(USERS.tenant2, h);
  await expectRejected(insert, [ORG_ID, contact, channelX, identity], "P0033", "identity_conflict");
  await db.query("UPDATE app.line_identity_owners SET principal_snapshot=$2,live_user_id=$2 WHERE id=$1", [theirs, USERS.tenant]);
  const link = (await db.query(insert, [ORG_ID, contact, channelX, identity])).rows[0].id;
  await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE id=$1", [link]); // deactivation: unguarded
  await db.query("UPDATE app.line_identity_owners SET state='retired',retired_at=now() WHERE id=$1", [theirs]);
  await expectRejected("UPDATE line_account_links SET status='linked',unlinked_at=NULL WHERE id=$1", [link], "P0033", "identity_conflict"); // reactivation
  await db.query("DELETE FROM app.line_identity_owners WHERE id=$1", [theirs]);
  // Row-held rule: a reactivation while another transaction holds the canonical lock fails at once.
  const holder = await connect();
  try {
    await holder.query("BEGIN"); await holder.query("SELECT app.lock_line_owner('line',$1)", [h]);
    const started = Date.now();
    await expectRejected("UPDATE line_account_links SET status='linked',unlinked_at=NULL WHERE id=$1", [link], "55P03");
    assert.ok(Date.now() - started < 1000, "prompt 55P03, not a lock wait");
  } finally { await holder.query("ROLLBACK"); await holder.end(); }
  await db.query("UPDATE line_account_links SET status='linked',unlinked_at=NULL WHERE id=$1", [link]); // no owner: unchanged
});

test("b033_liff_remember: projection write under the canonical lock; an owner for another principal refuses it, none leaves it unchanged", async () => {
  const contact = await tenantContact(ORG_ID, USERS.tenant), h = hex();
  const identity = (await db.query("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'tenant') RETURNING id", [channelX, h, USERS.tenant])).rows[0].id;
  await db.query(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,login_identity_id,persona,status,identity_verified_at,linked_at)
    VALUES($1,$2,$3,$4,'tenant','linked',now(),now())`, [ORG_ID, contact, channelX, identity]);
  const remember = async () => {
    const flow = (await db.query(`INSERT INTO app.b033_line_flows(flow_hash,kind,line_channel_id,persona,state_hash,nonce_hash,expires_at,org_id,verified_hash,verified_at,entry_unified)
      VALUES($1,'login',$2,'tenant',$1,$1,now()+interval '5 minutes',$3,$4,now(),true) RETURNING id`, [hex(), channelX, ORG_ID, h])).rows[0].id;
    const token = hex();
    await db.query("INSERT INTO auth_sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [USERS.tenant, token]);
    return [token, flow, identity];
  };
  await db.query("SELECT app.b033_liff_remember($1,$2,$3)", await remember());
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b033_line_sessions WHERE identity_id=$1", [identity])).rows[0].n, 1);
  await owner(USERS.tenant2, h);
  await expectRejected("SELECT app.b033_liff_remember($1,$2,$3)", await remember(), "P0033", "identity_conflict");
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b033_line_sessions WHERE identity_id=$1", [identity])).rows[0].n, 1);
});

test("two B-033 binders on one hash: the second waits, then gets the opaque conflict; one identity and one link, no 40P01", async () => {
  const h = hex(), a = await tenantContact(ORG_ID, USERS.tenant), b = await tenantContact(ORG_ID, USERS.tenant2);
  const fa = await bindFlow(ORG_ID, a, channelX, h), fb = await bindFlow(ORG_ID, b, channelX, h);
  const r = await race(c => c.query("SELECT app.b033_link($1,$2,$3,$4)", [fa, h, USERS.tenant, CONSENT]),
    c => c.query("SELECT app.b033_link($1,$2,$3,$4)", [fb, h, USERS.tenant2, CONSENT]));
  assert.equal(r.one, "ok"); assert.equal(r.waited, true);
  assert.equal(codeOf(r.two), "P0033"); assert.equal((r.two as Error).message, "identity_conflict");
  const s = await snapshot(h);
  assert.deepEqual([s.identities, s.links], [[[channelX, USERS.tenant, "tenant"]], 1]);
});

test("cross-channel same hash: B-033 binders on two channels serialize on the one provider lock (8c905b5c: no wait)", async () => {
  const h = hex(), a = await tenantContact(ORG_ID, USERS.tenant), b = await tenantContact(ORG2_ID, USERS.tenant);
  const fa = await bindFlow(ORG_ID, a, channelX, h), fb = await bindFlow(ORG2_ID, b, channelY, h);
  const r = await race(c => c.query("SELECT app.b033_link($1,$2,$3,$4)", [fa, h, USERS.tenant, CONSENT]),
    c => c.query("SELECT app.b033_link($1,$2,$3,$4)", [fb, h, USERS.tenant, CONSENT]));
  assert.equal(r.waited, true, "the second channel waits on the first");
  assert.deepEqual([r.one, r.two], ["ok", "ok"]);
  const s = await snapshot(h);
  assert.equal(s.identities.length, 2); assert.equal(s.links, 2);
});

test("B-033 vs B-101 across channels on one hash: B-101 waits, then refuses the identity bound elsewhere; nothing partial (8c905b5c: both bind)", async () => {
  const h = hex(), tenant = await tenantContact(ORG2_ID, USERS.tenant), fa = await bindFlow(ORG2_ID, tenant, channelY, h);
  const v = await vendorFlow(h);
  const before = await snapshot(h);
  const r = await race(c => c.query("SELECT app.b033_link($1,$2,$3,$4)", [fa, h, USERS.tenant, CONSENT]),
    c => c.query("SELECT app.b101_match($1,false)", [v.flow]));
  assert.equal(r.one, "ok"); assert.equal(r.waited, true, "B-101 waits on the provider lock B-033 holds");
  assert.equal(codeOf(r.two), "P0033", String(r.two)); assert.equal((r.two as Error).message, "identity_conflict");
  const s = await snapshot(h);
  assert.deepEqual(s.identities, [[channelY, USERS.tenant, "tenant"]]);
  assert.deepEqual([s.accounts, s.users, s.confirmations], [before.accounts, before.users, before.confirmations], "no vendor account, user or confirmation");
});

// ---- Ordinary unified LINE login vs b033_link (Codex S-a2.3 r1 BLOCKING) ----
// Login locks the identity row and later reaches b033_liff_remember (canonical lock); b033_link takes
// canonical -> identity. Login must take the canonical lock BEFORE the identity row. The barrier pauses
// login mid-function, right after its identity FOR UPDATE, while b033_link starts.
const loginSecret = "b041-login-secret", loginPepper = "b041-login-pepper", subject = `U${"c".repeat(32)}`;
const resolve = async () => ({ secret: loginSecret, identityPepper: loginPepper, destination: "local-bot" });
function idToken() {
  const now = Math.floor(Date.now() / 1000);
  const content = [{ alg: "HS256" }, { iss: "https://access.line.me", aud: "b041-login", sub: subject, iat: now - 1, exp: now + 300 }]
    .map(v => Buffer.from(JSON.stringify(v)).toString("base64url")).join(".");
  return `${content}.${createHmac("sha256", loginSecret).update(content).digest("base64url")}`;
}
async function unifiedLogin() {
  await db.query("UPDATE line_channels SET login_channel_id='b041-login',login_channel_secret_ref='b041-ref',line_provider_id='b041-provider' WHERE id=$1", [channelX]);
  await db.query("SELECT app.b033_liff_configure($1,'legacy-tenant','legacy-vendor','legacy-owner')", [channelX]);
  await db.query("SELECT app.b033_liff_configure_unified($1,'1234567890-B041')", [channelX]);
  await db.query("SELECT app.b033_channel_verify($1)", [channelX]);
  const hash = providerUserHash("b041-provider", subject, loginPepper), contact = await tenantContact(ORG_ID, USERS.tenant);
  const identity = (await db.query("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'tenant') RETURNING id", [channelX, hash, USERS.tenant])).rows[0].id as string;
  await db.query(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,login_identity_id,persona,status,identity_verified_at,linked_at)
    VALUES($1,$2,$3,$4,'tenant','linked',now(),now())`, [ORG_ID, contact, channelX, identity]);
  const proof = { browser: randomProof(), csrf: randomProof() };
  const login = async () => {
    const flow = await createLineFlow({ purpose: "login", orgId: ORG_ID, persona: "tenant" }, proof, { identityId: identity });
    return exchangeLineSession(flow.flow, proof, idToken(), resolve, meta, {});
  };
  return { hash, contact, identity, login };
}
/** Pause the first non-test-client query matching `pattern` right after it completes (its locks held). */
function pauseAfter(pattern: RegExp) {
  let reached!: () => void, open!: () => void;
  const atBarrier = new Promise<void>(r => { reached = r; }), gate = new Promise<void>(r => { open = r; });
  let armed = true;
  const original = Client.prototype.query;
  const tracker = mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
    const first = args[0], text = typeof first === "string" ? first : String((first as { text?: unknown } | null)?.text ?? "");
    const result = Reflect.apply(original, this, args) as Promise<unknown>;
    if (!armed || this === db || !pattern.test(text)) return result;
    armed = false;
    return result.then(async v => { reached(); await gate; return v; }, async e => { reached(); await gate; throw e; });
  });
  return { atBarrier, release: () => open(), restore: () => tracker.mock.restore() };
}

test("ordinary unified login paused holding the identity vs b033_link: no deadlock, both complete, projection written (b951c884: 40P01)", async () => {
  process.env.LINE_CHANNEL_SECRETS = JSON.stringify({ "b041-ref": { secret: loginSecret, identityPepper: loginPepper, destination: "local-bot" } });
  const f = await unifiedLogin();
  const bind = await bindFlow(ORG_ID, f.contact, channelX, f.hash);
  const barrier = pauseAfter(/FROM app\.b033_line_identities WHERE line_channel_id=\$1 AND provider_user_hash=\$2 FOR UPDATE/);
  const binder = await connect();
  let login: unknown, linked: unknown, settled = false;
  try {
    const pending = f.login().then(r => r, (e: unknown) => e);
    await barrier.atBarrier; // login now holds its flow and the identity row (and, after the fix, the canonical lock)
    await binder.query("BEGIN");
    const binding = binder.query("SELECT app.b033_link($1,$2,$3,$4) id", [bind, f.hash, USERS.tenant, CONSENT])
      .then(() => "ok", (e: unknown) => e).finally(() => { settled = true; });
    assert.equal(await blocked(binder, () => settled), true, "b033_link waits behind the paused login");
    barrier.release();
    login = await pending;
    linked = await binding;
    await binder.query(linked === "ok" ? "COMMIT" : "ROLLBACK");
  } finally {
    barrier.release(); barrier.restore();
    await binder.query("ROLLBACK").catch(() => undefined); await binder.end();
  }
  const code = (e: unknown) => (e as { code?: string; cause?: { code?: string } }).code ?? (e as { cause?: { code?: string } }).cause?.code;
  assert.ok(code(linked) !== "40P01" && code(login) !== "40P01", `deadlock (40P01): login=${String(login)} bind=${String(linked)}`);
  assert.equal(linked, "ok", String(linked));
  assert.ok(login && typeof login === "object" && "token" in login && login.token, `login completed: ${String(login)}`);
  // The unified-entry projection was written, not silently skipped by a lock failure.
  assert.deepEqual((await db.query("SELECT org_id,persona FROM app.b033_liff_preferences WHERE identity_id=$1", [f.identity])).rows, [{ org_id: ORG_ID, persona: "tenant" }]);
});

test("a lock timeout inside b033_liff_remember fails the whole sign-in (retryable), never a silent skip", async () => {
  process.env.LINE_CHANNEL_SECRETS = JSON.stringify({ "b041-ref": { secret: loginSecret, identityPepper: loginPepper, destination: "local-bot" } });
  const f = await unifiedLogin();
  const first = await f.login();
  assert.ok("token" in first && first.token);
  const sessions = (await db.query("SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1 AND revoked_at IS NULL", [USERS.tenant])).rows[0].n;
  const holder = await connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM app.b033_liff_preferences WHERE identity_id=$1 FOR UPDATE", [f.identity]);
    await assert.rejects(f.login(), (e: unknown) => { assert.equal((e as { status?: number }).status, 503, String(e)); return true; });
  } finally { await holder.query("ROLLBACK"); await holder.end(); }
  assert.equal((await db.query("SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1 AND revoked_at IS NULL", [USERS.tenant])).rows[0].n, sessions, "no session minted");
});
