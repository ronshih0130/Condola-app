// MGT-160 / PLT-56; S2B-G6, S2B-LOCK. Runtime proof on disposable base and head DBs.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { acceptInvite } from "./auth";
import { query, withClient } from "./db";
import { ORG_ID, USERS } from "./ids";
import { hashInviteToken, issuePortalInvite } from "./portal-invite";
import { resetAndSeed } from "./seed";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const password = "ValidLocalPass903";
const staff: Session = { userId: USERS.admin, sessionId: "s2b", email: "staff@example.com", name: "Staff", kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
async function fixture(archived = false) {
  const token = randomBytes(32).toString("base64url"), email = `s2b-${randomUUID()}@local.test`;
  const contact = (await query(`INSERT INTO contacts(org_id,is_owner,display_name,email,archived_at) VALUES($1,true,'S2b',$2,CASE WHEN $3 THEN now() END) RETURNING id`, [ORG_ID,email,archived])).rows[0].id;
  const id = (await query(`INSERT INTO invitations(org_id,kind,contact_id,email,code_hash,expires_at,invited_by) VALUES($1,'owner',$2,$3,$4,now()+interval '1 day',$5) RETURNING id`, [ORG_ID,contact,email,hashInviteToken(token),USERS.admin])).rows[0].id;
  return { token, contact, id };
}
const accept = (token: string) => acceptInvite(token,"",password,"",{ua:"s2b",ip:null});
test.before(async () => { await resetAndSeed(); });
test("MGT-160 PLT-56 S2B-G6 archived web refusal", async () => {
  const f = await fixture(true);
  assert.deepEqual(await accept(f.token), {ok:false,error:"invalid",kind:"owner"}, "S2B-RED-G6: archived contact bound via web accept");
  assert.equal((await query("SELECT status FROM invitations WHERE id=$1",[f.id])).rows[0].status,"pending");
});
test("MGT-160 PLT-56 S2B-G6 demoted tenant web refusal", async () => {
  const f=await fixture();
  const lease=(await query(`SELECT lp.lease_id FROM lease_parties lp JOIN contacts c ON c.id=lp.contact_id WHERE c.org_id=$1 AND c.user_id=$2 AND lp.role='primary' LIMIT 1`,[ORG_ID,USERS.tenant])).rows[0].lease_id;
  await query("UPDATE contacts SET is_tenant=true,is_owner=false WHERE id=$1",[f.contact]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'occupant')",[ORG_ID,lease,f.contact]);
  await query("UPDATE invitations SET kind='tenant',lease_id=$2 WHERE id=$1",[f.id,lease]);
  assert.deepEqual(await accept(f.token),{ok:false,error:"invalid",kind:"tenant"},"S2B-RED-G6: demoted party bound via web accept");
});
test("MGT-160 PLT-56 S2B-LOCK accept queued before issue", async () => {
  const f = await fixture();
  await withClient(async barrier => {
    await barrier.query("BEGIN");
    await barrier.query("SELECT id FROM invitations WHERE id=$1 FOR SHARE",[f.id]);
    const pid = (await barrier.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    const tasks: Promise<unknown>[] = [];
    try {
      const accepting = accept(f.token); tasks.push(accepting);
      const waitFor = async (n: number) => {
        const deadline = Date.now()+750;
        while (Date.now()<deadline) {
          const r = await query(`SELECT count(DISTINCT l.pid)::int AS n FROM pg_locks l WHERE NOT l.granted AND l.pid IN (SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)))`,[pid]);
          if(r.rows[0].n>=n) return;
          await new Promise(r=>setTimeout(r,5));
        }
        assert.fail("S2B barrier: intended wait not observed");
      };
      await waitFor(1);
      const issuing = issuePortalInvite(staff,{kind:"owner",contactId:f.contact,pageId:f.contact,rotate:true},"https://app.condola.app").catch(()=>({failed:true})); tasks.push(issuing);
      // Head queues on accept's contact key; base queues on invitation behind accept.
      const deadline=Date.now()+750;
      let observed=false;
      while(Date.now()<deadline) {
        const r=await query(`WITH first_waiters AS (SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)))
          SELECT count(DISTINCT l.pid)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
          WHERE NOT l.granted AND a.datname=current_database() AND
          ($1=ANY(pg_blocking_pids(a.pid)) OR EXISTS(SELECT 1 FROM first_waiters f WHERE f.pid=ANY(pg_blocking_pids(a.pid))))`,[pid]);
        if(r.rows[0].n>=2) { observed=true; break; }
        await new Promise(r=>setTimeout(r,5));
      }
      assert.ok(observed,"S2B barrier: second worker not observed");
      await barrier.query("COMMIT");
      const accepted=await accepting, issued=await issuing;
      assert.ok(accepted.ok && "activated" in issued && issued.activated,"S2B-RED-LOCK: issue vs web accept deadlocked or timed out");
    } finally { await barrier.query("ROLLBACK"); await Promise.allSettled(tasks); }
  });
});
