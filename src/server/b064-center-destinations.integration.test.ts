import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { ORG_ID, USERS } from "./ids";
import {
  CenterDeniedError, centerSessionItems, centerSessionOpen, centerSessionPage, centerVendorAccountAdmission, centerVendorAccountOpen,
  centerVendorAccountPage, centerVendorItems,
} from "./notification-center";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";
import type { Session } from "./types";
import { resetAndSeed } from "./seed";

// B-064 (WB-4) / PLT-43-AC1, AC2, AC8; OWN-29-AC2, AC3, AC5; TEN-50-AC2, AC3, AC5; VEN-16-AC1, AC2, AC5 on a cloned
// disposable database: the add-only migration 20261121140000_b064_center_destinations.sql through the real app readers.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
test.before(async () => {
  clone = await cloneTestDatabase();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try { process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); }
  catch (error) { await clone?.cleanup(); throw error; }
  finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
});
test.after(async () => { await clone?.cleanup(); });

const code = (e: unknown) => (e as { code?: string }).code;
const fields = (items: { recipient_id: string; kind: string; occurred_at: string; read_at: string | null }[]) =>
  items.map(({ recipient_id, kind, occurred_at, read_at }) => ({ recipient_id, kind, occurred_at, read_at }));

test("B-064 gateways: list parity, open = mark + destination, per-party reads, vendor account through commit", async t => {
  const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  const other = new Client({ connectionString: process.env.DATABASE_URL }); await other.connect();
  try {
    const lease = (await c.query<{ lease_id: string; tenant_id: string; tenant_user: string; owner_id: string; owner_user: string; property_id: string;
      unit_id: string; invoice_id: string; property: string; unit: string; month: string }>(
      `SELECT l.id::text lease_id,ct.id::text tenant_id,ct.user_id::text tenant_user,oc.id::text owner_id,oc.user_id::text owner_user,l.property_id::text,
        l.unit_id::text,i.id::text invoice_id,p.name property,u.label unit,to_char(date_trunc('month',i.period_start),'YYYY-MM') AS month
       FROM leases l JOIN lease_parties lp ON lp.lease_id=l.id AND lp.role='primary' JOIN contacts ct ON ct.id=lp.contact_id
       JOIN property_owners po ON po.property_id=l.property_id JOIN contacts oc ON oc.id=po.owner_contact_id
       JOIN invoices i ON i.lease_id=l.id AND i.period_start IS NOT NULL JOIN properties p ON p.id=l.property_id JOIN units u ON u.id=l.unit_id
       WHERE l.org_id=$1 AND ct.user_id IS NOT NULL AND oc.user_id IS NOT NULL ORDER BY l.id,i.id LIMIT 1`, [ORG_ID])).rows[0];
    assert.ok(lease);
    const session = async (userId: string, kind: Session["kind"], role: Session["role"]): Promise<Session> => {
      const sessionId = randomUUID();
      await c.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`, [sessionId, userId, sha(randomUUID())]);
      return { userId, sessionId, kind, role, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null,
        email: "synthetic@example.test", name: "Synthetic" };
    };
    const staff = await session(USERS.manager, "staff", "manager"), tenant = await session(lease.tenant_user, "tenant", null), owner = await session(lease.owner_user, "owner", null);
    const member = (await c.query<{ id: string }>(`SELECT id::text FROM org_members WHERE org_id=$1 AND user_id=$2 AND status='active'`, [ORG_ID, USERS.manager])).rows[0].id;

    // Vendor account fixture: a confirmed vendor user, its account session, the B-026 account and two linked jobs.
    const vendorUser = randomUUID(), credential = randomUUID();
    await c.query(`INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())`, [vendorUser, `b064-${vendorUser}@example.test`]);
    await c.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`, [randomUUID(), vendorUser, sha(credential)]);
    const vendor = (await c.query<{ id: string }>(`INSERT INTO contacts(org_id,is_vendor,display_name,phone_e164) VALUES($1,true,'B064 vendor','+886900111333') RETURNING id::text`, [ORG_ID])).rows[0].id;
    const invite = (await c.query<{ id: string }>(`INSERT INTO app.b026_vendor_account_invites(org_id,contact_id,user_id,token_hash,created_by,expires_at)
      VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '1 day') RETURNING id::text`, [ORG_ID, vendor, vendorUser, sha(randomUUID()), USERS.admin])).rows[0].id;
    await c.query(`INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)`, [ORG_ID, vendor, vendorUser, invite]);
    let number = 990100;
    async function job(expires = "1 hour") {
      const ticket = (await c.query<{ id: string }>(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,unit_id,lease_id,title,status,reported_by_user,reported_by_contact_id,assigned_vendor_contact_id)
        VALUES($1,$2,$3,$4,$5,'B064','open',$6,$7,$8) RETURNING id::text`, [ORG_ID, number++, lease.property_id, lease.unit_id, lease.lease_id, lease.tenant_user, lease.tenant_id, vendor])).rows[0].id;
      const token = newVendorToken();
      const row = (await c.query<{ id: string; created_at: string }>(`INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,vendor_contact_id,sharing_approved_at)
        VALUES($1,$2,'B064','+886900111333','day',$3,clock_timestamp()+$5::interval,$4,now()) RETURNING id::text,created_at::text`, [ORG_ID, ticket, hashVendorToken(token), vendor, expires])).rows[0];
      await c.query(`INSERT INTO app.b026_vendor_job_accounts(job_id,org_id,contact_id,user_id) VALUES($1,$2,$3,$4)`, [row.id, ORG_ID, vendor, vendorUser]);
      await c.query("BEGIN");
      const event = (await c.query<{ id: string }>(`INSERT INTO app.b028_center_events(org_id,kind,ticket_id,job_id,occurred_at) VALUES($1,'vendor_job_assigned',$2,$3,$4) RETURNING id::text`,
        [ORG_ID, ticket, row.id, row.created_at])).rows[0].id;
      await c.query(`INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,member_id,contact_id,ticket_id,job_id) VALUES
        ($1,$2,'staff',$3,$4,NULL,NULL,NULL),($1,$2,'tenant',$5,NULL,$6,NULL,NULL),($1,$2,'owner',$7,NULL,$8,NULL,NULL),($1,$2,'vendor_job',NULL,NULL,NULL,$9,$10)`,
        [ORG_ID, event, USERS.manager, member, lease.tenant_user, lease.tenant_id, lease.owner_user, lease.owner_id, ticket, row.id]);
      await c.query("COMMIT");
      return { ticket, job: row.id, token, event };
    }

    // Flags: everything this test needs, all ON for this one organization only.
    await c.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key IN ('notification_center_v2','vendor_account')`, [ORG_ID]);
    await c.query(`INSERT INTO platform_settings(key,value) VALUES('vendor_link',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [ORG_ID]);
    await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"notification_center_v2":true,"vendor_link":true,"vendor_account":true,"vendor_workbench":true}'::jsonb,plan_tier='beta' WHERE id=$1`, [ORG_ID]);
    const first = await job(), second = await job();
    await c.query("BEGIN");
    const b010 = (await c.query<{ id: string; created_at: string }>(`INSERT INTO app.b010_source_events(org_id,lease_id,invoice_id,kind,occurrence_key,local_date) VALUES($1,$2,$3,'rent_due',$4,current_date) RETURNING id::text,created_at::text`,
      [ORG_ID, lease.lease_id, lease.invoice_id, `b064-${randomUUID()}`])).rows[0];
    const bill = (await c.query<{ id: string }>(`INSERT INTO app.b028_center_events(org_id,kind,b010_event_id,occurred_at) VALUES($1,'rent_due',$2,$3) RETURNING id::text`, [ORG_ID, b010.id, b010.created_at])).rows[0].id;
    await c.query(`INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,member_id,contact_id) VALUES ($1,$2,'staff',$3,$4,NULL),($1,$2,'tenant',$5,NULL,$6)`,
      [ORG_ID, bill, USERS.manager, member, lease.tenant_user, lease.tenant_id]);
    await c.query("COMMIT");

    await t.test("catalog: SECURITY DEFINER, fixed search_path, EXECUTE for service_role only; helpers and tables closed", async () => {
      const callable = ["b064_center_session", "b064_center_vendor_account", "b064_center_vendor_account_enabled", "b064_vendor_account_orgs", "b064_vendor_account_profile"];
      const rows = (await c.query<{ name: string; definer: boolean; config: string[]; service: boolean; authenticated: boolean; anon: boolean; pub: boolean }>(
        `SELECT p.proname name,p.prosecdef definer,p.proconfig config,has_function_privilege('service_role',p.oid,'EXECUTE') service,
           has_function_privilege('authenticated',p.oid,'EXECUTE') authenticated,has_function_privilege('anon',p.oid,'EXECUTE') anon,
           EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') pub
         FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='app' AND p.proname LIKE 'b064_%' ORDER BY 1`)).rows;
      assert.equal(rows.length, 10);
      for (const row of rows) {
        assert.equal(row.definer, true, row.name);
        assert.ok(row.config.some(v => v.startsWith("search_path=pg_catalog")), row.name);
        assert.deepEqual([row.service, row.authenticated, row.anon, row.pub], [callable.includes(row.name), false, false, false], row.name);
      }
      const tables = (await c.query<{ name: string; rls: boolean; granted: boolean }>(`SELECT cl.relname name,cl.relrowsecurity rls,
          EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN ('anon','authenticated','service_role') AND has_table_privilege(r.rolname,cl.oid,'SELECT,INSERT,UPDATE,DELETE')) granted
        FROM pg_class cl JOIN pg_namespace n ON n.oid=cl.relnamespace WHERE n.nspname='app' AND cl.relkind='r' AND cl.relname LIKE 'b064_%' ORDER BY 1`)).rows;
      assert.deepEqual(tables, [{ name: "b064_center_cursors", rls: true, granted: false }, { name: "b064_vendor_account_marks", rls: true, granted: false }]);
      const legacy = (await c.query<{ sig: string; result: string }>(`SELECT p.oid::regprocedure::text sig,pg_get_function_result(p.oid) result FROM pg_proc p
        WHERE p.oid IN ('app.b028_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)'::regprocedure,'app.b028_center_vendor(text,uuid,uuid)'::regprocedure) ORDER BY 1`)).rows;
      assert.equal(legacy.length, 2);
      for (const row of legacy) assert.equal(row.result, "TABLE(recipient_id uuid, kind text, occurred_at timestamp with time zone, read_at timestamp with time zone, continuation uuid)");
    });

    await t.test("PLT-43-AC1 / list parity: the wrapper lists exactly the legacy reader's items, with place and time zone, and no source ids", async () => {
      for (const who of [staff, tenant, owner]) {
        const legacy = (await centerSessionItems(who)).items, v3 = (await centerSessionPage(who)).items;
        assert.deepEqual(fields(v3), fields(legacy), who.kind);
        assert.ok(v3.length > 0, who.kind);
        for (const item of v3) {
          assert.equal(item.place, lease.property, who.kind);
          assert.equal(item.org_timezone, "Asia/Taipei");
          assert.equal(item.unit_label, who.kind === "staff" ? lease.unit : null);
          assert.equal(JSON.stringify(item).includes(lease.lease_id), false, "list mode returns no source ids");
        }
      }
    });

    await t.test("pagination parity over >100 rows: same items and continuation presence on each page, following each side's own cursor", async () => {
      await c.query("BEGIN");
      for (let n = 0; n < 105; n++) {
        const b = (await c.query<{ id: string; created_at: string }>(`INSERT INTO app.b010_source_events(org_id,lease_id,invoice_id,kind,occurrence_key,local_date) VALUES($1,$2,$3,'rent_due',$4,current_date) RETURNING id::text,created_at::text`,
          [ORG_ID, lease.lease_id, lease.invoice_id, `b064-page-${n}-${randomUUID()}`])).rows[0];
        const e = (await c.query<{ id: string }>(`INSERT INTO app.b028_center_events(org_id,kind,b010_event_id,occurred_at) VALUES($1,'rent_due',$2,$3) RETURNING id::text`, [ORG_ID, b.id, b.created_at])).rows[0].id;
        await c.query(`INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,contact_id) VALUES($1,$2,'tenant',$3,$4)`, [ORG_ID, e, lease.tenant_user, lease.tenant_id]);
      }
      await c.query("COMMIT");
      let legacyCursor: string | undefined, v3Cursor: string | undefined, pages = 0;
      do {
        const legacy = await centerSessionItems(tenant, null, legacyCursor), v3 = await centerSessionPage(tenant, v3Cursor);
        assert.deepEqual(fields(v3.items), fields(legacy.items), `page ${pages}`);
        assert.equal(Boolean(v3.continuation), Boolean(legacy.continuation), `page ${pages}`);
        legacyCursor = legacy.continuation ?? undefined; v3Cursor = v3.continuation ?? undefined; pages++;
      } while (legacyCursor && v3Cursor);
      assert.ok(pages >= 2);
    });

    await t.test("open = mark + destination; other parties stay unread (OWN-29-AC3, TEN-50-AC3, VEN-16-AC2, PLT-43-AC1)", async () => {
      const tenantRent = (await centerSessionPage(tenant)).items.find(i => i.kind === "rent_due" && i.read_at === null)!;
      const openedRent = await centerSessionOpen(tenant, tenantRent.recipient_id);
      assert.ok(openedRent?.item.read_at);
      assert.deepEqual(openedRent?.destination, { kind: "rent", ref: lease.invoice_id, lease: lease.lease_id, unit: null, room: null, property: lease.property_id, month: lease.month });
      // Spec-Change: PLT-43-AC9, the newest stands first, so the first of the two repairs is the last one.
      const repair = (await centerSessionPage(owner)).items.findLast(i => i.kind === "vendor_job_assigned")!;
      const openedRepair = await centerSessionOpen(owner, repair.recipient_id);
      assert.deepEqual(openedRepair?.destination, { kind: "repair", ref: first.ticket, lease: lease.lease_id, unit: lease.unit_id, room: null, property: lease.property_id, month: null });
      // The same event's staff, tenant and vendor rows are still unread.
      const reads = (await c.query<{ persona: string; read: boolean }>(`SELECT ent.persona,rd.recipient_id IS NOT NULL read FROM app.b028_center_recipients ent
        LEFT JOIN app.b028_center_reads rd ON rd.recipient_id=ent.id WHERE ent.event_id=$1 ORDER BY 1`, [first.event])).rows;
      assert.deepEqual(reads, [{ persona: "owner", read: true }, { persona: "staff", read: false }, { persona: "tenant", read: false }, { persona: "vendor_job", read: false }]);
      // Another party's recipient id never opens or marks anything.
      const staffRow = (await c.query<{ id: string }>(`SELECT id::text FROM app.b028_center_recipients WHERE event_id=$1 AND persona='staff'`, [first.event])).rows[0].id;
      assert.equal(await centerSessionOpen(tenant, staffRow), null);
      assert.equal((await c.query(`SELECT 1 FROM app.b028_center_reads WHERE recipient_id=$1`, [staffRow])).rowCount, 0);
      // Staff open of a rent row: the bill's lease and month for the 收款 highlight.
      const staffRent = (await centerSessionPage(staff)).items.find(i => i.kind === "rent_due")!;
      assert.equal((await centerSessionOpen(staff, staffRent.recipient_id))?.destination?.month, lease.month);
    });

    await t.test("Codex code r1: a staff payment's bill row is its allocated invoice's lease and month; unallocated → no lease (no highlight)", async () => {
      const property = (await c.query<{ id: string }>(`SELECT property_id::text id FROM leases WHERE id=$1`, [lease.lease_id])).rows[0].id;
      const otherLease = (await c.query<{ id: string; invoice: string; month: string }>(`SELECT l.id::text id,i.id::text invoice,to_char(date_trunc('month',i.period_start),'YYYY-MM') AS month
        FROM leases l JOIN invoices i ON i.lease_id=l.id AND i.period_start IS NOT NULL WHERE l.org_id=$1 AND l.id<>$2 ORDER BY l.id,i.id LIMIT 1`, [ORG_ID, lease.lease_id])).rows[0];
      assert.ok(otherLease);
      const payment = async (allocateTo: string | null) => {
        const id = (await c.query<{ id: string }>(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,submitted_by)
          SELECT $1,$2,$3,l.currency,1000,DATE '2026-03-15','bank_transfer','submitted','tenant_portal',$4 FROM leases l WHERE l.id=$3 RETURNING id::text`,
          [ORG_ID, property, lease.lease_id, lease.tenant_user])).rows[0].id;
        if (allocateTo) await c.query(`INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,1000)`, [ORG_ID, id, allocateTo]);
        await c.query("BEGIN");
        const b = (await c.query<{ id: string; created_at: string }>(`INSERT INTO app.b010_source_events(org_id,lease_id,payment_id,kind,occurrence_key,actor_id) VALUES($1,$2,$3,'payment_confirmed',$4,$5) RETURNING id::text,created_at::text`,
          [ORG_ID, lease.lease_id, id, `b064-pay-${randomUUID()}`, USERS.manager])).rows[0];
        const e = (await c.query<{ id: string }>(`INSERT INTO app.b028_center_events(org_id,kind,b010_event_id,occurred_at) VALUES($1,'payment_confirmed',$2,$3) RETURNING id::text`, [ORG_ID, b.id, b.created_at])).rows[0].id;
        const r = (await c.query<{ id: string }>(`INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,member_id) VALUES($1,$2,'staff',$3,$4) RETURNING id::text`, [ORG_ID, e, USERS.manager, member])).rows[0].id;
        await c.query("COMMIT");
        return r;
      };
      // Allocated to another lease's invoice: that lease and that invoice's month, not the payment's own lease.
      let crossLease = true;
      const cross = await payment(otherLease.invoice).catch(async () => { await c.query("ROLLBACK").catch(() => undefined); crossLease = false; return payment(lease.invoice_id); });
      const allocated = (await centerSessionOpen(staff, cross))?.destination;
      if (crossLease) assert.deepEqual([allocated?.lease, allocated?.month], [otherLease.id, otherLease.month], "the allocated bill's lease and month");
      else assert.deepEqual([allocated?.lease, allocated?.month], [lease.lease_id, lease.month], "the allocated bill's lease and month (the DB refuses cross-lease allocations)");
      t.diagnostic(`cross-lease allocation fixture: ${crossLease ? "accepted" : "refused by the DB; same-lease allocation checked"}`);
      // Unallocated: no bill row to highlight (lease NULL) and the payment's own month.
      const loose = (await centerSessionOpen(staff, await payment(null)))?.destination;
      assert.deepEqual([loose?.kind, loose?.lease, loose?.month], ["payment", null, "2026-03"]);
    });

    await t.test("denials: a persona outside staff/tenant/owner, owner window ended, foreign org", async () => {
      await c.query("BEGIN"); await c.query(`SELECT set_config('request.jwt.claim.sub',$1,true)`, [owner.userId]); await c.query("SET LOCAL ROLE service_role");
      await assert.rejects(c.query(`SELECT * FROM app.b064_center_session($1,$1,'live',$2,'vendor_job',NULL,NULL,NULL)`, [ORG_ID, owner.sessionId]), (e: unknown) => code(e) === "42501");
      await c.query("ROLLBACK");
      await c.query(`UPDATE property_owners SET effective_to=current_date-1,effective_from=current_date-10 WHERE property_id=$1 AND owner_contact_id=$2`, [lease.property_id, lease.owner_id]);
      try {
        assert.deepEqual((await centerSessionPage(owner)).items, []);
        const repair = (await c.query<{ id: string }>(`SELECT id::text FROM app.b028_center_recipients WHERE event_id=$1 AND persona='owner'`, [second.event])).rows[0].id;
        assert.equal(await centerSessionOpen(owner, repair), null);
        assert.equal((await c.query(`SELECT 1 FROM app.b028_center_reads WHERE recipient_id=$1`, [repair])).rowCount, 0);
      } finally {
        await c.query(`UPDATE property_owners SET effective_from=current_date-10,effective_to=NULL WHERE property_id=$1 AND owner_contact_id=$2`, [lease.property_id, lease.owner_id]);
      }
      await assert.rejects(centerSessionPage({ ...tenant, orgId: randomUUID() }));
    });

    await t.test("VEN-16 vendor account: own linked jobs only, open marks the shared job row, gates OFF → empty", async () => {
      assert.equal(await centerVendorAccountAdmission(credential, ORG_ID), "enabled");
      const page = await centerVendorAccountPage(credential, ORG_ID);
      assert.equal(page.items.length, 2); assert.ok(page.items.every(i => i.kind === "vendor_job_assigned" && i.place === lease.property));
      const target = page.items[0];
      const result = await centerVendorAccountOpen(credential, ORG_ID, target.recipient_id);
      assert.ok(result?.item.read_at);
      assert.equal(result?.destination?.kind, "repair"); assert.ok([first.job, second.job].includes(result!.destination!.ref));
      assert.equal((await c.query("SELECT 1 FROM app.b064_vendor_account_marks")).rowCount, 0, "the deferred mark row is gone after commit");
      const token = result!.destination!.ref === first.job ? first.token : second.token;
      assert.equal((await centerVendorItems(token)).items[0].read_at, result?.item.read_at, "token holder shares the job's read state");
      // Another account session sees nothing; a forged recipient never marks.
      assert.equal(await centerVendorAccountAdmission(randomUUID(), ORG_ID), "denied");
      const staffRow = (await c.query<{ id: string }>(`SELECT id::text FROM app.b028_center_recipients WHERE event_id=$1 AND persona='staff'`, [second.event])).rows[0].id;
      assert.equal(await centerVendorAccountOpen(credential, ORG_ID, staffRow), null);
      for (const [label, off, on] of [
        ["vendor_workbench", `UPDATE organizations SET feature_flags=feature_flags-'vendor_workbench' WHERE id=$1`, `UPDATE organizations SET feature_flags=feature_flags||'{"vendor_workbench":true}' WHERE id=$1`],
        ["vendor_account", `UPDATE organizations SET feature_flags=feature_flags-'vendor_account' WHERE id=$1`, `UPDATE organizations SET feature_flags=feature_flags||'{"vendor_account":true}' WHERE id=$1`],
        ["notification_center_v2", `UPDATE organizations SET feature_flags=feature_flags-'notification_center_v2' WHERE id=$1`, `UPDATE organizations SET feature_flags=feature_flags||'{"notification_center_v2":true}' WHERE id=$1`],
      ] as const) {
        await c.query(off, [ORG_ID]);
        assert.equal(await centerVendorAccountAdmission(credential, ORG_ID), "disabled", label);
        assert.deepEqual((await centerVendorAccountPage(credential, ORG_ID)).items, [], label);
        await c.query(on, [ORG_ID]);
      }
      // A tombstoned link drops out of the list and cannot be opened.
      await c.query(`UPDATE app.b026_vendor_job_accounts SET user_id=NULL,manual=true WHERE job_id=$1`, [second.job]);
      assert.deepEqual((await centerVendorAccountPage(credential, ORG_ID)).items.map(i => i.recipient_id).length, 1);
      await c.query(`UPDATE app.b026_vendor_job_accounts SET user_id=$2,manual=false WHERE job_id=$1`, [second.job, vendorUser]);
      // The post-lock re-check (not the list join) refuses a revoked job and an archived vendor contact.
      await c.query(`UPDATE repair_vendor_jobs SET revoked_at=now() WHERE id=$1`, [second.job]);
      assert.equal((await centerVendorAccountPage(credential, ORG_ID)).items.length, 1, "a revoked job drops out");
      const secondRow = (await c.query<{ id: string }>(`SELECT id::text FROM app.b028_center_recipients WHERE event_id=$1 AND persona='vendor_job'`, [second.event])).rows[0].id;
      assert.equal(await centerVendorAccountOpen(credential, ORG_ID, secondRow), null, "a revoked job cannot be opened");
      await c.query(`UPDATE repair_vendor_jobs SET revoked_at=NULL WHERE id=$1`, [second.job]);
      await c.query(`UPDATE contacts SET archived_at=now() WHERE id=$1`, [vendor]);
      assert.deepEqual((await centerVendorAccountPage(credential, ORG_ID)).items, [], "an archived vendor contact sees nothing");
      await c.query(`UPDATE contacts SET archived_at=NULL WHERE id=$1`, [vendor]);
      assert.equal((await centerVendorAccountPage(credential, ORG_ID)).items.length, 2);
    });

    await t.test("B1 concurrency: while a vendor read holds its locks, unlink, archive, revocation and session revoke fail fast (55P03)", async () => {
      const hash = sha(credential);
      await c.query("BEGIN"); await c.query("SET LOCAL ROLE service_role");
      const rows = (await c.query(`SELECT * FROM app.b064_center_vendor_account($1,$2,NULL,NULL)`, [hash, ORG_ID])).rows;
      assert.ok(rows.length >= 1);
      for (const [label, statement, values] of [
        ["job link tombstone (rebind / unlink)", `UPDATE app.b026_vendor_job_accounts SET user_id=NULL WHERE job_id=$1`, [first.job]],
        ["account delete (rebind)", `DELETE FROM app.b026_vendor_accounts WHERE org_id=$1 AND contact_id=$2`, [ORG_ID, vendor]],
        ["contact archive", `UPDATE contacts SET archived_at=now() WHERE id=$1`, [vendor]],
        ["job revocation", `UPDATE repair_vendor_jobs SET revoked_at=now() WHERE id=$1`, [first.job]],
        ["session revoke", `UPDATE auth_sessions SET revoked_at=now() WHERE token_hash=$1`, [hash]],
      ] as const) {
        await other.query("BEGIN"); await other.query("SET LOCAL lock_timeout='100ms'");
        await assert.rejects(other.query(statement, [...values]), (e: unknown) => code(e) === "55P03", label);
        await other.query("ROLLBACK");
      }
      await c.query("COMMIT");
      // Committed first: the gateway's re-check refuses.
      await c.query(`UPDATE app.b026_vendor_job_accounts SET user_id=NULL WHERE job_id=$1`, [first.job]);
      const firstRow = (await c.query<{ id: string }>(`SELECT id::text FROM app.b028_center_recipients WHERE event_id=$1 AND persona='vendor_job'`, [first.event])).rows[0].id;
      assert.equal(await centerVendorAccountOpen(credential, ORG_ID, firstRow), null);
      await c.query(`UPDATE app.b026_vendor_job_accounts SET user_id=$2 WHERE job_id=$1`, [first.job, vendorUser]);
    });

    await t.test("B1 expiry at commit: a job expiring between the gateway and COMMIT is denied and no read persists", async () => {
      const late = await job("1 hour");
      const row = (await c.query<{ id: string }>(`SELECT id::text FROM app.b028_center_recipients WHERE event_id=$1 AND persona='vendor_job'`, [late.event])).rows[0].id;
      await c.query(`UPDATE repair_vendor_jobs SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1`, [late.job]);
      // Test-only: a pause inside the gateway's own transaction, after its checks and before COMMIT.
      await c.query(`CREATE FUNCTION pg_temp_b064_pause() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN PERFORM pg_sleep(1.3); RETURN NEW; END$$`);
      await c.query(`CREATE TRIGGER b064_test_pause BEFORE INSERT ON app.b064_vendor_account_marks FOR EACH ROW EXECUTE FUNCTION pg_temp_b064_pause()`);
      try {
        await assert.rejects(centerVendorAccountOpen(credential, ORG_ID, row), (e: unknown) => e instanceof CenterDeniedError);
      } finally {
        await c.query(`DROP TRIGGER b064_test_pause ON app.b064_vendor_account_marks`); await c.query(`DROP FUNCTION pg_temp_b064_pause()`);
      }
      assert.equal((await c.query(`SELECT 1 FROM app.b028_center_reads WHERE recipient_id=$1`, [row])).rowCount, 0);
      assert.equal((await c.query("SELECT 1 FROM app.b064_vendor_account_marks")).rowCount, 0);
    });

    await t.test("vendor cursors are bound to this account session", async () => {
      await c.query("BEGIN");
      for (let n = 0; n < 101; n++) await job();
      await c.query("COMMIT").catch(() => undefined);
      const page1 = await centerVendorAccountPage(credential, ORG_ID);
      assert.equal(page1.items.length, 100); assert.ok(page1.continuation);
      const page2 = await centerVendorAccountPage(credential, ORG_ID, page1.continuation!);
      assert.ok(page2.items.length >= 1);
      assert.equal(new Set([...page1.items, ...page2.items].map(i => i.recipient_id)).size, page1.items.length + page2.items.length);
      const otherCredential = randomUUID();
      await c.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`, [randomUUID(), vendorUser, sha(otherCredential)]);
      await assert.rejects(centerVendorAccountPage(otherCredential, ORG_ID, page1.continuation!), (e: unknown) => e instanceof CenterDeniedError);
      await c.query(`UPDATE app.b064_center_cursors SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`, [page1.continuation]);
      await assert.rejects(centerVendorAccountPage(credential, ORG_ID, page1.continuation!), (e: unknown) => e instanceof CenterDeniedError);
    });
  } finally {
    await other.end(); await c.end();
  }
});
