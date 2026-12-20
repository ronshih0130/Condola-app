import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { appendConsentOn, buildStoredConsent, loadConsentRow } from "./consent";
import { disposableDbUrl } from "./test-disposable-db";

const target = disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const insertConsent = `INSERT INTO public.consents
  (user_id, accepted_at, terms_version, privacy_version, source)
  VALUES ($1, '2026-10-25T00:00:00Z', $2, 'privacy-v1', 'signup') RETURNING id`;

async function inTransaction(run: (db: Client) => Promise<void>) {
  const db = new Client({ connectionString: target.href });
  await db.connect();
  try {
    await db.query("BEGIN");
    try {
      await run(db);
    } finally {
      await db.query("ROLLBACK");
    }
  } finally {
    await db.end();
  }
}

async function inSavepoint<T>(db: Client, run: () => Promise<T>) {
  await db.query("SAVEPOINT privacy_f_check");
  try {
    return await run();
  } finally {
    await db.query("ROLLBACK TO SAVEPOINT privacy_f_check");
    await db.query("RELEASE SAVEPOINT privacy_f_check");
  }
}

function asRole<T>(db: Client, role: "authenticated" | "anon" | "service_role", user: string, run: () => Promise<T>) {
  return inSavepoint(db, async () => {
    await db.query(`SET LOCAL ROLE ${role}`);
    await db.query("SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claims', $2, true)",
      [user, JSON.stringify({ sub: user, role })]);
    return run();
  });
}

async function userFixture(db: Client) {
  const id = randomUUID();
  await db.query("INSERT INTO auth.users (id, email) VALUES ($1, $2)", [id, `${id}@privacy-f.example.invalid`]);
  return id;
}

async function consentFixture(db: Client, user: string, termsVersion = "terms-v1") {
  return (await db.query<{ id: string }>(insertConsent, [user, termsVersion])).rows[0].id;
}

async function eventsById(db: Client, ids: string[]) {
  const result = await db.query<{ event: { id: string; user_id: string | null } }>(
    "SELECT to_jsonb(c) AS event FROM public.consents c WHERE c.id = ANY($1::uuid[]) ORDER BY c.id", [ids],
  );
  return result.rows.map(({ event }) => event);
}

function rejectsMutation(db: Client, sql: string, params: unknown[] = []) {
  return inSavepoint(db, () => assert.rejects(db.query(sql, params), {
    code: "42501", message: "consents are append-only",
  }));
}

// Privacy F, DECISIONS.md (2026-12-14): hard deletion leaves the original
// append-only events, with their subject reference removed and no replacement.
test("Privacy F retains consent events after auth-user deletion", async (t) => {
  await inTransaction(async (db) => {
    const user = await userFixture(db);
    const ids = [await consentFixture(db, user), await consentFixture(db, user, "terms-v2")];
    const before = await eventsById(db, ids);
    assert.equal(before.length, 2);

    const deleted = await db.query("DELETE FROM auth.users WHERE id = $1", [user]);
    assert.equal(deleted.rowCount, 1);
    assert.equal((await db.query("SELECT 1 FROM auth.users WHERE id = $1", [user])).rowCount, 0);
    const after = await eventsById(db, ids);
    if (after.length === 0) assert.fail("PRIVF_AUTH_DELETE_LOST_BOTH_ROWS");
    assert.deepEqual(after, before.map((event) => ({ ...event, user_id: null })));
    const fk = await db.query(`SELECT convalidated, confdeltype FROM pg_constraint
      WHERE conrelid = 'public.consents'::regclass AND conname = 'consents_user_id_fkey'`);
    assert.deepEqual(fk.rows, [{ convalidated: true, confdeltype: "n" }]);
  });

  await t.test("append-only guards admit only the FK nulling of the subject", () => inTransaction(async (db) => {
    const user = await userFixture(db);
    const other = await userFixture(db);
    const id = await consentFixture(db, user);
    const before = await eventsById(db, [id]);

    await rejectsMutation(db, "UPDATE public.consents SET terms_version = 'forged' WHERE id = $1", [id]);
    await rejectsMutation(db, "DELETE FROM public.consents WHERE id = $1", [id]);
    await rejectsMutation(db, "TRUNCATE public.consents");
    await rejectsMutation(db, "UPDATE public.consents SET user_id = NULL WHERE id = $1", [id]);
    await rejectsMutation(db, "UPDATE public.consents SET user_id = $2 WHERE id = $1", [id, other]);
    await rejectsMutation(db, insertConsent, [null, "terms-v1"]);
    await asRole(db, "service_role", user, () => assert.rejects(
      db.query(insertConsent, [null, "terms-v1"]), { code: "42501", message: "consents are append-only" },
    ));
    await inSavepoint(db, () => assert.rejects(db.query(insertConsent, [randomUUID(), "terms-v1"]), { code: "23503" }));

    await db.query(`
      CREATE TEMP TABLE privacy_f_nested_null (consent_id uuid);
      CREATE FUNCTION pg_temp.privacy_f_nested_null() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE public.consents SET user_id = NULL WHERE id = NEW.consent_id;
        RETURN NEW;
      END $$;
      CREATE TRIGGER privacy_f_nested_null BEFORE INSERT ON privacy_f_nested_null
        FOR EACH ROW EXECUTE FUNCTION pg_temp.privacy_f_nested_null();
    `);
    await rejectsMutation(db, "INSERT INTO pg_temp.privacy_f_nested_null VALUES ($1)", [id]);

    await inSavepoint(db, async () => {
      // PostgreSQL runs triggers of the same kind in name order. This changes
      // the payload before the append-only guard sees the FK's UPDATE.
      await db.query(`
        CREATE FUNCTION pg_temp.privacy_f_alter_payload() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          NEW.terms_version := 'forged';
          RETURN NEW;
        END $$;
        CREATE TRIGGER a_privacy_f_alter_payload BEFORE UPDATE ON public.consents
          FOR EACH ROW WHEN (OLD.user_id IS NOT NULL AND NEW.user_id IS NULL)
          EXECUTE FUNCTION pg_temp.privacy_f_alter_payload();
      `);
      await assert.rejects(db.query("DELETE FROM auth.users WHERE id = $1", [user]), {
        code: "42501", message: "consents are append-only",
      });
    });
    assert.equal((await db.query("SELECT 1 FROM auth.users WHERE id = $1", [user])).rowCount, 1);
    assert.deepEqual(await eventsById(db, [id]), before);

    await db.query("DELETE FROM auth.users WHERE id = $1", [user]);
    await rejectsMutation(db, "UPDATE public.consents SET terms_version = 'forged' WHERE id = $1", [id]);
    await rejectsMutation(db, "UPDATE public.consents SET user_id = $2 WHERE id = $1", [id, other]);
    await rejectsMutation(db, "DELETE FROM public.consents WHERE id = $1 AND user_id IS NULL", [id]);
    await rejectsMutation(db, "TRUNCATE public.consents");
    assert.deepEqual(await eventsById(db, [id]), before.map((event) => ({ ...event, user_id: null })));
  }));

  await t.test("live readers, stale JWTs, ownership, ordering and idempotent writes", () => inTransaction(async (db) => {
    const user = await userFixture(db);
    const other = await userFixture(db);
    const otherConsent = await consentFixture(db, other);
    const accepted = buildStoredConsent("signup", new Date("2026-10-25T00:00:00Z"));
    await appendConsentOn(db, user, accepted);
    await appendConsentOn(db, user, accepted);
    const first = await db.query<{ id: string }>("SELECT id FROM public.consents WHERE user_id = $1", [user]);
    assert.equal(first.rowCount, 1);

    const later = await db.query<{ id: string; terms_version: string }>(`
      INSERT INTO public.consents (user_id, accepted_at, terms_version, privacy_version, source, recorded_at)
      SELECT $1, '2026-10-25T00:00:00Z', version, 'privacy-v1', 'reconsent', now() + interval '1 second'
      FROM (VALUES ('terms-v2'), ('terms-v3')) AS versions(version)
      RETURNING id, terms_version`, [user]);
    const ids = [...first.rows, ...later.rows].map(({ id }) => id).sort();
    const visible = () => db.query<{ id: string }>(
      "SELECT id FROM public.consents WHERE id = ANY($1::uuid[]) ORDER BY id", [[...ids, otherConsent]],
    );
    const ownRecords = () => db.query<{ record_id: string }>(
      "SELECT record_id FROM app.prop04_my_consent_records() WHERE kind = 'terms_privacy' ORDER BY record_id",
    );
    const loadLatest = (id: string) => loadConsentRow(id, (subject, run) => asRole(db, "service_role", subject ?? "", () => run(db)));

    assert.deepEqual((await asRole(db, "authenticated", user, visible)).rows.map(({ id }) => id), ids);
    assert.deepEqual((await asRole(db, "authenticated", user, ownRecords)).rows.map(({ record_id }) => record_id), ids);
    assert.deepEqual((await asRole(db, "authenticated", other, visible)).rows, [{ id: otherConsent }]);
    await assert.rejects(asRole(db, "anon", user, visible), { code: "42501" });
    await assert.rejects(asRole(db, "anon", user, ownRecords), { code: "42501" });
    const latestId = later.rows.map(({ id }) => id).sort().at(-1);
    const latest = later.rows.find(({ id }) => id === latestId)!;
    assert.equal((await loadLatest(user))?.terms_version, latest.terms_version);

    await db.query("DELETE FROM auth.users WHERE id = $1", [user]);
    assert.deepEqual((await asRole(db, "authenticated", user, visible)).rows, []);
    assert.deepEqual((await asRole(db, "authenticated", user, ownRecords)).rows, []);
    assert.deepEqual((await asRole(db, "authenticated", other, visible)).rows, [{ id: otherConsent }]);
    assert.equal(await loadLatest(user), null);
  }));
});
