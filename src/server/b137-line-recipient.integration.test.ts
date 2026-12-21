// B-137 option A, hub #383. Synthetic subjects; never print destination values.
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { createLineFlow, exchangeLineSession, acceptLineLink, unlinkLine, revokeLineIdentity, randomProof } from "./line/login-link";
import { createSession } from "./auth";
import { DEMO_PASSWORD } from "./demo-password";
import { createLineHandlers, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE } from "./line/login-routes";
import { createLineRecipientResolver } from "./line/recipient";
import { encryptRecipient } from "./line/recipient-crypto";
import { resolveBoundLineEntry, unifiedEntryAdmission } from "./line/entry";
import { createWebhookPost, providerUserHash } from "./line/webhook";
import { createCapturedLineTransport } from "./line/transport";
import { runLinePushes } from "./line/push-runner";
import { asApiRole } from "./esign/line-source-guard.test";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const env = { LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true", LINE_RECIPIENT_ENCRYPTION_KEY: randomBytes(32).toString("base64") };
const secret = randomBytes(32).toString("hex"), pepper = randomBytes(32).toString("hex"), destination = "synthetic-bot";
const resolveSecret = async () => ({ secret, identityPepper: pepper, destination });
const subject = () => "U" + randomBytes(16).toString("hex");
const meta = { ua: "local-b137", ip: null }, origin = "https://app.condola.app";
const previousEnv = { ...process.env }, previousFetch = globalThis.fetch;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
let channel: string, provider: string, contact: string, identity: string, link: string, raw: string;

const target = () => ({ orgId: ORG_ID, channelId: channel, linkId: link, contactId: contact });
const resolver = createLineRecipientResolver(env, resolveSecret);
const count = async () => (await db.query("SELECT count(*)::int n FROM app.b137_line_recipients WHERE link_id=$1", [link])).rows[0].n;
async function hasRecipient(message: string) {
  assert.equal(await count(), 1, message + ": one row");
  assert.equal((await resolver(target()))?.to === raw, true, message + ": verified address resolves");
  const stored = await db.query("SELECT recipient_id ~ '^U[0-9a-f]{32}$' AS raw FROM app.b137_line_recipients WHERE link_id=$1", [link]);
  assert.equal(stored.rows[0].raw, false, "B137 stores no raw recipient");
  const audit = await db.query("SELECT to_jsonb(audit_log)::text AS entry FROM public.audit_log");
  assert.equal(audit.rows.some(row => row.entry.includes(raw)), false, message + ": no raw destination in audit");
}
async function sealed(sub = raw) {
  const result = await encryptRecipient(sub, { providerId: provider, providerUserHash: providerUserHash(provider, raw, pepper) }, env);
  assert.ok(result !== null, "B137 fixture encrypts");
  return result;
}
async function replaceWithSyntheticStaleValue() {
  await db.query("UPDATE app.b137_line_recipients SET recipient_id=$2 WHERE link_id=$1", [link,await sealed(subject())]);
  assert.equal((await resolver(target())) === null, true, "B137 resolver refuses hash mismatch in stored row");
}
function jwt(sub: string) {
  const now = Math.floor(Date.now() / 1000);
  const value = [{ alg: "HS256", typ: "JWT" }, { iss: "https://access.line.me", aud: "local-login", sub, iat: now - 1, exp: now + 300 }]
    .map(v => Buffer.from(JSON.stringify(v)).toString("base64url")).join(".");
  return value + "." + createHmac("sha256", secret).update(value).digest("base64url");
}
async function login(sub: string) {
  const proof = { browser: randomProof(), csrf: randomProof() };
  const f = await createLineFlow({ purpose: "login", orgId: ORG_ID, persona: "tenant" }, proof);
  return exchangeLineSession(f.flow, proof, jwt(sub), resolveSecret, meta, {});
}
async function event(type: string, sub = raw, timestamp = Date.now(), validSignature = true) {
  const body = JSON.stringify({ destination, events: [{ webhookEventId: randomUUID(), type, timestamp, source: { userId: sub } }] });
  const signature = createHmac("sha256", validSignature ? secret : randomBytes(32)).update(body).digest("base64");
  const transport = createCapturedLineTransport({ mode: "accepted" });
  const post = createWebhookPost({ env, resolveSecret, transport });
  const res = await post(new Request(`${origin}/api/line/webhook?org=${ORG_ID}&channel=${channel}`, {
    method: "POST", headers: { "x-line-signature": signature }, body,
  }));
  assert.equal(transport.calls.length, 0, "B137 verified ingress produces no outbound work");
  assert.equal(res.status, validSignature ? 200 : 401, "B137 webhook signature status");
}
async function steppedSession() {
  const token = await createSession(USERS.tenant, false, meta);
  const browser = randomProof(), csrf = randomProof();
  const handlers = createLineHandlers({ resolveSecret });
  const res = await handlers.reauth(new Request(origin + "/api/line/reauth", {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json",
      Cookie: `${LINE_BROWSER_COOKIE}=${browser}; ${LINE_CSRF_COOKIE}=${csrf}; condola_session=${token}` },
    body: JSON.stringify({ csrf, orgId: ORG_ID, persona: "tenant", password: DEMO_PASSWORD }),
  }));
  assert.equal(res.status, 200, "B137 fixture step-up succeeds");
  return token;
}

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  globalThis.fetch = async () => { throw new Error("B137 external HTTP forbidden"); };
});
test.beforeEach(async () => {
  process.env.DEMO_MODE = "true";
  process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  await resetAndSeed();
  process.env.DEMO_MODE = "false";
  process.env.LINE_PLATFORM_ENABLED = "true";
  process.env.LINE_RECIPIENT_ENCRYPTION_KEY = env.LINE_RECIPIENT_ENCRYPTION_KEY;
  for (const key of ["line_platform", "line_tenant_portal"]) {
    await db.query("UPDATE platform_settings SET value=$2 WHERE key=$1", [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
    await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID,key]);
  }
  const ch = (await db.query("SELECT id,line_provider_id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0];
  channel = ch.id; provider = ch.line_provider_id;
  await db.query("SELECT app.b033_liff_configure($1,'local-tenant','local-vendor','local-owner')", [channel]);
  await db.query("UPDATE line_channels SET login_channel_id='local-login',login_channel_secret_ref='local-ref' WHERE id=$1", [channel]);
  await db.query("SELECT app.b033_channel_verify($1)", [channel]);
  contact = (await db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant", [ORG_ID, USERS.tenant])).rows[0].id;
  await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [contact]);
  raw = subject();
  identity = (await db.query(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona)
    VALUES($1,$2,$3,'tenant') RETURNING id`, [channel,providerUserHash(provider,raw,pepper),USERS.tenant])).rows[0].id;
  link = (await db.query(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,login_identity_id,
    identity_verified_at,persona,notification_opt_in,consented_at,consent_text_key)
    VALUES($1,$2,$3,'linked',now(),$4,now(),'tenant',true,now(),'line.binding.v1') RETURNING id`, [ORG_ID,contact,channel,identity])).rows[0].id;
});
test.after(async () => {
  globalThis.fetch = previousFetch;
  await db?.end(); await clone?.cleanup();
  for (const key of ["DEMO_MODE","ID_DOC_ENCRYPTION_KEY","LINE_PLATFORM_ENABLED","LINE_RECIPIENT_ENCRYPTION_KEY"]) {
    if (previousEnv[key] === undefined) delete process.env[key]; else process.env[key] = previousEnv[key];
  }
});

test("B137 login mismatch refuses capture; verified login creates and refreshes", async () => {
  const mismatch = await login(subject());
  assert.equal("action" in mismatch, true, "B137 login mismatch refuses identity");
  assert.equal(await count(), 0, "B137 login mismatch writes zero recipient rows");
  const result = await login(raw);
  assert.equal(JSON.stringify(result).includes(raw), false, "B137 login response has no raw destination");
  await hasRecipient("B137 verified login captures");
  await replaceWithSyntheticStaleValue();
  await login(raw); await hasRecipient("B137 repeated verified login refreshes");
  assert.equal((await resolver({ ...target(), orgId: ORG2_ID })) === null, true, "B137 cross-org recipient lookup refused");
  assert.equal((await resolver({ ...target(), contactId: randomUUID() })) === null, true, "B137 cross-contact recipient lookup refused");
  assert.equal((await resolver({ ...target(), channelId: randomUUID() })) === null, true, "B137 cross-channel recipient lookup refused");
  assert.equal((await createLineRecipientResolver({}, resolveSecret)(target())) === null, true, "B137 OFF verified row resolves null");
});

test("B137 key unavailable skips verified capture and resolution", async () => {
  delete process.env.LINE_RECIPIENT_ENCRYPTION_KEY;
  await event("message");
  assert.equal(await count(), 0, "B137 absent key skips capture");
  process.env.LINE_RECIPIENT_ENCRYPTION_KEY = env.LINE_RECIPIENT_ENCRYPTION_KEY;
  await event("message"); await hasRecipient("B137 configured key captures");
  assert.equal((await createLineRecipientResolver({ LINE_PLATFORM_ENABLED: "true" }, resolveSecret)(target())) === null, true,
    "B137 absent resolver key returns null");
});

test("B137 verified unified LIFF entry refreshes only an existing binding", async () => {
  await db.query("INSERT INTO platform_settings(key,value) VALUES('line_unified_entry',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID], expires_at: "2026-12-31T23:59:59-08:00" })]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('line_unified_entry',true) WHERE id=$1", [ORG_ID]);
  await db.query("SELECT app.b033_liff_configure_unified($1,'1234567890-Shared')", [channel]);
  await db.query("SELECT app.b033_channel_verify($1)", [channel]);
  const admission = await unifiedEntryAdmission({ orgId: ORG_ID, persona: "tenant" });
  assert.ok(admission, "B137 unified entry fixture admitted");
  assert.equal((await resolveBoundLineEntry(admission,jwt(subject()),undefined,resolveSecret)) === null, true, "B137 LIFF mismatch refuses context");
  assert.equal(await count(), 0, "B137 LIFF mismatch writes zero rows");
  const result = await resolveBoundLineEntry(admission,jwt(raw),undefined,resolveSecret);
  assert.equal(JSON.stringify(result).includes(raw), false, "B137 LIFF context has no raw destination");
  await hasRecipient("B137 verified LIFF entry captures");
});

test("B137 account-link verified token for a different identity refuses capture", async () => {
  const token = await steppedSession(), proof = { browser: randomProof(), csrf: randomProof() };
  const f = await createLineFlow({ purpose: "bind", orgId: ORG_ID, contactId: contact, persona: "tenant", sessionToken: token }, proof);
  let refused = false;
  try {
    await acceptLineLink({ flow: f.flow, idToken: jwt(subject()), sessionToken: token, consentTextKey: "line.binding.v1" }, proof, resolveSecret, meta, "bind");
  } catch (error) { refused = error instanceof Error && error.message === "identity_conflict"; }
  assert.equal(refused, true, "B137 different verified subject cannot replace existing account link");
  assert.equal(await count(), 0, "B137 account-link mismatch writes zero rows");
});

test("B137 account-link LIFF verification captures on first successful binding", async () => {
  await db.query("DELETE FROM line_account_links WHERE id=$1", [link]);
  await db.query("DELETE FROM app.b033_line_identities WHERE id=$1", [identity]);
  const token = await steppedSession(), proof = { browser: randomProof(), csrf: randomProof() };
  const f = await createLineFlow({ purpose: "bind", orgId: ORG_ID, contactId: contact, persona: "tenant", sessionToken: token }, proof);
  const result = await acceptLineLink({ flow: f.flow, idToken: jwt(raw), sessionToken: token, consentTextKey: "line.binding.v1" }, proof, resolveSecret, meta, "bind");
  assert.ok("linkId" in result, "B137 verified bind succeeds");
  link = result.linkId as string;
  await hasRecipient("B137 verified LIFF bind captures");
});

for (const type of ["follow","message"]) {
  test(`B137 signed ${type} mismatch refuses capture and matching events refresh`, async () => {
    await event(type, subject());
    assert.equal(await count(), 0, `B137 ${type} hash mismatch writes zero recipient rows`);
    await event(type, raw, Date.now(), false);
    assert.equal(await count(), 0, `B137 unsigned ${type} writes zero recipient rows`);
    await event(type); await hasRecipient(`B137 verified ${type} captures`);
    await replaceWithSyntheticStaleValue();
    await event(type); await hasRecipient(`B137 repeated verified ${type} refreshes`);
  });
}

test("B137 self unlink deletes the recipient and prevents resolution", async () => {
  await login(raw); await hasRecipient("B137 unlink fixture");
  const token = await steppedSession();
  await unlinkLine(link, token, "user_request");
  assert.equal(await count(), 0, "B137 unlink purges");
  assert.equal((await resolver(target())) === null, true, "B137 unlinked recipient resolves null");
});
test("B137 global identity revoke deletes the recipient", async () => {
  await event("follow"); const token = await steppedSession();
  await revokeLineIdentity(token, identity);
  assert.equal(await count(), 0, "B137 identity revoke purges");
});
for (const type of ["unfollow","block"]) {
  test(`B137 ${type} removes capture and stale follow cannot restore it`, async () => {
    const now = Date.now();
    await event("follow", raw, now - 2000); await hasRecipient("B137 friendship fixture");
    await event(type, raw, now);
    assert.equal(await count(), 0, `B137 ${type} purges`);
    await event("follow", raw, now - 1000);
    await event("message", raw, now + 1000);
    assert.equal(await count(), 0, "B137 blocked recipient cannot be restored by stale follow or message");
    await event("follow", raw, now + 2000); await hasRecipient("B137 new verified follow restores");
  });
}

test("B137 contact exit purges without requiring a link status change", async () => {
  await login(raw);
  await db.query("UPDATE contacts SET archived_at=now() WHERE id=$1", [contact]);
  assert.equal(await count(), 0, "B137 contact archive purges");
  assert.equal((await resolver(target())) === null, true, "B137 exited contact resolves null");
});
// The shared disposable DB can carry a pending/lease-linked unit binding for the seeded tenant from an
// earlier suite; unit_line_staff_tenant_guard then refuses the staff membership these cases need.
async function clearTenantUnitBindings() {
  await db.query("DELETE FROM app.unit_bindings WHERE org_id=$1 AND user_id=$2 AND status IN ('pending','lease_linked')", [ORG_ID, USERS.tenant]);
}
test("B137 staff membership removal preserves active portal bindings in both orgs", async () => {
  await login(raw);
  await db.query("UPDATE platform_settings SET value=$1 WHERE key='line_platform'", [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID,ORG2_ID] })]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('line_platform',true) WHERE id=$1", [ORG2_ID]);
  const otherContact = (await db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant", [ORG2_ID,USERS.tenant])).rows[0].id;
  // The seed links this contact on the shared channel; replace it, as beforeEach does for the first org.
  await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [otherContact]);
  const otherLink = (await db.query(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,login_identity_id,
    identity_verified_at,persona) VALUES($1,$2,$3,'linked',now(),$4,now(),'tenant') RETURNING id`, [ORG2_ID,otherContact,channel,identity])).rows[0].id;
  // The other org uses the same shared OA, but capture is explicitly scoped to its own URL.
  const body = JSON.stringify({ destination, events: [{ webhookEventId: randomUUID(), type: "message", timestamp: Date.now(), source: { userId: raw } }] });
  const post = createWebhookPost({ env, resolveSecret, transport: createCapturedLineTransport({ mode: "accepted" }) });
  const response = await post(new Request(`${origin}/api/line/webhook?org=${ORG2_ID}&channel=${channel}`, {
    method: "POST", headers: { "x-line-signature": createHmac("sha256", secret).update(body).digest("base64") }, body,
  }));
  assert.equal(response.status, 200, "B137 other org verified webhook accepted");
  const otherTarget = { orgId: ORG2_ID, contactId: otherContact, channelId: channel, linkId: otherLink };
  assert.equal((await resolver(otherTarget))?.to === raw, true, "B137 other org recipient captured");
  await clearTenantUnitBindings();
  const member = (await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active') RETURNING id", [ORG_ID,USERS.tenant])).rows[0].id;
  await db.query("UPDATE org_members SET status='removed' WHERE id=$1", [member]);
  assert.equal(await count(), 1, "B137 tenant capture retained after staff exit");
  assert.equal((await resolver(otherTarget))?.to === raw, true, "B137 org exit preserves separate org recipient");
  assert.equal((await resolver(target()))?.to === raw, true, "B137 tenant persona survives staff exit");
  await db.query("UPDATE org_members SET status='active' WHERE id=$1", [member]);
  assert.equal(await count(), 1, "B137 membership restoration leaves independent tenant row unchanged");
  await event("message"); await hasRecipient("B137 restored active membership verified event captures");
});

for (const operation of ["suspend","delete"]) {
  test(`B137 staff membership ${operation} leaves tenant capture eligible`, async () => {
    await login(raw);
    await clearTenantUnitBindings();
    const member = (await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active') RETURNING id", [ORG_ID,USERS.tenant])).rows[0].id;
    await db.query(operation === "suspend" ? "UPDATE org_members SET status='suspended' WHERE id=$1" : "DELETE FROM org_members WHERE id=$1", [member]);
    assert.equal(await count(), 1, `B137 membership ${operation} preserves tenant row`);
    const excluded = await db.query("SELECT EXISTS(SELECT 1 FROM app.b137_member_exits WHERE org_id=$1 AND user_id=$2) AS excluded", [ORG_ID, USERS.tenant]);
    assert.equal(excluded.rows[0].excluded, true, "B137 membership exit records scoped exclusion");
    // B033 has no staff link persona yet; this checks the existing gateway
    // refuses staff capture, not a captured-staff-row lifecycle.
    const staffCapture = await db.query("SELECT app.b137_recipient_save($1,$2,$3,$4,$5,$6,NULL,$7) AS n",
      [ORG_ID,channel,contact,"staff",providerUserHash(provider,raw,pepper),await sealed(),provider]);
    assert.equal(staffCapture.rows[0].n, 0, "B137 staff capture stays blocked");
    const eligibility = await db.query("SELECT app.b137_binding_active($1,$2,$3) AS active", [link, identity, providerUserHash(provider,raw,pepper)]);
    assert.equal(eligibility.rows[0].active, true, "B137 tenant remains eligible for capture and resolution");
    assert.equal((await resolver(target()))?.to === raw, true, "B137 tenant persona survives staff exit");
    await db.query("DELETE FROM app.b137_line_recipients WHERE link_id=$1", [link]);
    await event("message");
    await hasRecipient("B137 tenant capture still works after staff exit");
  });
}

test("B137 deactivating and re-verifying a channel requires new verified capture", async () => {
  await event("follow"); await hasRecipient("B137 channel lifecycle fixture");
  await db.query("UPDATE line_channels SET is_active=false WHERE id=$1", [channel]);
  assert.equal(await count(), 0, "B137 channel deactivation purges");
  assert.equal((await resolver(target())) === null, true, "B137 inactive channel resolves null");
  await db.query("UPDATE line_channels SET is_active=true WHERE id=$1", [channel]);
  await db.query("SELECT app.b033_channel_verify($1)", [channel]);
  assert.equal(await count(), 0, "B137 channel re-verification does not backfill");
  await event("message"); await hasRecipient("B137 fresh verified event after channel restoration");
});

test("B137 selecting an org-owned channel purges the former channel capture", async () => {
  await event("follow"); await hasRecipient("B137 channel reassignment fixture");
  const dedicated = (await db.query(`INSERT INTO line_channels(org_id,mode,display_name,line_provider_id,messaging_channel_id,
    messaging_channel_secret_ref,messaging_access_token_ref)
    VALUES($1,'org_owned','Local channel','local-provider',$2,'local-ref','local-token-ref') RETURNING id`, [ORG_ID,randomUUID()])).rows[0].id;
  await db.query("SELECT app.b033_channel_verify($1)", [dedicated]);
  await db.query("UPDATE organizations SET line_channel_id=$2 WHERE id=$1", [ORG_ID,dedicated]);
  assert.equal(await count(), 0, "B137 selected channel change purges");
  await db.query("UPDATE organizations SET line_channel_id=$2 WHERE id=$1", [ORG_ID,channel]);
  assert.equal(await count(), 0, "B137 switching back does not backfill");
});

test("B137 multi-user verified webhook batch preserves all event records", async () => {
  const timestamp = Date.now(), other = subject();
  const events = [raw,other,raw].map(userId => ({ webhookEventId: randomUUID(), type: "message", timestamp, source: { userId } }));
  const body = JSON.stringify({ destination, events });
  const transport = createCapturedLineTransport({ mode: "accepted" });
  const post = createWebhookPost({ env, resolveSecret, transport });
  const res = await post(new Request(`${origin}/api/line/webhook?org=${ORG_ID}&channel=${channel}`, {
    method: "POST", headers: { "x-line-signature": createHmac("sha256", secret).update(body).digest("base64") }, body,
  }));
  assert.equal(res.status, 200, "B137 multi-user batch accepted");
  const recorded = (await db.query("SELECT count(*)::int n FROM app.b033_webhook_events WHERE line_channel_id=$1 AND webhook_event_id=ANY($2::text[])",
    [channel,events.map(e => e.webhookEventId)])).rows[0].n;
  assert.equal(recorded, events.length, "B137 multi-user batch records every event");
  await hasRecipient("B137 multi-user batch captures live binding");
  assert.equal(transport.calls.length, 0, "B137 multi-user batch zero sends");
});

test("B137 recipient gateway has non-aborting capture and null-safe retention predicates", async () => {
  const body = async (name: string): Promise<string> => (await db.query(
    "SELECT prosrc FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname=$1", [name])).rows[0].prosrc;
  // Catalog-only check: staff LINE links are not yet part of the B033 schema.
  assert.match(await body("b137_exclude_member"), /AND l\.persona='staff'/, "B137 staff exit purges only the staff persona");
  assert.match(await body("b137_binding_active"), /l\.persona IS DISTINCT FROM 'staff' OR NOT EXISTS \(SELECT 1 FROM app\.b137_member_exits/, "B137 staff capture and read exclusion is staff-scoped");
  assert.match(await body("b137_recipient_save"), /EXCEPTION[\s\S]*WHEN OTHERS THEN RETURN 0/, "B137 capture failures are non-aborting");
  assert.match(await body("b137_link_purge"), /NEW\.is_friend IS NOT TRUE/, "B137 nullable link friendship purges");
  assert.match(await body("b137_identity_purge"), /NEW\.friend_state IS NOT TRUE/, "B137 nullable identity friendship purges");
  assert.match(await body("b137_owner_purge"), /NEW\.state IS DISTINCT FROM 'active'/, "B137 nullable owner state purges");
  assert.match(await body("b137_binding_active"), /o\.state IS DISTINCT FROM 'active'/, "B137 read rejects nullable owner state");
  const trigger = (await db.query("SELECT pg_get_triggerdef(oid) AS definition FROM pg_trigger WHERE tgname='b137_contact_purge'")).rows[0].definition;
  assert.match(trigger, /UPDATE OF[^\n]*org_id/, "B137 contact org reassignment covered");
  assert.match(await body("b137_vendor_purge"), /l\.org_id=NEW\.org_id AND l\.contact_id=NEW\.contact_id/, "B137 vendor reassignment covers destination scope");
  const memberTable = (await db.query("SELECT relrowsecurity AND NOT has_table_privilege('authenticated',oid,'SELECT,INSERT,UPDATE,DELETE') AND NOT has_table_privilege('anon',oid,'SELECT,INSERT,UPDATE,DELETE') AS private FROM pg_class WHERE oid='app.b137_member_exits'::regclass")).rows[0];
  assert.equal(memberTable.private, true, "B137 exclusion state is private");
});

test("B137 capture validates inputs and locks the organization before selecting a channel", async () => {
  const body: string = (await db.query(
    "SELECT prosrc FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname='b137_recipient_save'",
  )).rows[0].prosrc;
  assert.match(body, /PERFORM app\.lock_tables_nowait_retry\(ARRAY\['public\.line_channels','public\.org_members'\]::regclass\[\], 'SHARE'\);\s*(?:--[^\n]*\n\s*)*PERFORM 1 FROM public\.organizations WHERE id=p_org FOR SHARE NOWAIT;[\s\S]*?app\.b033_selected_channel\(p_org\)/,
    "B137 org selection change serializes with capture");
  assert.match(body, /IF p_org IS NULL[\s\S]*?p_recipient !~[^\n]*\s+OR p_hash IS NULL OR p_hash !~[^\n]*\s+THEN RETURN 0; END IF;\s*(?:--[^\n]*\n\s*)*PERFORM app\.lock_tables_nowait_retry\(ARRAY\['public\.line_channels','public\.org_members'\]::regclass\[\], 'SHARE'\);/,
    "B137 pure input validation precedes capture table locks");
});

test("B137 missing and legacy-only rows always resolve null; OFF performs zero sends", async () => {
  assert.equal((await resolver(target())) === null, true, "B137 ON missing row resolves null");
  assert.equal((await createLineRecipientResolver({}, resolveSecret)(target())) === null, true, "B137 OFF missing row resolves null");
  await db.query("UPDATE line_account_links SET login_identity_id=NULL,identity_verified_at=NULL,notification_opt_in=false,line_user_id=$2 WHERE id=$1", [link,raw]);
  assert.equal((await resolver(target())) === null, true, "B137 legacy-only link resolves null");
  const transport = createCapturedLineTransport({ mode: "accepted" });
  const run = await runLinePushes({ env: {}, transport, resolver });
  assert.equal(run.claimed, 0, "B137 flags OFF zero claims");
  assert.equal(transport.calls.length, 0, "B137 flags OFF zero sends");
  const cron = readFileSync("src/app/api/cron/line-push/route.ts", "utf8");
  // CoS 12/15: the route uses the production resolver and transport, behind runLinePushes' gates.
  assert.equal(/\b(transport|resolver)\s*:/.test(cron), false, "B137 cron injects no transport or resolver");
  // Platform ON without LINE_LIVE_TRANSPORT and an explicit monthly limit: the guard is not ready.
  const onRun = await runLinePushes({ env, transport, resolver });
  assert.equal(onRun.claimed, 0, "B137 guard not ready zero claims");
  assert.ok(onRun.runners.every(r => "skipped" in r && r.skipped === "guard_not_ready"), "B137 guard not ready skips every runner");
  assert.equal(transport.calls.length, 0, "B137 guard not ready zero sends");
});

test("B137 resolver rechecks current verification despite an inconsistent retained row", async () => {
  await event("follow"); await hasRecipient("B137 stale-row fixture");
  await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE id=$1", [link]);
  // Disposable owner fixture only: simulate stale retained data independently of production writers.
  await db.query("INSERT INTO app.b137_line_recipients(link_id,identity_id,provider_user_hash,recipient_id,provider_id) VALUES($1,$2,$3,$4,$5)",
    [link,identity,providerUserHash(provider,raw,pepper),await sealed(),provider]);
  assert.equal((await resolver(target())) === null, true, "B137 inactive binding resolves null despite stale row");
});

test("B137 revoked identity is null even if its recipient row remains", async () => {
  await event("follow");
  await db.query("UPDATE app.b033_line_identities SET status='revoked',unlinked_at=now() WHERE id=$1", [identity]);
  assert.equal(await count(), 0, "B137 direct identity deactivation purges");
  await db.query("INSERT INTO app.b137_line_recipients(link_id,identity_id,provider_user_hash,recipient_id,provider_id) VALUES($1,$2,$3,$4,$5)",
    [link,identity,providerUserHash(provider,raw,pepper),await sealed(),provider]);
  assert.equal((await resolver(target())) === null, true, "B137 revoked identity resolves null despite stale data");
});

test("B137 client roles have no table privileges or gateway execution", async () => {
  const table = "app.b137_line_recipients";
  const funcs = (await db.query("SELECT oid FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname LIKE 'b137_%'")).rows;
  assert.ok(funcs.length > 0, "B137 gateway catalog populated");
  const catalog = (await db.query("SELECT relrowsecurity,(SELECT count(*)::int FROM pg_policy WHERE polrelid=c.oid) policies FROM pg_class c WHERE oid=$1::regclass", [table])).rows[0];
  assert.equal(catalog.relrowsecurity, true, "B137 recipient RLS on");
  assert.equal(catalog.policies, 0, "B137 recipient has no policies");
  const grants = await db.query("SELECT has_table_privilege('service_role',$1,'SELECT,INSERT,UPDATE,DELETE') direct,has_function_privilege('service_role','app.b137_recipient_get(uuid,uuid,uuid,uuid)','EXECUTE') reader,has_function_privilege('service_role','app.b137_recipient_save(uuid,uuid,uuid,text,text,text,timestamptz,text)','EXECUTE') writer", [table]);
  assert.equal(grants.rows[0].direct, false, "B137 service has no direct table grant");
  assert.equal(grants.rows[0].reader && grants.rows[0].writer, true, "B137 service has scoped gateway access");
  for (const role of ["anon","authenticated"] as const) {
    for (const priv of ["SELECT","INSERT","UPDATE","DELETE"]) {
      const allowed = (await db.query("SELECT has_table_privilege($1,$2,$3) allowed", [role,table,priv])).rows[0].allowed;
      assert.equal(allowed, false, `B137 ${role} ${priv} catalog denied`);
    }
    for (const func of funcs) {
      const allowed = (await db.query("SELECT has_function_privilege($1,$2::oid,'EXECUTE') allowed", [role,func.oid])).rows[0].allowed;
      assert.equal(allowed, false, `B137 ${role} helper execution denied`);
    }
    for (const [operation, sql] of [
      ["SELECT", "SELECT link_id FROM app.b137_line_recipients"],
      ["INSERT", "INSERT INTO app.b137_line_recipients(link_id) VALUES(NULL)"],
      ["UPDATE", "UPDATE app.b137_line_recipients SET recipient_id=NULL"],
      ["DELETE", "DELETE FROM app.b137_line_recipients"],
    ]) {
      await db.query("BEGIN");
      let denied = false;
      try { await asApiRole(db, role); await db.query(sql); }
      catch (error) { denied = (error as { code?: string }).code === "42501"; }
      finally { await db.query("ROLLBACK"); }
      assert.equal(denied, true, `B137 ${role} ${operation} denied by database`);
    }
  }
});
