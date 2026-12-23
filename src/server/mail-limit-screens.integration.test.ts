/** MGT-158 / MGT-172 (signing), PLT-55 (password reset), MGT-159 (sign-up) with today's test Emails used up.
 * Disposable clone, fake transport and fake Auth provider, real transactions. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { Client } from "pg";
import ts from "typescript";
import { setup, staff } from "./b005-s2b-test-fixture";
import { requestPasswordReset } from "./auth";
import { buildStoredConsent } from "./consent";
import { query, withClient } from "./db";
import { createLease, type LeaseInput } from "./domain";
import { signingFailure } from "./esign/failure-v3";
import { signingTermsOn } from "./esign/lease-terms";
import { esignFlowV3 } from "./esign/v3";
import { ORG_ID } from "./ids";
import { useEmailBinding as setEmailBinding, type EmailSender } from "./mail";
import { MAIL_DAILY_KEY } from "./mail-limit";
import { changeSignupEmail, startSignup } from "./signup";
import { SIGNUP_ENTRY_CHECKED } from "./signup-admission";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

const LIMIT = 10;
const origin = "https://staging.condola.app";
const listed: string[] = [];
const sent: string[] = [];
const mailbox = () => {
  const email = `${randomUUID()}@example.test`;
  listed.push(email);
  process.env.MAIL_ALLOWED_RECIPIENTS = listed.join(",");
  return email;
};
/** Leave exactly `left` of today's Emails. */
const leave = (left: number) => query(`INSERT INTO app.b033_line_limits(key_hash,attempts,reset_at)
  VALUES($1,$2,(date_trunc('day',now() AT TIME ZONE 'Asia/Taipei')+interval '1 day') AT TIME ZONE 'Asia/Taipei')
  ON CONFLICT(key_hash) DO UPDATE SET attempts=EXCLUDED.attempts,reset_at=EXCLUDED.reset_at`, [MAIL_DAILY_KEY, LIMIT - left]);
const left = async () => LIMIT - (await query<{ attempts: number }>("SELECT attempts FROM app.b033_line_limits WHERE key_hash=$1", [MAIL_DAILY_KEY])).rows[0].attempts;
const count = async (sql: string, args: unknown[]) => (await query<{ n: number }>(`SELECT count(*)::int AS n ${sql}`, args)).rows[0].n;
const invitations = (contacts: string[]) => count("FROM invitations WHERE contact_id=ANY($1::uuid[])", [contacts]);
const signings = (leaseId: string) => count("FROM esign_cases WHERE lease_id=$1", [leaseId]);

async function contact(options: { email?: string; joined?: boolean } = {}) {
  const email = options.email ?? mailbox(), id = randomUUID();
  let user: string | null = null;
  if (options.joined) {
    user = randomUUID();
    await query("INSERT INTO auth.users(id,email,email_confirmed_at,encrypted_password,raw_user_meta_data,role,aud) VALUES($1,$2,now(),crypt('Fresh1234',gen_salt('bf')),'{}','authenticated','authenticated')", [user, email]);
    await query("INSERT INTO profiles(id,display_name) VALUES($1,'Mail limit') ON CONFLICT(id) DO NOTHING", [user]);
  }
  await query(`INSERT INTO contacts(id,org_id,is_tenant,display_name,email,user_id,phone_e164,locale)
    VALUES($1,$2,true,'Mail limit',$3,$4,'+886912000001','zh-TW')`, [id, ORG_ID, email, user]);
  return { id, email };
}
async function unit() {
  const property = randomUUID(), id = randomUUID();
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Mail limit','TW','TWD','Asia/Taipei')", [property, ORG_ID]);
  await query("INSERT INTO units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'U','whole_unit')", [id, ORG_ID, property]);
  return { id, property };
}
async function pdf() { const doc = await PDFDocument.create(); doc.addPage(); return new Uint8Array(await doc.save()); }

/** The new-lease form. */
async function leaseInput(roomId: string, tenant: { id?: string; email?: string }, coTenants: string[]): Promise<LeaseInput> {
  return { roomId, tenantContactId: tenant.id ?? "", tenantName: tenant.id ? "" : "Mail limit", tenantPhone: tenant.id ? "" : "+886912000001",
    tenantEmail: tenant.email ?? "", lineUserId: "", startDate: "2027-03-01", endDate: "2028-02-29", rentMajor: 9000, depositMonths: 2,
    depositReason: "", dueDay: 5, splitMethod: "even", periodStart: "2027-03-01", periodEnd: "2027-03-31", billTotalMajor: null, usageKwh: null,
    rateMajor: null, rateSource: "fixed_rate", overrideReason: "", subUsages: [], idempotencyKey: randomUUID(),
    signing: { pdf: await pdf(), pair: "company_tenant", foreign: [], coTenantContactIds: coTenants } };
}
/** An existing lease, not sent for signing yet. */
async function existingLease(parties: string[]) {
  const target = await unit(), id = randomUUID();
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$4,'2027-03-01','2028-02-29','TWD',0)`, [id, ORG_ID, target.property, target.id]);
  for (const [at, party] of parties.entries())
    await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4::lease_party_role)", [ORG_ID, id, party, at ? "co_tenant" : "primary"]);
  return id;
}
/** The real send action of the lease page; only its request boundary is supplied. */
function sendAction(session: Session) {
  const code = ts.transpileModule(readFileSync(new URL("./esign/actions-v3.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: { actionEsignSend3?: (form: FormData) => Promise<Record<string, unknown>> } = {};
  const requireHere = createRequire(new URL("./esign/actions-v3.ts", import.meta.url));
  const mocks: Record<string, unknown> = {
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async () => session },
    "next/headers": { headers: async () => new Map() },
    "next/navigation": { notFound: () => { throw new Error("NEXT_NOT_FOUND"); } },
    "next/cache": { revalidatePath: () => {} },
    "../brand-v3": { brandV3ReadForOrg: async () => true },
    "../consent-gate": { requireCurrentConsent: async () => {} },
    "../session": { getSession: async () => session },
    "./v3": { esignFlowV3 },
  };
  new Function("require", "exports", code)((name: string) => name in mocks ? mocks[name] : requireHere(name), exports);
  return async (leaseId: string) => {
    const form = new FormData();
    form.set("leaseId", leaseId); form.set("pair", "company_tenant");
    form.set("preparedTerms", await withClient(c => signingTermsOn(c, ORG_ID, leaseId)));
    form.set("pdf", new File([Buffer.from(await pdf())], "lease.pdf", { type: "application/pdf" }));
    return exports.actionEsignSend3!(form);
  };
}

test("today's test Emails are used up", { timeout: 600_000 }, async t => {
  const clone = await cloneTestDatabase();
  const saved = process.env;
  process.env = { ...saved, HYPERDRIVE_ENABLED: "false" };
  const restore = await setup();
  const blockedFetch = globalThis.fetch;
  t.after(async () => {
    setEmailBinding(undefined);
    await restore();
    process.env = saved;
    await clone.cleanup();
  });
  Object.assign(process.env, { CONDOLA_ENV: "staging", MAIL_PROVIDER: "cloudflare", CONDOLA_SITE_URL: origin, ESIGN_ENABLED: "true",
    ESIGN_V3_MAIL_ENABLED: "true", MAIL_ALLOWED_UNTIL: new Date(Date.now() + 3_600_000).toISOString(), MAIL_DAILY_LIMIT: String(LIMIT) });
  for (const key of ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SIGNUP_MAIL_VIA"]) delete process.env[key];
  const capture: EmailSender = { async send({ to }) { sent.push(to); return { messageId: "capture" }; } };
  setEmailBinding(capture);
  staff.consent = buildStoredConsent("reconsent");
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"esign":true,"cotenant_portal_invite":true,"room_invite_v1":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  await query("UPDATE platform_settings SET value=$1 WHERE key='room_invite_v1'", [{ enabled: true, allowed_org_ids: [ORG_ID] }]);
  const send = sendAction(staff);
  const refused = { ok: false, error: "errors.generic", emailOutcome: "rejected", reason: "mail_limit" };

  await t.test("existing lease: one slot, two people to invite", async () => {
    const people = [await contact(), await contact()], ids = people.map(p => p.id), lease = await existingLease(ids);
    await leave(1); sent.length = 0;
    const result = await send(lease);
    assert.deepEqual(sent, []);
    assert.equal(await invitations(ids), 0, "existing lease: nobody is invited when a slot is missing");
    assert.equal(await signings(lease), 0);
    assert.equal(await left(), 1, "a refusal spends nothing");
    assert.deepEqual(result, refused);
    await leave(2);
    assert.deepEqual(await send(lease), { ok: true, leaseId: lease });
    assert.deepEqual([...sent].sort(), people.map(p => p.email).sort());
    assert.deepEqual([await left(), await invitations(ids), await signings(lease)], [0, 2, 1]);
  });

  await t.test("existing lease: one slot, one person to invite and one who has joined", async () => {
    const invited = await contact(), joined = await contact({ joined: true }), lease = await existingLease([invited.id, joined.id]);
    await leave(1); sent.length = 0;
    assert.deepEqual(await send(lease), refused);
    assert.deepEqual([sent.length, await invitations([invited.id]), await signings(lease), await left()], [0, 0, 0, 1]);
    await leave(2);
    assert.deepEqual(await send(lease), { ok: true, leaseId: lease });
    assert.deepEqual([...sent].sort(), [invited.email, joined.email].sort());
    assert.equal(await left(), 0);
  });

  await t.test("existing lease: two staff send at once with slots for one of them", async () => {
    const groups = [[await contact(), await contact()], [await contact(), await contact()]].map(g => g.map(p => p.id));
    const leases = [await existingLease(groups[0]), await existingLease(groups[1])];
    await leave(3); sent.length = 0;
    const other: Session = { ...staff, sessionId: await withClient(c => insertTestAuthSession(c, staff.userId)) };
    const results = await Promise.all([send(leases[0]), sendAction(other)(leases[1])]);
    assert.equal(results.filter(r => r.ok).length, 1);
    const loser = results.findIndex(r => !r.ok);
    assert.deepEqual(results[loser], refused);
    assert.deepEqual([await invitations(groups[loser]), await signings(leases[loser])], [0, 0]);
    assert.deepEqual([sent.length, await left()], [2, 1]);
  });

  const orgRows = async () => (await query(`SELECT
    (SELECT count(*)::int FROM leases WHERE org_id=$1) AS leases, (SELECT count(*)::int FROM contacts WHERE org_id=$1) AS contacts,
    (SELECT count(*)::int FROM invitations WHERE org_id=$1) AS invitations, (SELECT count(*)::int FROM esign_cases WHERE org_id=$1) AS signings,
    (SELECT count(*)::int FROM auth.users) AS logins, (SELECT count(*)::int FROM app.mgt172_create_signing WHERE org_id=$1) AS receipts`, [ORG_ID])).rows[0];
  const limited = (error: unknown) => signingFailure(error).reason === "mail_limit";

  await t.test("new lease: one slot, two people to invite", async () => {
    const people = [await contact(), await contact()], ids = people.map(p => p.id), target = await unit();
    const input = await leaseInput(target.id, people[0], [ids[1]]);
    await leave(1); sent.length = 0;
    const before = await orgRows();
    const failure = await createLease(staff, input).then(() => null, (error: unknown) => error);
    assert.deepEqual(sent, [], "new lease: no Email leaves when a slot is missing");
    assert.deepEqual(await orgRows(), before);
    assert.equal(await left(), 1);
    assert.ok(limited(failure));
    // The same form again, once there is room: each person gets one Email and costs one slot.
    await leave(2);
    const made = await createLease(staff, input);
    assert.equal("signing" in made && made.signing?.state, "email");
    assert.deepEqual([...sent].sort(), people.map(p => p.email).sort());
    assert.deepEqual([await left(), await invitations(ids), await signings(made.leaseId)], [0, 2, 1]);
  });

  await t.test("new lease: a tenant typed into the form counts too", async () => {
    const other = await contact(), target = await unit(), email = mailbox();
    const input = await leaseInput(target.id, { email }, [other.id]);
    await leave(1); sent.length = 0;
    const before = await orgRows();
    await assert.rejects(createLease(staff, input), limited);
    assert.deepEqual([sent.length, await orgRows(), await left()], [0, before, 1]);
    await leave(2);
    const made = await createLease(staff, input);
    assert.equal("signing" in made && made.signing?.state, "email");
    assert.deepEqual([...sent].sort(), [email, other.email].sort());
    assert.equal(await left(), 0);
  });

  await t.test("new lease: two staff create at once with slots for one of them", async () => {
    const inputs = [];
    for (let i = 0; i < 2; i++) inputs.push(await leaseInput((await unit()).id, await contact(), [(await contact()).id]));
    await leave(3); sent.length = 0;
    const before = await orgRows();
    const results = await Promise.allSettled(inputs.map(input => createLease(staff, input)));
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    for (const result of results) if (result.status === "rejected") assert.ok(limited(result.reason));
    const after = await orgRows();
    assert.deepEqual([after.leases - before.leases, after.invitations - before.invitations, after.signings - before.signings], [1, 2, 1]);
    assert.deepEqual([sent.length, await left()], [2, 1]);
  });

  await t.test("new lease: a refusal after the slots are taken gives them back", async () => {
    const known = await contact(), other = await contact(), target = await unit();
    const input = await leaseInput(target.id, { email: known.email }, [other.id]);
    await leave(8); sent.length = 0;
    const before = await orgRows();
    for (let i = 0; i < 2; i++) await assert.rejects(createLease(staff, { ...input, idempotencyKey: randomUUID() }), { key: "errors.tenantExists" });
    assert.deepEqual([await left(), sent.length, await orgRows()], [8, 0, before], "new lease: a refused form costs no slot");
  });

  await t.test("existing lease: a refusal before any Email gives the slots back", async () => {
    const elsewhere = await contact(), other = await contact();
    await leave(5);
    assert.equal((await send(await existingLease([elsewhere.id]))).ok, true); // Leaves a pending invitation on another lease.
    const lease = await existingLease([elsewhere.id, other.id]);
    await leave(8); sent.length = 0;
    for (let i = 0; i < 2; i++) assert.equal((await send(lease)).ok, false);
    assert.deepEqual([await left(), sent.length, await signings(lease)], [8, 0, 0], "existing lease: a refused send costs no slot");
    // Also when nobody else has used today's Emails.
    await leave(LIMIT);
    assert.equal((await send(lease)).ok, false);
    assert.equal(await left(), LIMIT);
    assert.equal((await send(await existingLease([(await contact()).id]))).ok, true, "a day given back in full is still open");
    assert.equal(await left(), LIMIT - 1);
  });

  await t.test("an Email that reached the provider stays spent, with a refusal or an unknown result", async () => {
    try {
      for (const answer of ["rejected", "unknown"]) {
        const people = [await contact(), await contact()], ids = people.map(p => p.id);
        let asked = 0;
        setEmailBinding({ async send() { asked++; if (answer === "unknown") throw new Error("lost"); return { rejected: true }; } });
        await leave(5);
        const lease = await existingLease(ids);
        assert.equal((await send(lease)).ok, false);
        assert.deepEqual([asked, await left(), await signings(lease)], [1, 4, 0], "the first is spent, the second was never sent");
        await leave(5); asked = 0;
        const more = [await contact(), await contact()];
        await createLease(staff, await leaseInput((await unit()).id, more[0], [more[1].id]));
        assert.deepEqual([asked, await left()], [2, 3], "the new-lease form asks the provider for each person");
      }
    } finally { setEmailBinding(capture); }
  });

  await t.test("more signers than a whole day allows is not called a used-up day", async () => {
    const people = [await contact(), await contact()], ids = people.map(p => p.id), lease = await existingLease(ids);
    const input = await leaseInput((await unit()).id, people[0], [ids[1]]);
    await leave(LIMIT); sent.length = 0;
    const before = await orgRows();
    process.env.MAIL_DAILY_LIMIT = "1";
    try {
      assert.deepEqual(await send(lease), { ...refused, reason: "mail_signers" });
      await assert.rejects(createLease(staff, input), error => signingFailure(error).reason === "mail_signers");
    } finally { process.env.MAIL_DAILY_LIMIT = String(LIMIT); }
    assert.deepEqual([await left(), sent.length, await orgRows()], [LIMIT, 0, before]);
  });

  await t.test("new lease without a signing file needs no slot", async () => {
    await leave(0); sent.length = 0;
    const made = await createLease(staff, { ...await leaseInput((await unit()).id, await contact(), []), signing: undefined });
    assert.equal(made.reused, false);
    assert.deepEqual(sent, []);
  });

  await t.test("production: both forms send past a used-up counter and never read it", async t => {
    const keys = ["MAIL_ALLOWED_RECIPIENTS", "MAIL_ALLOWED_UNTIL", "MAIL_DAILY_LIMIT"], kept = { ...process.env };
    const people = await Promise.all([1, 2, 3, 4].map(() => contact())), lease = await existingLease([people[0].id, people[1].id]);
    const input = await leaseInput((await unit()).id, people[2], [people[3].id]);
    await leave(0); sent.length = 0;
    process.env.CONDOLA_ENV = "production";
    for (const key of keys) delete process.env[key];
    const statements: string[] = [], run = Client.prototype.query;
    const spy = t.mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
      const [sql] = args as [string | { text: string }];
      statements.push(typeof sql === "string" ? sql : sql.text);
      return (run as (...args: unknown[]) => unknown).apply(this, args);
    } as never);
    try {
      assert.deepEqual(await send(lease), { ok: true, leaseId: lease });
      const made = await createLease(staff, input);
      assert.equal("signing" in made && made.signing?.state, "email");
    } finally {
      spy.mock.restore();
      Object.assign(process.env, kept);
    }
    assert.deepEqual([...sent].sort(), people.map(p => p.email).sort());
    assert.equal(await left(), 0);
    assert.equal(statements.filter(sql => sql.includes("b033_line_limits")).length, 0);
    // To compare two versions: the sorted hash must match. The order varies between runs of one version (which party comes first).
    const hash = (list: string[]) => createHash("sha256").update(list.join("\n")).digest("hex").slice(0, 16);
    const fixed = statements.map(sql => sql.replace(/[0-9a-f]{8}-?(?:[0-9a-f]{4}-?){3}[0-9a-f]{12}/gi, "<id>"));
    t.diagnostic(`production statements: ${fixed.length} in order ${hash(fixed)}, sorted ${hash([...fixed].sort())}`);
  });

  const resets = () => count("FROM auth_password_resets", []);
  await t.test("password reset answers the same with and without an account", async () => {
    const known = (await contact({ joined: true })).email, unknown = mailbox();
    await leave(0); sent.length = 0;
    const before = await resets();
    const answers = [await requestPasswordReset(known, origin), await requestPasswordReset(unknown, origin)];
    assert.deepEqual(answers, [{ token: null, limited: true }, { token: null, limited: true }], "reset: both addresses hear of the limit");
    assert.deepEqual([sent.length, await resets()], [0, before]);
    // The last slot goes to whoever asks, so what follows does not tell whether that address has an account.
    for (const first of [known, unknown]) {
      await leave(1); sent.length = 0;
      assert.equal("limited" in await requestPasswordReset(first, origin), false);
      assert.equal(await left(), 0);
      assert.equal("limited" in await requestPasswordReset(first, origin), true);
      assert.deepEqual(sent, first === known ? [known] : []);
    }
  });

  await t.test("password reset through the Auth provider answers and costs the same with and without an account", async () => {
    const known = (await contact({ joined: true })).email, unknown = mailbox();
    let asked = 0;
    globalThis.fetch = async (_input, init) => {
      asked++;
      return JSON.parse(String(init?.body)).email === known
        ? Response.json({ id: randomUUID(), hashed_token: "h".repeat(40), verification_type: "recovery" }) : Response.json({}, { status: 404 });
    };
    Object.assign(process.env, { SUPABASE_URL: "https://auth.example.test", SUPABASE_SERVICE_ROLE_KEY: "synthetic" });
    try {
      for (const email of [known, unknown]) {
        await leave(1); sent.length = 0; asked = 0;
        assert.deepEqual(await requestPasswordReset(email, origin), { token: null });
        assert.equal(await left(), 0);
        assert.deepEqual(await requestPasswordReset(email, origin), { token: null, limited: true });
        // Spec-Change: PLT-81-AC11, only an account that has a password is asked for at the provider. The answer goes out before that.
        assert.deepEqual([asked, sent], email === known ? [1, [known]] : [0, []]);
      }
    } finally {
      globalThis.fetch = blockedFetch;
      delete process.env.SUPABASE_URL; delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    }
  });

  const provider: string[] = [];
  const signup = (email: string) => startSignup({ email, password: "Fresh1234", confirm: "Fresh1234", partnerCode: "", origin,
    meta: { ip: null, ua: null }, consent: true, v3: true, entryCheck: SIGNUP_ENTRY_CHECKED });
  await t.test("3.0 sign-up creates no account, by app mail or by the Auth provider's mail", async () => {
    globalThis.fetch = async input => { provider.push(new URL(String(input)).pathname); return Response.json({}, { status: 503 }); };
    Object.assign(process.env, { SUPABASE_URL: "https://auth.example.test", SUPABASE_ANON_KEY: "synthetic", SUPABASE_SERVICE_ROLE_KEY: "synthetic" });
    try {
      for (const via of ["app", "supabase"]) {
        process.env.SIGNUP_MAIL_VIA = via;
        const email = mailbox();
        await leave(0); provider.length = 0;
        assert.deepEqual(await signup(email), { ok: false, error: "mail_limit" }, "sign-up: the limit is named");
        assert.deepEqual(provider, []);
        assert.equal(await count("FROM auth.users WHERE email=$1", [email]), 0);
        // With a slot left the provider is asked. Only a request that itself sends the Email (via supabase) spends the slot.
        await leave(2);
        await signup(email);
        assert.deepEqual([provider, await left()], via === "app" ? [["/auth/v1/admin/generate_link"], 2] : [["/auth/v1/signup"], 1]);
      }
    } finally { globalThis.fetch = blockedFetch; }
  });

  await t.test("changing the Email during sign-up keeps the old address when the new one cannot be mailed", async () => {
    // Any provider call would change the address there first.
    globalThis.fetch = async (input, init) => { provider.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`); return Response.json({}, { status: 503 }); };
    try {
      for (const v3 of [false, true]) for (const url of ["", "https://auth.example.test"]) {
        process.env.SUPABASE_URL = url;
        const email = mailbox(), user = randomUUID();
        await query("INSERT INTO auth.users(id,email,encrypted_password,raw_user_meta_data,role,aud) VALUES($1,$2,crypt('Fresh1234',gen_salt('bf')),'{}','authenticated','authenticated')", [user, email]);
        await query("INSERT INTO profiles(id,display_name,email) VALUES($1,'Mail limit',$2) ON CONFLICT(id) DO UPDATE SET email=EXCLUDED.email", [user, email]);
        await query("INSERT INTO signup_verifications(user_id,email,token_hash,expires_at,created_at) VALUES($1,$2,$3,now()+interval '1 hour',now()-interval '10 minutes')", [user, email, randomUUID()]);
        if (v3) await query("INSERT INTO app.b005_signup_cohorts(user_id) VALUES($1)", [user]);
        const state = async () => (await query(`SELECT u.email::text AS login, p.email::text AS profile,
          (SELECT count(*)::int FROM signup_verifications s WHERE s.user_id=u.id AND s.used_at IS NULL) AS links
          FROM auth.users u JOIN profiles p ON p.id=u.id WHERE u.id=$1`, [user])).rows[0];
        const before = { login: email, profile: email, links: 1 };
        const change = (nextEmail: string) => changeSignupEmail({ currentEmail: email, password: "Fresh1234", nextEmail, origin });
        await leave(5); provider.length = 0; sent.length = 0;
        const unlisted = await change(`${randomUUID()}@example.test`);
        assert.deepEqual(await state(), before, "change: an address outside the list leaves the old one");
        assert.deepEqual(unlisted, { ok: false, error: "recipient" });
        assert.deepEqual([provider, await left()], [[], 5]);
        if (!url) continue; // Without a provider no confirmation is mailed, so no limit applies.
        await leave(0);
        assert.deepEqual(await change(mailbox()), { ok: false, error: "mail_limit" });
        assert.deepEqual([await state(), provider, sent], [before, [], []]);
        await leave(3);
        assert.deepEqual(await change(mailbox()), { ok: false, error: "required" });
        assert.deepEqual([await state(), await left(), sent], [before, 3, []], "change: a provider refusal gives the slot back");
      }
    } finally { globalThis.fetch = blockedFetch; }
  });
});
