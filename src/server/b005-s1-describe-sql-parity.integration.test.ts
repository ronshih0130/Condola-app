// B-005 S1 T-OFF-2 (design note r3 §6.1): the invite page's describe step issues the same statements as base.
// The only permitted difference is the two brand-flag columns added to the existing describe SELECT; with that
// fragment removed, the normalized statement sequence must hash to the value recorded on base df15edad
// (this file runs green on base and on head). Uses only describeInvite, which exists on base.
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
    seen.push(text.split(FRAGMENT).join("").replace(/\s+/g, " ").trim());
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
  assert.equal(digest, "45932f01592e74ee7ca1f1ed6f147fefc8f28a4b4f86a6dc38512601d842379f", "describe statement sequence differs from base");
});
