import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { createTicket } from "./domain";
import { ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// TEN-56-AC11. Run against separately migrated base/head disposable DBs.
// Imports ONLY base-existing modules. The catalog assertion fails on base with B128-RED,
// before seed/setup can obscure the missing-column witness. No migration is applied here.
// Authored but NOT EXECUTED by the B-128 executor (explicit task boundary).
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);

test("B-128 TEN-56-AC11 DB: nullable category round-trips through tenant create; legacy and isolation remain intact", async () => {
  const clone = await cloneTestDatabase();
  const db = new Client({ connectionString: clone.url });
  try {
    await db.connect();
    const column = (await db.query(`SELECT is_nullable,column_default,data_type FROM information_schema.columns
      WHERE table_schema='public' AND table_name='maintenance_tickets' AND column_name='repair_category'`)).rows;
    assert.equal(column.length, 1, "B128-RED: maintenance_tickets.repair_category is missing on base");
    assert.deepEqual(column[0], { is_nullable: "YES", column_default: null, data_type: "text" });
    const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
    try {
      process.env.DEMO_MODE = "true";
      process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
      await resetAndSeed();
    } finally {
      if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
      if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
    }
    await db.query(`UPDATE public.organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true}'::jsonb WHERE id=$1`, [ORG_ID]);
    const leases = (await db.query(`SELECT l.id::text id,c.user_id::text user_id FROM public.leases l
      JOIN public.lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role='primary'
      JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
      WHERE l.org_id=$1 AND c.user_id=ANY($2::uuid[]) AND l.status='active' ORDER BY l.id`, [ORG_ID, [USERS.tenant, USERS.tenant2]])).rows;
    const own = leases.find(r => r.user_id === USERS.tenant)!.id;
    const other = leases.find(r => r.user_id === USERS.tenant2)!.id;
    const sessionId = randomUUID();
    await db.query(`INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`, [sessionId, USERS.tenant, randomUUID()]);
    const session: Session = { sessionId, userId: USERS.tenant, kind: "tenant", role: null, orgId: ORG_ID, liveOrgId: ORG_ID,
      environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: own, name: "Synthetic", email: "" };
    const input = (value?: string | null, leaseId = own) => ({ leaseId, title: `B128 ${randomUUID()}`, description: "Synthetic", category: "other",
      ...(value === undefined ? {} : { repairCategory: value }) });
    let ticket = "";
    for (const [value, ticketCategory] of [
      [undefined, "other"], [null, "other"], ["", "other"], ["漏水", "plumbing"], ["電力", "electrical"],
      ["冷氣", "hvac"], ["熱水器", "appliance"], ["門鎖", "other"], ["其他", "other"],
    ] as const) {
      ticket = await createTicket(session, input(value));
      const row = (await db.query("SELECT repair_category,category::text,org_id::text FROM public.maintenance_tickets WHERE id=$1", [ticket])).rows[0];
      assert.deepEqual(row, { repair_category: value || null, category: ticketCategory, org_id: ORG_ID });
    }
    const count = async () => Number((await db.query("SELECT count(*) n FROM public.maintenance_tickets")).rows[0].n);
    const before = await count();
    await assert.rejects(createTicket(session, input("bogus")));
    await assert.rejects(createTicket(session, input("漏水", other)));
    assert.equal(await count(), before, "invalid category / another tenant's lease never inserts");
    for (const invalid of ["", "plumbing", "gas", "漏水 "]) {
      await assert.rejects(db.query("UPDATE public.maintenance_tickets SET repair_category=$1 WHERE id=$2", [invalid, ticket]),
        (error: unknown) => (error as { code?: string; constraint?: string }).code === "23514"
          && (error as { constraint?: string }).constraint === "maintenance_tickets_repair_category_check");
    }
    await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"brand_v3\":false}'::jsonb WHERE id=$1", [ORG_ID]);
    await assert.rejects(createTicket(session, input("漏水")), "flag OFF refuses the new field");
    const legacy = await createTicket(session, { ...input(), category: "plumbing" });
    assert.deepEqual((await db.query("SELECT category::text,repair_category FROM public.maintenance_tickets WHERE id=$1", [legacy])).rows[0],
      { category: "plumbing", repair_category: null }, "v2 still creates its original enum category with no new field");
  } finally {
    try { await db.end(); } finally { await clone.cleanup(); }
  }
});
