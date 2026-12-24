// B-005 S1 (PLT-56-AC6, R17-ACCEPT-EMAIL): the 3.0 Email join asks for the portal terms in the card, so a
// ticked consent passed to acceptInvite is recorded (source "portal") for the account the acceptance resolved.
// The v2 portal form sends no consent field and records none (unchanged). Uses only APIs that exist on base.
import assert from "node:assert/strict";
import test from "node:test";
import { acceptInvite, describeInvite } from "./auth";
import { provedJoin } from "./join-code-test-helper";
import { query } from "./db";
import { readConsent, consentCoversCurrent } from "./consent";
import { resolveEntryLocation } from "./consent-gate";
import { TERMS_VERSION, PRIVACY_VERSION } from "./legal-versions";
import { ORG_ID, USERS } from "./ids";
import { issuePortalInvite } from "./portal-invite";
import { resetAndSeed } from "./seed";
import type { Session } from "./types";

const meta = { ua: "test", ip: "203.0.113.72" };
const admin: Session = {
  userId: USERS.admin, sessionId: "b005-s1-consent", email: "staff@example.com", name: "Staff", kind: "staff", role: "admin",
  orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null,
};

async function tenantInvite() {
  const row = (await query<{ lease_id: string; contact_id: string }>(
    `SELECT l.id::text AS lease_id, c.id::text AS contact_id
       FROM contacts c
       JOIN lease_parties lp ON lp.contact_id = c.id AND lp.role = 'primary'
       JOIN leases l ON l.id = lp.lease_id
      WHERE c.org_id = $1 AND c.display_name = '李愛玲'`,
    [ORG_ID],
  )).rows[0];
  const issued = await issuePortalInvite(admin, { kind: "tenant", contactId: row.contact_id, leaseId: row.lease_id, pageId: row.lease_id }, "http://127.0.0.1:43123");
  if (issued.activated) throw new Error("unexpected activation");
  return { ...row, token: issued.token };
}
const total = async () => Number((await query<{ n: string }>(`SELECT count(*)::text AS n FROM public.consents WHERE source = 'portal'`)).rows[0].n);
const userOf = async (contactId: string) => (await query<{ id: string }>(`SELECT user_id::text AS id FROM contacts WHERE id = $1`, [contactId])).rows[0].id;

test.beforeEach(async () => {
  await resetAndSeed();
  await query(`DELETE FROM portal_invite_attempts`);
});

test("PLT-56-AC6 a v2 portal accept (no consent field) writes no consent", async () => {
  const invite = await tenantInvite();
  const before = await total();
  assert.equal((await acceptInvite(invite.token, "", "Fresh1234", "Fresh1234", meta)).ok, true);
  assert.equal(await total(), before);
});

test("S1-R05 a client `consent` field on the legacy path (consent=true, no record flag) writes no consent", async () => {
  const invite = await tenantInvite();
  const before = await total();
  assert.equal((await acceptInvite(invite.token, "", "Fresh1234", "Fresh1234", meta, "", "", true)).ok, true);
  assert.equal(await total(), before, "legacy consent field must not record the portal consent");
});

test("PLT-56-AC6 a ticked consent on the 3.0 Email join is recorded once, for the accepting account", async () => {
  await query(`UPDATE organizations SET feature_flags = feature_flags || '{"brand_v2":true,"brand_v3":true}'::jsonb WHERE id = $1`, [ORG_ID]);
  const invite = await tenantInvite();
  const before = await total();
  assert.equal((await acceptInvite(invite.token, "", "Fresh1234", "Fresh1234", meta, "", "", true, false, await provedJoin(invite.token))).ok, true);
  const user = await userOf(invite.contact_id);
  const mine = Number((await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM public.consents WHERE user_id = $1 AND source = 'portal'`, [user])).rows[0].n);
  assert.equal(await total(), before + 1, "B005S1-RED: portal consent not recorded");
  assert.equal(mine, 1, "B005S1-RED: portal consent not recorded for the accepting account");
  const record = await readConsent(user);
  assert.equal(record?.source, "portal");
  assert.equal(record?.terms_version, TERMS_VERSION);
  assert.equal(record?.privacy_version, PRIVACY_VERSION);
  assert.equal(consentCoversCurrent(record), true);
  assert.equal(await resolveEntryLocation("/t", { userId: user, kind: "tenant" }), "/t");
});

test("S1-R03 「登入並加入」 never creates an account: no login → same `auth` answer, invitation stays pending, no user row", async () => {
  const invite = await tenantInvite();
  const email = (await query<{ email: string }>(`SELECT email::text AS email FROM contacts WHERE id = $1`, [invite.contact_id])).rows[0].email;
  const users = async () => Number((await query<{ n: string }>(`SELECT count(*)::text AS n FROM auth.users WHERE lower(email) = lower($1)`, [email])).rows[0].n);
  const before = await users();
  const result = await acceptInvite(invite.token, "", "Fresh1234", "", meta, "", "", false, true);
  assert.equal(await users(), before, "B005S1-RED: sign-in join created an account");
  assert.deepEqual(result, { ok: false, error: "auth", kind: "tenant" });
  assert.equal((await describeInvite(invite.token, meta)).state, "ready", "invitation not consumed");
  assert.equal((await acceptInvite(invite.token, "", "Fresh1234", "Fresh1234", meta, "", "", true)).ok, true, "create path still works");
});
