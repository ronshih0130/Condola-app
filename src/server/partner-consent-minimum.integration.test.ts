// The minimum privacy version: who is asked again after a change of the text, on real PostgreSQL.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { buildStoredConsent } from "./consent";
import { requireCurrentConsent } from "./consent-gate";
import { svc } from "./db";
import { PRIVACY_VERSION } from "./legal-versions";
import { readPartnerStateOn, recordPartnerConsentOn, type PartnerRuntime } from "./partner-consent";
import { PARTNER_PRIVACY_MIN_VERSION } from "./partner-consent-rules";
import { partnerTestRuntime, shownBy } from "./partner-consent-test-fixture";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const ROLES = ["admin", "manager", "accountant", "maintenance"] as const;
/** What acceptances of the text before #691 (57224a23) and of the text since then hold. The version is the same for both. */
const STORED = {
  before: { version: "v3.0@2099-12-31", sha: "929538465f287943729aa6242a0e408d3ea4ac97c8ab32b7859719c720ba5391" },
  after: { version: "v3.0@2099-12-31", sha: "d8f10534af9118bce5fad968c992e0eed64db7a60c1e9eb4520dfdbdd3250891" },
};
const text = readFileSync("content/legal/privacy.md", "utf8");
const ADMISSION = /SELECT count\(\*\) AS matching_rows[^;]+;/.exec(readFileSync("docs/privacy/partner-admission-check.md", "utf8"))![0];
const today = partnerTestRuntime(text);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  await db.query(`INSERT INTO platform_settings(key,value,description) VALUES('design_partner_consent_gate','"on"','test')
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
});
test.after(async () => {
  await db?.end();
  await clone?.cleanup();
});

type Company = { id: string; staff: Record<(typeof ROLES)[number], Session> };
async function company(): Promise<Company> {
  const id = randomUUID(), staff = {} as Company["staff"];
  await db.query("INSERT INTO organizations(id,name,country_code,default_currency) VALUES($1,$2,'TW','TWD')", [id, `Minimum-${id}`]);
  for (const role of ROLES) {
    const userId = randomUUID(), email = `${userId}@example.test`;
    await db.query("INSERT INTO auth.users(id,email) VALUES($1,$2)", [userId, email]);
    await db.query("INSERT INTO profiles(id,display_name,email) VALUES($1,'Signer',$2)", [userId, email]);
    await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3::org_role,'active')", [id, userId, role]);
    staff[role] = { userId, orgId: id, liveOrgId: id, kind: "staff", role, sessionId: "minimum", email, name: "Signer",
      environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("reconsent") };
  }
  return { id, staff };
}
const rows = async (id: string) => (await db.query<{ id: string; version: string; sha: string }>(
  "SELECT id::text, version, document_sha256 AS sha FROM partner_agreement_consents WHERE company_id=$1 ORDER BY recorded_at, id", [id])).rows;
/** An acceptance as an earlier release stored it. */
const stored = (of: Company, version: string, sha: string, more: { doc?: string; locale?: string } = {}) => db.query(
  `INSERT INTO partner_agreement_consents(company_id,user_id,doc_type,version,locale,document_sha256,authority_attested,actor_role,consenter_name)
   VALUES($1,$2,$3,$4,$5,$6,true,'admin','Signer')`, [of.id, of.staff.admin.userId, more.doc ?? "privacy", version, more.locale ?? "zh-TW", sha]);
const accept = (session: Session, runtime: PartnerRuntime) =>
  svc(session.userId, (client) => recordPartnerConsentOn(client, session, true, true, { ip: null, ua: null }, "Signer", shownBy(runtime), runtime));

/** Who of the company is asked. Through the state and through the gate that every request passes. */
async function asked(of: Company, runtime: PartnerRuntime = today) {
  const who: string[] = [];
  for (const role of ROLES) {
    const partnerConsent = await readPartnerStateOn(db, of.staff[role], runtime);
    assert.equal(partnerConsent.active, true);
    // The text that is served now is the one on offer.
    assert.equal(partnerConsent.documents.length, 1);
    const answer = await requireCurrentConsent({ ...of.staff[role], partnerConsent }, "api");
    assert.equal(answer?.status ?? null, partnerConsent.required ? 403 : null, role);
    if (partnerConsent.required) who.push(role);
  }
  // The query of docs/privacy/partner-admission-check.md says the same as the app.
  const [major, minor] = (runtime.minimum ?? PARTNER_PRIVACY_MIN_VERSION).slice(1).split(".").map(Number);
  const found = (await db.query<{ matching_rows: string }>(ADMISSION.replaceAll(":'org'", "$1").replaceAll(":'privacy_locale'", "$2")
    .replace(":min_major", "$3::int").replace(":min_minor", "$4::int"), [of.id, "zh-TW", major, minor])).rows[0];
  assert.equal(Number(found.matching_rows) > 0, who.length === 0);
  return who;
}
const everyone = [...ROLES];
const withText = (more: string, version = "v3.0", minimum?: string): PartnerRuntime => {
  const runtime = partnerTestRuntime(text.replace("- 版本：v3.0", `- 版本：${version}`) + more);
  runtime.config.documents.privacy[0].version = version;
  return { ...runtime, minimum };
};

test("changed words with the same minimum ask nobody", async () => {
  const own = await company();
  assert.deepEqual(await asked(own), everyone);
  await accept(own.staff.admin, today);
  assert.deepEqual(await asked(own), []);
  assert.deepEqual(await asked(own, withText("\n一個改過的句子。\n")), []);
  assert.equal((await rows(own.id)).length, 1);
});

test("the minimum covers acceptances of the text before and after #691, also once the real date is set", async () => {
  const [entry] = today.config.documents.privacy;
  assert.equal(entry.version, "v3.0");
  for (const { version, sha } of Object.values(STORED)) {
    const own = await company();
    await stored(own, version, sha);
    assert.deepEqual(await asked(own), [], sha);
    const dated = partnerTestRuntime(text.replace(`- 生效日期：${PRIVACY_VERSION}`, "- 生效日期：2026-12-24"), "2026-12-24");
    Object.assign(dated.config.documents.privacy[0], { effective_date: "2026-12-24", min_privacy_version: "2026-12-24" });
    assert.deepEqual(await asked(own, dated), [], sha);
  }
});

test("a raised minimum asks every company once, and an administrator's acceptance lets the colleagues in", async () => {
  const major = withText("\n一個重大的改變。\n", "v3.1", "v3.1"), companies = [await company(), await company()];
  for (const own of companies) await stored(own, STORED.before.version, STORED.before.sha);
  for (const own of companies) {
    assert.deepEqual(await asked(own, major), everyone);
    const [old] = await rows(own.id);
    for (const role of ["manager", "accountant", "maintenance"] as const) await assert.rejects(accept(own.staff[role], major));
    assert.deepEqual(await rows(own.id), [old]);
    await accept(own.staff.admin, major);
    await accept(own.staff.admin, major);
    assert.deepEqual(await asked(own, major), []);
    const now = await rows(own.id), [served] = (await readPartnerStateOn(db, own.staff.admin, major)).documents;
    assert.equal(now.length, 2);
    assert.deepEqual(now.find((row) => row.id === old.id), old);
    const added = now.find((row) => row.id !== old.id)!;
    assert.deepEqual([added.version, added.sha], [`v3.1@${PRIVACY_VERSION}`, served.sha256]);
    // Another change of words after it asks nobody.
    assert.deepEqual(await asked(own, withText("\n另一個改過的句子。\n", "v3.1", "v3.1")), []);
  }
});

test("a company without an acceptance that counts is asked", async () => {
  const other = await company();
  await accept(other.staff.admin, today);
  const own = await company();
  assert.deepEqual(await asked(own), everyone, "only another company has accepted");
  const { sha } = STORED.after;
  for (const version of ["v2.1@2026-10-29", "v2.9@2099-12-31", "v3.0", "v3@2099-12-31", "3.0@2099-12-31", "v3.0@soon", "v3.0-draft@2099-12-31"]) await stored(own, version, sha);
  await stored(own, "v3.0@2099-12-31", sha, { doc: "partner_agreement" });
  await stored(own, "v3.0@2099-12-31", sha, { locale: "en" });
  assert.deepEqual(await asked(own), everyone);
  assert.deepEqual(await asked(other), []);
});

test("an acceptance without a complete declaration doesn't count", async () => {
  const own = await company();
  await db.query("BEGIN");
  try {
    // Rows can be older than these rules. The rollback restores them.
    await db.query(`DO $$ DECLARE one record; BEGIN
      FOR one IN SELECT conname FROM pg_constraint WHERE conrelid='public.partner_agreement_consents'::regclass AND contype='c' LOOP
        EXECUTE format('ALTER TABLE public.partner_agreement_consents DROP CONSTRAINT %I', one.conname); END LOOP; END $$`);
    await db.query("ALTER TABLE partner_agreement_consents DISABLE TRIGGER USER");
    await db.query("ALTER TABLE partner_agreement_consents ALTER COLUMN recorded_at DROP NOT NULL");
    await stored(own, STORED.after.version, STORED.after.sha);
    assert.deepEqual(await asked(own), []);
    for (const wrong of ["authority_attested=NULL", "authority_attested=false", "actor_role='manager'", "actor_role=NULL", "consenter_name=' '", "consenter_name=NULL",
      "consented_at=now()+interval '1 day'", "recorded_at=now()+interval '1 day'", "document_sha256=''"]) {
      await db.query("SAVEPOINT declaration");
      await db.query(`UPDATE partner_agreement_consents SET ${wrong} WHERE company_id=$1`, [own.id]);
      assert.deepEqual(await asked(own), everyone, wrong);
      await db.query("ROLLBACK TO SAVEPOINT declaration");
    }
  } finally { await db.query("ROLLBACK"); }
});
