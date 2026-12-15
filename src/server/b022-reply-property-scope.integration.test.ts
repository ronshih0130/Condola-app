import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { recordStatementVersion } from "./owner-net-ledger";
import { recordReportReply, reportRepliesView } from "./owner-finance-replies";
import { statementDetail } from "./queries";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
let db: Client;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  for (const key of ["owner_net_ledger", "owner_receipt_title", "owner_report_replies"]) {
    await db.query(`INSERT INTO platform_settings(key,value)
      VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',to_jsonb($2::uuid[])))
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [key, [ORG_ID, ORG2_ID]]);
    await db.query(`UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object($1::text,true)
      WHERE id=ANY($2::uuid[])`, [key, [ORG_ID, ORG2_ID]]);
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

async function statementFixture(propertyCount: number, orgId = ORG_ID) {
  const userId = randomUUID();
  const sessionId = randomUUID();
  const email = `${userId}@example.invalid`;
  const owner: Session = {
    userId, sessionId, orgId, liveOrgId: orgId, environment: "live",
    kind: "owner", role: null, email, name: "Fixture", locale: "en", calendar: "gregorian", leaseId: null,
  };
  await db.query(`INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')`, [userId, email]);
  await db.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at)
    VALUES($1,$2,$3,now()+interval '1 day')`, [sessionId, userId, randomUUID()]);
  const { id: contactId } = (await db.query<{ id: string }>(`INSERT INTO contacts(org_id,is_owner,user_id,display_name)
    VALUES($1,true,$2,'Fixture owner') RETURNING id`, [orgId, userId])).rows[0];

  // Legacy issued v1 documents use their property-tagged lines as provenance.
  const { id: statementId } = (await db.query<{ id: string }>(`INSERT INTO owner_statements
    (org_id,owner_contact_id,currency,period_start,period_end,status,rent_received_minor,closing_balance_minor,issued_at,issued_by)
    VALUES($1,$2,'USD',(date_trunc('month',current_date)-interval '1 month')::date,
      date_trunc('month',current_date)::date-1,'issued',$3,$3,now(),$4) RETURNING id`,
    [orgId, contactId, propertyCount * 100, orgId === ORG_ID ? USERS.admin : USERS.coastAdmin])).rows[0];

  const propertyIds: string[] = [];
  for (let i = 0; i < propertyCount; i++) {
    const { id: propertyId } = (await db.query<{ id: string }>(`INSERT INTO properties(org_id,name,country_code,currency,timezone)
      VALUES($1,$2,'US','USD','America/Los_Angeles') RETURNING id`, [orgId, randomUUID()])).rows[0];
    await db.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from)
      VALUES($1,$2,$3,current_date-90)`, [orgId, propertyId, contactId]);
    await db.query(`INSERT INTO owner_statement_lines(org_id,statement_id,property_id,line_type,description,amount_minor)
      VALUES($1,$2,$3,'rent','Fixture rent',100)`, [orgId, statementId, propertyId]);
    propertyIds.push(propertyId);
  }
  return { owner, contactId, statementId, propertyIds };
}

async function replyKinds(statementId: string) {
  const { rows } = await db.query<{ kind: string }>(`SELECT kind FROM app.b022_report_replies
    WHERE org_id=$1 AND statement_id=$2 ORDER BY kind`, [ORG_ID, statementId]);
  return rows.map(row => row.kind);
}

test("B022-SCOPE: report and reply eligibility require ownership of every statement property", async t => {
  await t.test("current owner can confirm and dispute", async () => {
    const { owner, statementId } = await statementFixture(2);
    assert.equal((await statementDetail(owner, statementId))?.lines.length, 2, "B022-SCOPE: current owner could not read the full statement");
    const target = { statementId, versionId: null };
    const confirm = await recordReportReply(owner, { ...target, requestId: randomUUID(), kind: "confirm", body: null });
    assert.equal(confirm.state, "recorded", "B022-SCOPE: current owner's confirmation was refused");
    const dispute = await recordReportReply(owner, { ...target, requestId: randomUUID(), kind: "dispute", body: "Please check the rent amount" });
    assert.equal(dispute.state, "recorded", "B022-SCOPE: current owner's dispute was refused");
    assert.deepEqual(await replyKinds(statementId), ["confirm", "dispute"], "B022-SCOPE: expected both replies to be stored");
  });

  for (const [name, propertyCount] of [["ownership ended", 1], ["ownership ended for one of two properties", 2]] as const) {
    await t.test(name, async () => {
      const { owner, contactId, statementId, propertyIds } = await statementFixture(propertyCount);
      assert.equal((await statementDetail(owner, statementId))?.lines.length, propertyCount, "B022-SCOPE: fixture report was unavailable before ownership ended");
      assert.equal((await reportRepliesView(owner, statementId))?.canReply, true, "B022-SCOPE: fixture reply eligibility was missing before ownership ended");

      // The report reader treats effective_to as exclusive. Preserve the owner
      // contact, session, and statement, and end just the selected property link.
      const ended = await db.query(`UPDATE property_owners SET effective_to=current_date
        WHERE org_id=$1 AND owner_contact_id=$2 AND property_id=$3 AND effective_to IS NULL`,
        [ORG_ID, contactId, propertyIds[0]]);
      assert.equal(ended.rowCount, 1, "B022-SCOPE: expected exactly one ownership link to end");

      // Current reader behavior for both complete and partial loss of scope.
      assert.equal(await statementDetail(owner, statementId), null, `B022-SCOPE: reader returned a report after ${name}`);
      const eligibility = await reportRepliesView(owner, statementId);
      assert.deepEqual(await replyKinds(statementId), [], "B022-SCOPE: ownership and read checks must leave the reply table empty for this statement");
      const write = await recordReportReply(owner, { statementId, versionId: null, requestId: randomUUID(), kind: "dispute", body: "probe after ownership ended" })
        .then(r => r.state, (e: unknown) => `threw:${(e as { code?: string }).code ?? "error"}`);
      const stored = await replyKinds(statementId);
      console.log(`# B022-SCOPE ${name}: canReply=${eligibility?.canReply} write=${write} stored=${JSON.stringify(stored)}`);
      assert.equal(eligibility?.canReply ?? false, false, `B022-SCOPE: reply eligibility remained enabled after ${name}`);
      assert.deepEqual({ write, stored }, { write: write === "recorded" ? "refused" : write, stored: [] },
        `B022-SCOPE: writer accepted a reply after ${name}`);
    });
  }
});

test("OWN-03: a corrected report preserves admitted receipts and permits new replies after a re-link", async () => {
  const { owner, contactId, statementId, propertyIds } = await statementFixture(2);
  const staff = await staffSession();
  const correction = await recordStatementVersion(staff, { statementId, requestId: randomUUID(), reason: "Fixture correction" });
  assert.equal(correction.state, "recorded");
  const versionId = correction.versionId;
  const { rows } = await db.query<{ properties: string[] }>(`SELECT detail->'properties' AS properties
    FROM app.owner_statement_details WHERE org_id=$1 AND statement_id=$2 AND version_id=$3`, [ORG_ID, statementId, versionId]);
  assert.deepEqual(rows[0]?.properties.sort(), [...propertyIds].sort());
  // Remove the legacy line from scope so this case depends on the correction's stored properties.
  await db.query(`DELETE FROM owner_statement_lines WHERE org_id=$1 AND statement_id=$2 AND property_id=$3`,
    [ORG_ID, statementId, propertyIds[0]]);
  const original = { statementId, versionId, requestId: randomUUID(), kind: "confirm" as const, body: null };
  const receipt = await recordReportReply(owner, original);
  assert.equal(receipt.state, "recorded");
  const staffBefore = await reportRepliesView(staff, statementId);
  assert.equal(staffBefore?.canReply, false);
  assert.equal(staffBefore?.replies.length, 1);
  const staffDocument = await statementDetail(staff, statementId);
  assert.ok(staffDocument);

  await db.query(`UPDATE property_owners SET effective_to=current_date
    WHERE org_id=$1 AND owner_contact_id=$2 AND property_id=$3`, [ORG_ID, contactId, propertyIds[0]]);
  assert.equal(await statementDetail(owner, statementId), null);
  assert.equal((await reportRepliesView(owner, statementId))?.canReply, false);
  assert.deepEqual(await recordReportReply(owner, original), receipt);
  const dispute = { ...original, requestId: randomUUID(), kind: "dispute" as const, body: "Review the correction" };
  assert.deepEqual(await recordReportReply(owner, { ...dispute, requestId: original.requestId }), { state: "unavailable" });
  assert.deepEqual(await recordReportReply(owner, dispute), { state: "unavailable" });
  assert.deepEqual(await replyKinds(statementId), ["confirm"]);
  assert.deepEqual(await reportRepliesView(staff, statementId), staffBefore);
  assert.deepEqual(await statementDetail(staff, statementId), staffDocument);

  await db.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from)
    VALUES($1,$2,$3,current_date)`, [ORG_ID, propertyIds[0], contactId]);
  assert.ok(await statementDetail(owner, statementId));
  assert.equal((await reportRepliesView(owner, statementId))?.canReply, true);
  assert.equal((await recordReportReply(owner, dispute)).state, "recorded");
  assert.deepEqual(await replyKinds(statementId), ["confirm", "dispute"]);
});

test("OWN-03: request receipts stay org-local and a legacy row cannot stand in for property admission", async () => {
  const local = await statementFixture(1);
  const other = await statementFixture(1, ORG2_ID);
  const requestId = randomUUID();
  const original = { statementId: local.statementId, versionId: null, requestId, kind: "confirm" as const, body: null };
  await db.query(`INSERT INTO app.b022_report_replies(org_id,statement_id,owner_contact_id,request_id,kind,actor_user_id)
    VALUES($1,$2,$3,$4,'confirm',$5)`, [ORG_ID, local.statementId, local.contactId, requestId, local.owner.userId]);
  assert.deepEqual(await recordReportReply(local.owner, original), { state: "unavailable" });
  await db.query(`UPDATE property_owners SET effective_to=current_date WHERE org_id=$1 AND owner_contact_id=$2`,
    [ORG_ID, local.contactId]);
  assert.deepEqual(await recordReportReply(local.owner, original), { state: "unavailable" });
  assert.deepEqual(await recordReportReply(other.owner, original), { state: "unavailable" });
  assert.equal(await reportRepliesView(other.owner, local.statementId), null);
  assert.equal((await reportRepliesView(other.owner, other.statementId))?.canReply, true);
  assert.equal((await recordReportReply(other.owner, { ...original, statementId: other.statementId })).state, "recorded");
  assert.deepEqual(await replyKinds(local.statementId), ["confirm"]);
});

test("OWN-03: a reply waiting on a concurrent ownership end is refused", async () => {
  const { owner, contactId, statementId, propertyIds } = await statementFixture(2);
  let pending: ReturnType<typeof recordReportReply> | undefined;
  await db.query("BEGIN");
  try {
    await db.query(`UPDATE property_owners SET effective_to=current_date
      WHERE org_id=$1 AND owner_contact_id=$2 AND property_id=$3`, [ORG_ID, contactId, propertyIds[0]]);
    pending = recordReportReply(owner, { statementId, versionId: null, requestId: randomUUID(), kind: "confirm", body: null });
    const deadline = Date.now() + 5000;
    for (;;) {
      await db.query("SELECT pg_stat_clear_snapshot()");
      const blocked = await db.query(`SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`);
      if (blocked.rowCount) break;
      assert.ok(Date.now() < deadline, "Expected the reply to wait on the ownership update");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await db.query("COMMIT");
    assert.deepEqual(await pending, { state: "unavailable" });
  } finally {
    await db.query("ROLLBACK");
    await pending;
  }
  assert.deepEqual(await replyKinds(statementId), []);
});
