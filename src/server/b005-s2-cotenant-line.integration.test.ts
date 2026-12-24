// B-005 S2a (Ron PR-075, PR-077; MGT-158-AC18): the LINE invite accept admits a co_tenant party whose contact is not
// archived, and still refuses an occupant, a guarantor, an archived contact and a foreign-org hint. Fixture as in
// b033-line-login-link.integration.test.ts (local verifier, no external HTTP).
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { lineHash } from "./line/login-token";
import { LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE } from "./line/login-routes";
import { randomProof } from "./line/login-link";
import { POST as flows } from "../app/api/line/flows/route";
import { POST as accept } from "../app/api/line/invites/accept/route";
import { shownTerms } from "./shown-terms";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const origin = "https://app.condola.app", secret = "local-login-secret", pepper = "local-identity-pepper";
const sub = `U${"b".repeat(32)}`;
let db: Client, clone: Awaited<ReturnType<typeof cloneTestDatabase>>, lease: string, browser: string, csrf: string;
const previousEnv = { ...process.env };
const originalFetch = globalThis.fetch;
function jwt() {
 const now = Math.floor(Date.now() / 1000);
 const raw = [{ alg: "HS256", typ: "JWT" }, { iss: "https://access.line.me", aud: "local-login", sub, iat: now - 1, exp: now + 300 }]
  .map(v => Buffer.from(JSON.stringify(v)).toString("base64url")).join(".");
 return `${raw}.${createHmac("sha256", secret).update(raw).digest("base64url")}`;
}
function req(path: string, body: Record<string, unknown>) {
 return new Request(`${origin}${path}`, { method: "POST",
  headers: { "Content-Type": "application/json", Origin: origin, Cookie: `${LINE_BROWSER_COOKIE}=${browser}; ${LINE_CSRF_COOKIE}=${csrf}` },
  body: JSON.stringify({ csrf, ...body }) });
}
async function party(role: "co_tenant" | "occupant" | "guarantor", archived = false) {
 const email = `s2a-line-${randomUUID().slice(0, 8)}@local.test`;
 const contact = (await db.query(`INSERT INTO contacts (org_id, is_tenant, display_name, email, locale, archived_at)
   VALUES ($1, true, $2, $3, 'zh-TW', CASE WHEN $4 THEN now() END) RETURNING id::text`, [ORG_ID, `S2a LINE ${role}`, email, archived])).rows[0].id as string;
 await db.query(`INSERT INTO lease_parties (org_id, lease_id, contact_id, role) VALUES ($1, $2, $3, $4::lease_party_role)`, [ORG_ID, lease, contact, role]);
 return { contact, email };
}
/** The invitation is inserted directly, so this proof does not depend on the issue writer's rule. */
async function invite(contact: string, email: string) {
 const token = randomProof(), id = randomUUID();
 await db.query(`INSERT INTO invitations(id,org_id,kind,contact_id,lease_id,email,code_hash,status,expires_at,invited_by)
  VALUES($1,$2,'tenant',$3,$4,$5,$6,'pending',now()+interval '1 day',$7)`, [id, ORG_ID, contact, lease, email, lineHash(token), USERS.admin]);
 return { id, token };
}
async function flowFor(token: string) {
 const res = await flows(req("/api/line/flows", { purpose: "invite", orgId: ORG_ID, persona: "tenant", inviteToken: token }));
 if (res.status !== 201) return { status: res.status, flow: "" };
 return { status: 201, flow: (await res.json()).flow as string };
}
async function acceptStatus(flow: string, extra: Record<string, unknown> = {}) {
 const res = await accept(req("/api/line/invites/accept", { flow, idToken: jwt(), consentTextKey: "line.binding.v1", portalConsent: "true", shownTerms: await shownTerms(), ...extra }));
 return res.status;
}
async function status(id: string) { return (await db.query("SELECT status FROM invitations WHERE id=$1", [id])).rows[0].status as string; }

test.before(async () => {
 clone = await cloneTestDatabase(); db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
 globalThis.fetch = async () => { throw new Error("External HTTP forbidden in B-005 S2a tests"); };
});
test.beforeEach(async () => {
 process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
 await resetAndSeed(); process.env.DEMO_MODE = "false";
 process.env.LINE_PLATFORM_ENABLED = "true";
 browser = randomProof(); csrf = randomProof();
 await db.query("UPDATE platform_settings SET value=$1 WHERE key='line_platform'", [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
 await db.query("UPDATE organizations SET feature_flags=feature_flags || '{\"line_platform\":true}'::jsonb WHERE id=$1", [ORG_ID]);
 // #324: explicit ON only within the disposable positive test fixture.
 await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"cotenant_portal_invite":true}'::jsonb WHERE id=$1`, [ORG_ID]);
 for (const p of ["tenant", "owner", "vendor"]) {
  const key = `line_${p}_portal`;
  await db.query("UPDATE platform_settings SET value=$2 WHERE key=$1", [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
 }
 await db.query("UPDATE platform_settings SET value=$1 WHERE key='plt59_line_join'", [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID], expires_at: "2099-01-01T00:00:00Z" })]);
 await db.query("UPDATE organizations SET feature_flags=feature_flags || '{\"plt59_line_join\":true}'::jsonb WHERE id=$1", [ORG_ID]);
 const channel = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
 await db.query("SELECT app.b033_liff_configure($1,'local-tenant','local-vendor','local-owner')", [channel]);
 await db.query("UPDATE line_channels SET login_channel_id='local-login',login_channel_secret_ref='local-ref' WHERE id=$1", [channel]);
 await db.query("SELECT app.b033_channel_verify($1)", [channel]);
 process.env.LINE_CHANNEL_SECRETS = JSON.stringify({ "local-ref": { secret, identityPepper: pepper, destination: "local-bot" } });
 const primary = (await db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2", [ORG_ID, USERS.tenant])).rows[0].id;
 lease = (await db.query("SELECT lease_id FROM lease_parties WHERE org_id=$1 AND contact_id=$2 AND role='primary'", [ORG_ID, primary])).rows[0].lease_id;
});
test.after(async () => { globalThis.fetch = originalFetch; await db?.end(); await clone?.cleanup();
 for (const key of ["DEMO_MODE", "ID_DOC_ENCRYPTION_KEY", "LINE_PLATFORM_ENABLED", "LINE_CHANNEL_SECRETS"]) {
  if (previousEnv[key] === undefined) delete process.env[key]; else process.env[key] = previousEnv[key];
 }
});

test("MGT-158-AC18 / PR-075 LINE accept: a co_tenant invitation links and is accepted (base answered 404)", async () => {
 const p = await party("co_tenant"), i = await invite(p.contact, p.email);
 const f = await flowFor(i.token);
 assert.equal(f.status, 201);
 assert.equal(await acceptStatus(f.flow), 200, "co_tenant accepted");
 assert.equal(await status(i.id), "accepted");
 assert.ok((await db.query("SELECT user_id FROM contacts WHERE id=$1", [p.contact])).rows[0].user_id, "contact bound");
});

test("MGT-158-AC18 LINE accept denials: occupant, guarantor and archived contact → 404; the invitation stays pending", async () => {
 for (const [role, archived] of [["occupant", false], ["guarantor", false], ["co_tenant", true]] as const) {
  const p = await party(role, archived), i = await invite(p.contact, p.email);
  const f = await flowFor(i.token);
  if (f.status === 201) assert.equal(await acceptStatus(f.flow), 404, `${role}${archived ? " archived" : ""}`);
  else assert.notEqual(f.status, 201);
  assert.equal(await status(i.id), "pending", `${role} invitation untouched`);
 }
});

test("MGT-158-AC18 LINE accept: a foreign-org hint on a co_tenant flow → 404, nothing accepted", async () => {
 const p = await party("co_tenant"), i = await invite(p.contact, p.email);
 const f = await flowFor(i.token);
 assert.equal(f.status, 201);
 assert.equal(await acceptStatus(f.flow, { orgId: ORG2_ID }), 404);
 assert.equal(await status(i.id), "pending");
});

test("#324 disabled co-tenant opt-in leaves the existing synthetic LINE invitation pending", async () => {
 const p = await party("co_tenant"), i = await invite(p.contact,p.email);
 const f = await flowFor(i.token);
 assert.equal(f.status,201);
 await db.query("UPDATE organizations SET feature_flags=feature_flags-'cotenant_portal_invite' WHERE id=$1",[ORG_ID]);
 const before = (await db.query("SELECT count(*)::text n FROM audit_log WHERE org_id=$1",[ORG_ID])).rows[0].n;
 const attemptsBefore=(await db.query("SELECT attempts FROM app.b033_line_flows WHERE flow_hash=$1",[lineHash(f.flow)])).rows[0].attempts;
 assert.notEqual((await flowFor(i.token)).status,201,"disabled opt-in cannot create a new invite flow");
 assert.equal(await acceptStatus(f.flow),404);
 assert.equal((await db.query("SELECT attempts FROM app.b033_line_flows WHERE flow_hash=$1",[lineHash(f.flow)])).rows[0].attempts,attemptsBefore);
 assert.equal(await status(i.id),"pending");
 assert.equal((await db.query("SELECT user_id FROM contacts WHERE id=$1",[p.contact])).rows[0].user_id,null);
 assert.equal((await db.query("SELECT count(*)::text n FROM audit_log WHERE org_id=$1",[ORG_ID])).rows[0].n,before);
});
