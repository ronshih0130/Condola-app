import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PayConfirmDrawer } from "../components/v3/m/money/confirm-panel";
import { Client } from "pg";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { confirmPayment, recordPayment, rejectPayment, reversePayment } from "./domain";
import { buildStoredConsent } from "./consent";
import { changeTenantReport } from "./b117-report-change";
import { brandPayConfirm } from "./b057-pay-confirm";
import { FlowError } from "./errors";
import { recordingQuestion } from "./recording-question";
import { ownerCollectedPaymentIds } from "./payment-request-status";
import { lockPaymentResultContext } from "./payment-result-events";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
test.before(async () => { clone = await cloneTestDatabase(); });
test.after(async () => { await clone?.cleanup(); });

type Confirmation = {
  confirmed_via: string;
  on_behalf_of_owner_contact_id: string | null;
  source: string;
  actor_user_id: string;
  from_status: string;
  to_status: string;
};

const isFlowError = (error: unknown): boolean =>
  error instanceof Error && error.constructor.name === "FlowError";

test("B-010 payment decisions", { concurrency: false }, async (t) => {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    const session = async (
      userId: string,
      role: "manager" | "admin" | "maintenance" | null,
      orgId = ORG_ID,
    ): Promise<Session> => {
      const sid = randomUUID();
      await c.query(
        `INSERT INTO auth_sessions(id,user_id,token_hash,expires_at)
         VALUES ($1,$2,$3,clock_timestamp()+interval '1 hour')`,
        [sid, userId, randomUUID()],
      );
      const common = {
        userId, orgId, liveOrgId: orgId, sessionId: sid,
        environment: "live" as const,
        locale: "en" as const,
        calendar: "gregorian" as const,
        leaseId: null,
        email: "synthetic@example.test",
        name: "Synthetic",
      };
      return role === null
        ? { ...common, kind: "owner", role: null }
        : { ...common, kind: "staff", role };
    };
    const manager = await session(USERS.manager, "manager");
    const admin = await session(USERS.admin, "admin");
    const coastAdmin = await session(USERS.coastAdmin, "admin", ORG2_ID);
    const maintenance = await session(USERS.maintenance, "maintenance");

    const flag = async (enabled: boolean) => {
      await c.query(
        `UPDATE organizations
         SET feature_flags=feature_flags || jsonb_build_object('payment_results_v2',$2::boolean)
         WHERE id=$1`,
        [ORG_ID, enabled],
      );
      await c.query(
        `UPDATE platform_settings
         SET value=jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($1::text))
         WHERE key='payment_results_v2'`,
        [ORG_ID, enabled],
      );
    };
    const lease = (await c.query<{
      id: string; property_id: string; currency: string; contact_id: string;
    }>(
      `SELECT l.id::text,l.property_id::text,l.currency,lp.contact_id::text
       FROM leases l JOIN lease_parties lp ON lp.lease_id=l.id AND lp.role='primary'
       WHERE l.org_id=$1 AND l.status IN ('active','pending_signature') AND EXISTS (
         SELECT 1 FROM contacts ct WHERE ct.org_id=l.org_id AND ct.id=lp.contact_id AND ct.is_tenant AND ct.archived_at IS NULL AND ct.user_id IS NOT NULL
       ) AND EXISTS (
         SELECT 1 FROM invoices i WHERE i.lease_id=l.id
         AND i.status IN ('open','partially_paid') AND i.balance_minor>=10000
       ) LIMIT 1`,
      [ORG_ID],
    )).rows[0];
    assert.ok(lease);

    const owner = (await c.query<{ id: string; display_name: string }>(
      `SELECT id::text,display_name FROM contacts
       WHERE org_id=$1 AND user_id=$2 AND is_owner AND archived_at IS NULL
       LIMIT 1`,
      [ORG_ID, USERS.owner],
    )).rows[0];
    assert.ok(owner, "an active owner contact linked to USERS.owner in the org is required");

    await c.query(
      `INSERT INTO property_owners(
         org_id,property_id,owner_contact_id,ownership_bp,is_primary
       )
       SELECT $1::uuid,$2::uuid,$3::uuid,10000,false
       WHERE NOT EXISTS (
         SELECT 1 FROM property_owners
         WHERE org_id=$1 AND property_id=$2 AND owner_contact_id=$3
       )`,
      [ORG_ID, lease.property_id, owner.id],
    );
    const ownerSession: Session = {
      ...await session(USERS.owner, null),
      kind: "owner",
      role: null,
      leaseId: lease.id,
    };

    // MGT-226: two equal reports of one tenant on one lease are asked about, so each of these has its own amount.
    let nextAmount = 1000;
    const makeSubmitted = async (amount = nextAmount--, submitter: string = USERS.tenant) => (await c.query<{ id: string }>(
      `INSERT INTO payments(
         org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,
         paid_on,method,status,source,submitted_by
       ) VALUES ($1,$2,$3,$4,$5,$7,'2026-10-30','bank_transfer',
         'submitted','tenant_portal',$6) RETURNING id::text`,
      [ORG_ID, lease.property_id, lease.id, lease.contact_id, lease.currency, submitter, amount],
    )).rows[0].id;
    const clearCollector = async () => {
      await c.query(
        `DELETE FROM app.b010_lease_collectors WHERE org_id=$1 AND lease_id=$2`,
        [ORG_ID, lease.id],
      );
    };
    const ownerCollector = async () => {
      await clearCollector();
      await c.query(
        `INSERT INTO app.b010_lease_collectors(org_id,lease_id,collector,owner_contact_id)
         VALUES ($1,$2,'owner',$3)`,
        [ORG_ID, lease.id, owner.id],
      );
    };
    const collectors = async () => (await c.query(
      `SELECT * FROM app.b010_lease_collectors WHERE org_id=$1 ORDER BY lease_id`,
      [ORG_ID],
    )).rows;
    const confirmations = async (id: string) => (await c.query<Confirmation>(
      `SELECT confirmed_via,on_behalf_of_owner_contact_id,source,actor_user_id,from_status,to_status
       FROM app.b010_payment_confirmations WHERE org_id=$1 AND payment_id=$2`,
      [ORG_ID, id],
    )).rows;
    const payment = async (id: string) => (await c.query<{
      id: string; status: string; amount_minor: string;
    }>(
      `SELECT id::text,status,amount_minor::text FROM payments WHERE id=$1`,
      [id],
    )).rows[0];
    const ledgerCount = async () => (await c.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ledger_transactions WHERE lease_id=$1`,
      [lease.id],
    )).rows[0].n;
    const events = async (id: string) => (await c.query(
      `SELECT * FROM app.b010_source_events WHERE payment_id=$1 ORDER BY kind`,
      [id],
    )).rows;

    // MGT-120-AC9…AC11, Round 45. The clone owns all seed changes; flags are never changed outside it.
    const panelOwner = async (id: string) => {
      const panel = await brandPayConfirm(manager, id);
      assert.equal(panel.state, "ready");
      return panel.state === "ready" ? panel.proxyOwner : undefined;
    };
    const keyIs = (key: string) => (error: unknown) => error instanceof FlowError && error.key === key;

    await t.test("F1 owner panel, actual proxy confirmation and audit", async () => {
      await flag(true); await ownerCollector();
      const id = await makeSubmitted(1);
      assert.equal(await panelOwner(id), owner.display_name, "F1 reader resolves the collecting owner's display name");
      const before = await ledgerCount();
      const result = await confirmPayment(manager, id, {confirmPanel:true,proxyOwnerConfirmed:true,proxyOwnerContactId:owner.id,source:"staff_ui"});
      assert.equal(result.proxied, true, "F1 writer returns a real proxy receipt");
      assert.equal((await payment(id)).status, "confirmed");
      assert.equal(await ledgerCount(), before + 1);
      const rows = await confirmations(id);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].confirmed_via, "staff_proxy");
      assert.equal(rows[0].on_behalf_of_owner_contact_id, owner.id);
      const at = (await c.query<{month:string}>(`SELECT to_char(i.period_start,'YYYY-MM') AS month
        FROM payment_allocations pa JOIN invoices i ON i.org_id=pa.org_id AND i.id=pa.invoice_id
        WHERE pa.org_id=$1 AND pa.payment_id=$2 AND i.period_start IS NOT NULL LIMIT 1`, [ORG_ID,id])).rows[0];
      const { proxyMoneyAudit } = await import("./b010-f1-audit");
      const audit = await proxyMoneyAudit(manager, [lease.id], at?.month ?? "2026-10", id);
      assert.equal(audit?.doneOwner, owner.display_name, "F1 toast owner from durable confirmation");
      const captured = (await c.query<{actor_role:string; actor_name:string; confirmed_at:string}>(`SELECT a.actor_role,pr.display_name AS actor_name,a.created_at::text AS confirmed_at
        FROM app.b010_payment_confirmations a JOIN profiles pr ON pr.id=a.actor_user_id WHERE a.org_id=$1 AND a.payment_id=$2`,[ORG_ID,id])).rows[0];
      assert.ok(at?.month, "F1 confirmation allocated to a real month");
      const expected = {payment_id:id,lease_id:lease.id,owner_name:owner.display_name,actor_id:manager.userId,
        actor_role:"manager",actor_name:captured.actor_name,confirmed_at:captured.confirmed_at,allocated:true};
      assert.ok(captured.actor_name && Number.isFinite(Date.parse(captured.confirmed_at)), "F1 persisted actor name and confirmation time");
      assert.deepEqual(audit?.byLease[lease.id]?.find(row => row.payment_id === id), expected, "F1 AC10 audit by lease contains persisted owner, actor, role and time");
      const adminAudit = await proxyMoneyAudit(admin,[lease.id],at.month,id);
      assert.deepEqual(adminAudit?.byLease[lease.id],audit?.byLease[lease.id],"F1 AC10 admin sees the same lease audit");
      assert.equal(adminAudit?.doneOwner,undefined,"F1 AC10 only confirming actor sees done toast");
      assert.equal((await proxyMoneyAudit(manager,[lease.id],at.month,id.toUpperCase()))?.doneOwner,owner.display_name,"F1 uppercase done UUID resolves same toast");
      assert.equal(captured.actor_role, "manager", "F1 actor role at confirmation time");
      await assert.rejects(confirmPayment(manager,id,{confirmPanel:true,proxyOwnerConfirmed:true,proxyOwnerContactId:owner.id}),keyIs("errors.proxyAlreadyConfirmed"),"F1 already confirmed refused without another write");
      assert.deepEqual(await confirmations(id), rows);
      assert.equal(await ledgerCount(), before + 1);
      await assert.rejects(brandPayConfirm(maintenance,id),keyIs("errors.forbidden"),"F1 P-MNT panel is denied");
      assert.equal(await proxyMoneyAudit(maintenance,[lease.id],at?.month ?? "2026-10",id),undefined,"F1 P-MNT audit is denied");
      const other = await brandPayConfirm(coastAdmin,id);
      assert.equal(other.state, "not_found", "F1 cross-org panel contains no owner data");
      assert.equal(await proxyMoneyAudit(coastAdmin,[lease.id],at?.month ?? "2026-10",id),undefined,"F1 cross-org audit contains no proxy data");
      const anonGrant = (await c.query<{allowed:boolean}>(`SELECT has_function_privilege('anon','app.b010_f1_panel_owner(uuid,text,uuid)','EXECUTE') OR
        has_function_privilege('anon','app.b010_f1_proxy_audit(uuid,text,uuid[],date,uuid)','EXECUTE') AS allowed`)).rows[0].allowed;
      assert.equal(anonGrant,false,"F1 anonymous reads denied");
    });
    await t.test("F1 AC14 privacy: tenants, vendors, other owners and other orgs read nothing from the F1 helpers", async () => {
      // CoS 12/08 (PLT-60-AC14): the DEFINER helpers return owner names and audit only to staff of this org,
      // checked inside the function. Called directly in SQL as `authenticated`, everyone else gets zero rows.
      await flag(true); await ownerCollector();
      const id = await makeSubmitted(2);
      await confirmPayment(manager, id, {confirmPanel:true,proxyOwnerConfirmed:true,proxyOwnerContactId:owner.id,source:"staff_ui"});
      const month = (await c.query<{month:string}>(`SELECT to_char(i.period_start,'YYYY-MM-01') AS month
        FROM payment_allocations pa JOIN invoices i ON i.org_id=pa.org_id AND i.id=pa.invoice_id
        WHERE pa.org_id=$1 AND pa.payment_id=$2 AND i.period_start IS NOT NULL LIMIT 1`, [ORG_ID,id])).rows[0]?.month ?? "2026-10-01";
      const vendorUser = randomUUID();
      await c.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,'f1-vendor@example.invalid','authenticated','authenticated')",[vendorUser]);
      await c.query("INSERT INTO contacts(org_id,user_id,is_vendor,display_name,email,locale) VALUES($1,$2,true,'Synthetic vendor','f1-vendor@example.invalid','zh-TW')",[ORG_ID,vendorUser]);
      const read = async (userId: string, activeOrg: string) => {
        await c.query("BEGIN");
        try {
          await c.query(`SELECT set_config('request.jwt.claim.sub',$1,true),
            set_config('app.active_org_id',$2,true),set_config('app.env','live',true)`, [userId, activeOrg]);
          await c.query("SET LOCAL ROLE authenticated");
          const owner = (await c.query(`SELECT * FROM app.b010_f1_panel_owner($1::uuid,'live',$2::uuid)`, [ORG_ID, id])).rowCount;
          const audit = (await c.query(`SELECT * FROM app.b010_f1_proxy_audit($1::uuid,'live',$2::uuid[],$3::date,$4::uuid)`,
            [ORG_ID, [lease.id], month, id])).rowCount;
          return { owner, audit };
        } finally { await c.query("ROLLBACK"); }
      };
      const staff = await read(USERS.manager, ORG_ID);
      assert.ok(staff.owner === 1 && (staff.audit ?? 0) >= 1, "F1 AC14 control: this org's manager reads the owner name and the audit");
      for (const actor of [
        { label: "same-org tenant", userId: USERS.tenant, org: ORG_ID },
        { label: "same-org vendor", userId: vendorUser, org: ORG_ID },
        { label: "owner of another property", userId: USERS.owner2, org: ORG_ID },
        { label: "another org's admin", userId: USERS.coastAdmin, org: ORG2_ID },
        { label: "another org's admin claiming this org", userId: USERS.coastAdmin, org: ORG_ID },
      ]) assert.deepEqual(await read(actor.userId, actor.org), { owner: 0, audit: 0 }, `F1 AC14 ${actor.label} reads nothing`);
      await flag(false);
      try {
        assert.deepEqual(await read(USERS.manager, ORG_ID), { owner: 0, audit: 0 }, "F1 flag OFF: both SQL readers return zero rows for the manager");
      } finally { await flag(true); }
    });
    await t.test("F1 owner confirmed first while staff panel was open", async () => {
      await flag(true); await ownerCollector();
      const id = await makeSubmitted(3);
      await confirmPayment(ownerSession,id);
      const before = await confirmations(id);
      await assert.rejects(confirmPayment(manager,id,{confirmPanel:true,proxyOwnerConfirmed:true,proxyOwnerContactId:owner.id}),keyIs("errors.proxyAlreadyConfirmed"),"F1 owner-first race returns already-confirmed state");
      assert.equal(before[0].confirmed_via,"owner_direct");
      assert.deepEqual(await confirmations(id),before,"F1 owner-first evidence never overwritten");
    });
    await t.test("F1 company panel unchanged, owner-to-company change refuses stale proxy", async () => {
      await flag(true); await ownerCollector();
      const id = await makeSubmitted(4);
      assert.equal(await panelOwner(id),owner.display_name,"F1 opened in owner mode");
      await clearCollector();
      await assert.rejects(confirmPayment(manager,id,{confirmPanel:true,proxyOwnerConfirmed:true,proxyOwnerContactId:owner.id}),keyIs("errors.proxyCollectorChanged"),"F1 owner-to-company flip needs fresh explicit confirm");
      assert.equal((await payment(id)).status,"submitted");
      assert.equal((await confirmations(id)).length,0);
      assert.equal(await panelOwner(id),undefined,"F1 reopened in standard mode");
      const result = await confirmPayment(manager,id,{confirmPanel:true});
      assert.equal(result.proxied,undefined);
      const rows=await confirmations(id);
      assert.equal(rows[0].confirmed_via,"management");
      assert.equal(rows[0].on_behalf_of_owner_contact_id,null);
    });
    await t.test("F1 company-to-owner change requires fresh proxy acknowledgment", async () => {
      await flag(true); await clearCollector();
      const id = await makeSubmitted(5);
      assert.equal(await panelOwner(id),undefined);
      await ownerCollector();
      await assert.rejects(confirmPayment(manager,id,{confirmPanel:true}),keyIs("errors.proxyOwnerConfirmRequired"));
      assert.equal((await payment(id)).status,"submitted");
      assert.equal((await confirmations(id)).length,0);
      assert.equal(await panelOwner(id),owner.display_name,"F1 company-to-owner reopens correct owner mode");
      await confirmPayment(manager,id,{confirmPanel:true,proxyOwnerConfirmed:true,proxyOwnerContactId:owner.id});
      assert.equal((await confirmations(id))[0].confirmed_via,"staff_proxy");
    });
    await t.test("PAYEE_ROW: the panel names the payee the confirmation records, and says nothing when it can't name them", async () => {
      const payee = async (id: string) => { const panel = await brandPayConfirm(manager, id); assert.ok(panel.state === "ready"); return [panel.companyPayee, panel.proxyOwner]; };
      await flag(true); await clearCollector();
      const company = await makeSubmitted(7);
      assert.deepEqual(await payee(company), [true, undefined], "the company's account");
      await ownerCollector();
      assert.deepEqual(await payee(company), [undefined, owner.display_name], "the owner's account");
      await flag(false);
      assert.deepEqual(await payee(company), [undefined, undefined], "the owner's account with the owner panel off: not the company");
      await clearCollector();
      assert.deepEqual(await payee(company), [undefined, undefined], "the company's account, but nothing would refuse a change");
      await flag(true);
      assert.deepEqual(await payee(company), [true, undefined]);
      await confirmPayment(manager, company, { confirmPanel: true, source: "staff_ui" });
      assert.equal((await confirmations(company))[0].confirmed_via, "management", "what the row said is what was recorded");
      assert.deepEqual(await payee(company), [undefined, undefined], "a payment that isn't waiting any more");
    });
    await t.test("F1 AC11 owner A to owner B swap silently reopens without recording", async () => {
      await flag(true); await ownerCollector();
      const id = await makeSubmitted(6);
      const opened = await brandPayConfirm(manager,id);
      assert.ok(opened.state === "ready");
      assert.equal(opened.proxyOwnerContactId,owner.id,"F1 drawer records owner A displayed");
      const replacement = (await c.query<{id:string; display_name:string}>(`SELECT id::text,display_name FROM contacts
        WHERE org_id=$1 AND user_id=$2 AND is_owner AND archived_at IS NULL LIMIT 1`,[ORG_ID,USERS.owner2])).rows[0];
      assert.ok(replacement);
      const addedOwner = await c.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary)
        SELECT $1::uuid,$2::uuid,$3::uuid,10000,false WHERE NOT EXISTS
        (SELECT 1 FROM property_owners WHERE org_id=$1 AND property_id=$2 AND owner_contact_id=$3)`,[ORG_ID,lease.property_id,replacement.id]);
      const before = await ledgerCount();
      try {
        await assert.rejects(confirmPayment(manager,id,{confirmPanel:true,proxyOwnerConfirmed:true}),
          keyIs("errors.proxyCollectorChanged"),"F1 missing displayed owner requires a fresh panel");
        await c.query("UPDATE app.b010_lease_collectors SET owner_contact_id=$3 WHERE org_id=$1 AND lease_id=$2",[ORG_ID,lease.id,replacement.id]);
        await assert.rejects(confirmPayment(manager,id,{confirmPanel:true,proxyOwnerConfirmed:true,proxyOwnerContactId:opened.proxyOwnerContactId}),
          keyIs("errors.proxyCollectorChanged"),"F1 stale displayed owner requires silent reopening");
        assert.equal((await payment(id)).status,"submitted","F1 owner swap preserves submitted status");
        assert.equal((await confirmations(id)).length,0,"F1 owner swap writes no confirmation");
        assert.equal((await events(id)).length,0,"F1 owner swap emits no result event");
        assert.equal(await ledgerCount(),before,"F1 owner swap allocates no ledger entry");
        const reopened = await brandPayConfirm(manager,id);
        assert.ok(reopened.state === "ready");
        assert.equal(reopened.proxyOwnerContactId,replacement.id,"F1 reopened panel carries owner B");
        assert.equal(reopened.proxyOwner,replacement.display_name,"F1 reopened panel displays owner B");
      } finally {
        await ownerCollector();
        if (addedOwner.rowCount) await c.query("DELETE FROM property_owners WHERE org_id=$1 AND property_id=$2 AND owner_contact_id=$3",[ORG_ID,lease.property_id,replacement.id]);
      }
    });
    await t.test("F1 AC11 tenant replaces report between opening and confirming", async () => {
      await flag(true); await ownerCollector();
      const tenantId = (await c.query<{user_id:string}>(`SELECT user_id::text FROM contacts
        WHERE org_id=$1 AND id=$2 AND is_tenant AND archived_at IS NULL`,[ORG_ID,lease.contact_id])).rows[0]?.user_id;
      assert.ok(tenantId,"F1 edited report belongs to the lease tenant");
      const tenant: Session = {...await session(tenantId,null),kind:"tenant",leaseId:lease.id,consent:buildStoredConsent("signup")};
      const orgFlags = (await c.query("SELECT feature_flags FROM organizations WHERE id=$1",[ORG_ID])).rows[0].feature_flags;
      const editFlag = (await c.query("SELECT value FROM platform_settings WHERE key='tenant_report_edit'")).rows[0];
      try {
        await c.query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"tenant_report_edit":true}'::jsonb WHERE id=$1`,[ORG_ID]);
        await c.query(`INSERT INTO platform_settings(key,value) VALUES ('tenant_report_edit',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
          ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,[ORG_ID]);
        const id = await makeSubmitted(1,tenantId);
        const opened = await brandPayConfirm(manager,id);
        assert.ok(opened.state === "ready" && opened.status === "submitted");
        const before = await ledgerCount();
        const edited = await changeTenantReport(tenant,{kind:"edit",paymentId:id,requestId:randomUUID(),amountMajor:0.01,paidOn:"2026-10-30",last5:"54321",reference:"Synthetic edit"});
        assert.ok(edited.state === "changed" && edited.newPaymentId,"F1 actual tenant edit replaces the opened report");
        await assert.rejects(confirmPayment(manager,id,{confirmPanel:true,proxyOwnerConfirmed:true,proxyOwnerContactId:opened.proxyOwnerContactId}),
          keyIs("errors.paymentChangedByTenant"),"F1 real domain returns AC11 tenant-changed state");
        assert.equal((await payment(id)).status,"replaced","F1 opened report remains replaced");
        assert.equal((await payment(edited.newPaymentId)).status,"submitted","F1 successor remains submitted");
        assert.equal((await confirmations(id)).length,0,"F1 edited report writes no confirmation");
        assert.equal((await confirmations(edited.newPaymentId)).length,0,"F1 successor writes no confirmation");
        assert.equal(await ledgerCount(),before,"F1 edit race writes no ledger entry");
        const reopened = await brandPayConfirm(manager,id);
        assert.ok(reopened.state === "ready" && reopened.status === "replaced","F1 panel reloads the replaced report for approved tenant-changed alert");
        const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };
        const href = "/m/payments?month=2026-10";
        const html = renderToStaticMarkup(React.createElement(AppRouterContext.Provider,{value:router as never},
          React.createElement(PayConfirmDrawer,{session:{...manager,locale:"zh-TW"},panel:reopened,error:"errors.paymentChangedByTenant",
            closeHref:href,retryHref:href,returnTo:href,action:async () => {}})));
        assert.match(html,/租客已修改此筆回報，請重新整理後查看。/,"F1 real replaced report renders approved AC11 alert");
        assert.doesNotMatch(html,/data-testid="confirm-payment"/,"F1 replaced report cannot be submitted again");
      } finally {
        await c.query("UPDATE organizations SET feature_flags=$2 WHERE id=$1",[ORG_ID,orgFlags]);
        if (editFlag) await c.query("UPDATE platform_settings SET value=$1 WHERE key='tenant_report_edit'",[editFlag.value]);
        else await c.query("DELETE FROM platform_settings WHERE key='tenant_report_edit'");
      }
    });
    await t.test("F1 failed save remains a submitted report with zero confirmation or ledger writes", async () => {
      await flag(true); await ownerCollector();
      const id = await makeSubmitted(1000000000000);
      const before = await ledgerCount();
      await assert.rejects(confirmPayment(manager,id,{confirmPanel:true,proxyOwnerConfirmed:true,proxyOwnerContactId:owner.id}),keyIs("errors.amountTooHigh"));
      assert.equal((await payment(id)).status,"submitted");
      assert.equal((await confirmations(id)).length,0);
      assert.equal((await events(id)).length,0);
      assert.equal(await ledgerCount(),before);
      assert.equal(await panelOwner(id),owner.display_name,"F1 failed write retains proxy mode and report values");
    });
    await clearCollector();

    await t.test("OQ-116 preserves the confirmation function's catalog contract", async () => {
      // Expected metadata and ACL from 20261119120000_b010_review1_fix_forward.sql:114–120,231–232.
      const rows = (await c.query(`SELECT p.oid::regprocedure::text AS signature,
        pg_get_function_arguments(p.oid) AS arguments, pg_get_function_result(p.oid) AS result,
        p.prosecdef, p.proconfig, p.proacl IS NOT NULL AS explicit_acl,
        has_function_privilege('anon',p.oid,'EXECUTE') AS anon,
        has_function_privilege('authenticated',p.oid,'EXECUTE') AS authenticated,
        has_function_privilege('service_role',p.oid,'EXECUTE') AS service_role
        FROM pg_proc p WHERE p.pronamespace='app'::regnamespace AND p.proname='b010_record_confirmation'`)).rows;
      assert.deepEqual(rows, [{ signature: "app.b010_record_confirmation(uuid,boolean,text)",
        arguments: "p_payment uuid, p_proxy_owner_confirmed boolean, p_source text", result: "uuid",
        prosecdef: true, proconfig: ["search_path=pg_catalog, public, app"], explicit_acl: true,
        anon: false, authenticated: true, service_role: true }]);
      const acl = (await c.query(`SELECT CASE WHEN a.grantee=p.proowner THEN 'owner'
          WHEN a.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,
        a.grantor=p.proowner AS granted_by_owner, a.privilege_type, a.is_grantable
        FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
        WHERE p.oid='app.b010_record_confirmation(uuid,boolean,text)'::regprocedure ORDER BY grantee`)).rows;
      assert.deepEqual(acl, ["authenticated", "owner", "service_role"].map(grantee => ({
        grantee, granted_by_owner: true, privilege_type: "EXECUTE", is_grantable: false,
      })));
    });

    await t.test("flag OFF leaves confirmations and collectors untouched", async () => {
      await flag(false);
      const id = await makeSubmitted();
      const before = await collectors();
      await confirmPayment(manager, id);
      assert.equal((await payment(id)).status, "confirmed");
      assert.equal((await confirmations(id)).length, 0);
      assert.deepEqual(await collectors(), before);
    });

    await t.test("default collector records management and the supplied source", async () => {
      await flag(true);
      await clearCollector();
      const id = await makeSubmitted();
      await confirmPayment(manager, id, { source: "staff_ui" });
      const rows = await confirmations(id);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].confirmed_via, "management");
      assert.equal(rows[0].on_behalf_of_owner_contact_id, null);
      assert.equal(rows[0].source, "staff_ui");
      assert.equal(rows[0].actor_user_id, USERS.manager);

      const emitted = (await events(id)).filter(
        (event) => event.kind === "payment_confirmed",
      );
      assert.equal(emitted.length, 1);
      assert.equal(emitted[0].dedupe_key, `payment:${id}:payment_confirmed`);
      assert.equal(emitted[0].source, "payment_result");
      assert.equal(emitted[0].triggered_by_user_id, USERS.manager);
    });

    await t.test("owner collector requires explicit staff proxy confirmation", async () => {
      await flag(true);
      await ownerCollector();
      const before = await collectors();
      const id = await makeSubmitted();
      await assert.rejects(confirmPayment(manager, id), isFlowError);
      assert.equal((await payment(id)).status, "submitted");
      assert.equal((await confirmations(id)).length, 0);

      await confirmPayment(manager, id, { proxyOwnerConfirmed: true });
      const rows = await confirmations(id);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].confirmed_via, "staff_proxy");
      assert.equal(rows[0].on_behalf_of_owner_contact_id, owner.id);
      assert.equal(rows[0].actor_user_id, USERS.manager);
      assert.equal(rows[0].from_status, "submitted");
      assert.equal(rows[0].to_status, "confirmed");
      assert.equal((await payment(id)).status, "confirmed");
      assert.deepEqual(await collectors(), before);
    });

    await t.test("flag ON owner-collected reader works", async () => {
      await flag(true);
      await ownerCollector();
      const id = await makeSubmitted();

      const ids = await ownerCollectedPaymentIds(manager, [id]);
      assert.ok(ids.has(id));

      await flag(false);
      const disabledIds = await ownerCollectedPaymentIds(manager, [id]);
      assert.equal(disabledIds.size, 0);
    });

    await t.test("owner session confirms directly when the flag is ON", async () => {
      await flag(true);
      await ownerCollector();
      const id = await makeSubmitted();
      const beforeCollectors = await collectors();
      const beforeLedger = await ledgerCount();

      await confirmPayment(ownerSession, id);

      assert.equal((await payment(id)).status, "confirmed");
      const rows = await confirmations(id);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].confirmed_via, "owner_direct");
      assert.equal(rows[0].on_behalf_of_owner_contact_id, null);
      assert.equal(rows[0].actor_user_id, USERS.owner);
      assert.equal(rows[0].from_status, "submitted");
      assert.equal(rows[0].to_status, "confirmed");
      assert.equal(await ledgerCount(), beforeLedger + 1);
      assert.deepEqual(await collectors(), beforeCollectors);

      const emitted = (await events(id)).filter(
        (event) => event.kind === "payment_confirmed",
      );
      assert.equal(emitted.length, 1);
      assert.equal(emitted[0].dedupe_key, `payment:${id}:payment_confirmed`);
      assert.equal(emitted[0].source, "payment_result");
      assert.equal(emitted[0].triggered_by_user_id, USERS.owner);
    });

    await t.test("owner context cannot reject or reverse", async () => {
      await flag(true);
      await ownerCollector();
      const id = await makeSubmitted();
      const original = await payment(id);

      await assert.rejects(rejectPayment(ownerSession, id, "x"), isFlowError);

      assert.deepEqual(await payment(id), original);
      assert.equal((await payment(id)).status, "submitted");
      assert.equal((await confirmations(id)).length, 0);

      await confirmPayment(ownerSession, id);
      const confirmed = await payment(id);
      const audit = await confirmations(id);
      assert.equal(confirmed.status, "confirmed");
      assert.equal(audit.length, 1);
      assert.equal(audit[0].confirmed_via, "owner_direct");

      await assert.rejects(reversePayment(ownerSession, id, "x"), isFlowError);

      assert.deepEqual(await payment(id), confirmed);
      assert.deepEqual(await confirmations(id), audit);
    });

    await t.test("role restored after owner elevation", async () => {
      await flag(true);

      for (const outcome of ["successful", "failing"] as const) {
        await ownerCollector();
        const id = await makeSubmitted();

        if (outcome === "successful") {
          await confirmPayment(ownerSession, id);
          assert.equal((await payment(id)).status, "confirmed");
          const rows = await confirmations(id);
          assert.equal(rows.length, 1);
          assert.equal(rows[0].confirmed_via, "owner_direct");
        } else {
          await rejectPayment(manager, id, "Synthetic rejection");
          assert.equal((await payment(id)).status, "rejected");

          await assert.rejects(confirmPayment(ownerSession, id), isFlowError);

          assert.equal((await payment(id)).status, "rejected");
          assert.equal((await confirmations(id)).length, 0);
        }

        await clearCollector();
        const newSubmittedId = await makeSubmitted();
        await confirmPayment(manager, newSubmittedId);

        assert.equal((await payment(newSubmittedId)).status, "confirmed");
        const rows = await confirmations(newSubmittedId);
        assert.equal(rows.length, 1);
        assert.equal(
          rows[0].confirmed_via,
          "management",
          `staff confirmation after ${outcome} owner confirmation`,
        );
        assert.equal(rows[0].actor_user_id, USERS.manager);
        assert.equal(rows[0].on_behalf_of_owner_contact_id, null);
      }
    });

    await t.test("owner session cannot confirm when the flag is OFF", async () => {
      await flag(false);
      await ownerCollector();
      const id = await makeSubmitted();
      const original = await payment(id);
      const beforeCollectors = await collectors();
      const beforeLedger = await ledgerCount();

      await assert.rejects(confirmPayment(ownerSession, id), isFlowError);

      assert.deepEqual(await payment(id), original);
      assert.equal((await confirmations(id)).length, 0);
      assert.equal((await events(id)).length, 0);
      assert.equal(await ledgerCount(), beforeLedger);
      assert.deepEqual(await collectors(), beforeCollectors);
    });

    await t.test("owner can read the staff proxy confirmation audit", async () => {
      await flag(true);
      await ownerCollector();
      const id = await makeSubmitted();
      await confirmPayment(manager, id, { proxyOwnerConfirmed: true });

      await c.query("BEGIN");
      try {
        await c.query(
          `SELECT set_config('request.jwt.claim.sub',$1,true),
                  set_config('app.active_org_id',$2,true),
                  set_config('app.env','live',true)`,
          [USERS.owner, ORG_ID],
        );
        await c.query("SET LOCAL ROLE authenticated");
        const audit = await c.query<{ confirmed_via: string }>(
          `SELECT * FROM app.b010_confirmation_audit($1::uuid,$2::uuid,$3::text)`,
          [id, ORG_ID, "live"],
        );
        assert.equal(audit.rows.length, 1);
        assert.equal(audit.rows[0].confirmed_via, "staff_proxy");
      } finally {
        await c.query("ROLLBACK");
      }
    });

    await t.test("audit denies missing, cross-org, and cross-environment settings", async () => {
      await flag(true);
      await ownerCollector();
      const id = await makeSubmitted();
      await confirmPayment(manager, id, { proxyOwnerConfirmed: true });

      for (const actor of [USERS.owner, USERS.manager]) {
        for (const scope of [
          { label: "missing settings", orgId: null, environment: null },
          { label: "another organization", orgId: ORG2_ID, environment: "live" },
          { label: "another environment", orgId: ORG_ID, environment: "sandbox" },
        ]) {
          await c.query("BEGIN");
          try {
            await c.query(
              `SELECT set_config('request.jwt.claim.sub',$1,true)`,
              [actor],
            );
            if (scope.orgId !== null && scope.environment !== null) {
              await c.query(
                `SELECT set_config('app.active_org_id',$1,true),
                        set_config('app.env',$2,true)`,
                [scope.orgId, scope.environment],
              );
            }
            await c.query("SET LOCAL ROLE authenticated");
            const audit = await c.query(
              `SELECT * FROM app.b010_confirmation_audit($1::uuid,$2::uuid,$3::text)`,
              [id, ORG_ID, "live"],
            );
            assert.equal(audit.rows.length, 0, `${actor}: ${scope.label}`);
          } finally {
            await c.query("ROLLBACK");
          }
        }
      }
    });

    await t.test("direct SQL confirmation without a payment context is denied", async () => {
      await flag(true);
      await clearCollector();
      const id = await makeSubmitted();
      const original = await payment(id);
      const beforeLedger = await ledgerCount();

      await c.query("BEGIN");
      try {
        await c.query(
          `SELECT set_config('request.jwt.claim.sub',$1,true),
                  set_config('app.active_org_id',$2,true),
                  set_config('app.env','live',true)`,
          [USERS.manager, ORG_ID],
        );
        await c.query("SET LOCAL ROLE authenticated");
        // Spec-Change: hub 20-build/OPEN-QUESTIONS.md OQ-116.
        // Missing authority must be rejected before transition validation.
        await assert.rejects(
          c.query(
            `SELECT app.b010_record_confirmation($1::uuid,$2::boolean,$3::text)`,
            [id, false, "staff_ui"],
          ),
          (error: unknown) =>
            error instanceof Error && "code" in error && error.code === "42501",
        );
      } finally {
        await c.query("ROLLBACK");
      }

      assert.deepEqual(await payment(id), original);
      assert.equal((await confirmations(id)).length, 0);
      assert.equal((await events(id)).length, 0);
      assert.equal(await ledgerCount(), beforeLedger);
    });

    await t.test("OQ-116 foreign actors see one identical denial for missing, submitted and confirmed payments", async () => {
      // Spec-Change: hub 20-build/OPEN-QUESTIONS.md OQ-116. Without authority, the error must not
      // reveal whether a payment exists or which state it is in (CoS 12/08).
      await flag(true);
      await clearCollector();
      const submitted = await makeSubmitted();
      const confirmed = await makeSubmitted();
      await confirmPayment(manager, confirmed);
      assert.equal((await payment(confirmed)).status, "confirmed");
      const cases = [
        { label: "nonexistent", id: randomUUID(), source: "staff_ui" },
        { label: "submitted", id: submitted, source: "staff_ui" },
        { label: "confirmed", id: confirmed, source: "staff_ui" },
        { label: "submitted, invalid source", id: submitted, source: "NOT A SOURCE" },
      ];
      for (const actor of [
        { label: "another organization's admin", userId: USERS.coastAdmin, orgId: ORG2_ID },
        { label: "same-organization tenant", userId: USERS.tenant, orgId: ORG_ID },
      ]) {
        const seen: string[] = [];
        for (const item of cases) {
          await c.query("BEGIN");
          try {
            await c.query(`SELECT set_config('request.jwt.claim.sub',$1,true),
              set_config('app.active_org_id',$2,true),set_config('app.env','live',true)`, [actor.userId, actor.orgId]);
            await c.query("SET LOCAL ROLE authenticated");
            const error = await c.query(`SELECT app.b010_record_confirmation($1::uuid,$2::boolean,$3::text)`,
              [item.id, false, item.source]).then(() => null, (e: unknown) => e as { code?: string; message?: string });
            assert.ok(error, `${actor.label}, ${item.label}: must be denied`);
            seen.push(`${error.code} ${error.message}`);
          } finally {
            await c.query("ROLLBACK");
          }
        }
        assert.deepEqual(seen, cases.map(() => "42501 Payment result unavailable"),
          `OQ-116 error parity for ${actor.label}: ${JSON.stringify(seen)}`);
      }
      assert.equal((await payment(submitted)).status, "submitted");
      assert.equal((await confirmations(confirmed)).length, 1);
    });

    await t.test("OQ-116 authorized management retains transition validation and confirmation", async () => {
      await flag(true);
      await clearCollector();
      const id = await makeSubmitted();
      const assertIneligible = async () => {
        await c.query("BEGIN");
        try {
          await c.query(`SELECT set_config('request.jwt.claim.sub',$1,true),
            set_config('app.active_org_id',$2,true),set_config('app.env','live',true)`, [manager.userId, manager.orgId]);
          await c.query("SET LOCAL ROLE authenticated");
          assert.equal(await lockPaymentResultContext(c, manager, lease.id), true);
          await assert.rejects(c.query(`SELECT app.b010_record_confirmation($1::uuid,$2::boolean,$3::text)`,
            [id, false, "staff_ui"]), { code: "23514" });
        } finally {
          await c.query("ROLLBACK");
        }
      };
      await assertIneligible(); // Submitted, no eligible transition.
      assert.equal((await confirmations(id)).length, 0);
      assert.equal((await confirmPayment(manager, id)).status, "confirmed");
      const before = await confirmations(id);
      assert.equal(before.length, 1);
      assert.equal(before[0].confirmed_via, "management");
      await assertIneligible(); // Confirmed, but no requirement for this transaction.
      assert.deepEqual(await confirmations(id), before);
    });

    await t.test("concurrent confirmation posts once and sequential replay is a no-op", async () => {
      await flag(true);
      await ownerCollector();
      const id = await makeSubmitted();
      const before = await ledgerCount();
      const results = await Promise.allSettled([
        confirmPayment(manager, id, { proxyOwnerConfirmed: true }),
        confirmPayment(manager, id, { proxyOwnerConfirmed: true }),
      ]);
      assert.ok(results.some((result) => result.status === "fulfilled"));
      for (const result of results) {
        if (result.status === "rejected") assert.ok(isFlowError(result.reason));
      }
      assert.equal((await confirmations(id)).length, 1);
      assert.equal((await events(id)).filter((event) => event.kind === "payment_confirmed").length, 1);
      assert.equal((await payment(id)).status, "confirmed");
      assert.equal(await ledgerCount(), before + 1);

      const confirmed = await confirmations(id);
      const emitted = await events(id);
      await confirmPayment(manager, id, { proxyOwnerConfirmed: true });
      assert.equal(await ledgerCount(), before + 1);
      assert.deepEqual(await confirmations(id), confirmed);
      assert.deepEqual(await events(id), emitted);
      assert.equal((await payment(id)).status, "confirmed");
    });

    await t.test("confirmed_via rejects NULL even for superuser inserts", async () => {
      await flag(true);
      await clearCollector();
      const id = await makeSubmitted();

      await assert.rejects(
        c.query(
          `INSERT INTO app.b010_payment_confirmations(
             org_id,payment_id,confirmed_via,on_behalf_of_owner_contact_id,
             source,actor_user_id,from_status,to_status
           ) VALUES ($1,$2,NULL,NULL,'staff_ui',$3,'submitted','confirmed')`,
          [ORG_ID, id, USERS.manager],
        ),
        (error: unknown) =>
          error instanceof Error && "code" in error && error.code === "23502",
      );
      assert.equal((await confirmations(id)).length, 0);
      assert.equal((await payment(id)).status, "submitted");
    });

    await t.test("confirmations enforce uniqueness and reject updates and deletes", async () => {
      await flag(true);
      await clearCollector();
      const id = await makeSubmitted();
      await confirmPayment(manager, id, { source: "staff_ui" });
      const before = await confirmations(id);
      assert.equal(before.length, 1);

      await assert.rejects(c.query(
        `INSERT INTO app.b010_payment_confirmations(
           org_id,payment_id,confirmed_via,on_behalf_of_owner_contact_id,source,actor_user_id,from_status,to_status
         ) SELECT org_id,payment_id,confirmed_via,on_behalf_of_owner_contact_id,source,actor_user_id,from_status,to_status
           FROM app.b010_payment_confirmations WHERE org_id=$1 AND payment_id=$2`,
        [ORG_ID, id],
      ), (error: unknown) =>
        error instanceof Error && "code" in error && error.code === "23505");
      await assert.rejects(c.query(
        `UPDATE app.b010_payment_confirmations SET source=source
         WHERE org_id=$1 AND payment_id=$2`, [ORG_ID, id],
      ), (error: unknown) =>
        error instanceof Error && "code" in error && error.code === "55000");
      await assert.rejects(c.query(
        `DELETE FROM app.b010_payment_confirmations WHERE org_id=$1 AND payment_id=$2`,
        [ORG_ID, id],
      ), (error: unknown) =>
        error instanceof Error && "code" in error && error.code === "55000");

      for (const sql of [
        `UPDATE app.b010_payment_confirmations SET source=source
         WHERE org_id=$1 AND payment_id=$2`,
        `DELETE FROM app.b010_payment_confirmations
         WHERE org_id=$1 AND payment_id=$2`,
      ]) {
        await c.query("BEGIN");
        try {
          await c.query(
            `SELECT set_config('request.jwt.claim.sub',$1,true),
                    set_config('app.active_org_id',$2,true),
                    set_config('app.env','live',true)`,
            [USERS.manager, ORG_ID],
          );
          await c.query("SET LOCAL ROLE authenticated");
          await assert.rejects(
            c.query(sql, [ORG_ID, id]),
            (error: unknown) =>
              error instanceof Error && "code" in error && error.code === "42501",
          );
        } finally {
          await c.query("ROLLBACK");
        }
      }
      assert.deepEqual(await confirmations(id), before);
    });

    await t.test("superuser replica-mode seed wipe can delete confirmations", async () => {
      await flag(true);
      await clearCollector();
      const id = await makeSubmitted();
      await confirmPayment(manager, id);
      const before = await confirmations(id);
      assert.equal(before.length, 1);

      await c.query("BEGIN");
      try {
        await c.query("SET LOCAL session_replication_role=replica");
        const deleted = await c.query(
          `DELETE FROM app.b010_payment_confirmations`,
        );
        assert.ok(deleted.rowCount !== null && deleted.rowCount > 0);
        const remaining = await c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM app.b010_payment_confirmations`,
        );
        assert.equal(remaining.rows[0].n, 0);
      } finally {
        await c.query("ROLLBACK");
      }

      assert.deepEqual(await confirmations(id), before);
      assert.equal((await payment(id)).status, "confirmed");
    });

    await t.test("rejection requires a reason and only admin can reverse", async () => {
      await flag(true);
      await clearCollector();
      const rejected = await makeSubmitted();
      await assert.rejects(rejectPayment(manager, rejected, "  "), isFlowError);
      assert.equal((await payment(rejected)).status, "submitted");
      assert.equal((await confirmations(rejected)).length, 0);
      assert.equal((await events(rejected)).length, 0);
      await rejectPayment(manager, rejected, "Synthetic rejection");
      assert.equal((await payment(rejected)).status, "rejected");

      const id = await makeSubmitted();
      await confirmPayment(manager, id);
      const original = await payment(id);
      await assert.rejects(reversePayment(manager, id, "Synthetic correction"), isFlowError);
      assert.deepEqual(await payment(id), original);
      await assert.rejects(reversePayment(admin, id, "  "), isFlowError);
      assert.deepEqual(await payment(id), original);
      await reversePayment(admin, id, "Synthetic correction");
      assert.deepEqual(await payment(id), { ...original, status: "reversed" });
    });

    await t.test("another organization's admin cannot confirm or write results", async () => {
      await flag(true);
      await clearCollector();
      await c.query(
        `UPDATE organizations SET feature_flags=feature_flags || '{"payment_results_v2":true}'::jsonb
         WHERE id=$1`, [ORG2_ID],
      );
      await c.query(
        `UPDATE platform_settings SET value=jsonb_build_object(
           'enabled',true,'allowed_org_ids',jsonb_build_array($1::text,$2::text))
         WHERE key='payment_results_v2'`,
        [ORG_ID, ORG2_ID],
      );
      const id = await makeSubmitted();
      const original = await payment(id);
      const beforeLedger = await ledgerCount();
      const beforeCollectors = await collectors();
      await assert.rejects(
        confirmPayment(coastAdmin, id, { proxyOwnerConfirmed: true }),
        isFlowError,
      );
      assert.deepEqual(await payment(id), original);
      assert.equal((await confirmations(id)).length, 0);
      assert.equal((await events(id)).length, 0);
      assert.equal(await ledgerCount(), beforeLedger);
      assert.deepEqual(await collectors(), beforeCollectors);
    });

    await t.test("staff manual entry on an owner-collected lease is rejected; management entry still records", async () => {
      await flag(true);
      await ownerCollector();
      const count = async () => (await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM payments WHERE lease_id=$1`, [lease.id],
      )).rows[0].n;
      const beforePayments = await count();
      const beforeLedger = await ledgerCount();
      const input = {
        leaseId: lease.id, amountMajor: 10, paidOn: "2026-10-30",
        last5: lease.currency === "TWD" ? "12345" : "", reference: "",
        // MGT-226: what the form shows, the reports that the parts above left waiting.
        reportsShown: (await c.query<{ id: string }>(`SELECT id::text FROM payments WHERE lease_id=$1 AND source='tenant_portal' AND status='submitted'`, [lease.id])).rows.map(row => row.id),
        // MGT-226-AC10: this is another payment than the ones confirmed above.
        recordedShown: (await recordingQuestion(manager, { leaseId: lease.id, amountMajor: 10, paidOn: "2026-10-30" }, "zh-TW"))?.shown,
      };
      await assert.rejects(
        recordPayment(manager, { ...input, requestId: randomUUID() }),
        (error: unknown) => isFlowError(error) && (error as { key?: string }).key === "errors.proxyOwnerConfirmRequired",
      );
      assert.equal(await count(), beforePayments);
      assert.equal(await ledgerCount(), beforeLedger);
      await clearCollector();
      const recorded = await recordPayment(manager, { ...input, requestId: randomUUID() });
      assert.equal(recorded.status, "confirmed");
      assert.equal(await count(), beforePayments + 1);
    });
  } finally {
    await c.end();
  }
});
