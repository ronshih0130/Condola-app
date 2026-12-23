// B-005 S1 T-OFF-2 (design note r3 §6.1): pin the invite page's describe statement sequence.
// Strip the two brand-flag columns added to the existing SELECT, as before. The Hyperdrive trial
// (docs/design/hyperdrive-staging.md) moves SET statement_timeout = '8s' after BEGIN as SET LOCAL.
// The pinned digest includes that transaction-local timeout; all other statements match base df15edad.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { describeInvite } from "./auth";
import { query } from "./db";
import { ORG_ID, USERS } from "./ids";
import { issuePortalInvite } from "./portal-invite";
import { resetAndSeed } from "./seed";
import type { Session } from "./types";

const FRAGMENT = ",\n                o.feature_flags -> 'brand_v2' AS brand_v2, o.feature_flags -> 'brand_v3' AS brand_v3";
/** Brand 4.0's look flag, read in the same SELECT. */
const FRAGMENT_V4 = ",\n                o.feature_flags -> 'brand_v4' AS brand_v4";
const admin: Session = {
  userId: USERS.admin, sessionId: "b005-s1-sql", email: "staff@example.com", name: "Staff", kind: "staff", role: "admin",
  orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null,
};

async function trace(fn: () => Promise<unknown>) {
  const proto = Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const original = proto.query;
  const seen: string[] = [];
  proto.query = function (this: unknown, ...args: unknown[]) {
    const first = args[0];
    const text = typeof first === "string" ? first : (first as { text?: string })?.text ?? "";
    seen.push(text.split(FRAGMENT).join("").split(FRAGMENT_V4).join("").replace(/\s+/g, " ").trim());
    return original.apply(this, args);
  } as typeof proto.query;
  try {
    await fn();
  } finally {
    proto.query = original;
  }
  return seen;
}

test.before(async () => {
  await resetAndSeed();
  await query(`DELETE FROM portal_invite_attempts`);
});

test("T-OFF-2 describe issues the base statement sequence for ready, revoked and unknown tokens", async () => {
  const row = (await query<{ lease_id: string; contact_id: string }>(
    `SELECT l.id::text AS lease_id, c.id::text AS contact_id
       FROM contacts c JOIN lease_parties lp ON lp.contact_id = c.id AND lp.role = 'primary'
       JOIN leases l ON l.id = lp.lease_id
      WHERE c.org_id = $1 AND c.display_name = '李愛玲'`, [ORG_ID])).rows[0];
  const issued = await issuePortalInvite(admin, { kind: "tenant", contactId: row.contact_id, leaseId: row.lease_id, pageId: row.lease_id }, "http://127.0.0.1:43123");
  if (issued.activated) throw new Error("unexpected activation");
  const meta = { ip: "203.0.113.73" };
  const ready = await trace(() => describeInvite(issued.token, meta));
  const rotated = await issuePortalInvite(admin, { kind: "tenant", contactId: row.contact_id, leaseId: row.lease_id, pageId: row.lease_id, rotate: true }, "http://127.0.0.1:43123");
  if (rotated.activated) throw new Error("unexpected activation");
  const revoked = await trace(() => describeInvite(issued.token, meta));
  const unknown = await trace(() => describeInvite("u".repeat(43), meta));
  const digest = createHash("sha256").update(JSON.stringify({ ready, revoked, unknown })).digest("hex");
  console.log(`B005S1-SQL counts ready=${ready.length} revoked=${revoked.length} unknown=${unknown.length} digest=${digest}`);
  assert.equal(digest, "00e84f2091ffcc39da8f68291d1bd3213803050f9611829e7dd96b4eae0f3765", "describe statement sequence differs from base");
});
