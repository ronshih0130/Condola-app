import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { asApiRole } from "./esign/line-source-guard.test";
import { insertPartnerDocumentsOn, verifiedPartnerDocuments } from "./partner-consent";
import { partnerTestRuntime } from "./partner-consent-test-fixture";
import { disposableDbUrl } from "./test-disposable-db";

const target = disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);

async function fixture(run: (db: Client, org: string, user: string) => Promise<void>) {
  const db = new Client({ connectionString: target.href });
  await db.connect();
  try {
    await db.query("BEGIN");
    const org = randomUUID();
    const user = randomUUID();
    await db.query("INSERT INTO organizations (id, name, country_code, default_currency) VALUES ($1, 'Original firm', 'TW', 'TWD')", [org]);
    await db.query("INSERT INTO auth.users (id, email) VALUES ($1, $2)", [user, user + "@example.invalid"]);
    await db.query("INSERT INTO profiles (id, display_name, email) VALUES ($1, 'Representative', $2)", [user, user + "@example.invalid"]);
    await db.query("INSERT INTO org_members (org_id, user_id, role, status) VALUES ($1, $2, 'admin', 'active')", [org, user]);
    await run(db, org, user);
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
}

async function saved<T>(db: Client, run: () => Promise<T>) {
  await db.query("SAVEPOINT partner_retention");
  try { return await run(); }
  finally {
    await db.query("ROLLBACK TO SAVEPOINT partner_retention");
    await db.query("RELEASE SAVEPOINT partner_retention");
  }
}

async function documents() {
  const docs = await verifiedPartnerDocuments("en", partnerTestRuntime());
  assert.ok(docs);
  return docs;
}

test("F12 organization deletion retains immutable partner evidence", () => fixture(async (db, org, user) => {
  await insertPartnerDocumentsOn(db, org, user, await documents(), { ip: null, ua: null });
  const before = (await db.query("SELECT * FROM partner_agreement_consents WHERE company_id = $1 ORDER BY id", [org])).rows;
  assert.equal(before.length, 2);
  const ids = before.map(row => row.id);
  const read = () => db.query("SELECT * FROM partner_agreement_consents WHERE id = ANY($1::uuid[]) ORDER BY id", [ids]);
  await db.query("UPDATE organizations SET name = 'Renamed firm' WHERE id = $1", [org]);
  for (const sql of [
    "UPDATE partner_agreement_consents SET company_id = NULL WHERE id = ANY($1::uuid[])",
    "UPDATE partner_agreement_consents SET version = 'forged' WHERE id = ANY($1::uuid[])",
    "DELETE FROM partner_agreement_consents WHERE id = ANY($1::uuid[])",
  ]) {
    await saved(db, () => assert.rejects(db.query(sql, [ids]), { code: "42501" }));
    await saved(db, async () => {
      await asApiRole(db, "service_role");
      await assert.rejects(db.query(sql, [ids]), { code: "42501" });
    });
  }
  await db.query("DELETE FROM organizations WHERE id = $1", [org]);
  const after = (await read()).rows;
  if (!after.length) assert.fail("F12_ORG_DELETE_LOST_PARTNER_EVIDENCE");
  assert.deepEqual(after, before.map(row => ({ ...row, company_id: null })));
  for (const row of after) {
    assert.equal(row.company_id_snapshot, org);
    assert.equal(row.company_name_snapshot, "Original firm");
  }
  const fk = await db.query(`SELECT convalidated, confdeltype FROM pg_constraint
    WHERE conrelid = 'public.partner_agreement_consents'::regclass
      AND conname = 'partner_agreement_consents_company_id_fkey'`);
  assert.deepEqual(fk.rows, [{ convalidated: true, confdeltype: "n" }]);
  await saved(db, async () => {
    await asApiRole(db, "authenticated");
    await db.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [user]);
    assert.equal((await read()).rowCount, 0);
  });
  await saved(db, async () => {
    await asApiRole(db, "anon");
    await assert.rejects(read(), { code: "42501" });
  });
  await saved(db, () => assert.rejects(db.query("DELETE FROM partner_agreement_consents WHERE id = ANY($1::uuid[])", [ids]), { code: "42501" }));
  await saved(db, () => assert.rejects(db.query("UPDATE partner_agreement_consents SET company_id = $2 WHERE id = ANY($1::uuid[])", [ids, org]), { code: "42501" }));
}));

test("F24 partner consent refuses absent or overlong submitted representative name", () => fixture(async (db, org, user) => {
  const docs = await documents();
  for (const name of [null, "", "   ", "\t", "x".repeat(201), "😀".repeat(201)]) {
    await saved(db, async () => {
      await asApiRole(db, "service_role");
      await assert.rejects(insertPartnerDocumentsOn(db, org, user, docs, { ip: null, ua: null }, name),
        { message: "errors.partnerConsenterNameRequired" }, "F24_MISSING_NAME_ACCEPTED");
    });
    await saved(db, async () => {
      await asApiRole(db, "service_role");
      await assert.rejects(db.query(`INSERT INTO partner_agreement_consents
        (company_id, user_id, doc_type, version, locale, document_sha256, authority_attested, actor_role, consenter_name)
        VALUES ($1, $2, 'privacy', 'F24-invalid', 'en', $3, true, 'admin', $4)`,
        [org, user, "a".repeat(64), name]), { code: "23514" });
    });
  }
  assert.equal((await db.query("SELECT 1 FROM partner_agreement_consents WHERE company_id = $1", [org])).rowCount, 0);
}));

test("F24 consent stores the submitted name while leaving the profile unchanged", () => fixture(async (db, org, user) => {
  const docs = await documents();
  for (const [profileName, submitted, expected] of [
    ["", "  Typed Signer  ", "Typed Signer"],
    ["Representative", "Representative", "Representative"],
    ["", "😀".repeat(200), "😀".repeat(200)],
  ]) {
    await db.query("UPDATE profiles SET display_name = $2 WHERE id = $1", [user, profileName]);
    const profileBefore = (await db.query("SELECT * FROM profiles WHERE id = $1", [user])).rows;
    await saved(db, async () => {
      await asApiRole(db, "service_role");
      await insertPartnerDocumentsOn(db, org, user, docs, { ip: null, ua: null }, submitted);
      const evidence = await db.query("SELECT consenter_name FROM partner_agreement_consents WHERE company_id = $1", [org]);
      assert.deepEqual(evidence.rows, [{ consenter_name: expected }, { consenter_name: expected }]);
      assert.deepEqual((await db.query("SELECT * FROM profiles WHERE id = $1", [user])).rows, profileBefore);
    });
  }
}));

test("F12 nested trigger cannot detach consent from a live organization", () => fixture(async (db, org, user) => {
  await insertPartnerDocumentsOn(db, org, user, await documents(), { ip: null, ua: null });
  const before = (await db.query("SELECT * FROM partner_agreement_consents WHERE company_id = $1 ORDER BY id", [org])).rows;
  assert.equal(before.length, 2);
  await db.query(`CREATE TEMP TABLE partner_retention_scratch (company_id uuid, change_version boolean);
    CREATE FUNCTION pg_temp.try_detach_partner_consent() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE public.partner_agreement_consents
        SET company_id = NULL, version = CASE WHEN NEW.change_version THEN 'forged' ELSE version END
        WHERE company_id = NEW.company_id;
      RETURN NEW;
    END
    $$;
    CREATE TRIGGER try_detach_partner_consent AFTER INSERT ON partner_retention_scratch
      FOR EACH ROW EXECUTE FUNCTION pg_temp.try_detach_partner_consent();`);
  for (const changeVersion of [false, true]) {
    await saved(db, () => assert.rejects(db.query(
      "INSERT INTO partner_retention_scratch VALUES ($1, $2)", [org, changeVersion]), { code: "42501" }));
  }
  assert.deepEqual((await db.query("SELECT * FROM partner_agreement_consents WHERE company_id = $1 ORDER BY id", [org])).rows, before);
}));
