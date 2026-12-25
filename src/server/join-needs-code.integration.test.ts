/** PLT-81-AC10: at a 3.0 company a new account comes with a code, for every kind of invitation and whichever form was
 * sent. Disposable clone, real transactions, no mail and no sign-in provider. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { acceptInvite, inviteMember } from "./auth";
import { brand, fixture, meta, password, setup, staff } from "./b005-s2b-test-fixture";
import { query } from "./db";
import { ORG_ID } from "./ids";
import { hashInviteToken } from "./portal-invite";
import { cloneTestDatabase } from "./test-database-clone";

const saved = process.env;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, cleanup: Awaited<ReturnType<typeof setup>>;
test.before(async () => {
  clone = await cloneTestDatabase();
  process.env = { ...saved, HYPERDRIVE_ENABLED: "false", TEAM_INVITES_ORG_ALLOWLIST: ORG_ID };
  for (const name of ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL"]) delete process.env[name];
  cleanup = await setup();
  await brand(true);
  await query("UPDATE organizations SET plan_tier='standard', settings=settings||'{\"plan\":{\"tier\":\"standard\"}}'::jsonb WHERE id=$1", [ORG_ID]);
});
test.after(async () => {
  try { await cleanup?.(); } finally { process.env = saved; await clone?.cleanup(); }
});

const state = async (token: string, email: string) => (await query(`SELECT (SELECT count(*)::int FROM auth.users WHERE lower(email)=lower($2)) AS accounts,
  (SELECT to_jsonb(i) FROM invitations i WHERE i.code_hash=$1) AS invitation, (SELECT count(*)::int FROM consents) AS consents,
  (SELECT count(*)::int FROM auth_sessions) AS sessions`, [hashInviteToken(token), email])).rows[0];

for (const kind of ["tenant", "owner", "team_member"] as const) {
  test(`PLT-81-AC10 ${kind}: the form without a code opens no account at a 3.0 company`, async () => {
    const email = `${randomUUID()}@example.com`;
    const link = kind === "team_member" ? { email, token: (await inviteMember(staff, { email, name: "Hire", role: "manager" })).token } : await fixture(kind);
    const before = await state(link.token, link.email);
    assert.equal(before.accounts, 0);
    const answer = await acceptInvite(link.token, "Member", password, password, meta, link.email, "", true);
    assert.deepEqual(await state(link.token, link.email), before, "nothing is saved without the code");
    assert.deepEqual(answer, { ok: false, error: "code", kind });
  });
}

test("PLT-81 a 2.0 company joins as before", async () => {
  await brand(false);
  try {
    const link = await fixture("tenant");
    assert.equal((await acceptInvite(link.token, "", password, password, meta, link.email, "", true)).ok, true);
  } finally { await brand(true); }
});
