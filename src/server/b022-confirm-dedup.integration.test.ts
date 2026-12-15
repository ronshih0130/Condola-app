import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { ORG_ID, USERS } from "./ids";
import { recordStatementVersion } from "./owner-net-ledger";
import { recordReportReply } from "./owner-finance-replies";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
let db: Client;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url, statement_timeout: 60000 });
  await db.connect();
  for (const key of ["owner_net_ledger", "owner_receipt_title", "owner_report_replies"]) {
    await db.query(`INSERT INTO platform_settings(key,value)
      VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',to_jsonb($2::uuid[])))
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [key, [ORG_ID]]);
    await db.query(`UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object($1::text,true)
      WHERE id=$2`, [key, ORG_ID]);
  }
});

test.after(async () => {
  try {
    await db?.end();
  } finally {
    await clone?.cleanup();
  }
});

async function staffSession(): Promise<Session> {
  const sessionId = randomUUID();
  await db.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at)
    VALUES($1,$2,$3,now()+interval '1 day')`, [sessionId, USERS.admin, randomUUID()]);
  return {
    userId: USERS.admin, sessionId, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live",
    kind: "staff", role: "admin", email: "staff@example.invalid", name: "Fixture",
    locale: "en", calendar: "gregorian", leaseId: null,
  };
}

async function statementFixture() {
  const userId = randomUUID();
  const sessionId = randomUUID();
  const email = `${userId}@example.invalid`;
  const owner: Session = {
    userId, sessionId, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live",
    kind: "owner", role: null, email, name: "Fixture", locale: "en", calendar: "gregorian", leaseId: null,
  };
  await db.query(`INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')`, [userId, email]);
  await db.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at)
    VALUES($1,$2,$3,now()+interval '1 day')`, [sessionId, userId, randomUUID()]);
  const { rows: [{ id: contactId }] } = await db.query<{ id: string }>(`INSERT INTO contacts(org_id,is_owner,user_id,display_name)
    VALUES($1,true,$2,'Fixture owner') RETURNING id`, [ORG_ID, userId]);

  // The unversioned original gets its property scope from the statement line.
  const { rows: [{ id: statementId }] } = await db.query<{ id: string }>(`INSERT INTO owner_statements
    (org_id,owner_contact_id,currency,period_start,period_end,status,rent_received_minor,closing_balance_minor,issued_at,issued_by)
    VALUES($1,$2,'USD',(date_trunc('month',current_date)-interval '1 month')::date,
      date_trunc('month',current_date)::date-1,'issued',100,100,now(),$3) RETURNING id`,
    [ORG_ID, contactId, USERS.admin]);
  const { rows: [{ id: propertyId }] } = await db.query<{ id: string }>(`INSERT INTO properties(org_id,name,country_code,currency,timezone)
    VALUES($1,$2,'US','USD','America/Los_Angeles') RETURNING id`, [ORG_ID, randomUUID()]);
  await db.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from)
    VALUES($1,$2,$3,current_date-90)`, [ORG_ID, propertyId, contactId]);
  await db.query(`INSERT INTO owner_statement_lines(org_id,statement_id,property_id,line_type,description,amount_minor)
    VALUES($1,$2,$3,'rent','Fixture rent',100)`, [ORG_ID, statementId, propertyId]);
  return { owner, contactId, statementId, propertyId };
}

async function correctStatement(statementId: string) {
  const correction = await recordStatementVersion(await staffSession(), {
    statementId, requestId: randomUUID(), reason: "Fixture correction",
  });
  assert.equal(correction.state, "recorded");
  return correction.versionId;
}

async function storedReplies(statementId: string, kind: "confirm" | "dispute") {
  const { rows } = await db.query<{ id: string; version_id: string | null }>(`SELECT id,version_id FROM app.b022_report_replies
    WHERE org_id=$1 AND statement_id=$2 AND kind=$3 ORDER BY id`, [ORG_ID, statementId, kind]);
  return rows;
}

async function setReplyActor(client: Client, owner: Session) {
  await client.query(`SELECT set_config('request.jwt.claim.sub',$1,true),
    set_config('app.active_org_id',$2,true), set_config('app.env',$3,true)`,
    [owner.userId, owner.orgId, owner.environment]);
  await client.query("SET LOCAL ROLE authenticated");
}

async function confirmReply(client: Client, statementId: string, versionId: string | null, requestId: string) {
  const { rows: [{ id }] } = await client.query<{ id: string }>(`SELECT
    app.b022_record_report_reply($1,$2,$3,'confirm',NULL) AS id`, [statementId, versionId, requestId]);
  return id;
}

test("OWN-03 / B022-DEDUP: concurrent confirmations of one version return the same receipt", async () => {
  const { owner, statementId } = await statementFixture();
  const versionId = await correctStatement(statementId);
  const second = new Client({ connectionString: clone.url, statement_timeout: 15000 });
  let pending: Promise<string> | undefined;
  try {
    await second.connect();
    const { rows: [{ pid }] } = await second.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await second.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await setReplyActor(db, owner);
    await setReplyActor(second, owner);
    const firstId = await confirmReply(db, statementId, versionId, randomUUID());

    pending = confirmReply(second, statementId, versionId, randomUUID());
    void pending.catch(() => {}); // The second RPC can reject while the first connection polls.
    const deadline = Date.now() + 5000;
    for (;;) {
      const { rows: [{ blocked }] } = await db.query<{ blocked: boolean }>(
        "SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS blocked", [pid]);
      if (blocked) break;
      assert.ok(Date.now() < deadline, "Expected the second confirmation to wait on the first transaction");
      await delay(10);
    }
    await db.query("COMMIT");
    const secondId = await pending;
    await second.query("COMMIT");

    const rows = await storedReplies(statementId, "confirm");
    console.log(`# B022-DEDUP version=${versionId} confirmRows=${rows.length} sameReceipt=${firstId === secondId}`);
    assert.equal(rows.length, 1, "B022-DEDUP: duplicate confirm rows for one version");
    assert.equal(secondId, firstId);
    assert.deepEqual(rows, [{ id: firstId, version_id: versionId }]);
  } finally {
    try {
      await db.query("ROLLBACK");
      await pending?.catch(() => {});
    } finally {
      await second.end();
    }
  }
});

test("OWN-03 / B022-DEDUP: a correction can be confirmed after the unversioned original", async () => {
  const { owner, statementId } = await statementFixture();
  const original = { statementId, versionId: null, kind: "confirm", body: null } as const;
  const first = await recordReportReply(owner, { ...original, requestId: randomUUID() });
  assert.equal(first.state, "recorded");
  assert.deepEqual(await recordReportReply(owner, { ...original, requestId: randomUUID() }), first);

  const versionId = await correctStatement(statementId);
  const corrected = await recordReportReply(owner, { ...original, versionId, requestId: randomUUID() });
  assert.equal(corrected.state, "recorded");
  assert.notEqual(corrected.replyId, first.replyId);
  assert.deepEqual(new Map((await storedReplies(statementId, "confirm")).map(row => [row.id, row.version_id])),
    new Map([[first.replyId, null], [corrected.replyId, versionId]]));
});

test("OWN-03 / B022-DEDUP: disputes with distinct request IDs each append a row", async () => {
  const { owner, statementId } = await statementFixture();
  const dispute = { statementId, versionId: null, kind: "dispute", body: "Please check the rent amount" } as const;
  const first = await recordReportReply(owner, { ...dispute, requestId: randomUUID() });
  const second = await recordReportReply(owner, { ...dispute, requestId: randomUUID() });
  assert.equal(first.state, "recorded");
  assert.equal(second.state, "recorded");
  assert.notEqual(first.replyId, second.replyId);
  assert.deepEqual((await storedReplies(statementId, "dispute")).map(row => row.id),
    [first.replyId, second.replyId].sort());
});

test("OWN-03 / B022-DEDUP: exact replays preserve admitted receipts and refuse legacy receipts", async () => {
  const { owner, contactId, statementId } = await statementFixture();
  const legacyRequestId = randomUUID();
  const { rows: [{ id: legacyId }] } = await db.query<{ id: string }>(`INSERT INTO app.b022_report_replies
    (org_id,statement_id,owner_contact_id,request_id,kind,actor_user_id)
    VALUES($1,$2,$3,$4,'confirm',$5) RETURNING id`, [ORG_ID, statementId, contactId, legacyRequestId, owner.userId]);
  const input = { statementId, versionId: null, requestId: randomUUID(), kind: "confirm", body: null } as const;
  assert.deepEqual(await recordReportReply(owner, { ...input, requestId: legacyRequestId }), { state: "unavailable" });

  const receipt = await recordReportReply(owner, input);
  assert.equal(receipt.state, "recorded");
  assert.notEqual(receipt.replyId, legacyId);
  await correctStatement(statementId);
  assert.deepEqual(await recordReportReply(owner, input), receipt);
  assert.deepEqual((await storedReplies(statementId, "confirm")).map(row => row.id), [legacyId, receipt.replyId].sort());
});

test("OWN-03 / B022-DEDUP: a fresh request is refused after ownership ends even when a confirmation exists", async () => {
  const { owner, contactId, statementId, propertyId } = await statementFixture();
  const input = { statementId, versionId: null, requestId: randomUUID(), kind: "confirm", body: null } as const;
  const receipt = await recordReportReply(owner, input);
  assert.equal(receipt.state, "recorded");
  const ended = await db.query(`UPDATE property_owners SET effective_to=current_date
    WHERE org_id=$1 AND owner_contact_id=$2 AND property_id=$3 AND effective_to IS NULL`, [ORG_ID, contactId, propertyId]);
  assert.equal(ended.rowCount, 1);

  await db.query("BEGIN");
  try {
    await setReplyActor(db, owner);
    await assert.rejects(() => confirmReply(db, statementId, null, randomUUID()), { code: "42501", message: "Report unavailable" });
  } finally {
    await db.query("ROLLBACK");
  }
  assert.deepEqual(await storedReplies(statementId, "confirm"), [{ id: receipt.replyId, version_id: null }]);
});

test("OWN-03 / B022-DEDUP: the reply writer rejects repeatable read", async () => {
  const { owner, statementId } = await statementFixture();
  await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
  try {
    await setReplyActor(db, owner);
    await assert.rejects(() => confirmReply(db, statementId, null, randomUUID()), { code: "40001", message: "Report unavailable" });
  } finally {
    await db.query("ROLLBACK");
  }
});

test("OWN-03 / B022-DEDUP: replaying the deduplicated request ID rechecks admission", async () => {
  const { owner, statementId } = await statementFixture();
  const firstRequest = { statementId, versionId: null, kind: "confirm", body: null, requestId: randomUUID() } as const;
  const secondRequest = { ...firstRequest, requestId: randomUUID() };
  const original = await recordReportReply(owner, firstRequest);
  assert.equal(original.state, "recorded");
  assert.deepEqual(await recordReportReply(owner, secondRequest), original);
  assert.deepEqual(await recordReportReply(owner, secondRequest), original);

  await correctStatement(statementId);
  assert.deepEqual(await recordReportReply(owner, secondRequest), { state: "unavailable" });
  assert.deepEqual(await storedReplies(statementId, "confirm"), [{ id: original.replyId, version_id: null }]);
});

test("OWN-03 / B022-DEDUP: a confirmation after a dispute reuses the original confirmation", async () => {
  const { owner, statementId } = await statementFixture();
  const confirm = { statementId, versionId: null, kind: "confirm", body: null } as const;
  const original = await recordReportReply(owner, { ...confirm, requestId: randomUUID() });
  assert.equal(original.state, "recorded");
  const dispute = await recordReportReply(owner, {
    ...confirm, requestId: randomUUID(), kind: "dispute", body: "Please check the rent amount",
  });
  assert.equal(dispute.state, "recorded");

  assert.deepEqual(await recordReportReply(owner, { ...confirm, requestId: randomUUID() }), original);
  assert.deepEqual(await storedReplies(statementId, "confirm"), [{ id: original.replyId, version_id: null }]);
  assert.deepEqual(await storedReplies(statementId, "dispute"), [{ id: dispute.replyId, version_id: null }]);
});
