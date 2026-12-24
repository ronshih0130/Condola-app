// The text changes between showing and sending: what is stored, through the real actions, on real PostgreSQL.
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { Client } from "pg";
import { allowTestMail } from "../../tests/mail-env";
import { cookieName } from "@/lib/cookie-names";
import { SHOWN_TERMS_FIELD } from "../lib/shown-terms";
import { SESSION_COOKIE } from "./auth";
import { actionAcceptInviteV3 } from "./auth-actions";
import { brand, facts, fixture, password } from "./b005-s2b-test-fixture";
import { buildStoredConsent } from "./consent";
import { actionAcceptPortalConsent, actionAcceptReconsent } from "./consent-actions";
import { svc } from "./db";
import { ORG_ID, USERS } from "./ids";
import { useEmailBinding as setEmailBinding } from "./mail";
import { readPartnerStateOn, recordPartnerConsentOn, type PartnerRuntime } from "./partner-consent";
import { partnerTestRuntime, shownBy } from "./partner-consent-test-fixture";
import { resetAndSeed } from "./seed";
import { sessionTokenHash } from "./session";
import { shownTerms } from "./shown-terms";
import { createFirm } from "./signup";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const saved = { ...process.env }, text = readFileSync("content/legal/privacy.md", "utf8");
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, token = "";
/** What the browser keeps between two presses. Only the join by Email has one. */
let kept: Map<string, string> | null = null;
mock.method(nextHeaders, "cookies", async () => ({
  get: (name: string) => name === cookieName(SESSION_COOKIE) && token ? { value: token } : name === "condola_env" ? { value: "live" } : kept?.has(name) ? { value: kept.get(name) } : undefined,
  set: (name: string, value: string) => { kept?.set(name, value); }, delete: (name: string) => { kept?.delete(name); },
}));
mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/consent" }));

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  await resetAndSeed();
  await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"cotenant_portal_invite":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  await db.query(`INSERT INTO platform_settings(key,value,description) VALUES('design_partner_consent_gate','"on"','test')
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
  await brand(true);
});
test.after(async () => {
  await db?.end();
  await clone?.cleanup();
  mock.restoreAll();
  for (const key of ["ID_DOC_ENCRYPTION_KEY"]) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
});

/** Where a call sends the browser, or what it gives back to the form. */
async function answer(run: Promise<unknown>): Promise<unknown> {
  try { return await run; } catch (error) {
    const to = /^NEXT_REDIRECT;[a-z]+;(.*);\d+;$/.exec((error as { digest?: string }).digest ?? "")?.[1];
    if (to === undefined) throw error;
    return to;
  }
}
const other = "0".repeat(64);
/** What a page sends that was opened before the privacy policy changed. */
const earlier = async () => `${(await shownTerms()).split(".")[0]}.${other}`;
const form = (values: Record<string, string>) => { const data = new FormData(); for (const [k, v] of Object.entries(values)) data.set(k, v); return data; };
const signIn = async (userId: string) => {
  token = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [randomUUID(), userId, sessionTokenHash(token)]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,now(),'old','old','reconsent')", [userId]);
};
const accepted = async (userId: string) => (await db.query<{ source: string }>(
  "SELECT source FROM consents WHERE user_id=$1 AND terms_version<>'old' AND recorded_at >= (SELECT max(recorded_at) FROM consents WHERE user_id=$1 AND terms_version='old')", [userId])).rows.map(row => row.source);

for (const [who, userId, action, page, home, source] of [
  ["staff", USERS.manager, actionAcceptReconsent, "/consent?", "/m/properties", "reconsent"],
  ["a tenant", USERS.tenant, actionAcceptPortalConsent, "/consent/portal?", "/t", "portal"],
] as const) {
  test(`${who} asked again: another text saves nothing, the second click with the current one works at once`, async () => {
    await signIn(userId);
    const send = async (shown?: string) => answer(action(form({ next: home, consent: "on", ...(shown === undefined ? {} : { [SHOWN_TERMS_FIELD]: shown }) })));
    const refusal = await send(await earlier());
    assert.deepEqual(refusal, { change: "privacy", shown: await shownTerms() });
    assert.equal(await send(), `${page}next=${encodeURIComponent(home)}&error=terms`, "a page from before this check");
    assert.deepEqual(await accepted(userId), []);
    assert.equal(await send((refusal as { shown: string }).shown), home);
    assert.deepEqual(await accepted(userId), [source]);
    // Sent once more by a page that is still open: they have accepted, so they go on, and nothing is added.
    assert.equal(await send(await shownTerms()), home);
    assert.equal(await send(await earlier()), home);
    assert.deepEqual(await accepted(userId), [source]);
  });
}

test("a tenant joins by Email: a refusal reads and writes nothing, costs no attempt, and the same link then works", async (t) => {
  token = "";
  const secret = process.env.ESIGN_EMAIL_SECRET;
  process.env.ESIGN_EMAIL_SECRET = randomBytes(32).toString("hex");
  allowTestMail(t);
  t.after(() => {
    kept = null;
    setEmailBinding(undefined);
    if (secret === undefined) delete process.env.ESIGN_EMAIL_SECRET; else process.env.ESIGN_EMAIL_SECRET = secret;
  });
  for (const kind of ["tenant", "owner"] as const) {
    const invite = await fixture(kind), before = await facts(invite);
    const press = async (shown?: string, step: Record<string, string> = {}) => answer(actionAcceptInviteV3(form({ token: invite.token, mode: "create", password, confirm: password, consent: "on",
      ...(shown === undefined ? {} : { [SHOWN_TERMS_FIELD]: shown }), ...step })));
    let send = (shown?: string) => press(shown), code = "";
    kept = new Map();
    process.env.MAIL_ALLOWED_RECIPIENTS = invite.email;
    setEmailBinding({ send: async mail => { code = /(\d{6})/.exec(mail.text!)![1]; return { messageId: "test" }; } });
    const refusal = await send(await earlier());
    assert.deepEqual(refusal, { change: "privacy", shown: await shownTerms() });
    assert.equal(await send(), `/accept/${invite.token}?mode=create&error=terms`);
    assert.deepEqual(await facts(invite), before);
    // With the current texts it takes both steps: one press asks for the code, and one brings the code from the mail.
    send = async shown => { await press(shown, { step: "send" }); return press(shown, { step: "join", code }); };
    assert.match(String(await send((refusal as { shown: string }).shown)), kind === "tenant" ? /^\/consent\/portal\?next=%2Ft/ : /^\/consent\/portal\?next=%2Fo/);
    const after = await facts(invite);
    assert.equal(after.invitation.status, "accepted");
    assert.equal(after.consents, before.consents + 1);
  }
});

// ---- the company's confirmation ----
async function company(): Promise<Session> {
  const id = randomUUID(), userId = randomUUID(), email = `${userId}@example.test`;
  await db.query("INSERT INTO organizations(id,name,country_code,default_currency) VALUES($1,$2,'TW','TWD')", [id, `Shown-${id}`]);
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [userId, email]);
  await db.query("INSERT INTO profiles(id,display_name,email) VALUES($1,'Signer',$2)", [userId, email]);
  await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [id, userId]);
  return { userId, orgId: id, liveOrgId: id, kind: "staff", role: "admin", sessionId: "shown", email, name: "Signer", environment: "live",
    locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("reconsent") };
}
const rows = async (company: string | null) => (await db.query<{ sha: string }>("SELECT document_sha256 AS sha FROM partner_agreement_consents WHERE company_id=$1 ORDER BY recorded_at, id", [company])).rows.map(row => row.sha);
const accept = (session: Session, shown: unknown, runtime: PartnerRuntime) =>
  svc(session.userId, client => recordPartnerConsentOn(client, session, true, true, { ip: null, ua: null }, "Signer", shown, runtime));
const before = partnerTestRuntime(text), after = partnerTestRuntime(`${text}\nOne more clause.\n`);

test("a company's confirmation: only the shown text can be stored, also under the same version", async () => {
  const session = await company();
  const refusal = await accept(session, shownBy(before), after);
  assert.ok(refusal && refusal !== "unknown");
  assert.deepEqual([refusal.change, refusal.shown, refusal.documents.length, refusal.documents[0].sha256], ["privacy", shownBy(after), 1, shownBy(after)]);
  assert.equal(refusal.documents[0].version, (await readPartnerStateOn(db, session, before)).documents[0].version, "the version is the same: it can't tell the two texts apart");
  for (const unknown of [null, undefined, "", "tampered", shownBy(after).toUpperCase()]) assert.equal(await accept(session, unknown, after), "unknown");
  assert.deepEqual(await rows(session.liveOrgId), []);
  assert.equal((await readPartnerStateOn(db, session, after)).required, true);
  assert.equal(await accept(session, refusal.shown, after), null);
  assert.deepEqual(await rows(session.liveOrgId), [shownBy(after)]);
});

test("a double submit stores one acceptance of the current text, and none of an earlier one", async () => {
  const late = await company();
  const refused = await Promise.all([accept(late, shownBy(before), after), accept(late, shownBy(before), after)]);
  assert.ok(refused.every(result => result && result !== "unknown"));
  assert.deepEqual(await rows(late.liveOrgId), []);
  assert.deepEqual(await Promise.all([accept(late, shownBy(after), after), accept(late, shownBy(after), after)]), [null, null]);
  assert.deepEqual(await rows(late.liveOrgId), [shownBy(after)]);
  // An earlier tab sends after the company has accepted: nobody is asked any more, and nothing is added.
  assert.equal(await accept(late, shownBy(before), after), null);
  assert.deepEqual(await rows(late.liveOrgId), [shownBy(after)]);
});

test("both languages serve the same text, so switching the language refuses nobody", async () => {
  const session = await company(), [chinese] = (await readPartnerStateOn(db, session, before)).documents;
  const english = { ...session, locale: "en" as const }, [served] = (await readPartnerStateOn(db, english, before)).documents;
  assert.equal(served.sha256, chinese.sha256);
  assert.equal(await accept(english, chinese.sha256, before), null);
  assert.deepEqual(await rows(session.liveOrgId), [chinese.sha256]);
});

test("a new company: another text creates no company; the next click creates it with the current one", async () => {
  const id = randomUUID(), email = `${id}@example.test`, name = `Shown-new-${id}`;
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [id, email]);
  await db.query("INSERT INTO profiles(id,display_name,email) VALUES($1,'Signer',$2)", [id, email]);
  const create = (partnerShown?: unknown) => createFirm({ userId: id, email, name, kind: "firm", contactName: "Signer", phone: "", partnerCode: "", partnerLocale: "en",
    partnerRuntime: after, partnerShown, partnerConsent: true, partnerAuthority: true,
    consentRepo: { read: async () => buildStoredConsent("signup"), write: async () => {} } });
  const found = async () => (await db.query("SELECT 1 FROM organizations WHERE name=$1 AND environment='live'", [name])).rowCount;
  const refusal = await create(shownBy(before));
  assert.ok(!refusal.ok && refusal.refused && refusal.refused !== "unknown" && refusal.refused.shown === shownBy(after));
  const missing = await create();
  assert.ok(!missing.ok && missing.refused === "unknown");
  assert.equal(await found(), 0);
  const created = await create(refusal.refused.shown);
  assert.ok(created.ok);
  assert.equal(await found(), 1);
  assert.deepEqual(await rows(created.orgId), [shownBy(after)]);
});
