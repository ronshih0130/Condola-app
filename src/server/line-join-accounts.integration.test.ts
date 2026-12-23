// PLT-59-AC10 / PLT-74-AC5: joining by invitation with LINE never sets a password. Where LINE alone can't finish the join,
// everybody gets the same answer, nothing is written, and the invitation stays open for the join by Email.
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { DEMO_PASSWORD } from "./demo-password";
import { acceptInvite, provisionAcceptedLogin } from "./auth";
import type { MailMessage } from "./mail";
import { lineHash } from "./line/login-token";
import { createLineHandlers, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE } from "./line/login-routes";
import { randomProof } from "./line/login-link";
import { createLiffBootstrap } from "./line/bootstrap";
import { lineInviteEntry } from "./line/tenant-entry";
import { shownTerms } from "./shown-terms";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const origin = "https://app.condola.app", previousEnv = { ...process.env }, originalFetch = globalThis.fetch;
const secret = randomBytes(32).toString("hex"), pepper = randomBytes(32).toString("hex"), sub = `U${randomBytes(16).toString("hex")}`;
const mails: MailMessage[] = [];
const handlers = createLineHandlers({ sendJoinMail: async message => { mails.push(message); return { ok: true, messageId: "local", provider: "cloudflare" }; }, resolveSecret: async () => ({ secret, identityPepper: pepper, destination: "line-join-local" }) });
let db: Client, clone: Awaited<ReturnType<typeof cloneTestDatabase>>, browser: string, csrf: string, company: string;
type Kind = "tenant" | "owner";

function jwt() {
 const now = Math.floor(Date.now() / 1000);
 const raw = [{ alg: "HS256", typ: "JWT" }, { iss: "https://access.line.me", aud: "line-join-local", sub, iat: now - 1, exp: now + 300 }]
  .map(v => Buffer.from(JSON.stringify(v)).toString("base64url")).join(".");
 return `${raw}.${createHmac("sha256", secret).update(raw).digest("base64url")}`;
}
const req = (path: string, body?: Record<string, unknown>) => new Request(origin + path, { method: body ? "POST" : "GET",
 headers: { "Content-Type": "application/json", Origin: origin, Cookie: `${LINE_BROWSER_COOKIE}=${browser}; ${LINE_CSRF_COOKIE}=${csrf}` },
 ...(body ? { body: JSON.stringify({ ...body, csrf }) } : {}) });
/** The switch for joining with LINE alone. */
const HOUR = 3600_000;
async function joinSwitch(value: { enabled?: boolean; listed?: string; until?: number; company?: boolean } = {}) {
 await db.query("UPDATE platform_settings SET value=$1 WHERE key='plt59_line_join'", [JSON.stringify({ enabled: value.enabled ?? true,
  allowed_org_ids: [value.listed ?? ORG_ID], expires_at: new Date(value.until ?? Date.now() + HOUR).toISOString().replace(/\.\d+/, "") })]);
 await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('plt59_line_join',$2::boolean) WHERE id=$1", [ORG_ID, value.company ?? true]);
}
/** The other company: the tenant of one of its leases, with the switch on. */
async function elsewhere(user: string | null, email: string) {
 await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"line_platform":true,"line_tenant_portal":true,"plt59_line_join":true}'::jsonb WHERE id=$1`, [ORG2_ID]);
 for (const key of ["line_platform", "line_tenant_portal", "plt59_line_join"])
  await db.query("UPDATE platform_settings SET value=jsonb_set(value,'{allowed_org_ids}',$2::jsonb) WHERE key=$1", [key, JSON.stringify([ORG_ID, ORG2_ID])]);
 const party = (await db.query("SELECT contact_id::text AS contact, lease_id::text AS lease FROM lease_parties WHERE org_id=$1 AND role='primary' ORDER BY lease_id LIMIT 1", [ORG2_ID])).rows[0] as { contact: string; lease: string };
 await db.query("UPDATE contacts SET user_id=$2,email=$3 WHERE id=$1", [party.contact, user, email]);
 await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [party.contact]);
 const token = randomProof(), id = randomUUID();
 await db.query("UPDATE invitations SET status='revoked' WHERE contact_id=$1 AND status='pending'", [party.contact]);
 await db.query(`INSERT INTO invitations(id,org_id,kind,contact_id,lease_id,email,code_hash,status,expires_at,invited_by)
  VALUES($1,$2,'tenant',$3,$4,$5,$6,'pending',now()+interval '1 day',$7)`, [id, ORG2_ID, party.contact, party.lease, email, lineHash(token), USERS.coastAdmin]);
 return { id, token, contact: party.contact };
}
/** An account without a password that nobody has used. */
async function account(password: string | null = null) {
 const email = `made.${randomUUID()}.x@example.test`; // The card shows the first and the last letter.
 await db.query("BEGIN");
 const user = await provisionAcceptedLogin(db, { email, name: "Fixture", phone: null, password });
 await db.query("COMMIT");
 assert.ok(user);
 return { user, email };
}
const verified = async (flow: string) => { const response = await handlers.session(req("/api/line/session", { flow, idToken: jwt() })); assert.equal(response.status, 200, await response.clone().text()); };
const sendCode = async (flow: string) => { const response = await handlers.accept(req("/api/line/invites/accept", { flow, emailAction: "send" })); return { status: response.status, body: await response.json() as Record<string, unknown> }; };
const code = () => /(\d{6})/.exec(mails.at(-1)!.text)![1];
const contactUser = async (contact: string) => (await db.query("SELECT user_id::text AS id FROM contacts WHERE id=$1", [contact])).rows[0].id as string | null;
const contacts: Partial<Record<Kind, string>> = {};
/** An invitation. `email`: the contact has no account of its own, and staff entered this address. */
async function invite(kind: Kind, email?: string) {
 const contact = contacts[kind] ??= (await db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2", [ORG_ID, USERS[kind]])).rows[0].id as string;
 if (email) await db.query("UPDATE contacts SET user_id=NULL,email=$2 WHERE id=$1", [contact, email]);
 const lease = kind === "tenant" ? (await db.query("SELECT lease_id FROM lease_parties WHERE org_id=$1 AND contact_id=$2 AND role='primary'", [ORG_ID, contact])).rows[0].lease_id : null;
 const token = randomProof(), id = randomUUID(), address = (await db.query("SELECT email FROM contacts WHERE id=$1", [contact])).rows[0].email as string;
 await db.query("UPDATE invitations SET status='revoked' WHERE contact_id=$1 AND status='pending'", [contact]);
 await db.query(`INSERT INTO invitations(id,org_id,kind,contact_id,lease_id,email,code_hash,status,expires_at,invited_by)
  VALUES($1,$2,$3,$4,$5,$6,$7,'pending',now()+interval '1 day',$8)`, [id, ORG_ID, kind, contact, lease, address, lineHash(token), USERS.admin]);
 return { id, token, contact, address, kind };
}
const start = async (token: string) => {
 const response = await handlers.flows(req("/api/line/flows", { purpose: "invite", inviteToken: token }));
 assert.equal(response.status, 201, await response.clone().text());
 return (await response.json() as { flow: string }).flow;
};
const join = async (flow: string, fields: Record<string, unknown> = {}) => {
 const response = await handlers.accept(req("/api/line/invites/accept", { flow, idToken: jwt(), consentTextKey: "line.binding.v1", shownTerms: await shownTerms(), ...fields }));
 return { status: response.status, body: await response.json() as Record<string, unknown>, cookies: response.headers.get("set-cookie") ?? "" };
};
const card = async (kind: Kind, flow: string) => (await createLiffBootstrap(kind)(req(`/${kind === "owner" ? "o" : "t"}/liff?flow=${flow}`))).text();
/** Everything a join writes. The counters of attempts and the time of LINE's last answer are left out. */
async function written() {
 const out: Record<string, unknown> = {};
 for (const table of ["auth.users", "profiles", "contacts", "invitations", "app.b033_line_identities", "line_account_links", "auth_sessions", "consents", "audit_log", "app.proved_emails", "app.b033_line_flows"])
  out[table] = (await db.query(`SELECT count(*)::int AS n, md5(coalesce(string_agg(row,'|' ORDER BY row),'')) AS sum FROM (SELECT (to_jsonb(t)-'attempts'-'verified_at')::text AS row FROM ${table} t) x`)).rows[0];
 return out;
}
const passwords = async (address: string) => (await db.query("SELECT id::text, encrypted_password FROM auth.users WHERE lower(email)=lower($1)", [address])).rows;

test.before(async () => {
 clone = await cloneTestDatabase(); db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
 globalThis.fetch = async () => { throw new Error("no request leaves this test"); };
});
test.beforeEach(async () => {
 process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); process.env.DEMO_MODE = "false";
 process.env.LINE_PLATFORM_ENABLED = "true"; process.env.ESIGN_EMAIL_SECRET = randomBytes(32).toString("hex"); mails.length = 0; browser = randomProof(); csrf = randomProof();
 for (const key of ["line_platform", "line_tenant_portal", "line_owner_portal"]) {
  await db.query("UPDATE platform_settings SET value=$2 WHERE key=$1", [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
 }
 const channel = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
 await db.query("SELECT app.b033_liff_configure($1,'join-tenant','join-vendor','join-owner')", [channel]);
 await db.query("UPDATE line_channels SET login_channel_id='line-join-local',login_channel_secret_ref='LINE_JOIN_TEST_SECRET_REF' WHERE id=$1", [channel]);
 await db.query("SELECT app.b033_channel_verify($1)", [channel]);
 await db.query("DELETE FROM line_account_links WHERE org_id=$1", [ORG_ID]);
 await db.query("DELETE FROM portal_invite_attempts");
 delete contacts.tenant; delete contacts.owner;
 company = (await db.query("SELECT name FROM organizations WHERE id=$1", [ORG_ID])).rows[0].name;
 await joinSwitch();
});
test.after(async () => {
 globalThis.fetch = originalFetch; await db?.end(); await clone?.cleanup();
 for (const key of ["DEMO_MODE", "ID_DOC_ENCRYPTION_KEY", "LINE_PLATFORM_ENABLED", "ESIGN_EMAIL_SECRET"]) {
  if (previousEnv[key] === undefined) delete process.env[key]; else process.env[key] = previousEnv[key];
 }
});

const CASES: { name: string; kind: Kind; set: () => Promise<unknown> }[] = [
 { name: "owner", kind: "owner", set: () => joinSwitch() },
 { name: "tenant, the switch is off", kind: "tenant", set: () => joinSwitch({ enabled: false }) },
 { name: "tenant, the company has it off", kind: "tenant", set: () => joinSwitch({ company: false }) },
 { name: "tenant, the company isn't listed", kind: "tenant", set: () => joinSwitch({ listed: ORG2_ID }) },
 { name: "tenant, the end date has passed", kind: "tenant", set: () => joinSwitch({ until: Date.now() - HOUR }) },
];
const PASSWORD = "Synthetic1234";
/** The server's own answer, called directly, with every body a page may send. */
async function refused(invitation: Awaited<ReturnType<typeof invite>>, typed: string[]) {
 const flow = await start(invitation.token), before = await written(), accounts = await passwords(invitation.address);
 for (const fields of [...typed.map(password => ({ password })), ...typed.map(password => ({ password, portalConsent: "true" })), {}, { portalConsent: "true" }]) {
  await db.query("DELETE FROM app.b033_line_limits"); await db.query("UPDATE app.b033_line_flows SET attempts=0 WHERE flow_hash=$1", [lineHash(flow)]); // The number of attempts is another test's question.
  const answer = await join(flow, fields);
  assert.deepEqual(await passwords(invitation.address), accounts, "joining with LINE sets no password");
  assert.deepEqual([answer.status, answer.body], [409, { error: "contact_company", company }]);
  assert.doesNotMatch(answer.cookies, /condola_session=[^;]/);
 }
 assert.deepEqual(await written(), before, "nothing is written");
 return flow;
}

for (const { name, kind, set } of CASES) {
 test(`PLT-59-AC10 ${name}: without an account, LINE creates none, and the invitation is still good`, async () => {
  const invitation = await invite(kind, `new.${randomUUID()}@example.test`); await set();
  await refused(invitation, [PASSWORD, DEMO_PASSWORD]);
  assert.deepEqual(await passwords(invitation.address), []);
  // The same invitation, by Email.
  const byEmail = await acceptInvite(invitation.token, "", PASSWORD, PASSWORD, { ua: "local-test", ip: null });
  assert.ok(byEmail.ok, JSON.stringify(byEmail));
 });

 test(`PLT-59-AC10 ${name}: whoever has an account keeps it as it is`, async () => {
  const own = await invite(kind); await set();
  await refused(own, [DEMO_PASSWORD, PASSWORD]);
  // The address belongs to a member of staff, and to somebody without a password.
  const staff = (await db.query("SELECT email FROM auth.users WHERE id=$1", [USERS.admin])).rows[0].email as string;
  await refused(await invite(kind, staff), [DEMO_PASSWORD, PASSWORD]);
  await db.query("UPDATE auth.users SET encrypted_password=NULL WHERE id=$1", [USERS[kind]]);
  await refused(await invite(kind, (await db.query("SELECT email FROM auth.users WHERE id=$1", [USERS[kind]])).rows[0].email), [PASSWORD]);
 });

 test(`PLT-59-AC10 ${name}: the page offers no LINE, and the card in LINE is one sentence for everybody`, async () => {
  const cards: string[] = [];
  for (const email of [undefined, `new.${randomUUID()}@example.test`]) {
   const invitation = await invite(kind, email), flow = await start(invitation.token);
   await set();
   assert.equal(await lineInviteEntry(invitation.token), null);
   const html = await card(kind, flow);
   assert.ok(html.includes(`<p id="line-status" role="status">請聯絡${company}。</p>`), html);
   assert.doesNotMatch(html, /<form|<input|password/);
   cards.push(html.replaceAll(flow, "FLOW").replaceAll(csrf, "CSRF"));
   await joinSwitch();
  }
  assert.equal(cards[0], cards[1]);
 });
}

test("PLT-59-AC7 a tenant whose company has the switch on still joins with LINE alone, and no password is set", async () => {
 const invitation = await invite("tenant", `new.${randomUUID()}@example.test`);
 assert.deepEqual(await lineInviteEntry(invitation.token), { orgId: ORG_ID, persona: "tenant" });
 const flow = await start(invitation.token);
 // A password that comes along is ignored.
 const answer = await join(flow, { password: PASSWORD, portalConsent: "true" });
 assert.equal(answer.status, 200, JSON.stringify(answer.body));
 assert.deepEqual((await passwords(invitation.address)).map(row => row.encrypted_password), [null]);
});

/** Until the right code is typed, whatever the address is. */
async function untilTheCode(email: string) {
 const invitation = await invite("tenant", email), flow = await start(invitation.token), heard: unknown[] = [];
 await verified(flow);
 const before = await written();
 delete before["audit_log"]; // What was tried is on record for every address.
 heard.push(await card("tenant", flow), await join(flow, { portalConsent: "true" }), await sendCode(flow), await card("tenant", flow));
 for (const typed of [undefined, "", code() === "000000" ? "111111" : "000000"]) heard.push(await join(flow, { portalConsent: "true", ...(typed === undefined ? {} : { emailCode: typed }) }));
 const after = await written();
 delete after["audit_log"];
 assert.deepEqual(after, before);
 const told = JSON.stringify(heard).replaceAll(flow, "FLOW").replaceAll(csrf, "CSRF").replace(/\d+ 秒後/g, "N 秒後").replace(/("resendAt\\*":)\d+/g, "$1N");
 return { invitation, flow, told };
}
const inviteState = async (id: string) => (await db.query("SELECT status,accepted_by FROM invitations WHERE id=$1", [id])).rows[0];

test("PLT-59-AC7 an account that waits for another company's invitation says so only after the right code, and nothing is written", async () => {
 const other = (await db.query("SELECT name FROM organizations WHERE id=$1", [ORG2_ID])).rows[0].name as string;
 const ordinary = await untilTheCode((await account(PASSWORD)).email);
 const waiting = await account();
 await elsewhere(waiting.user, waiting.email);
 const here = await untilTheCode(waiting.email);
 assert.equal(here.told, ordinary.told);

 const before = await written();
 for (let n = 0; n < 2; n++) { // The code stays good.
  const answer = await join(here.flow, { portalConsent: "true", emailCode: code() });
  assert.deepEqual([answer.status, answer.body], [409, { error: "cannot_join", company }]);
  assert.doesNotMatch(answer.cookies, /condola_session=[^;]/);
 }
 assert.deepEqual(await written(), before, "not even a line in the record of the inviting company");
 assert.deepEqual(await inviteState(here.invitation.id), { status: "pending", accepted_by: null });
 const html = await card("tenant", here.flow);
 assert.match(html, /data-cannot-join="目前無法用這個 Email 加入，請聯絡\{company\}。"/);
 assert.ok(!html.includes(other) && !here.told.includes(other));

 // Everybody else joins with the code.
 const known = await account(PASSWORD), next = await untilTheCode(known.email), answer = await join(next.flow, { portalConsent: "true", emailCode: code() });
 assert.equal(answer.status, 200, JSON.stringify(answer.body));
 assert.equal(await contactUser(next.invitation.contact), known.user);
});

for (const way of ["LINE", "Email"] as const) {
 test(`PLT-59-AC7 the account's own invitation by ${way} first, then the second company's with LINE`, async () => {
  const { user, email } = await account(), own = await elsewhere(user, email);
  if (way === "LINE") {
   const joined = await join(await start(own.token), { portalConsent: "true" });
   assert.equal(joined.status, 200, JSON.stringify(joined.body));
  } else {
   const joined = await acceptInvite(own.token, "", PASSWORD, PASSWORD, { ua: "local-test", ip: null });
   assert.ok(joined.ok, JSON.stringify(joined));
  }
  assert.equal((await inviteState(own.id)).accepted_by, user);

  const second = await invite("tenant", email), flow = await start(second.token);
  await verified(flow);
  if (way === "Email") assert.equal((await sendCode(flow)).status, 200);
  const answer = await join(flow, { portalConsent: "true", ...(way === "Email" ? { emailCode: code() } : {}) });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual([await contactUser(own.contact), await contactUser(second.contact)], [user, user]);
 });
}

test("PLT-59-AC10 the end date passes while the card is open: the same sentence, and nothing is written", async () => {
 const NEW = `new.${randomUUID()}@example.test`;
 for (const address of [NEW, (await account(PASSWORD)).email]) {
  await joinSwitch();
  const invitation = await invite("tenant", address), flow = await start(invitation.token);
  await verified(flow);
  if (address !== NEW) assert.equal((await sendCode(flow)).status, 200);
  assert.doesNotMatch(await card("tenant", flow), /請聯絡[^{]*。<\/p>/, "the card is open and leads on");
  await joinSwitch({ until: Date.now() - 1000 });
  const before = await written();
  for (const answer of [await join(flow, { portalConsent: "true", ...(address === NEW ? {} : { emailCode: code() }) }), await sendCode(flow)])
   assert.deepEqual([answer.status, answer.body], [409, { error: "contact_company", company }]);
  assert.deepEqual(await written(), before);
  assert.ok((await card("tenant", flow)).includes(`<p id="line-status" role="status">請聯絡${company}。</p>`));
  assert.equal(await lineInviteEntry(invitation.token), null);
 }
});

test("PLT-59-AC10 a tenant without an address and without an account isn't sent to LINE", async () => {
 const invitation = await invite("tenant", `new.${randomUUID()}@example.test`);
 await db.query("UPDATE invitations SET email=NULL WHERE id=$1", [invitation.id]);
 await db.query("UPDATE contacts SET email=NULL WHERE id=$1", [invitation.contact]);
 assert.equal(await lineInviteEntry(invitation.token), null);
 const flow = await start(invitation.token);
 await verified(flow);
 const html = await card("tenant", flow);
 assert.ok(html.includes(`<p id="line-status" role="status">請聯絡${company}。</p>`), html);
 assert.doesNotMatch(html, /<form|<input/);
 const before = await written(), answer = await join(flow, { email: "typed@example.test", password: PASSWORD, portalConsent: "true" });
 assert.deepEqual([answer.status, answer.body], [409, { error: "contact_company", company }]);
 assert.deepEqual(await written(), before);
});

test("PLT-59-AC10 one LINE account is a tenant of a company once: a second contact is sent to the company", async () => {
 const { user, email } = await account(PASSWORD);
 await db.query("UPDATE contacts SET user_id=$2 WHERE id=(SELECT id FROM contacts WHERE org_id=$1 AND is_tenant AND user_id=$3)", [ORG_ID, user, USERS.tenant2]);
 const invitation = await invite("tenant", email), flow = await start(invitation.token);
 await verified(flow);
 assert.equal((await sendCode(flow)).status, 200);
 const before = await written(), answer = await join(flow, { portalConsent: "true", emailCode: code() });
 assert.deepEqual([answer.status, answer.body], [409, { error: "contact_company", company }]);
 assert.deepEqual(await written(), before);
});
