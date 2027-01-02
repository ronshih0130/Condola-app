// PLT-59-AC10 / PLT-74: joining by invitation with LINE never sets a password. Where LINE alone can't finish the join,
// everybody gets the same answer, nothing is written, and the invitation stays open for the join by Email.
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { Client } from "pg";
import { allowTestMail } from "../../tests/mail-env";
import { SHOWN_TERMS_FIELD } from "../lib/shown-terms";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { DEMO_PASSWORD } from "./demo-password";
import { acceptInvite, provisionAcceptedLogin, SESSION_COOKIE } from "./auth";
import { actionAcceptInviteV3 } from "./auth-actions";
import { buildStoredConsent } from "./consent";
import { cookieName } from "@/lib/cookie-names";
import { createLease } from "./domain";
import { resolveIdentity } from "./identity";
import { cancelJoin, joinVersionOn } from "./join-cancel";
import { connectLine } from "./line/test-connect-line";
import { useEmailBinding as setEmailBinding, type MailMessage } from "./mail";
import { tx } from "./db";
import { requireOrgScope } from "./org-guard";
import { PRIVACY_VERSION, TERMS_VERSION } from "./legal-versions";
import { inviteCardV3, leaseInviteCardsV3 } from "./invite-card";
import { joinCard } from "./join-card";
import { issuePortalInvite } from "./portal-invite";
import { ownerPropertyNames, tenantLeases } from "./queries";
import { directoryContactEditView, editDirectoryContact } from "./tenant-directory-edit";
import { insertTestAuthSession } from "./test-auth-session";
import type { Session } from "./types";
import { lineHash } from "./line/login-token";
import { createLineHandlers, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE } from "./line/login-routes";
import { randomProof } from "./line/login-link";
import { openPhoneReturn, phoneCookieNames, phoneReturnPrefix } from "./line/phone-return";
import { createLiffBootstrap } from "./line/bootstrap";
import { lineInviteEntry } from "./line/tenant-entry";
import { shownTerms } from "./shown-terms";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const origin = "https://app.condola.app", previousEnv = { ...process.env }, originalFetch = globalThis.fetch;
const secret = randomBytes(32).toString("hex"), pepper = randomBytes(32).toString("hex"), person = () => `U${randomBytes(16).toString("hex")}`;
let sub = person();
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
  assert.deepEqual([answer.status, answer.body], [409, { error: "contact_company", company }], "one answer for everybody");
  assert.deepEqual(await passwords(invitation.address), accounts);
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

for (const kind of ["tenant", "owner"] as const) for (const org of [ORG_ID, ORG2_ID])
 test(`PLT-76-AC13 a colleague at ${org === ORG_ID ? "the same company" : "another company"} doesn't join as ${kind} with LINE, and hears why only after the code`, async () => {
  const known = await account(PASSWORD), invitation = await invite(kind, known.email), flow = await start(invitation.token);
  await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [org, known.user]);
  await verified(flow);
  const asked = await sendCode(flow);
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  assert.ok(!JSON.stringify(asked.body).includes("staff_account"));
  const before = await written();
  for (let n = 0; n < 2; n++) { // The code stays good.
   const answer = await join(flow, { portalConsent: "true", emailCode: code() });
   assert.deepEqual([answer.status, answer.body], [409, { error: "staff_account", company }]);
   assert.doesNotMatch(answer.cookies, /condola_session=[^;]/);
  }
  assert.deepEqual(await written(), before);
  assert.deepEqual(await inviteState(invitation.id), { status: "pending", accepted_by: null });
  assert.match(await card(kind, flow), new RegExp(`data-staff-account="你目前使用的是管理方帳號，暫時無法用同一個帳號加入為${kind === "owner" ? "屋主" : "租客"}。請聯絡\\{company\\}更正邀請的 Email。更正後請使用新的邀請連結。"`));
 });
test("PLT-76-AC13 a tenant who joined with LINE and is a colleague since then doesn't join as an owner with that LINE", async () => {
 const known = `new.${randomUUID()}@example.test`, first = await invite("tenant", known);
 assert.equal((await join(await start(first.token), { portalConsent: "true" })).status, 200);
 const user = (await contactUser(first.contact))!;
 await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [ORG_ID, user]);
 const second = await invite("owner", known), flow = await start(second.token);
 await verified(flow);
 const before = await written();
 const answer = await join(flow, { portalConsent: "true" });
 assert.deepEqual([answer.status, answer.body], [409, { error: "staff_line", company }]);
 assert.deepEqual(await written(), before);
 const html = await card("owner", flow);
 assert.match(html, /data-staff-line="這個 LINE 已用於管理方帳號，暫時無法用來加入為屋主。請聯絡\{company\}更正邀請的 Email。更正後請使用新的邀請連結。"/);
});
test("PLT-76-AC13 a colleague's LINE opens an invitation for another Email: nothing is saved, and the same invitation joins by Email with a new account", async () => {
 const colleague = `new.${randomUUID()}@example.test`, first = await invite("owner", colleague);
 assert.equal((await join(await start(first.token), { portalConsent: "true" })).status, 200);
 const user = (await contactUser(first.contact))!;
 await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [ORG2_ID, user]);
 const second = await invite("tenant", `other.${randomUUID()}@example.test`), flow = await start(second.token);
 await verified(flow);
 const before = await written();
 const answer = await join(flow, { portalConsent: "true" });
 assert.deepEqual([answer.status, answer.body], [409, { error: "staff_line", company, linked: true }]);
 assert.deepEqual(await written(), before);
 assert.match(await card("tenant", flow), /data-staff-linked="這個 LINE 已用於管理方帳號，暫時無法用來加入為租客。請改用其他 Email 加入，邀請仍然有效。"/);
 // What the sentence says. The colleague's account and its LINE stay as they are.
 const own = async () => (await db.query("SELECT to_jsonb(i) AS line, (SELECT count(*)::int FROM org_members m WHERE m.user_id=i.user_id) AS jobs FROM app.b033_line_identities i WHERE i.user_id=$1", [user])).rows, was = await own();
 const byEmail = await acceptInvite(second.token, "", PASSWORD, PASSWORD, { ua: "local-test", ip: null });
 assert.ok(byEmail.ok, JSON.stringify(byEmail));
 assert.notEqual(await contactUser(second.contact), user);
 assert.deepEqual(await own(), was);
});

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

// ---- LINE itself refuses at the last step: who reads what, and what the company can do then ----
const jar = new Map<string, string>();
mock.method(nextHeaders, "cookies", async () => ({ get: (name: string) => jar.has(name) ? { value: jar.get(name) } : undefined,
 set: (name: string, value: string) => { if (value) jar.set(name, value); else jar.delete(name); }, delete: (name: string) => { jar.delete(name); } }));
mock.method(nextHeaders, "headers", async () => new Headers());
test.after(() => { mock.restoreAll(); });

type Company = { org: string; name: string; admin: Session };
/** Both companies as the app runs them: 3.0, LINE for tenants, and an administrator who is signed in. */
async function companies(): Promise<{ here: Company; there: Company }> {
 process.env.BRAND_V2 = "true";
 const at = async (org: string, userId: string): Promise<Company> => {
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"line_platform":true,"line_tenant_portal":true,"plt59_line_join":true,"brand_v2":true,"brand_v3":true,"tenant_directory_edit":true,"cotenant_portal_invite":true}'::jsonb WHERE id=$1`, [org]);
  const sessionId = await insertTestAuthSession(db, userId);
  return { org, name: (await db.query("SELECT name FROM organizations WHERE id=$1", [org])).rows[0].name, admin: { userId, sessionId, email: "staff@example.com", name: "Staff", kind: "staff", role: "admin", orgId: org, liveOrgId: org,
   environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("reconsent") } };
 };
 for (const key of ["line_platform", "line_tenant_portal", "plt59_line_join", "tenant_directory_edit"])
  await db.query("UPDATE platform_settings SET value=value||jsonb_build_object('enabled',true,'allowed_org_ids',$2::jsonb) WHERE key=$1", [key, JSON.stringify([ORG_ID, ORG2_ID])]);
 return { here: await at(ORG_ID, USERS.admin), there: await at(ORG2_ID, USERS.coastAdmin) };
}
/** A lease and its invitation, made by the app. */
async function lease(at: Company, email: string) {
 const property = randomUUID(), unit = randomUUID(), room = randomUUID();
 await db.query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,$3,'TW','TWD','Asia/Taipei')", [property, at.org, property]);
 await db.query("INSERT INTO units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'U','by_room')", [unit, at.org, property]);
 await db.query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,'R','suite')", [room, at.org, unit]);
 const made = await createLease(at.admin, { roomId: room, tenantName: "Fixture", tenantPhone: "+12025550101", tenantEmail: email, lineUserId: "", startDate: "2027-03-01", endDate: "2028-02-29",
  rentMajor: 9000, depositMonths: 2, depositReason: "", dueDay: 5, splitMethod: "even", periodStart: "2027-03-01", periodEnd: "2027-03-31", billTotalMajor: null, usageKwh: null, rateMajor: null,
  rateSource: "fixed_rate", overrideReason: "", subUsages: [], idempotencyKey: randomUUID() });
 const contact = (await db.query("SELECT contact_id::text AS id FROM lease_parties WHERE lease_id=$1 AND role='primary'", [made.leaseId])).rows[0].id as string;
 const link = async (rotate = false) => {
  const issued = await issuePortalInvite(at.admin, { kind: "tenant", contactId: contact, pageId: made.leaseId, leaseId: made.leaseId, rotate }, origin);
  assert.ok(!issued.activated);
  return issued.token;
 };
 return { at, lease: made.leaseId, contact, email, link };
}
type Rented = Awaited<ReturnType<typeof lease>>;
/** The pause between two mails is another test's question. */
const noPause = () => db.query("UPDATE app.plt59_email_codes SET sent_at=sent_at-interval '2 hours'");
/** The card in LINE up to its last press. `code`: the address has an account, so the card asks for the mail. */
async function byLine(token: string, withCode: boolean) {
 const flow = await start(token);
 await verified(flow);
 await noPause();
 if (withCode) assert.equal((await sendCode(flow)).status, 200);
 return { flow, press: () => join(flow, { portalConsent: "true", ...(withCode ? { emailCode: code() } : {}) }) };
}
/** The page for joining by Email, through its own action. */
async function byEmail(t: Parameters<typeof allowTestMail>[0], token: string, email: string, password: string, kept?: [string, string]) {
 let mailed = "";
 jar.clear(); allowTestMail(t, email);
 if (kept) jar.set(...kept);
 const lineReturn = kept ? { lineReturn: "line-" + kept[0].slice(phoneReturnPrefix().length) } : {};
 t.after(() => setEmailBinding(undefined));
 setEmailBinding({ send: async mail => { mailed = /(\d{6})/.exec(mail.text!)![1]; return { messageId: "test" }; } });
 await noPause();
 const press = async (fields: Record<string, string>) => {
  const form = new FormData();
  for (const [key, value] of Object.entries({ token, email, password, confirm: password, consent: "on", [SHOWN_TERMS_FIELD]: await shownTerms(), ...lineReturn, ...fields })) form.set(key, value);
  try { return await actionAcceptInviteV3(form) as Record<string, unknown>; } catch (error) {
   const to = /^NEXT_REDIRECT;[a-z]+;(.*);\d+;$/.exec((error as { digest?: string }).digest ?? "")?.[1];
   if (to === undefined) throw error;
   return to;
  }
 };
 return { send: () => press({ mode: "create", step: "send" }), join: () => press({ mode: "create", step: "join", code: mailed }), signIn: () => press({ mode: "signin" }) };
}
/** The leases this browser opens after joining at a company. */
async function sees(at: Company) {
 const user = (await db.query("SELECT user_id::text AS id FROM auth_sessions WHERE token_hash=$1 AND revoked_at IS NULL", [lineHash(jar.get(cookieName(SESSION_COOKIE)) ?? "")])).rows[0]?.id as string;
 assert.ok(user, "signed in");
 const who = await resolveIdentity(db, user, { preferredOrg: at.org, envCookie: null, path: "/t", portalCookie: null, leaseId: null });
 assert.deepEqual([who?.kind, who?.orgId], ["tenant", at.org]);
 return (await tenantLeases({ ...at.admin, ...who, userId: user, locale: "zh-TW", calendar: "gregorian" } as Session)).filter(row => row.org_id === at.org).map(row => row.lease_id); // The list goes over all companies.
}
async function cancel(home: Pick<Rented, "at" | "contact">) {
 const { admin } = home.at, version = (await tx(admin.userId, c => joinVersionOn(c, admin, home.contact), requireOrgScope(admin)))!;
 await cancelJoin(admin, { contactId: home.contact, version, reason: "Fixture", idempotencyKey: randomUUID() });
}
async function newAddress(home: Rented) {
 const { admin } = home.at, email = `second.${randomUUID()}@example.test`, view = await directoryContactEditView(admin, home.contact, "v3");
 assert.ok(view.state === "enabled", view.state);
 const saved = await editDirectoryContact(admin, { contactId: home.contact, requestId: randomUUID(), expected: view.expected, name: view.name, phone: view.phone ?? "", email }, "v3");
 assert.equal(saved.status, "recorded");
 return email;
}
/** The last press is refused, nothing is written, and the invitation stays good. */
async function refusedInLine(last: Awaited<ReturnType<typeof byLine>>, expected: Record<string, unknown>, others: string[] = []) {
 const before = await written(); delete before["audit_log"];
 const answer = await last.press();
 const { way, ...body } = answer.body;
 assert.deepEqual([answer.status, body], [409, expected]);
 assert.doesNotMatch(answer.cookies, /condola_session=[^;]/);
 const after = await written(); delete after["audit_log"];
 assert.deepEqual(after, before);
 const html = await card("tenant", last.flow);
 for (const other of others) assert.ok(!html.includes(other) && !JSON.stringify(answer.body).includes(other), "the other company isn't named");
 return { way, cookies: answer.cookies, answer: JSON.stringify(answer.body) };
}
const address = () => `rents.${randomUUID()}@example.test`;
const LINKED = { error: "identity_conflict", linked: true };

test("PLT-59-AC10 a tenant with a lease at two companies who joined the first with LINE: the second company's sentence, and a second Email joins", async t => {
 const { here, there } = await companies(), email = address(), first = await lease(there, email);
 assert.equal((await (await byLine(await first.link(), false)).press()).status, 200);
 const second = await lease(here, email);
 assert.notEqual(await contactUser(second.contact), await contactUser(first.contact), "the second lease has an account of its own");
 const token = await second.link();
 await refusedInLine(await byLine(token, false), { error: "contact_company", company: here.name }, [there.name]);
 // By Email the same address leads back to LINE.
 const same = await byEmail(t, token, email, PASSWORD);
 await same.send();
 assert.deepEqual(await same.join(), { step: "line", email });
 // What the company can do: another Email for the contact, and a new invitation.
 const other = await newAddress(second), next = await byEmail(t, await second.link(), other, PASSWORD);
 await next.send();
 assert.match(String(await next.join()), /^\/consent\/portal\?next=%2Ft/);
 assert.deepEqual(await sees(here), [second.lease]);
});

test("PLT-76-AC11 the same tenant with a password reads that Email works, and it does: code, password, the second company's lease", async t => {
 const { here, there } = await companies(), email = address(), first = await lease(there, email);
 const joined = await byEmail(t, await first.link(), email, PASSWORD);
 await joined.send();
 assert.match(String(await joined.join()), /^\/consent\/portal\?next=%2Ft/);
 const user = (await contactUser(first.contact))!;
 await connectLine(db, handlers, { user, org: there.org, contact: first.contact, idToken: jwt(), password: PASSWORD });
 const second = await lease(here, email), prepared = await contactUser(second.contact);
 assert.ok(prepared && prepared !== user, "the second lease has an account of its own");
 const token = await second.link();
 await refusedInLine(await byLine(token, false), LINKED, [there.name]);
 const page = await byEmail(t, token, email, PASSWORD);
 assert.equal((await page.send() as { step?: string }).step, "code");
 assert.deepEqual(await page.join(), { step: "exists", email });
 assert.match(String(await page.signIn()), /^\/consent\/portal\?next=%2Ft/);
 assert.equal(await contactUser(second.contact), user);
 assert.deepEqual(await sees(here), [second.lease]);
 assert.deepEqual(await sees(there), [first.lease]);
});

test("PLT-76-AC11 another person's LINE: the sentence about the other account", async () => {
 const { here, there } = await companies(), theirs = await lease(there, address());
 assert.equal((await (await byLine(await theirs.link(), false)).press()).status, 200);
 await refusedInLine(await byLine(await (await lease(here, address())).link(), false), LINKED, [there.name]);
});

test("PLT-59-AC10 a contact who has another LINE already: the company's sentence, and a new invitation after cancelling the join", async () => {
 const { here } = await companies(), home = await lease(here, address());
 assert.equal((await (await byLine(await home.link(), false)).press()).status, 200);
 sub = person();
 await refusedInLine(await byLine(await home.link(true), true), { error: "contact_company", company: here.name });
 await cancel(home);
 const answer = await (await byLine(await home.link(true), true)).press();
 assert.equal(answer.status, 200, JSON.stringify(answer.body));
});

test("PLT-59-AC10 a LINE that was disconnected everywhere, with a password: the card leads to the same invitation, and the person joins by Email", async t => {
 const { here } = await companies(), email = address(), home = await lease(here, email), joined = await byEmail(t, await home.link(), email, PASSWORD);
 await joined.send(); await joined.join();
 const user = (await contactUser(home.contact))!, { token } = await connectLine(db, handlers, { user, org: here.org, contact: home.contact, idToken: jwt(), password: PASSWORD });
 const revoked = await handlers.revoke(new Request(`${origin}/api/line/links/revoke`, { method: "POST", body: JSON.stringify({ csrf }), headers: { "Content-Type": "application/json", Origin: origin,
  Cookie: `${LINE_BROWSER_COOKIE}=${browser}; ${LINE_CSRF_COOKIE}=${csrf}; ${cookieName(SESSION_COOKIE)}=${token}` } }));
 assert.equal(revoked.status, 200, await revoked.clone().text());
 await cancel(home);
 const again = await home.link(true);
 const { way, cookies, answer } = await refusedInLine(await byLine(again, true), { error: "join_by_email", company: here.name });
 // The card's link, in the same browser: the address is private to it, and the invitation itself is nowhere to read.
 const slot = /^line-([a-f0-9]{24})$/.exec(String(way))![1], name = phoneCookieNames(slot).recovery;
 const kept = new RegExp(`${name}=([^;]+)`).exec(cookies)![1];
 assert.match(cookies, new RegExp(`${name}=[^;]+; Path=/;(?: Expires=[^;]+;)?[^,]*HttpOnly`, "i"));
 assert.ok(!answer.includes(again) && !cookies.includes(again));
 const opened = openPhoneReturn(slot, kept)!.token; // what the page behind the link puts into its form
 assert.equal(opened, again);
 const page = await byEmail(t, opened, email, PASSWORD, [name, kept]);
 assert.match(String(await page.signIn()), /^\/consent\/portal\?next=%2Ft/);
 assert.deepEqual(await sees(here), [home.lease]);
});

test("PLT-59-AC10 a LINE that was disconnected by hand, without a password: only the company can help", async t => {
 const { here } = await companies(), email = address(), home = await lease(here, email);
 assert.equal((await (await byLine(await home.link(), false)).press()).status, 200);
 await cancel(home);
 // What a disconnected LINE looks like. The person can't do it alone: that asks for a password.
 await db.query("UPDATE app.b033_line_identities SET status='revoked',unlinked_at=now() WHERE user_id=(SELECT id FROM auth.users WHERE lower(email)=$1)", [email]);
 const again = await home.link(true), { way, cookies } = await refusedInLine(await byLine(again, true), { error: "contact_company", company: here.name });
 assert.deepEqual([way, cookies.includes(phoneReturnPrefix())], [undefined, false]);
 const page = await byEmail(t, again, email, PASSWORD);
 await page.send();
 assert.deepEqual(await page.join(), { step: "company", email }, "by Email it is the company too");
});

// ---- PLT-74: owners join with LINE ----
/** A property of this owner. */
async function owns(contact: string, name: string, others: string[] = []) {
 const id = (await db.query("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID, name])).rows[0].id as string;
 for (const [n, owner] of [contact, ...others].entries()) await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,is_primary) VALUES($1,$2,$3,$4)", [ORG_ID, id, owner, n === 0]);
 return id;
}
/** An owner's record without an account, and its invitation. */
async function newOwner(email: string | null = address(), org = ORG_ID) {
 const contact = (await db.query("INSERT INTO contacts(org_id,is_owner,is_tenant,display_name,email) VALUES($1,true,false,'Fixture',$2) RETURNING id::text", [org, email])).rows[0].id as string;
 return { contact, email, ...await inviteOwner(contact, email, org) };
}
async function inviteOwner(contact: string, email: string | null, org = ORG_ID) {
 const token = randomProof(), id = randomUUID();
 await db.query("UPDATE invitations SET status='revoked' WHERE contact_id=$1 AND status='pending'", [contact]);
 await db.query(`INSERT INTO invitations(id,org_id,kind,contact_id,email,code_hash,status,expires_at,invited_by) VALUES($1,$2,'owner',$3,$4,$5,'pending',now()+interval '1 day',$6)`,
  [id, org, contact, email, lineHash(token), org === ORG_ID ? USERS.admin : USERS.coastAdmin]);
 return { token, id };
}
const AGREED = { portalConsent: "true" };
async function joinsAsOwner(token: string, fields: Record<string, unknown> = AGREED) {
 const flow = await start(token);
 await verified(flow);
 const answer = await join(flow, fields);
 assert.equal(answer.status, 200, JSON.stringify(answer.body));
 return answer;
}
/** Signing in with LINE, at a company and for a role. */
async function signIn(persona: Kind, org = ORG_ID) {
 const made = await handlers.flows(req("/api/line/flows", { purpose: "login", orgId: org, persona }));
 if (made.status !== 201) return { status: made.status, token: undefined };
 const answer = await handlers.session(req("/api/line/session", { flow: (await made.json() as { flow: string }).flow, idToken: jwt() }));
 return { status: answer.status, token: /condola_session=([^;,]+)/.exec(answer.headers.get("set-cookie") ?? "")?.[1] };
}
const identity = async (user: string, persona: Kind) => resolveIdentity(db, user, { preferredOrg: ORG_ID, envCookie: null, path: persona === "owner" ? "/o" : "/t", portalCookie: persona, leaseId: null });
/** The card is one sentence before anything is ticked, the server says the same, nothing is written, and the invitation stays good. */
async function companyOnly(invitation: { token: string; id: string }, flow: string, fields: Record<string, unknown> = AGREED) {
 const html = await card("owner", flow);
 assert.ok(html.includes(`<p id="line-status" role="status">請聯絡${company}。</p>`), html);
 assert.doesNotMatch(html, /<form|<input|<button/);
 const before = await written();
 for (const typed of [fields, {}, { ...fields, password: PASSWORD }]) {
  const answer = await join(flow, typed);
  assert.deepEqual([answer.status, answer.body], [409, { error: "contact_company", company }]);
  assert.doesNotMatch(answer.cookies, /condola_session=[^;]/);
 }
 assert.deepEqual(await written(), before);
 assert.equal((await inviteState(invitation.id)).status, "pending");
}
const byEmailToo = async (token: string) => {
 const joined = await acceptInvite(token, "", PASSWORD, PASSWORD, { ua: "local-test", ip: null });
 assert.ok(joined.ok, JSON.stringify(joined));
};

test("PLT-74-AC2 a new owner joins with LINE alone: the card says what they own, no password is set, and the consent has the texts that were shown", async () => {
 const owner = await newOwner();
 await owns(owner.contact, "Fixture A"); await owns(owner.contact, "Fixture B");
 assert.deepEqual(await lineInviteEntry(owner.token), { orgId: ORG_ID, persona: "owner" });
 const flow = await start(owner.token);
 await verified(flow);
 const html = await card("owner", flow);
 assert.ok(html.includes("屋主・Fixture A、Fixture B"), html);
 assert.doesNotMatch(html, /type="password"/);
 const before = await written();
 for (const typed of [{}, { password: PASSWORD }]) assert.equal((await join(flow, typed)).body.error, "consent_required");
 assert.deepEqual(await written(), before);
 // A password that comes along is ignored.
 const answer = await join(flow, { ...AGREED, password: PASSWORD });
 assert.deepEqual([answer.status, answer.body.next], [200, "/o/statements"], JSON.stringify(answer.body));
 const accounts = await passwords(owner.email!);
 assert.deepEqual(accounts.map(row => row.encrypted_password), [null]);
 assert.equal(await contactUser(owner.contact), accounts[0].id);
 assert.deepEqual((await db.query("SELECT source,terms_version,privacy_version FROM consents WHERE user_id=$1", [accounts[0].id])).rows, [{ source: "portal", terms_version: TERMS_VERSION, privacy_version: PRIVACY_VERSION }]);
 assert.equal((await identity(accounts[0].id, "owner"))?.kind, "owner");
 assert.equal((await signIn("owner")).status, 200, "from now on LINE is the login");
});

test("PLT-74-AC1 an owner whose address has an account joins with the code from its mail, and the account stays as it is", async () => {
 const known = await account(PASSWORD), owner = await newOwner(known.email), flow = await start(owner.token), accounts = await passwords(known.email);
 await verified(flow);
 const before = await written(); delete before["audit_log"];
 assert.equal((await join(flow, { ...AGREED, password: PASSWORD })).body.error, "email_code_required");
 assert.equal((await sendCode(flow)).status, 200);
 assert.equal((await join(flow, { ...AGREED, emailCode: code() === "000000" ? "111111" : "000000" })).status, 401);
 const after = await written(); delete after["audit_log"];
 assert.deepEqual(after, before);
 const answer = await join(flow, { ...AGREED, emailCode: code() });
 assert.equal(answer.status, 200, JSON.stringify(answer.body));
 assert.deepEqual([await contactUser(owner.contact), await passwords(known.email)], [known.user, accounts]);
});

test("PLT-74-AC4 an owner who can't join reads it before anything is ticked, and the invitation works by Email", async () => {
 // This LINE belongs to another account.
 const other = await newOwner();
 await joinsAsOwner(other.token);
 const next = await newOwner(), taken = await start(next.token);
 await verified(taken); await companyOnly(next, taken); await byEmailToo(next.token);
 // PLT-76-AC13: that account is a colleague's. The reason and the other way stand there before anything is ticked.
 const person2 = (await contactUser(other.contact))!;
 await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [ORG2_ID, person2]);
 const third = await newOwner(), colleague = await start(third.token);
 await verified(colleague);
 const before = await written(), html = await card("owner", colleague);
 assert.match(html, /這個 LINE 已用於管理方帳號，暫時無法用來加入為屋主。請改用其他 Email 加入，邀請仍然有效。/);
 assert.doesNotMatch(html, /name="portalConsent"/);
 const answer = await join(colleague, AGREED);
 assert.deepEqual([answer.status, answer.body], [409, { error: "staff_line", company, linked: true }]);
 assert.deepEqual(await written(), before);
 await byEmailToo(third.token);
 await db.query("DELETE FROM org_members WHERE user_id=$1", [person2]);
 // The account is another owner of this company already.
 const again = await newOwner(other.email), twice = await start(again.token);
 await verified(twice); await companyOnly(again, twice);
 // The record is connected with another LINE.
 const renewed = await inviteOwner(other.contact, other.email);
 sub = person();
 const second = await start(renewed.token);
 await verified(second); await companyOnly(renewed, second);
 // Nobody can send this person a code: the account was used, and its address was made up by the app.
 const used = await db.query("SELECT user_id::text AS id FROM contacts WHERE id=$1", [other.contact]);
 await db.query("UPDATE auth.users SET email='tenant+'||id||'@tenants.condola.app',last_sign_in_at=now() WHERE id=$1", [used.rows[0].id]);
 const minted = await inviteOwner(other.contact, null), closed = await start(minted.token);
 await verified(closed); await companyOnly(minted, closed);
});

test("PLT-74-AC4 an owner without an address on file is sent to the company, and the page offers no LINE", async () => {
 const owner = await newOwner(null);
 assert.equal(await lineInviteEntry(owner.token), null);
 const flow = await start(owner.token);
 await verified(flow); await companyOnly(owner, flow, { ...AGREED, email: "typed@example.test" });
});

for (const [name, off] of [
 ["the company has it off", () => db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"line_owner_portal":false}'::jsonb WHERE id=$1`, [ORG_ID])],
 ["the company isn't listed", () => db.query(`UPDATE platform_settings SET value=value||jsonb_build_object('allowed_org_ids',jsonb_build_array($1::text)) WHERE key='line_owner_portal'`, [ORG2_ID])],
 ["it is off everywhere", () => db.query(`UPDATE platform_settings SET value=value||'{"enabled":false}'::jsonb WHERE key='line_owner_portal'`)],
] as const) test(`PLT-74-AC5 LINE for owners, ${name}: the page offers no LINE, and a card that is open says who can help, only in its own browser`, async () => {
 const owner = await newOwner(), flow = await start(owner.token), untouched = await start(owner.token);
 await verified(flow);
 assert.match(await card("owner", flow), /屋主/);
 await off();
 assert.equal(await lineInviteEntry(owner.token), null);
 await companyOnly(owner, flow); await companyOnly(owner, untouched);
 // Another browser, and a new start, get what they always got.
 const own = [browser, csrf];
 browser = randomProof(); csrf = randomProof();
 const stranger = await join(flow, AGREED), made = await handlers.flows(req("/api/line/flows", { purpose: "invite", inviteToken: owner.token }));
 assert.ok(!JSON.stringify(stranger.body).includes(company) && stranger.status !== 409, JSON.stringify(stranger));
 assert.deepEqual([made.status, await made.json()], [404, { error: "not_found" }]);
 [browser, csrf] = own;
 await byEmailToo(owner.token);
});

test("PLT-74-AC5 with LINE off for the whole company nothing is said", async () => {
 const owner = await newOwner(), flow = await start(owner.token);
 await verified(flow);
 await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"line_platform":false}'::jsonb WHERE id=$1`, [ORG_ID]);
 const answer = await join(flow, AGREED);
 assert.deepEqual([answer.status, answer.body], [404, { error: "not_found" }]);
});

test("PLT-74-AC4 a tenant of the company joins as an owner too: a record of its own, and both sides open", async () => {
 const { here } = await companies(), home = await lease(here, address());
 await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"line_owner_portal\":true}'::jsonb WHERE id=$1", [ORG_ID]);
 assert.equal((await (await byLine(await home.link(), false)).press()).status, 200);
 const user = (await contactUser(home.contact))!, owner = await newOwner(home.email);
 await joinsAsOwner(owner.token); // It is this person's own LINE, so no code.
 assert.deepEqual([await contactUser(owner.contact), await contactUser(home.contact)], [user, user]);
 assert.deepEqual([(await identity(user, "owner"))?.kind, (await identity(user, "tenant"))?.kind], ["owner", "tenant"]);
 assert.deepEqual([(await signIn("owner")).status, (await signIn("tenant")).status], [200, 200]);
 assert.deepEqual((await db.query("SELECT contact_id::text AS contact,persona FROM line_account_links WHERE status='linked' AND contact_id=ANY($1::uuid[]) ORDER BY persona", [[owner.contact, home.contact]])).rows,
  [{ contact: owner.contact, persona: "owner" }, { contact: home.contact, persona: "tenant" }]);
});

test("PLT-74-AC1 two owners of one home: each invitation connects its own record, and each sees only their own homes", async () => {
 const one = await newOwner(), two = await newOwner();
 const shared = await owns(one.contact, "Shared", [two.contact]), first = await owns(one.contact, "First"), second = await owns(two.contact, "Second");
 const homes = async (contact: string) => {
  const user = (await contactUser(contact))!, sessionId = await insertTestAuthSession(db, user);
  return (await ownerPropertyNames({ userId: user, sessionId, email: "owner@example.test", name: "Fixture", kind: "owner", role: null, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null })).map(p => p.id).sort();
 };
 await joinsAsOwner(one.token);
 assert.equal(await contactUser(two.contact), null, "the other owner's record is as it was");
 assert.equal((await inviteState(two.id)).status, "pending");
 assert.deepEqual(await homes(one.contact), [shared, first].sort());
 sub = person();
 const flow = await start(two.token);
 await verified(flow);
 const html = await card("owner", flow);
 assert.ok(html.includes("屋主・Second、Shared") && !html.includes("First"), html);
 assert.equal((await join(flow, AGREED)).status, 200);
 assert.notEqual(await contactUser(two.contact), await contactUser(one.contact));
 assert.deepEqual(await homes(two.contact), [shared, second].sort());
 assert.deepEqual(await homes(one.contact), [shared, first].sort());
});

test("PLT-74-AC7 cancelling the join of an owner: this LINE opens nothing here any more, and the right person joins", async () => {
 const { here } = await companies(), owner = await newOwner();
 await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"line_owner_portal\":true}'::jsonb WHERE id=$1", [ORG_ID]);
 const joined = await joinsAsOwner(owner.token), session = /condola_session=([^;,]+)/.exec(joined.cookies)![1];
 assert.equal((await signIn("owner")).status, 200);
 await cancel({ at: here, contact: owner.contact });
 assert.deepEqual([await contactUser(owner.contact), (await signIn("owner")).token, (await signIn("tenant")).token], [null, undefined, undefined]);
 const left = (await db.query("SELECT user_id::text AS id FROM auth_sessions WHERE token_hash=$1", [lineHash(session)])).rows[0]?.id as string;
 assert.equal(await identity(left, "owner"), null, "the page that is still open has nothing to show either");
 // Somebody else, with their own LINE.
 const right = await inviteOwner(owner.contact, address());
 await db.query("UPDATE contacts SET email=(SELECT email FROM invitations WHERE id=$2) WHERE id=$1", [owner.contact, right.id]);
 sub = person();
 await joinsAsOwner(right.token);
 assert.equal((await signIn("owner")).status, 200);
});

test("PLT-59-AC10 an owner whose LINE was disconnected everywhere, with a password: the last step leads to the join by Email", async () => {
 const known = await account(PASSWORD), owner = await newOwner(known.email), flow = await start(owner.token);
 await verified(flow);
 assert.equal((await sendCode(flow)).status, 200);
 assert.equal((await join(flow, { ...AGREED, emailCode: code() })).status, 200);
 await db.query("UPDATE app.b033_line_identities SET status='revoked',unlinked_at=now() WHERE user_id=$1", [known.user]);
 await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE contact_id=$1", [owner.contact]);
 const again = await inviteOwner(owner.contact, known.email), next = await start(again.token);
 await verified(next); await noPause();
 assert.equal((await sendCode(next)).status, 200);
 const answer = await join(next, { ...AGREED, emailCode: code() });
 assert.deepEqual([answer.status, answer.body.error], [409, "join_by_email"]);
 // Without a password only the company can help, and the card says so at once.
 await db.query("UPDATE auth.users SET encrypted_password=NULL WHERE id=$1", [known.user]);
 await companyOnly(again, next);
});

test("PLT-74-AC7 an owner who joined with LINE alone has joined on the staff page: no invitation is offered; everybody who hasn't joined keeps theirs", async () => {
 const { here, there } = await companies();
 await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"line_owner_portal\":true}'::jsonb WHERE id=$1", [ORG_ID]);
 const staffCard = async (contact: string) => inviteCardV3(here.admin, { kind: "owner", contactId: contact });
 const state = async (contact: string) => (await staffCard(contact))?.state;
 const owner = await newOwner();
 assert.equal(await state(owner.contact), "pending", "invited, not joined");
 // LINE proved who it is, and the person stopped there.
 const flow = await start(owner.token);
 await verified(flow);
 assert.equal(await state(owner.contact), "pending");
 const stopped = await newOwner();
 await verified(await start(stopped.token));
 await db.query("UPDATE invitations SET status='revoked' WHERE id=$1", [stopped.id]);
 assert.deepEqual(await staffCard(stopped.contact), { state: "none", lapsed: true }, "a revoked invitation is no join");
 // The join itself.
 assert.equal((await join(flow, AGREED)).status, 200);
 assert.deepEqual((await passwords(owner.email!)).map(row => row.encrypted_password), [null]);
 assert.deepEqual(await staffCard(owner.contact), { state: "joined" });
 assert.equal((await joinCard(here.admin, owner.contact))?.joined?.method, "line");
 // A link that staff made while the page still said otherwise doesn't take the join back.
 await inviteOwner(owner.contact, owner.email);
 assert.deepEqual(await staffCard(owner.contact), { state: "joined" });
 // An invitation that ran out is no join either.
 const late = await newOwner();
 await db.query("UPDATE invitations SET created_at=now()-interval '9 days',expires_at=now()-interval '2 days' WHERE id=$1", [late.id]);
 assert.deepEqual(await staffCard(late.contact), { state: "none", lapsed: true });
 // An account on the record, without any invitation accepted.
 const messages = await newOwner(null);
 await db.query("UPDATE invitations SET status='revoked' WHERE id=$1", [messages.id]);
 await db.query("UPDATE contacts SET user_id=$2 WHERE id=$1", [messages.contact, (await account(null)).user]);
 assert.equal(await state(messages.contact), "none", "an account on the record is no join");
 // The same account and LINE at another company: nobody joined there.
 const user = (await contactUser(owner.contact))!;
 const abroad = (await db.query("INSERT INTO contacts(org_id,is_owner,is_tenant,display_name,user_id) VALUES($1,true,false,'Fixture',$2) RETURNING id::text", [ORG2_ID, user])).rows[0].id as string;
 assert.deepEqual(await inviteCardV3(there.admin, { kind: "owner", contactId: abroad }), { state: "none" }, "joined at another company");
 // A cancelled join is none.
 await cancel({ at: here, contact: owner.contact });
 assert.equal(await state(owner.contact), "none");
 assert.equal((await joinCard(here.admin, owner.contact))?.joined, null);
});

test("PLT-74-AC7 a tenant who joined with LINE alone has joined on the lease, also where room invitations are off", async () => {
 const { here } = await companies(), home = await lease(here, address());
 await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"room_invite_v1\":false}'::jsonb WHERE id=$1", [ORG_ID]);
 const link = await home.link();
 assert.deepEqual((await leaseInviteCardsV3(here.admin, home.lease))?.map(row => row.data.state), ["pending"]);
 assert.equal((await (await byLine(link, false)).press()).status, 200);
 assert.deepEqual((await passwords(home.email)).map(row => row.encrypted_password), [null]);
 assert.deepEqual(await leaseInviteCardsV3(here.admin, home.lease), []);
});

// ---- MGT-177-AC2: an invitation from a room, without an Email and before there is a lease ----
/** A free room and its invitation, made by the app as the room's sheet does it. */
async function fromRoom(at: Company, email = "") {
 await db.query("UPDATE platform_settings SET value=$1 WHERE key='room_invite_v1'", [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] })]);
 await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"room_invite_v1\":true}'::jsonb WHERE id=$1", [at.org]);
 const property = randomUUID(), unit = randomUUID(), room = randomUUID();
 await db.query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,$3,'TW','TWD','Asia/Taipei')", [property, at.org, property]);
 await db.query("INSERT INTO units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'U','by_room')", [unit, at.org, property]);
 await db.query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,'R','suite')", [room, at.org, unit]);
 const ask = async (more: Partial<Parameters<typeof issuePortalInvite>[1]> = {}) => {
  const issued = await issuePortalInvite(at.admin, { kind: "tenant", contactId: "", pageId: room, targetId: room, ...more }, origin);
  assert.ok(!issued.activated);
  return issued;
 };
 const first = await ask({ roomContact: { name: "Fixture", phone: "+886912000003", email } }), contact = first.contactId;
 const rent = async () => (await createLease(at.admin, { roomId: room, tenantContactId: contact, tenantName: "", tenantPhone: "", tenantEmail: "", lineUserId: "", startDate: "2027-03-01", endDate: "2028-02-29",
  rentMajor: 9000, depositMonths: 2, depositReason: "", dueDay: 5, splitMethod: "even", periodStart: "2027-03-01", periodEnd: "2027-03-31", billTotalMajor: null, usageKwh: null, rateMajor: null,
  rateSource: "fixed_rate", overrideReason: "", subUsages: [], idempotencyKey: randomUUID() })).leaseId;
 return { at, contact, token: first.token, again: (rotate = false) => ask({ contactId: contact, rotate, tenantPage: true }), rent };
}
/** The account of a contact: `used` once somebody signed in, or it has a password, LINE or an accepted invitation. */
const own = async (contact: string) => (await db.query(`SELECT c.user_id::text AS id, u.email LIKE '%@demo.condola.local' AS made_up,
  u.encrypted_password IS NOT NULL OR u.last_sign_in_at IS NOT NULL OR EXISTS(SELECT 1 FROM invitations i WHERE i.accepted_by=u.id)
   OR EXISTS(SELECT 1 FROM app.b033_line_identities i WHERE i.user_id=u.id) AS used
  FROM contacts c LEFT JOIN auth.users u ON u.id=c.user_id WHERE c.id=$1`, [contact])).rows[0] as { id: string | null; made_up: boolean | null; used: boolean | null };
const tenantsOf = async (at: Company) => (await db.query("SELECT count(*)::int AS n FROM contacts WHERE org_id=$1 AND is_tenant", [at.org])).rows[0].n as number;
const partiesOf = async (id: string) => (await db.query("SELECT contact_id::text AS contact FROM lease_parties WHERE lease_id=$1", [id])).rows;

test("MGT-177-AC2 a room invitation without an Email joins with LINE before there is a lease, and the lease afterwards keeps contact and account", async () => {
 const { here } = await companies(), home = await fromRoom(here), made = await own(home.contact), people = await tenantsOf(here);
 assert.deepEqual(await lineInviteEntry(home.token), { orgId: here.org, persona: "tenant" }, "the page offers LINE");
 assert.deepEqual([made.made_up, made.used], [true, false], "the account is there, and nobody has used it");
 const joined = await (await byLine(home.token, false)).press();
 assert.equal(joined.status, 200, JSON.stringify(joined.body));
 assert.deepEqual(await own(home.contact), { id: made.id, made_up: true, used: true });
 const leaseId = await home.rent();
 assert.deepEqual(await partiesOf(leaseId), [{ contact: home.contact }]);
 assert.equal((await own(home.contact)).id, made.id, "the lease keeps the account");
 assert.equal(await tenantsOf(here), people, "and makes no second contact");
 jar.clear(); jar.set(cookieName(SESSION_COOKIE), new RegExp(`${cookieName(SESSION_COOKIE)}=([^;]+)`).exec(joined.cookies)![1]);
 assert.deepEqual(await sees(here), [leaseId], "whoever joined sees the lease");
});

test("MGT-177-AC2 with the lease made first, the same link joins with LINE, with the same account", async () => {
 const { here } = await companies(), home = await fromRoom(here), made = await own(home.contact), leaseId = await home.rent();
 assert.deepEqual(await own(home.contact), { id: made.id, made_up: true, used: false });
 assert.equal((await (await byLine(home.token, false)).press()).status, 200);
 assert.deepEqual([(await own(home.contact)).id, await partiesOf(leaseId)], [made.id, [{ contact: home.contact }]]);
});

test("MGT-177-AC2 the same invitation joins by Email with an address of the tenant's own", async t => {
 const { here } = await companies(), home = await fromRoom(here), made = await own(home.contact), email = address();
 const next = await byEmail(t, home.token, email, PASSWORD);
 await next.send();
 assert.match(String(await next.join()), /^\/consent\/portal\?next=%2Ft/);
 assert.deepEqual(await own(home.contact), { id: made.id, made_up: false, used: true });
 assert.deepEqual((await passwords(email)).map(row => row.id), [made.id]);
 const leaseId = await home.rent();
 assert.deepEqual(await sees(here), [leaseId]);
});

test("MGT-177-AC2 an address of the tenant's that has an account already joins with that account", async t => {
 const { here } = await companies(), home = await fromRoom(here), { user, email } = await account(PASSWORD);
 const next = await byEmail(t, home.token, email, PASSWORD);
 assert.match(String(await next.signIn()), /^\/consent\/portal\?next=%2Ft/);
 assert.equal(await contactUser(home.contact), user);
 const leaseId = await home.rent();
 assert.deepEqual([await contactUser(home.contact), await sees(here)], [user, [leaseId]]);
});

test("MGT-177-AC2 an Email that staff add later belongs to the same unused account, and the new link joins with LINE", async () => {
 const { here } = await companies(), home = await fromRoom(here), made = await own(home.contact), { admin } = here;
 const view = await directoryContactEditView(admin, home.contact, "v3"), email = address();
 assert.ok(view.state === "enabled", view.state);
 assert.equal((await editDirectoryContact(admin, { contactId: home.contact, requestId: randomUUID(), expected: view.expected, name: view.name, phone: view.phone ?? "", email }, "v3")).status, "recorded");
 assert.deepEqual((await passwords(email)).map(row => row.id), [made.id]);
 const { token } = await home.again(true);
 assert.deepEqual(await lineInviteEntry(token), { orgId: here.org, persona: "tenant" });
 assert.equal((await (await byLine(token, false)).press()).status, 200);
 assert.equal((await own(home.contact)).id, made.id);
});

for (const rotate of [false, true]) test(`MGT-177-AC2 an invitation from before, still without an account: ${rotate ? "a new link" : "copying the same link again"} is enough`, async () => {
 const { here } = await companies(), home = await fromRoom(here);
 await db.query("UPDATE contacts SET user_id=NULL WHERE id=$1", [home.contact]);
 assert.equal(await lineInviteEntry(home.token), null);
 const { token } = await home.again(rotate);
 assert.equal(token === home.token, !rotate);
 assert.deepEqual(await lineInviteEntry(token), { orgId: here.org, persona: "tenant" });
 assert.deepEqual([(await own(home.contact)).made_up, (await own(home.contact)).used], [true, false]);
 assert.equal((await (await byLine(token, false)).press()).status, 200);
});

test("MGT-177-AC2 with an Email nothing is made ahead of the join", async () => {
 const { here } = await companies(), email = address(), home = await fromRoom(here, email);
 assert.equal(await contactUser(home.contact), null);
 assert.deepEqual(await passwords(email), []);
 assert.equal((await (await byLine(home.token, false)).press()).status, 200);
 assert.deepEqual((await passwords(email)).map(row => row.encrypted_password), [null]);
});
