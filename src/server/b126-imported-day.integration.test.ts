import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID, USERS } from "./ids";
import { importedLeaseDay } from "./paper-contract-ui";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// B-126 R25-IMPORT (hub stories MGT-158-AC26): 匯入日 on the imported lease's 簽約 card. There is no import-date column; the
// bulk import writes the lease row inside the import transaction, so leases.created_at is the import time. The reader
// returns its org-local day for P-ADM / P-MGR, only for esign_status 'imported', under RLS and the session org.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const sessions: Record<"admin" | "manager" | "accountant", Session> = {} as never;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const demo = process.env.DEMO_MODE;
  try { process.env.DEMO_MODE = "true"; await resetAndSeed(); }
  finally { if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo; }
  for (const role of ["admin", "manager", "accountant"] as const) {
    const sessionId = randomUUID();
    await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, USERS[role], randomUUID()]);
    sessions[role] = { userId: USERS[role], sessionId, email: "", name: role, kind: "staff", role, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
  }
});
test.after(async () => { try { if (db) await db.end(); } finally { await clone?.cleanup(); } });

async function lease(esign: "imported" | "not_sent", createdAt: string) {
  const p = (await db.query<{ id: string }>("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID, `B126 ${randomUUID()}`])).rows[0].id;
  const u = (await db.query<{ id: string }>("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'2F') RETURNING id::text", [ORG_ID, p])).rows[0].id;
  return (await db.query<{ id: string }>(
    `INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor,created_at)
     VALUES($1,$2,$3,$3,$4::lease_status,$5::esign_status,'2026-03-01','2027-02-28','TWD',1800000,$6::timestamptz) RETURNING id::text`,
    [ORG_ID, p, u, esign === "imported" ? "active" : "draft", esign, createdAt])).rows[0].id;
}

test("MGT-158-AC26 匯入日 is the org-local day of the imported lease's created_at, for admin and manager only", async () => {
  // 16:30 UTC is already the next day in Taipei: the day must follow the organization's timezone, not UTC.
  const at = "2026-11-23T16:30:00Z";
  const imported = await lease("imported", at), other = await lease("not_sent", at);
  const zone = (await db.query<{ timezone: string }>("SELECT timezone FROM organizations WHERE id=$1", [ORG_ID])).rows[0].timezone;
  const expected = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(at));
  for (const role of ["admin", "manager"] as const) {
    assert.equal(await importedLeaseDay(sessions[role], imported), expected, role);
    assert.equal(await importedLeaseDay(sessions[role], other), null, `${role}: a lease that is not imported has no 匯入日`);
  }
  assert.equal(await importedLeaseDay(sessions.accountant, imported), null);
  assert.equal(await importedLeaseDay({ ...sessions.admin, orgId: randomUUID(), liveOrgId: randomUUID() }, imported).catch(() => null), null,
    "another org never reads this lease");
  assert.equal(await importedLeaseDay(sessions.admin, randomUUID()), null);
});
