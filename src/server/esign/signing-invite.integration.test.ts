// OWN-37-AC4 / TEN-60-AC8: an invitation that carries a pending signing says so, and joining lands on step 1.
// Synthetic rows in a disposable clone. No mail, LINE or storage call leaves this process.
import { provedJoin } from "../join-code-test-helper";
import "../legal-texts-test-loader";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import ts from "typescript";
import { cookieFrom, LEASE_COOKIE, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE, ORG_COOKIE, PORTAL_ROLE_COOKIE } from "../../lib/cookie-names";
import { acceptInvite, completeSecondFactor, describeInviteForPage, upsertInvitedUser } from "../auth";
import { fixture, line, meta, password, setup, staff, v3, type Fixture } from "../b005-s2b-test-fixture";
import { brandV3ReadForOrg } from "../brand-v3";
import { buildStoredConsent } from "../consent";
import { query, svc, withClient } from "../db";
import { resolveIdentity } from "../identity";
import { ORG_ID } from "../ids";
import { describeInviteIdentity } from "../invite-identity";
import { createLineHandlers } from "../line/login-routes";
import { readPortalTokenForSigning } from "../portal-invite";
import { tenantLeases } from "../queries";
import * as signingInvite from "../signing-invite";
import { signingInviteElsewhere } from "../invite-card";
import { signingMailLease, signingMailOwnerLease } from "../signing-mail";
import { insertTestAuthSession } from "../test-auth-session";
import { cloneTestDatabase } from "../test-database-clone";
import { disposableDbUrl } from "../test-disposable-db";
import { randomBase32, totpCode } from "../totp";
import type { Session } from "../types";
import { esignAvailableFor } from "./access";
import { signingFailure } from "./failure-v3";
import { testMailCatalog } from "./mail-v3-fixture";
import { sendSigning3 } from "./send3";
import { signerLeaseUI3, signerVoidedUI3 } from "./signer-ui";
import { EsignFlowV3 } from "./v3";
import { shownTerms } from "../shown-terms";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const savedEsign = process.env.ESIGN_ENABLED, savedMail = process.env.ESIGN_V3_MAIL_ENABLED;
const origin = "http://127.0.0.1:43123", enabled = () => true;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, restore: () => Promise<void>;
const flow = new EsignFlowV3({ enabled, secret: randomUUID(),
  font: () => readFile(new URL("../../../public/fonts/DroidSansFallback-subset.ttf", import.meta.url)) });

test.before(async () => {
  clone = await cloneTestDatabase();
  restore = await setup();
  process.env.ESIGN_ENABLED = "true"; process.env.ESIGN_V3_MAIL_ENABLED = "true";
  staff.consent = buildStoredConsent("reconsent");
  await query(`UPDATE organizations SET feature_flags=feature_flags || '{"esign":true,"brand_v2":true,"brand_v3":true}'::jsonb,
    settings=coalesce(settings,'{}') || '{"collect_id":false,"require_id_before_sign":false}'::jsonb WHERE id=$1`, [ORG_ID]);
});
test.after(async () => {
  await restore?.(); await clone?.cleanup();
  if (savedEsign === undefined) delete process.env.ESIGN_ENABLED; else process.env.ESIGN_ENABLED = savedEsign;
  if (savedMail === undefined) delete process.env.ESIGN_V3_MAIL_ENABLED; else process.env.ESIGN_V3_MAIL_ENABLED = savedMail;
});

type Party = Fixture & { property: string; name: string; caseId: string; versionId: string };
async function unsent(tenant?: string) {
  const property = randomUUID(), unit = randomUUID(), lease = randomUUID(), name = `物件${property.slice(0, 6)}`;
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,$3,'TW','TWD','Asia/Taipei')", [property, ORG_ID, name]);
  await query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'2 樓')", [unit, ORG_ID, property]);
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor)
    VALUES($1,$2,$3,$4,$4,'pending_signature',current_date,current_date+365,'TWD',1234500,0)`, [lease, ORG_ID, property, unit]);
  const contact = async (kind: "owner" | "tenant") => (await query<{ id: string }>(`INSERT INTO contacts(org_id,display_name,email,is_owner,is_tenant)
    VALUES($1,$2,$3,$4,$5) RETURNING id::text`, [ORG_ID, kind === "owner" ? "屋主甲" : "租客乙", `${randomUUID()}@example.invalid`, kind === "owner", kind === "tenant"])).rows[0].id;
  const ids = { owner: await contact("owner"), tenant: tenant ?? await contact("tenant") };
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, ids.tenant]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2026-01-01')", [ORG_ID, property, ids.owner]);
  return { property, name, lease, ids };
}
async function terms(leaseId: string) {
  const pdf = await PDFDocument.create(); pdf.addPage();
  return { leaseId, pair: "owner_tenant" as const, pdf: new Uint8Array(await pdf.save()), foreign: [],
    signBy: new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10) };
}
/** A lease whose owner and tenant have not joined, sent for signing. Each gets an invitation bound to it. */
async function signing(): Promise<{ owner: Party; tenant: Party }> {
  const { property, name, lease, ids } = await unsent();
  const sent = await sendSigning3(staff, await terms(lease), origin, { flow, enabled });
  const party = async (kind: "owner" | "tenant"): Promise<Party> => {
    const row = (await query<{ id: string; email: string }>("SELECT id::text,email::text FROM invitations WHERE contact_id=$1 AND status='pending'", [ids[kind]])).rows[0];
    const token = await svc(null, c => readPortalTokenForSigning(c, ORG_ID, row.id));
    assert.ok(token);
    return { token, id: row.id, contact: ids[kind], lease, email: row.email, kind, property, name, caseId: sent.caseId, versionId: sent.versionId };
  };
  return { owner: await party("owner"), tenant: await party("tenant") };
}
const read = (f: Fixture) => signingInvite.describeInviteSigning(f.token, f.kind);
/** Only the clock or state moves: the triggers that also withdraw the invitation stay out of the way. */
async function withoutTriggers(sql: string, params: unknown[]) {
  const table = /^UPDATE (esign_versions|invitations) /.exec(sql)![1];
  await withClient(async c => {
    await c.query("BEGIN");
    try {
      await c.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`); await c.query(sql, params);
      await c.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`); await c.query("COMMIT");
    }
    catch (error) { await c.query("ROLLBACK"); throw error; }
  });
}
const home = { owner: "/o/statements", tenant: "/t" };
const step1 = (f: Party) => f.kind === "owner" ? `/o/leases/${f.lease}/esign` : `/t/lease/signing?caseId=${f.caseId}&versionId=${f.versionId}`;
async function joined(f: Fixture): Promise<Session> {
  const user = (await query<{ id: string; email: string }>("SELECT u.id::text,u.email::text FROM contacts c JOIN auth.users u ON u.id=c.user_id WHERE c.id=$1", [f.contact])).rows[0];
  return { userId: user.id, email: user.email, sessionId: await withClient(c => insertTestAuthSession(c, user.id)), orgId: ORG_ID, liveOrgId: ORG_ID,
    environment: "live", name: "", locale: "zh-TW", calendar: "gregorian", leaseId: null, kind: f.kind, role: null, consent: buildStoredConsent("portal") };
}
/** The page's own reads with an Email code on offer (step 1 needs one); only the header that carries a mail's version is replaced. */
const reader = new EsignFlowV3({ enabled, secret: randomUUID(), catalog: { code: testMailCatalog.code, signing: null }, mail: () => assert.fail("reading sends nothing") });
const page = (link: string | null = null) => ({ enabled, brand: brandV3ReadForOrg, available: esignAvailableFor, flow: reader, link: async () => link });
const atStepOne = async (f: Party) => {
  const view = await signerLeaseUI3(await joined(f), f.lease, page());
  assert.deepEqual([view?.versionId, view?.status], [f.versionId, "pending_consent"], `${f.kind}: the landing page shows step 1`);
};

test("OWN-37-AC4 the invitation of an open signing gives the property and the deadline, and nothing else about the lease", async () => {
  const s = await signing();
  for (const f of [s.owner, s.tenant]) {
    const found = await read(f);
    const signBy = (await query<{ at: Date }>("SELECT sign_by AS at FROM esign_versions WHERE id=$1", [f.versionId])).rows[0].at.toISOString();
    assert.deepEqual(found, { property: f.name, signBy, timezone: "Asia/Taipei" });
    assert.equal(await signingInvite.describeInviteSigning(f.token, f.kind === "owner" ? "tenant" : "owner"), null, "the other kind reads nothing");
  }
  // The identity reader itself still gives an owner no property.
  assert.deepEqual(await describeInviteIdentity(s.owner.token, "owner", meta), { role: "owner", places: [] });
});

for (const kind of ["owner", "tenant"] as const) {
  test(`OWN-37-AC4 / TEN-60-AC8 ${kind}: joining by Email lands on step 1`, async () => {
    const f = (await signing())[kind], out = await v3(f);
    assert.ok(out.kind === "session"); assert.equal(out.destination, step1(f));
    await atStepOne(f);
  });

  test(`OWN-37-AC4 / TEN-60-AC8 ${kind}: ${kind === "tenant" ? "joining by LINE lands on step 1" : "LINE leaves the invitation for the join by Email"}`, async () => {
    const f = (await signing())[kind], entry = await line(f);
    // Spec-Change: PLT-74-AC5, an owner joins by Email and connects LINE after signing in.
    if (kind === "owner") { assert.equal(await entry.run(), 409); return assert.equal((await v3(f)).kind, "session"); }
    assert.equal(await entry.run(), 200);
    assert.equal(entry.landed(), step1(f), "the card in LINE has the consent");
    await atStepOne(f);
  });

  test(`OWN-37-AC4 ${kind}: a second sign-in step keeps the landing; it is worked out again from the accepted invitation`, async () => {
    for (const voidedMeanwhile of [false, true]) {
      const f = (await signing())[kind], secret = randomBase32();
      const user = await withClient(c => upsertInvitedUser(c, f.email, "Member", password)); assert.ok(user);
      await query("INSERT INTO user_mfa(user_id,enabled,totp_secret) VALUES($1,true,$2)", [user, secret]);
      const first = await acceptInvite(f.token, "", password, "", meta, "", "", false, true);
      assert.ok("step" in first && typeof first.challengeId === "string"); assert.equal("destination" in first && first.destination, step1(f));
      if (voidedMeanwhile) await flow.step(staff, { type: "void", caseId: f.caseId, versionId: f.versionId, reason: "Fixture" });
      const done = await completeSecondFactor(first.challengeId, totpCode(secret), meta);
      assert.ok(done.ok); assert.equal(done.inviteDestination, voidedMeanwhile ? home[kind] : step1(f));
    }
  });

  test(`OWN-37-AC4 ${kind}: a voided signing shows nothing, and its link no longer joins`, async () => {
    const f = (await signing())[kind];
    await flow.step(staff, { type: "void", caseId: f.caseId, versionId: f.versionId, reason: "Fixture" });
    assert.equal(await read(f), null);
    assert.deepEqual((await describeInviteForPage(f.token, meta)).view, { state: "revoked", kind });
    // Also when only the signing changed and the invitation is still open.
    const g = (await signing())[kind];
    await withoutTriggers("UPDATE esign_versions SET status='voided',void_reason='Fixture',voided_by=$2,voided_at=now() WHERE id=$1", [g.versionId, staff.userId]);
    assert.equal(await read(g), null);
  });

  test(`OWN-37-AC4 ${kind}: a halted signing or a past deadline shows nothing`, async () => {
    const halted = (await signing())[kind], late = (await signing())[kind], lapsed = (await signing())[kind];
    await withoutTriggers(`UPDATE esign_versions SET state=state || '{"halted":"identity_failed"}'::jsonb WHERE id=$1`, [halted.versionId]);
    await withoutTriggers("UPDATE esign_versions SET sign_by=clock_timestamp()-interval '1 second' WHERE id=$1", [late.versionId]);
    await withoutTriggers("UPDATE invitations SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [lapsed.id]);
    for (const f of [halted, late, lapsed]) assert.equal(await read(f), null);
    assert.equal((await describeInviteForPage(lapsed.token, meta)).view.state, "expired");
  });

  test(`OWN-37-AC4 ${kind}: an ordinary invitation is unchanged`, async () => {
    const f = await fixture(kind);
    assert.equal(await read(f), null);
    if (kind === "owner") assert.deepEqual(await describeInviteIdentity(f.token, "owner", meta), { role: "owner", places: [] }, "role only");
    const out = await v3(f);
    assert.ok(out.kind === "session"); assert.equal(out.destination, home[kind]);
    const g = await fixture(kind), entry = await line(g);
    assert.equal(await entry.run(), kind === "tenant" ? 200 : 409);
    assert.equal(entry.landed(), kind === "tenant" ? home[kind] : undefined);
  });
}

/** The real join actions with the real accept, second step and database; only the request and its cookies are in memory. */
const here = createRequire(import.meta.url);
function browser(before: Record<string, string>) {
  const jar = new Map(Object.entries(before));
  const cookies = { get: (key: string) => jar.has(key) ? { value: jar.get(key) } : undefined, delete: (key: string) => jar.delete(key),
    set: (key: string, value: string) => { if (value) jar.set(key, value); else jar.delete(key); } };
  const request: Record<string, unknown> = {
    "next/headers": { cookies: async () => cookies, headers: async () => new Headers() },
    "next/navigation": { redirect: (to: string) => { throw Object.assign(new Error(to), { digest: "NEXT_REDIRECT" }); } },
    "./session": { readSession: async () => null }, "@/server/b017-custom-role-governance": { guardEffectiveSession: async () => null },
  };
  const real = /^(?:@\/lib\/cookie-names|\.\/(?:auth|invite-accept-v3|join-code|join-by-code|joined-company|org-scope|portal-role|public-origin|sign-out|errors|backup|line\/phone-return))$/;
  const { outputText } = ts.transpileModule(readFileSync(new URL("../auth-actions.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const actions = {} as typeof import("../auth-actions");
  new Function("require", "exports", outputText)((name: string) => request[name]
    ?? (real.test(name) ? here(name.startsWith("@/") ? `../../${name.slice(2)}` : `.${name}`) : {}), actions);
  const submit = async (entry: "actionAccept" | "actionAcceptInviteV3" | "actionSecondFactor", fields: Record<string, string>) => {
    const form = new FormData(); for (const [key, value] of Object.entries(fields)) form.set(key, value);
    let landed = "";
    await assert.rejects(actions[entry](form), (error: Error) => { landed = error.message; return "digest" in error; });
    return new URL(landed, "https://app.test");
  };
  return { jar, submit };
}

for (const kind of ["owner", "tenant"] as const) for (const side of ["before", "after"] as const) for (const factor of [false, true]) {
  test(`OWN-37-AC4 ${kind} of another company whose id sorts ${side}, ${factor ? "with" : "without"} a second step: an Email join opens the signing's company`, async () => {
    // Spec-Change: PLT-81-AC10 — the 2.0 form ("actionAccept") joins nobody at a 3.0 company any more. Its answer is the last test here.
    for (const entry of ["actionAcceptInviteV3"] as const) {
      const f = (await signing())[kind], other = (side === "before" ? "0" : "f") + randomUUID().slice(1), secret = randomBase32();
      const user = await withClient(c => upsertInvitedUser(c, f.email, "Member", password)); assert.ok(user);
      if (factor) await query("INSERT INTO user_mfa(user_id,enabled,totp_secret) VALUES($1,true,$2)", [user, secret]);
      // The same person is already an owner or tenant there, with a lease the picker remembers.
      const property = randomUUID(), unit = randomUUID(), lease = randomUUID();
      await query("INSERT INTO organizations(id,name,country_code,default_currency) VALUES($1,'其他公司','TW','TWD')", [other]);
      await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'其他物件','TW','TWD','Asia/Taipei')", [property, other]);
      await query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'9 樓')", [unit, other, property]);
      await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor)
        VALUES($1,$2,$3,$4,$4,'pending_signature',current_date,current_date+365,'TWD',0,0)`, [lease, other, property, unit]);
      const contact = (await query<{ id: string }>("INSERT INTO contacts(org_id,display_name,email,is_owner,is_tenant,user_id) VALUES($1,'同一人',$2,$3,$4,$5) RETURNING id::text",
        [other, f.email, kind === "owner", kind === "tenant", user])).rows[0].id;
      if (kind === "tenant") await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [other, lease, contact]);
      const before = { [ORG_COOKIE]: other, ...(kind === "tenant" ? { [LEASE_COOKIE]: lease } : {}) };
      const { jar, submit } = browser(before);
      const chosen = () => Object.fromEntries([ORG_COOKIE, LEASE_COOKIE].flatMap(key => jar.has(key) ? [[key, jar.get(key)!]] : []));
      const company = () => withClient(async c => (await resolveIdentity(c, user, { preferredOrg: jar.get(ORG_COOKIE) ?? null, envCookie: null,
        path: new URL(step1(f), "https://app.test").pathname, portalCookie: null, leaseId: jar.get(LEASE_COOKIE) ?? null }))?.orgId);
      const fields = { token: f.token, mode: "signin", password, confirm: password, consent: "on", orgId: other };

      await submit(entry, { ...fields, password: `${password}-wrong` });
      assert.deepEqual(chosen(), before, "a refused join changes no choice");
      assert.equal(await company(), other);
      let landed = await submit(entry, fields);
      if (factor) {
        assert.deepEqual([landed.pathname, landed.searchParams.get("step")], ["/login", "2fa"]);
        const next = landed.searchParams.get("next")!;
        assert.deepEqual(chosen(), before, "nor does a join that still needs its second step");
        await submit("actionSecondFactor", { code: "000000x", next, orgId: other });
        assert.deepEqual(chosen(), before, "nor a wrong code");
        landed = await submit("actionSecondFactor", { code: totpCode(secret), next, orgId: other });
      }
      assert.equal(landed.searchParams.get("next"), step1(f));
      assert.deepEqual(chosen(), { [ORG_COOKIE]: ORG_ID });
      assert.equal(await company(), ORG_ID, "the page they land on belongs to the company that invited them");
      if (kind === "tenant") {
        // TEN-63-AC3: the mail finds its lease and its own company while the other company is open, and only for a party.
        const reader = { ...await joined(f), orgId: other, liveOrgId: other, leaseId: lease };
        assert.deepEqual(await signingMailLease(reader, f), { leaseId: f.lease, orgId: ORG_ID });
        assert.equal(await signingMailLease(reader, (await signing()).tenant), null);
      }
    }
  });
}

test("OWN-37-AC4 another owner's link shows nothing of this property", async () => {
  const s = await signing(), other = await signing(), ordinary = await fixture("owner");
  assert.equal((await read(other.owner))?.property, other.owner.name);
  assert.equal(await read(ordinary), null);
  // A link that points at this signing without being one of its parties, and an owner who no longer has the property.
  await withoutTriggers("UPDATE invitations SET signing_version_id=$2 WHERE id=$1", [ordinary.id, s.owner.versionId]);
  assert.equal(await read(ordinary), null, "not a party of the signing");
  await query("UPDATE property_owners SET effective_to=current_date-1 WHERE owner_contact_id=$1", [s.owner.contact]);
  assert.equal(await read(s.owner), null, "no longer the owner");
  const out = await v3(ordinary);
  assert.ok(out.kind === "session"); assert.equal(out.destination, home.owner);
});

test("OWN-37-AC4 with e-signing or Brand 3.0 off, nothing is shown and the landing is the usual one", async () => {
  for (const flag of ["esign", "brand_v3"]) {
    const { owner: f } = await signing();
    await query("UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object($2::text,false) WHERE id=$1", [ORG_ID, flag]);
    try {
      assert.equal(await read(f), null, flag);
      const done = await acceptInvite(f.token, "", password, password, meta, "", "", true, false, flag === "brand_v3" ? null : await provedJoin(f.token)); // A 2.0 company has no codes.
      assert.ok(done.ok); assert.equal("destination" in done && done.destination, home.owner, flag);
    } finally { await query("UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, flag]); }
  }
});

test("TEN-63-AC3 a signing mail finds its own lease among the reader's leases, whatever the picker chose, and nobody else's", async () => {
  const mine = (await signing()).tenant, theirs = (await signing()).tenant, second = (await signing()).tenant;
  await v3(mine); await v3(theirs);
  // The reader also lives in another lease, and that is the one the picker's cookie names.
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'occupant')", [ORG_ID, second.lease, mine.contact]);
  const reader = { ...await joined(mine), leaseId: second.lease }, other = await joined(theirs);
  const own = (await tenantLeases(reader)).map(row => row.lease_id);
  assert.deepEqual(own.sort(), [mine.lease, second.lease].sort());
  assert.deepEqual(await signingMailLease(reader, mine), { leaseId: mine.lease, orgId: ORG_ID });
  assert.deepEqual(await signingMailLease(reader, second), { leaseId: second.lease, orgId: ORG_ID });
  await atStepOne(mine);
  // Another tenant's signing, a signing that does not exist and a mixed pair are the same answer.
  for (const ids of [theirs, { caseId: randomUUID(), versionId: randomUUID() }, { caseId: mine.caseId, versionId: theirs.versionId }])
    assert.equal(await signingMailLease(reader, ids), null);
  assert.equal(await signingMailLease(other, mine), null);
  assert.equal(await signingMailLease({ ...reader, kind: "owner" }, mine), null);
});

test("TEN-63-AC3 / TEN-60-AC14 the mail of a voided signing still opens that lease, with the company's sentence", async () => {
  const f = (await signing()).tenant;
  await v3(f);
  const reader = await joined(f);
  await flow.step(staff, { type: "void", caseId: f.caseId, versionId: f.versionId, reason: "Fixture" });
  assert.deepEqual(await signingMailLease(reader, f), { leaseId: f.lease, orgId: ORG_ID });
  const view = await signerVoidedUI3(reader, f.lease, page(`${f.caseId}/${f.versionId}`));
  assert.equal(view?.versionStatus, "voided");
});

test("MGT-160-AC9 / MGT-158-AC24 a signer with an open invitation for another lease: staff learn which one, nobody else does", async () => {
  const held = (await signing()).tenant, next = await unsent(held.contact);
  const invitations = async () => (await query("SELECT id::text,status::text,signing_version_id::text FROM invitations WHERE contact_id=ANY($1::uuid[]) ORDER BY id", [[held.contact, next.ids.owner]])).rows;
  const before = await invitations(), data = await terms(next.lease);
  await assert.rejects(sendSigning3(staff, data, origin, { flow, enabled }), error => signingFailure(error).reason === "invitation");
  assert.equal((await query("SELECT 1 FROM esign_cases WHERE lease_id=$1", [next.lease])).rowCount, 0);
  assert.ok((await invitations()).some(row => row.id === held.id && row.status === "pending"), "the other invitation stays open");
  assert.equal(before.length, 1);
  const found = { name: "租客乙", role: "tenant", place: `${held.name} 2 樓`, href: `/m/leases/${held.lease}` };
  assert.deepEqual(await signingInviteElsewhere(staff, next.lease, true), found);
  assert.deepEqual(await signingInviteElsewhere(staff, next.lease, false), found);
  // The lease that holds the invitation has nothing elsewhere, and roles without the right get nothing.
  assert.equal(await signingInviteElsewhere(staff, held.lease, true), null);
  for (const role of ["accountant", "maintenance"] as const) assert.equal(await signingInviteElsewhere({ ...staff, role }, next.lease, true), null);
  assert.equal(await signingInviteElsewhere({ ...staff, kind: "tenant", role: null }, next.lease, true), null);
});

test("MGT-160-AC9 another company's open invitation for the same person is never looked up or named", async () => {
  const mine = await unsent(), email = `${randomUUID()}@example.invalid`, org = randomUUID(), property = randomUUID(), unit = randomUUID(), lease = randomUUID();
  await query("UPDATE contacts SET email=$2 WHERE id=$1", [mine.ids.tenant, email]);
  // The same Email is a tenant of another company, which has an open invitation for them.
  await query("INSERT INTO organizations(id,name,country_code,default_currency) VALUES($1,'其他公司','TW','TWD')", [org]);
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'其他物件','TW','TWD','Asia/Taipei')", [property, org]);
  await query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'9 樓')", [unit, org, property]);
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor)
    VALUES($1,$2,$3,$4,$4,'pending_signature',current_date,current_date+365,'TWD',0,0)`, [lease, org, property, unit]);
  const contact = (await query<{ id: string }>("INSERT INTO contacts(org_id,display_name,email,is_tenant) VALUES($1,'租客乙',$2,true) RETURNING id::text", [org, email])).rows[0].id;
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, lease, contact]);
  await query("INSERT INTO invitations(org_id,kind,contact_id,lease_id,email,code_hash,expires_at,invited_by) VALUES($1,'tenant',$2,$3,$4,$5,now()+interval '1 day',$6)",
    [org, contact, lease, email, randomUUID(), staff.userId]);
  assert.equal(await signingInviteElsewhere(staff, mine.lease, true), null);
  assert.equal(await signingInviteElsewhere(staff, lease, true), null, "nor by the other company's lease");
});

type Role = "staff" | "owner" | "tenant";
/** Another company the same person already belongs to. An owner or tenant has a lease there, so each kind really resolves. */
async function elsewhere(user: string, role: Role, side: "0" | "f", joinedAt: string) {
  const org = side + randomUUID().slice(1), property = randomUUID(), unit = randomUUID(), lease = randomUUID();
  await query("INSERT INTO organizations(id,name,country_code,default_currency) VALUES($1,'其他公司','TW','TWD')", [org]);
  if (role === "staff") {
    await query("INSERT INTO org_members(org_id,user_id,role,status,created_at) VALUES($1,$2,'manager','active',$3)", [org, user, joinedAt]);
    return { org, lease };
  }
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'其他物件','TW','TWD','Asia/Taipei')", [property, org]);
  await query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'9 樓')", [unit, org, property]);
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor)
    VALUES($1,$2,$3,$4,$4,'pending_signature',current_date,current_date+365,'TWD',0,0)`, [lease, org, property, unit]);
  const email = `${randomUUID()}@example.invalid`, contact = (await query<{ id: string }>(
    "INSERT INTO contacts(org_id,display_name,email,is_owner,is_tenant,user_id) VALUES($1,'同一人',$2,$3,$4,$5) RETURNING id::text", [org, email, role === "owner", role === "tenant", user])).rows[0].id;
  if (role === "tenant") await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, lease, contact]);
  else await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2026-01-01')", [org, property, contact]);
  await query(`INSERT INTO invitations(org_id,kind,contact_id,lease_id,email,code_hash,expires_at,invited_by,status,accepted_by,accepted_at)
    VALUES($1,$2,$3,$4,$5,$6,now()+interval '1 day',$7,'accepted',$8,$9)`, [org, role, contact, role === "tenant" ? lease : null, email, randomUUID(), staff.userId, user, joinedAt]);
  return { org, lease };
}
/** Who the server sees on an address with these two choices remembered: the same reading as every page. */
const seen = (user: string, address: string, org?: string, lease?: string) => withClient(async c => {
  const found = await resolveIdentity(c, user, { preferredOrg: org ?? null, envCookie: null, path: new URL(address, "https://app.test").pathname, portalCookie: null, leaseId: lease ?? null });
  return found && [found.kind, found.orgId];
});
/** The earlier tests' wrong passwords count against this process's one address. */
const account = async (f: Fixture) => { await query("DELETE FROM portal_invite_attempts"); const user = await withClient(c => upsertInvitedUser(c, f.email, "Member", password)); assert.ok(user); return user; };
/** The real LINE join route, for a tenant with an account: the code from the mail. `held` is what the browser sends besides its proof. */
async function lineJoin(f: Fixture, held: Record<string, string>, wrong = false) {
  const entry = await line(f), handlers = createLineHandlers({ resolveSecret: entry.resolve });
  await entry.callback(await entry.start());
  await query("UPDATE app.plt59_email_codes SET sent_at=sent_at-interval '2 minutes'"); // The minute between two mails has passed.
  const code = await entry.code(), emailCode = wrong ? (code === "000000" ? "111111" : "000000") : code;
  const cookie = Object.entries({ [LINE_BROWSER_COOKIE]: entry.proof.browser, [LINE_CSRF_COOKIE]: entry.proof.csrf, ...held }).map(([key, value]) => `${key}=${value}`).join("; ");
  const response = await handlers.accept(new Request("https://app.condola.app/api/line/invites/accept", { method: "POST",
    headers: { "content-type": "application/json", origin: "https://app.condola.app", cookie },
    body: JSON.stringify({ flow: entry.flow, emailCode, portalConsent: "true", shownTerms: await shownTerms(), consentTextKey: "line.binding.v1", csrf: entry.proof.csrf }) }));
  const lines = response.headers.getSetCookie(), written = (key: string) => lines.find(value => value.startsWith(`${key}=`));
  return { status: response.status, next: (await response.json() as { next?: string }).next, org: written(ORG_COOKIE), lease: written(LEASE_COOKIE), role: written(PORTAL_ROLE_COOKIE) };
}

for (const side of ["0", "f"] as const) for (const when of ["2026-01-01", "2099-01-01"] as const) {
  test(`OWN-37-AC1 an owner of two companies (id ${side}, joined ${when === "2026-01-01" ? "earlier" : "later"}): the mail finds the signing and its company, whichever is open`, async () => {
    const f = (await signing()).owner, theirs = (await signing()).owner;
    await v3(f);
    const reader = await joined(f), other = await elsewhere(reader.userId, "owner", side, when);
    for (const open of [other.org, ORG_ID, undefined]) {
      const session = open ? { ...reader, orgId: open, liveOrgId: open } : reader;
      assert.deepEqual(await signingMailOwnerLease(session, f), { leaseId: f.lease, orgId: ORG_ID });
      for (const ids of [theirs, { caseId: randomUUID(), versionId: randomUUID() }, { caseId: f.caseId, versionId: theirs.versionId }])
        assert.equal(await signingMailOwnerLease(session, ids), null, "not yours and unknown are one answer");
    }
    // The other company's page has no such signing; the company that the route writes opens this one.
    assert.deepEqual(await seen(reader.userId, step1(f), other.org), ["owner", other.org]);
    assert.deepEqual(await seen(reader.userId, step1(f), ORG_ID), ["owner", ORG_ID]);
    await atStepOne(f);
  });
}

test("OWN-37-AC1 an owner's mail: a voided signing still opens; a former owner, a tenant and a removed contact find nothing", async () => {
  const s = await signing(), f = s.owner;
  await v3(f); await v3(s.tenant);
  const reader = await joined(f), found = { leaseId: f.lease, orgId: ORG_ID };
  assert.equal(await signingMailOwnerLease(await joined(s.tenant), f), null, "the same signing, but not as its owner");
  assert.equal(await signingMailOwnerLease({ ...await joined(s.tenant), kind: "owner" }, f), null, "nor by calling oneself one");
  await flow.step(staff, { type: "void", caseId: f.caseId, versionId: f.versionId, reason: "Fixture" });
  assert.deepEqual(await signingMailOwnerLease(reader, f), found);
  assert.equal((await signerVoidedUI3(reader, f.lease, page(`${f.caseId}/${f.versionId}`)))?.versionStatus, "voided");
  await query("UPDATE contacts SET archived_at=now() WHERE id=$1", [f.contact]);
  assert.equal(await signingMailOwnerLease(reader, f), null);
  await query("UPDATE contacts SET archived_at=NULL WHERE id=$1", [f.contact]);
  await query("UPDATE property_owners SET effective_to=current_date-1 WHERE owner_contact_id=$1", [f.contact]);
  assert.equal(await signingMailOwnerLease(reader, f), null);
});

test("OWN-37-AC1 / TEN-63-AC3 owner here and tenant of another company: each mail and each portal opens its own", async () => {
  const f = (await signing()).owner;
  await v3(f);
  const reader = await joined(f), other = await elsewhere(reader.userId, "tenant", "0", "2099-01-01");
  // The lease picker remembers the other company's lease; the owner's mail leaves it alone.
  assert.deepEqual(await signingMailOwnerLease({ ...reader, leaseId: other.lease }, f), { leaseId: f.lease, orgId: ORG_ID });
  for (const org of [ORG_ID, other.org, undefined]) {
    assert.deepEqual(await seen(reader.userId, step1(f), org, other.lease), ["owner", ORG_ID]);
    assert.deepEqual(await seen(reader.userId, "/t/lease", org, other.lease), ["tenant", other.org]);
  }
});

for (const kind of ["owner", "tenant"] as const) {
  test(`PLT-34 staff of two companies who joins a third as ${kind} by Email, with and without a second step, keeps the remembered company`, async () => {
    for (const factor of [false, true]) for (const entry of ["actionAcceptInviteV3"] as const) {
      const f = (await signing())[kind], user = await account(f), secret = randomBase32();
      await elsewhere(user, "staff", "0", "2026-01-01");
      const second = await elsewhere(user, "staff", "f", "2026-06-01");
      if (factor) await query("INSERT INTO user_mfa(user_id,enabled,totp_secret) VALUES($1,true,$2)", [user, secret]);
      const before = { [ORG_COOKIE]: second.org, [LEASE_COOKIE]: "their-lease" }, { jar, submit } = browser(before);
      const chosen = () => ({ [ORG_COOKIE]: jar.get(ORG_COOKIE), [LEASE_COOKIE]: jar.get(LEASE_COOKIE) });
      const fields = { token: f.token, mode: "signin", password, confirm: password, consent: "on" };
      await submit(entry, { ...fields, password: `${password}-wrong` });
      assert.deepEqual(chosen(), before);
      let landed = await submit(entry, fields);
      if (factor) landed = await submit("actionSecondFactor", { code: totpCode(secret), next: landed.searchParams.get("next")! });
      assert.equal((await query("SELECT status::text FROM invitations WHERE id=$1", [f.id])).rows[0].status, "accepted");
      // Sent to the signing once, with the company they work at still the remembered one.
      assert.equal(landed.searchParams.get("next"), step1(f));
      assert.deepEqual(chosen(), before);
      assert.deepEqual(await seen(user, "/m", second.org), ["staff", second.org]);
      // True today for everyone who is staff anywhere: every address resolves as staff, so the portal page is not theirs to see yet.
      assert.deepEqual(await seen(user, step1(f), second.org), ["staff", second.org]);
    }
  });

  if (kind === "tenant") test(`PLT-34 staff of two companies who joins a third as ${kind} by LINE keeps the remembered company; a refused join writes nothing`, async () => {
    const f = (await signing())[kind], user = await account(f);
    const first = await elsewhere(user, "staff", "0", "2026-01-01"), second = await elsewhere(user, "staff", "f", "2026-06-01");
    const refused = await lineJoin(f, { [ORG_COOKIE]: second.org }, true);
    assert.equal(refused.status, 401); assert.deepEqual([refused.org, refused.lease, refused.role], [undefined, undefined, undefined]);
    const done = await lineJoin(f, { [ORG_COOKIE]: second.org });
    assert.equal(done.status, 200); assert.equal(done.next, step1(f));
    // Written again for this host: the same company, and the lease stays.
    const kept = (org: string) => `${ORG_COOKIE}=${org}; Path=/; Secure; HttpOnly; SameSite=lax`;
    assert.deepEqual([done.org, done.lease], [kept(second.org), undefined]); assert.match(done.role!, new RegExp(`=${kind};`));
    assert.deepEqual(await seen(user, "/m", second.org), ["staff", second.org]);
    // Two cookies of one name: the one the app opens (the last) decides.
    const g = (await signing())[kind], again = await account(g), work = await elsewhere(again, "staff", "f", "2026-01-01");
    const both = await lineJoin(g, { [`other=1; ${ORG_COOKIE}`]: first.org, [ORG_COOKIE]: work.org });
    assert.deepEqual([both.status, both.org, both.lease], [200, kept(work.org), undefined]);
  });

  test(`PLT-34 a remembered company the ${kind} no longer works at, or only ever joined, is not kept`, async () => {
    for (const past of ["left", "only joined", "none", "not an id"] as const) {
      const f = (await signing())[kind], user = await account(f);
      const other = await elsewhere(user, past === "only joined" ? "tenant" : "staff", "0", "2026-01-01");
      if (past === "left") await query("UPDATE org_members SET status='removed' WHERE org_id=$1", [other.org]);
      const held = past === "none" ? randomUUID() : past === "not an id" ? "x" : other.org;
      if (kind === "tenant") {
        const done = await lineJoin(f, { [ORG_COOKIE]: held });
        assert.equal(done.status, 200, past);
        // This host only, like the Email join; production's wide lease choice is cleared in its own scope.
        assert.match(done.org!, new RegExp(`^${ORG_COOKIE}=${ORG_ID}; Path=/; Secure; HttpOnly; SameSite=lax$`), past);
        assert.match(done.lease!, /Max-Age=0/);
        const next = new Request("https://app.condola.app/", { headers: { cookie: done.org!.split(";")[0] } });
        assert.equal(cookieFrom(next, ORG_COOKIE), ORG_ID);
      }
      const g = (await signing())[kind]; await account(g);
      const { jar, submit } = browser({ [ORG_COOKIE]: held });
      await submit("actionAcceptInviteV3", { token: g.token, mode: "signin", password, confirm: password, consent: "on" });
      assert.equal(jar.get(ORG_COOKIE), ORG_ID);
    }
  });
}

test("OWN-37-AC1 / TEN-63-AC3 the mail of a signing links each joined signer to their own route, by the signing's ids only", async () => {
  const { lease, ids } = await unsent(), sent: { to: string; text: string }[] = [], site = process.env.CONDOLA_SITE_URL;
  for (const id of [ids.owner, ids.tenant]) {
    const email = (await query<{ email: string }>("SELECT email::text FROM contacts WHERE id=$1", [id])).rows[0].email;
    const user = await withClient(c => upsertInvitedUser(c, email, "Member", password)); assert.ok(user);
    await query("UPDATE contacts SET user_id=$2 WHERE id=$1", [id, user]);
  }
  const mailing = new EsignFlowV3({ enabled, secret: randomUUID(), catalog: testMailCatalog, mail: async (m: { to: string; text: string }) => { sent.push(m); return { ok: true as const, messageId: "local", provider: "cloudflare" as const }; },
    font: () => readFile(new URL("../../../public/fonts/DroidSansFallback-subset.ttf", import.meta.url)) });
  process.env.CONDOLA_SITE_URL = "https://app.condola.app";
  const made = await sendSigning3(staff, await terms(lease), origin, { flow: mailing, enabled })
    .finally(() => { if (site === undefined) delete process.env.CONDOLA_SITE_URL; else process.env.CONDOLA_SITE_URL = site; });
  const paths = sent.flatMap(m => [...m.text.matchAll(/https?:\/\/[^\s/]+(\/[^\s]+)/g)].map(found => found[1]));
  for (const route of ["/o/leases/signing", "/t/lease/signing"]) assert.ok(paths.includes(`${route}?caseId=${made.caseId}&versionId=${made.versionId}`), `${route} in ${paths}`);
  assert.equal(paths.some(path => path.includes(lease)), false);
});

test("PLT-81-AC10 the 2.0 form of a page from before goes back to the company's own page and changes nothing", async () => {
  for (const kind of ["owner", "tenant"] as const) {
    const f = (await signing())[kind], user = await account(f), before = { [ORG_COOKIE]: randomUUID() }, { jar, submit } = browser(before);
    const landed = await submit("actionAccept", { token: f.token, password, confirm: password, consent: "on" });
    assert.equal(landed.pathname, `/accept/${f.token}`);
    assert.deepEqual(Object.fromEntries(jar), before);
    assert.equal((await query("SELECT status::text FROM invitations WHERE id=$1", [f.id])).rows[0].status, "pending");
    assert.equal((await query("SELECT count(*)::int AS n FROM auth_sessions WHERE user_id=$1", [user])).rows[0].n, 0);
  }
});
