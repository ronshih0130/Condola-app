import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { Client } from "pg";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG_ID, ORG2_ID } from "./ids";
import { TENANT_ACCOUNT_GATE_SQL, tenantHomeLeases } from "./tenant-account";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

const on = { enabled: true, allowed_org_ids: [ORG_ID] };
const cases: [string, unknown, unknown, boolean][] = [
  ["on", on, true, true],
  ["mixed list with match", { ...on, allowed_org_ids: [null, 1, {}, ORG2_ID, ORG_ID] }, true, true],
  ["missing row", undefined, true, false],
  ["null row value", null, true, false],
  ["missing enabled", { allowed_org_ids: [ORG_ID] }, true, false],
  ["disabled", { ...on, enabled: false }, true, false],
  ["string enabled", { ...on, enabled: "true" }, true, false],
  ["missing list", { enabled: true }, true, false],
  ["scalar list", { ...on, allowed_org_ids: ORG_ID }, true, false],
  ["object list", { ...on, allowed_org_ids: { [ORG_ID]: true } }, true, false],
  ["nested list", { ...on, allowed_org_ids: [[ORG_ID]] }, true, false],
  ["empty list", { ...on, allowed_org_ids: [] }, true, false],
  ["other org", { ...on, allowed_org_ids: [ORG2_ID] }, true, false],
  ["missing override", on, undefined, false],
  ["null override", on, null, false],
  ["string override", on, "true", false],
  ["disabled override", on, false, false],
];

// TEN-18 / TEN-30 Q9. Compare the precheck itself, before the RPC could mask
// a false positive. Keep uid, environment, contact and active session valid.
test("B-020 /t gate matches app.b020_admit through authenticated b020_my_sessions", async t => {
  const clone = await cloneTestDatabase();
  const db = new Client({ connectionString: clone.url });
  t.after(async () => { try { await db.end(); } finally { await clone.cleanup(); } });
  await db.connect();
  const session: Session = {
    userId: randomUUID(), sessionId: randomUUID(), orgId: ORG_ID, liveOrgId: ORG_ID,
    environment: "live", kind: "tenant", role: null, leaseId: null,
    email: "", name: "", locale: "en", calendar: "gregorian",
  };
  await db.query(`INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')`,
    [session.userId, `${session.userId}@example.invalid`]);
  await db.query(`INSERT INTO contacts(org_id,is_tenant,display_name,user_id) VALUES($1,true,'B020',$2)`,
    [ORG_ID, session.userId]);
  await db.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')`,
    [session.sessionId, session.userId, randomUUID()]);

  for (const [label, global, override, expected] of cases) await t.test(label, async () => {
    await db.query("BEGIN");
    try {
      if (global === undefined) {
        await db.query("DELETE FROM public.platform_settings WHERE key='tenant_account_settings'");
      } else {
        await db.query("UPDATE public.platform_settings SET value=$1::jsonb WHERE key='tenant_account_settings'",
          [JSON.stringify(global)]);
      }
      await db.query(`UPDATE public.organizations SET feature_flags =
          (feature_flags - 'tenant_account_settings') || $1::jsonb WHERE id=$2`,
        [JSON.stringify({ tenant_account_settings: override }), ORG_ID]);
      await db.query(`SELECT set_config('request.jwt.claim.sub',$1,true),
        set_config('app.active_org_id',$2,true), set_config('app.env',$3,true)`,
        [session.userId, session.orgId, session.environment]);
      await asApiRole(db, "authenticated");
      const gate = (await db.query<{ enabled: boolean }>(TENANT_ACCOUNT_GATE_SQL, [session.orgId])).rows[0].enabled;
      let admitted = false;
      try {
        const rows = await db.query("SELECT id FROM app.b020_my_sessions($1)", [session.orgId]);
        assert.equal(rows.rows[0]?.id, session.sessionId);
        admitted = true;
      } catch (error) {
        assert.match(String(error), /Account settings unavailable/);
        assert.equal((error as { code?: string }).code, "42501");
      }
      assert.equal(admitted, expected);
      assert.equal(gate, admitted);
    } finally {
      await db.query("ROLLBACK");
    }
  });

  // The real reader through the real tx(): READ ONLY, one transaction, rollback on refusal.
  await t.test("tenantHomeLeases admits when ON and keeps the lease read when B020 refuses", async () => {
    const cookies = mock.method(nextHeaders, "cookies", async () => ({ get: () => undefined }));
    const errors = mock.method(console, "error", () => {});
    try {
      await db.query("UPDATE public.platform_settings SET value=$1::jsonb WHERE key='tenant_account_settings'", [JSON.stringify(on)]);
      await db.query(`UPDATE public.organizations SET feature_flags = feature_flags || '{"tenant_account_settings":true}' WHERE id=$1`, [ORG_ID]);
      assert.deepEqual(await tenantHomeLeases(session), { leases: [], accountAllowed: true });
      assert.equal(errors.mock.callCount(), 0);
      await db.query("UPDATE contacts SET archived_at=now() WHERE org_id=$1 AND user_id=$2", [ORG_ID, session.userId]);
      assert.deepEqual(await tenantHomeLeases(session), { leases: [], accountAllowed: false });
      assert.equal(errors.mock.callCount(), 1);
      await db.query(`UPDATE public.organizations SET feature_flags = feature_flags - 'tenant_account_settings' WHERE id=$1`, [ORG_ID]);
      assert.deepEqual(await tenantHomeLeases(session), { leases: [], accountAllowed: false });
      assert.equal(errors.mock.callCount(), 1, "OFF must not reach B020 or log");
    } finally {
      cookies.mock.restore();
      errors.mock.restore();
    }
  });
});
