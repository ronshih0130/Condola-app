import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { decideBankMatch, importBankFile } from "./bank-matching";
import { bankDecisionDigest } from "./bank-matching-rules";
import { ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
let session: Session;
let accountId: string;
let currency: string;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  await resetAndSeed();
  const sessionId = randomUUID();
  await db.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at)
    VALUES ($1,$2,$3,clock_timestamp()+interval '1 hour')`, [sessionId, USERS.admin, randomUUID()]);
  session = { userId: USERS.admin, sessionId, orgId: ORG_ID, liveOrgId: ORG_ID,
    kind: "staff", role: "admin", environment: "live", locale: "en", calendar: "gregorian",
    leaseId: null, name: "Synthetic", email: "" };
  const account = (await db.query<{id: string; currency: string}>(`SELECT id::text,currency FROM bank_accounts
    WHERE org_id=$1 AND archived_at IS NULL ORDER BY id LIMIT 1`, [ORG_ID])).rows[0];
  assert.ok(account);
  accountId = account.id;
  currency = account.currency;
  await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"bank_matching":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  await db.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))
    WHERE key='bank_matching'`, [ORG_ID]);
});

test.after(async () => {
  try { await db?.end(); } finally { await clone?.cleanup(); }
});

let bankRows = 0;
async function bankRow() {
  // Unique amount per row: bank import dedupes on the row key, which ignores the description.
  bankRows += 1;
  const csv = Buffer.from(`date,description,amount\n2026-11-01,synthetic-${randomUUID()},${7700 + bankRows}.00\n`);
  const imported = await importBankFile(session, accountId, csv, "utf-8");
  assert.ok(imported);
  const rows = (await db.query<{id: string}>(`SELECT id::text FROM bank_transactions WHERE import_id=$1`, [imported.importId])).rows;
  assert.equal(rows.length, 1);
  return rows[0].id;
}

test("B-009 decision request pair requires both ID and digest or neither", async () => {
  const bankId = await bankRow();
  const insert = (requestId: string | null, digest: string | null) => db.query(
    `INSERT INTO app.b009_decisions(org_id,bank_transaction_id,decision,source,reason,actor_id,request_id,request_digest)
     VALUES ($1,$2,'reject','manual','other',$3,$4,$5) RETURNING request_id::text,request_digest`,
    [ORG_ID, bankId, USERS.admin, requestId, digest]);
  const id = randomUUID(), digest = "a".repeat(64);
  assert.deepEqual((await insert(id, digest)).rows, [{ request_id: id, request_digest: digest }]);
  assert.deepEqual((await insert(null, null)).rows, [{ request_id: null, request_digest: null }]);
  const violation = { code: "23514", constraint: "b009_decisions_request_pair" };
  await assert.rejects(() => insert(randomUUID(), null), violation, "B-009: missing request digest must fail the pair constraint");
  await assert.rejects(() => insert(null, digest), violation);
  await assert.rejects(() => insert(randomUUID(), "invalid"), violation);
});

test("B-009 suggestion replay uses canonical UUID spelling", async () => {
  const bankId = await bankRow();
  const lease = (await db.query<{id: string; property_id: string}>(`SELECT id::text,property_id::text FROM leases
    WHERE org_id=$1 AND currency=$2 AND status='active' ORDER BY id LIMIT 1`, [ORG_ID, currency])).rows[0];
  assert.ok(lease);
  const paymentId = (await db.query<{id: string}>(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,submitted_by)
    VALUES ($1,$2,$3,$4,777700,'2026-11-01','bank_transfer','submitted','tenant_portal',$5) RETURNING id::text`,
    [ORG_ID, lease.property_id, lease.id, currency, USERS.tenant])).rows[0].id;
  // Explicit synthetic UUID containing a hex letter, so the two spellings always differ.
  const suggestionId = `a${randomUUID().slice(1)}`;
  await db.query(`INSERT INTO bank_match_suggestions(id,org_id,bank_transaction_id,payment_id,score,reasons,status)
    VALUES ($1,$2,$3,$4,0.8,'{}'::jsonb,'suggested')`, [suggestionId, ORG_ID, bankId, paymentId]);
  await db.query(`UPDATE bank_transactions SET status='suggested' WHERE id=$1`, [bankId]);
  const requestId = randomUUID();
  const input = { bankId, suggestionId, decision: "reject" as const, reason: "wrong_payment", requestId };
  assert.equal(await decideBankMatch(session, input), true);
  await assert.doesNotReject(async () => {
    assert.equal(await decideBankMatch(session, { ...input, suggestionId: suggestionId.toUpperCase() }), true);
  }, "B-009: suggestion UUID case must not conflict on replay");
  const rows = (await db.query(`SELECT suggestion_id::text,request_digest FROM app.b009_decisions WHERE org_id=$1 AND request_id=$2`,
    [ORG_ID, requestId])).rows;
  assert.deepEqual(rows, [{ suggestion_id: suggestionId, request_digest: bankDecisionDigest(input) }]);
  await assert.rejects(() => decideBankMatch(session, { ...input, reason: "other" }));
});
