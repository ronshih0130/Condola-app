import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { confirmPayment } from "./domain";
import { FlowError } from "./errors";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { centerSessionItems, centerSessionOpen } from "./notification-center";
import { beginPaymentCenter, finalizePaymentCenter } from "./payment-center-events";
import { emitPaymentResult, emitQuietPaymentRejection, lockPaymentResultContext, ownerElevated } from "./payment-result-events";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { selectOwnerAccount, setOwnerPaymentFlags, syntheticOwner } from "./b062-owner-payments.test.fixture";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
test.before(async () => { clone = await cloneTestDatabase(); });
test.after(async () => { await clone?.cleanup(); });

test("B-010 CAP-M-35 / B-028: owner-direct confirmation composes with the payer-only center", async t => {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    const flag = async (key: string, enabled: boolean) => {
      await c.query(`UPDATE public.organizations SET feature_flags=feature_flags || jsonb_build_object($2::text,$3::boolean) WHERE id=ANY($1::uuid[])`, [[ORG_ID,ORG2_ID], key, enabled]);
      await c.query(`UPDATE public.platform_settings SET value=jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',to_jsonb($1::text[])) WHERE key=$3`, [[ORG_ID,ORG2_ID], enabled, key]);
    };
    await flag("payment_results_v2", true);
    await flag("notification_center_v2", true);
    // Exercise the existing outbound *queue* (no provider, worker, or external send).
    await flag("notification_events_v2", true);
    await flag("notification_delivery_v2", true);
    await c.query(`UPDATE public.organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true}'::jsonb WHERE id=$1`, [ORG_ID]);
    await flag("handoff_notifications_v3", true);

    const newSession = async (userId: string, kind: Session["kind"], role: Session["role"] = null, orgId = ORG_ID): Promise<Session> => {
      const sessionId = randomUUID();
      await c.query(`INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`, [sessionId,userId,randomUUID()]);
      return { userId, sessionId, kind, role, orgId, liveOrgId: orgId, environment: "live", locale: "en", calendar: "gregorian", leaseId: null, email: "synthetic@example.test", name: "Synthetic" };
    };
    const owner = await newSession(USERS.owner, "owner");
    const staff = await newSession(USERS.manager, "staff", "manager");
    const tenant = await newSession(USERS.tenant, "tenant");
    const coTenant = await newSession(USERS.tenant2, "tenant");
    const otherUser = randomUUID();
    await c.query(`INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')`, [otherUser,`center-${otherUser}@example.invalid`]);
    const otherOwner = await newSession(otherUser, "owner");
    const otherOrg = await newSession(otherUser, "owner", null, ORG2_ID);

    const activeContact = async (userId: string, persona: "owner" | "tenant") => {
      const row = (await c.query<{ id: string }>(`SELECT id::text FROM public.contacts WHERE org_id=$1 AND user_id=$2 AND archived_at IS NULL AND CASE WHEN $3='owner' THEN is_owner ELSE is_tenant END LIMIT 1`, [ORG_ID,userId,persona])).rows[0];
      assert.ok(row, `fixture needs an active ${persona} contact`);
      return row.id;
    };
    const ownerContact = await activeContact(owner.userId,"owner");
    const payer = await activeContact(tenant.userId,"tenant");
    const coPayer = await activeContact(coTenant.userId,"tenant");
    const otherContact = (await c.query<{ id: string }>(`INSERT INTO public.contacts(org_id,user_id,is_owner,display_name,locale) VALUES($1,$2,true,'Synthetic other owner','en') RETURNING id::text`,[ORG_ID,otherUser])).rows[0].id;
    const makeProperty = async (orgId = ORG_ID) => (await c.query<{ id: string }>(`INSERT INTO public.properties(org_id,name,country_code,currency,timezone) VALUES($1,'Center owner-direct synthetic','TW','TWD','Asia/Taipei') RETURNING id::text`, [orgId])).rows[0].id;
    const property = await makeProperty(), otherProperty = await makeProperty();
    const assignOwner = (propertyId: string, contactId: string, orgId = ORG_ID) => c.query(`INSERT INTO public.property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary) VALUES($1,$2,$3,5000,false)`, [orgId,propertyId,contactId]);
    await assignOwner(property, ownerContact);
    await assignOwner(otherProperty, otherContact);
    const crossContact = (await c.query<{ id: string }>(`INSERT INTO public.contacts(org_id,user_id,is_owner,display_name,locale) VALUES($1,$2,true,'Synthetic cross-org owner','en') RETURNING id::text`,[ORG2_ID,otherUser])).rows[0].id;
    await assignOwner(await makeProperty(ORG2_ID), crossContact, ORG2_ID);
    const unit = (await c.query<{ id: string }>(`INSERT INTO public.units(org_id,property_id,label) VALUES($1,$2,'Center owner-direct') RETURNING id::text`, [ORG_ID,property])).rows[0].id;
    const lease = (await c.query<{ id: string }>(`INSERT INTO public.leases(org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','2026-01-01','TWD',0) RETURNING id::text`, [ORG_ID,property,unit])).rows[0].id;
    await c.query(`INSERT INTO public.lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary'),($1,$2,$4,'co_tenant')`,[ORG_ID,lease,payer,coPayer]);
    await c.query(`INSERT INTO app.b010_lease_collectors(org_id,lease_id,collector,owner_contact_id) VALUES($1,$2,'owner',$3)`,[ORG_ID,lease,ownerContact]);
    const invoice = (await c.query<{ id: string }>(`INSERT INTO public.invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,status,total_minor) VALUES($1,$2,$3,$4,'TWD','2026-11-01','open',100000) RETURNING id::text`, [ORG_ID,property,lease,`CENTER-${randomUUID()}`])).rows[0].id;
    await c.query(`INSERT INTO public.invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic',1,100000,100000)`,[ORG_ID,invoice]);

    // MGT-226: two equal reports within a week are asked about, so each of these has its own date, nine days before the last.
    let reports = 0;
    const submitted = async () => (await c.query<{ id: string }>(`INSERT INTO public.payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by) VALUES($1,$2,$3,$4,'TWD',100,'2026-11-01'::date-$6::int,'bank_transfer','submitted','tenant_portal',$5) RETURNING id::text`,[ORG_ID,property,lease,payer,tenant.userId,9*reports++])).rows[0].id;
    const receipt = async (id: string) => (await c.query(`SELECT confirmed_via,actor_user_id::text,on_behalf_of_owner_contact_id::text,source,from_status,to_status FROM app.b010_payment_confirmations WHERE org_id=$1 AND payment_id=$2`,[ORG_ID,id])).rows;
    const center = async (id: string) => (await c.query(`SELECT n.kind,n.occurrence_key,n.actor_id::text,n.payer_contact_id::text,n.payer_principal_user_id::text,e.b010_event_id,e.occurred_at=n.occurred_at AND n.occurred_at=b.created_at AS same_time,r.id::text AS recipient_id,r.persona,r.contact_id::text,r.principal_user_id::text
      FROM app.b017_occurrences n JOIN app.b028_center_events e ON e.org_id=n.org_id AND e.neutral_source_id=n.id
      JOIN app.b010_source_events b ON b.org_id=n.org_id AND b.payment_id=n.payment_id AND b.kind=n.kind
      LEFT JOIN app.b028_center_recipients r ON r.org_id=e.org_id AND r.event_id=e.id
      WHERE n.org_id=$1 AND n.payment_id=$2`,[ORG_ID,id])).rows;
    const delivery = async (id: string) => (await c.query(`SELECT e.kind,r.persona,r.contact_id::text,r.principal_user_id::text,a.channel,a.status
      FROM app.b028_notification_events e LEFT JOIN app.b028_notification_event_recipients r ON r.org_id=e.org_id AND r.event_id=e.id
      LEFT JOIN app.b028_delivery_attempts a ON a.org_id=e.org_id AND a.source_id=e.id AND a.source_kind='b028_event' AND a.recipient_key=r.recipient_key
      WHERE e.org_id=$1 AND e.source_table='payments' AND e.source_id=$2`,[ORG_ID,id])).rows;
    const handoff = async (id: string) => (await c.query(`SELECT e.kind,r.persona,r.contact_id::text,r.principal_id::text,d.status,d.notification_id,d.email_attempt_id
      FROM app.b120_handoff_events e LEFT JOIN app.b120_handoff_recipients r ON r.org_id=e.org_id AND r.event_id=e.id
      LEFT JOIN app.b120_handoff_deliveries d ON d.org_id=r.org_id AND d.recipient_id=r.id
      WHERE e.org_id=$1 AND e.source_table='payments' AND e.source_id=$2`,[ORG_ID,id])).rows;
    // Spec-Change: PLT-55 / G4: this payer isn't connected to LINE and nobody gets an Email, so the message ends with the save.
    const expectedHandoff = [{ kind:"payment_confirmed", persona:"tenant", contact_id:payer, principal_id:tenant.userId, status:"suppressed", notification_id:null, email_attempt_id:null }];
    const expectedDelivery = [{ kind: "payment_confirmed", persona: "tenant", contact_id: payer, principal_user_id: tenant.userId, channel: "email", status: "queued" }];
    const checkConfirmed = async (id: string, actor: Session, via: string, onBehalf: string | null, source: string, centerOn = true) => {
      assert.deepEqual((await c.query(`SELECT status::text,confirmed_by::text FROM public.payments WHERE id=$1 AND org_id=$2`,[id,ORG_ID])).rows,[{ status:"confirmed", confirmed_by:actor.userId }]);
      assert.deepEqual(await receipt(id),[{ confirmed_via:via,actor_user_id:actor.userId,on_behalf_of_owner_contact_id:onBehalf,source,from_status:"submitted",to_status:"confirmed" }]);
      assert.equal((await c.query(`SELECT 1 FROM public.ledger_transactions WHERE org_id=$1 AND source_table='payments' AND source_id=$2 AND kind='payment'`,[ORG_ID,id])).rowCount,1);
      assert.equal((await c.query(`SELECT sum(amount_minor)::int AS n FROM public.payment_allocations WHERE org_id=$1 AND payment_id=$2`,[ORG_ID,id])).rows[0].n,100);
      assert.deepEqual((await c.query(`SELECT kind,actor_id::text,triggered_by_user_id::text FROM app.b010_source_events WHERE org_id=$1 AND payment_id=$2`,[ORG_ID,id])).rows,[{kind:"payment_confirmed",actor_id:actor.userId,triggered_by_user_id:actor.userId}]);
      assert.deepEqual(await delivery(id),expectedDelivery);
      assert.deepEqual(await handoff(id),expectedHandoff);
      const rows = await center(id);
      if (!centerOn) {
        assert.deepEqual(rows,[]);
        assert.equal((await c.query(`SELECT 1 FROM app.b017_occurrences WHERE org_id=$1 AND payment_id=$2`,[ORG_ID,id])).rowCount,0);
        return;
      }
      assert.equal(rows.length,1);
      const { recipient_id: recipientId, ...row } = rows[0];
      assert.ok(recipientId);
      assert.deepEqual(row,{kind:"payment_confirmed",occurrence_key:"payment_confirmed",actor_id:actor.userId,payer_contact_id:payer,payer_principal_user_id:tenant.userId,b010_event_id:null,same_time:true,persona:"tenant",contact_id:payer,principal_user_id:tenant.userId});
      assert.ok((await centerSessionItems(tenant)).items.some(item => item.recipient_id===recipientId && item.kind==="payment_confirmed"));
      const opened = await centerSessionOpen(tenant,recipientId);
      assert.equal(opened?.destination?.kind,"payment");
      assert.equal(opened?.destination?.ref,id);
      for (const viewer of [owner,otherOwner,staff,coTenant]) {
        assert.ok(!(await centerSessionItems(viewer)).items.some(item => item.recipient_id===recipientId));
      }
    };

    // All result/center/delivery counts and the actual payment, invoice and ledger state stay unchanged on denial.
    const snapshot = async (id: string) => (await c.query(`SELECT
      (SELECT to_jsonb(p) FROM public.payments p WHERE id=$1) AS payment,
      (SELECT to_jsonb(i) FROM public.invoices i WHERE id=$2) AS invoice,
      (SELECT count(*)::int FROM public.payment_allocations WHERE org_id=$3) AS allocations,
      (SELECT count(*)::int FROM public.ledger_transactions WHERE org_id=$3) AS ledger,
      (SELECT count(*)::int FROM public.audit_log WHERE org_id=$3) AS audit,
      (SELECT count(*)::int FROM app.b010_payment_contexts WHERE org_id=$3) AS contexts,
      (SELECT count(*)::int FROM app.b010_payment_requirements WHERE org_id=$3) AS requirements,
      (SELECT count(*)::int FROM app.b010_payment_confirmations WHERE org_id=$3) AS confirmations,
      (SELECT count(*)::int FROM app.b010_source_events WHERE org_id=$3) AS sources,
      (SELECT count(*)::int FROM app.b017_occurrences WHERE org_id=$3) AS occurrences,
      (SELECT count(*)::int FROM app.b017_center_resolutions WHERE org_id=$3) AS resolutions,
      (SELECT count(*)::int FROM app.b028_center_events WHERE org_id=$3) AS center_events,
      (SELECT count(*)::int FROM app.b028_center_recipients WHERE org_id=$3) AS center_recipients,
      (SELECT count(*)::int FROM app.b028_notification_events WHERE org_id=$3) AS notification_events,
      (SELECT count(*)::int FROM app.b028_notification_event_recipients WHERE org_id=$3) AS notification_recipients,
      (SELECT count(*)::int FROM app.b028_delivery_attempts WHERE org_id=$3) AS attempts,
      (SELECT count(*)::int FROM app.b028_delivery_attempt_events WHERE org_id=$3) AS attempt_events,
      (SELECT count(*)::int FROM public.notifications WHERE org_id=$3) AS legacy_notifications,
      (SELECT count(*)::int FROM app.usage_events WHERE org_id=$3) AS usage_events,
      (SELECT count(*)::int FROM app.b120_handoff_events WHERE org_id=$3) AS handoffs,
      (SELECT count(*)::int FROM app.b120_handoff_recipients WHERE org_id=$3) AS handoff_recipients,
      (SELECT count(*)::int FROM app.b120_handoff_deliveries WHERE org_id=$3) AS handoff_deliveries`,[id,invoice,ORG_ID])).rows[0];
    const deny = async (actor: Session, key = "errors.forbidden") => {
      const id = await submitted();
      const before = await snapshot(id);
      await assert.rejects(confirmPayment(actor,id),(error: unknown) => error instanceof FlowError && error.key===key);
      assert.deepEqual(await snapshot(id),before);
    };
    const currentRole = async (client: Client) => (await client.query<{ current_user: string }>("SELECT current_user")).rows[0].current_user;
    const withAuthenticatedCenterTransaction = async (actor: Session, fn: () => Promise<void>) => {
      await c.query("BEGIN");
      try {
        await c.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','authenticated',true),set_config('app.b120_env_v2',$2,true),set_config('app.active_org_id',$3,true),set_config('app.env',$4,true)`,[actor.userId,String(process.env.BRAND_V2 === "true"),actor.orgId,actor.environment]);
        await c.query("SET LOCAL ROLE authenticated");
        await fn();
      } finally {
        await c.query("ROLLBACK");
      }
    };
    // Exercise the real ownerElevated scope, bypassing only confirmPayment's
    // earlier B-010 admission checks so the center gate is tested independently.
    const withOwnerCenterTransaction = async (actor: Session, fn: (scoped: Client) => Promise<void>) => {
      await withAuthenticatedCenterTransaction(actor,async () => {
        assert.equal(await currentRole(c),"authenticated");
        await ownerElevated(c,actor,fn);
        assert.equal(await currentRole(c),"authenticated");
      });
    };
    const unavailable = { message: "Payment notification unavailable" };
    const assertGateDenied = async (client: Client, expectedRole: "authenticated" | "service_role", gate: () => Promise<unknown>) => {
      await client.query("SAVEPOINT center_gate_denial");
      try {
        const beforeRole = await currentRole(client);
        assert.equal(beforeRole,expectedRole);
        await assert.rejects(gate,unavailable);
        // Observe the gate's restoration, not the savepoint's rollback.
        assert.equal(await currentRole(client),beforeRole);
      } catch (error) {
        await client.query("ROLLBACK TO SAVEPOINT center_gate_denial");
        throw error;
      } finally {
        await client.query("RELEASE SAVEPOINT center_gate_denial");
      }
    };
    const assertPrivateReadDenied = async () => {
      await c.query("SAVEPOINT center_private_read");
      try {
        // A zero-row permission probe (no private data read), while still
        // in the restored transaction and before any role reset or rollback.
        await assert.rejects(c.query("SELECT 1 FROM app.b017_occurrences WHERE false"),{code:"42501"});
      } finally {
        await c.query("ROLLBACK TO SAVEPOINT center_private_read");
        await c.query("RELEASE SAVEPOINT center_private_read");
      }
      assert.equal(await currentRole(c),"authenticated");
    };
    const denyCenter = async (actor: Session, leaseId = lease) => {
      const id = await submitted();
      const before = await snapshot(id);
      await withOwnerCenterTransaction(actor,async scoped => {
        await assertGateDenied(scoped,"service_role",() => beginPaymentCenter(scoped,actor,{leaseId,paymentId:id,action:"confirm"}));
        await c.query("RESET ROLE");
        const after = await snapshot(id);
        // B-010 may provision a transaction-local context before finding a
        // lease mismatch. In that case only that scratch context may differ;
        // the full snapshot must still be unchanged after rollback.
        assert.deepEqual(leaseId === lease ? after : {...after,contexts:before.contexts},before);
      });
      assert.deepEqual(await snapshot(id),before);
    };

    await t.test("collecting owner confirms with both flags ON; payer alone sees result; replay adds nothing", async () => {
      const id = await submitted();
      assert.deepEqual(await confirmPayment(owner,id),{paymentId:id,status:"confirmed"});
      await checkConfirmed(id,owner,"owner_direct",null,"owner_portal");
      const before = await snapshot(id);
      await confirmPayment(owner,id);
      assert.deepEqual(await snapshot(id),before);
    });
    await t.test("direct center gate denies another owner in the same org before co-ownership", async () => {
      await denyCenter(otherOwner);
    });
    await t.test("same-org non-collector including co-owner is denied with no writes", async () => {
      await deny(otherOwner);
      await assignOwner(property,otherContact);
      await deny(otherOwner);
    });
    await t.test("direct center gate denies a non-collecting co-owner on the lease", async () => {
      assert.equal((await c.query(`SELECT 1 FROM public.property_owners po JOIN public.leases l ON l.org_id=po.org_id AND l.property_id=po.property_id JOIN app.b010_lease_collectors lc ON lc.org_id=l.org_id AND lc.lease_id=l.id WHERE l.id=$1 AND po.owner_contact_id=$2 AND lc.collector='owner' AND lc.owner_contact_id=$3`,[lease,otherContact,ownerContact])).rowCount,1);
      await denyCenter(otherOwner);
    });
    await t.test("direct center gate denies a collecting owner with a payment from a different lease", async () => {
      const secondUnit = (await c.query<{ id: string }>(`INSERT INTO public.units(org_id,property_id,label) VALUES($1,$2,'Center second unit') RETURNING id::text`,[ORG_ID,property])).rows[0].id;
      const secondLease = (await c.query<{ id: string }>(`INSERT INTO public.leases(org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','2026-01-01','TWD',0) RETURNING id::text`,[ORG_ID,property,secondUnit])).rows[0].id;
      await c.query(`INSERT INTO app.b010_lease_collectors(org_id,lease_id,collector,owner_contact_id) VALUES($1,$2,'owner',$3)`,[ORG_ID,secondLease,ownerContact]);
      await denyCenter(owner,secondLease);
    });
    await t.test("direct center gate denies an owner needing sandbox or carrying a staff role", async () => {
      await denyCenter({...owner,needsSandbox:true});
      await denyCenter({...owner,role:"manager"});
    });
    await t.test("direct center gate denies a revoked but unexpired collecting owner session", async () => {
      const revoked = await newSession(owner.userId,"owner");
      assert.equal((await c.query(`UPDATE public.auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1 AND expires_at>clock_timestamp()`,[revoked.sessionId])).rowCount,1);
      await denyCenter(revoked);
    });
    await t.test("direct center gate admits the collecting owner, then rolls back", async () => {
      const id = await submitted();
      const before = await snapshot(id);
      await withOwnerCenterTransaction(owner,async scoped => {
        const beforeRole = await currentRole(scoped);
        assert.equal(beforeRole,"service_role");
        const ticket = await beginPaymentCenter(scoped,owner,{leaseId:lease,paymentId:id,action:"confirm"});
        assert.equal(await currentRole(scoped),beforeRole);
        assert.deepEqual(ticket,{kind:"payment-center"});
        assert.equal((await scoped.query(`UPDATE public.payments SET status='confirmed',confirmed_by=$2,confirmed_at=now() WHERE id=$1`,[id,owner.userId])).rowCount,1);
        await scoped.query(`SELECT app.b010_record_confirmation($1,false,'owner_portal')`,[id]);
        const source = await emitPaymentResult(scoped,id,"payment_confirmed");
        const beforeFinalize = await currentRole(scoped);
        assert.equal(beforeFinalize,"service_role");
        await finalizePaymentCenter(scoped,ticket,source);
        assert.equal(await currentRole(scoped),beforeFinalize);
      });
      assert.deepEqual(await snapshot(id),before);
    });
    await t.test("direct center finalization rechecks a collecting owner's revocation after admission", async () => {
      const actor = await newSession(owner.userId,"owner");
      const id = await submitted();
      const before = await snapshot(id);
      await withOwnerCenterTransaction(actor,async scoped => {
        const beforeRole = await currentRole(scoped);
        assert.equal(beforeRole,"service_role");
        const ticket = await beginPaymentCenter(scoped,actor,{leaseId:lease,paymentId:id,action:"confirm"});
        assert.equal(await currentRole(scoped),beforeRole);
        assert.ok(ticket);
        // Supply the normal confirmed payment and its B-010 source before
        // revoking; a submitted payment alone would fail the later status check.
        assert.equal((await c.query(`UPDATE public.payments SET status='confirmed',confirmed_by=$2,confirmed_at=now() WHERE id=$1`,[id,actor.userId])).rowCount,1);
        await c.query(`SELECT app.b010_record_confirmation($1,false,'owner_portal')`,[id]);
        const source = await emitPaymentResult(c,id,"payment_confirmed");
        await c.query("RESET ROLE");
        assert.equal((await c.query(`UPDATE public.auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1 AND expires_at>clock_timestamp()`,[actor.sessionId])).rowCount,1);
        const beforeFinalize = await snapshot(id);
        await c.query("SET LOCAL ROLE service_role");
        await assertGateDenied(scoped,"service_role",() => finalizePaymentCenter(scoped,ticket,source));
        await c.query("RESET ROLE");
        assert.deepEqual(await snapshot(id),beforeFinalize);
      });
      assert.deepEqual(await snapshot(id),before);
    });
    await t.test("staff confirmation and center finalization restore authenticated with both flags ON", async () => {
      const id = await submitted();
      const before = await snapshot(id);
      await withAuthenticatedCenterTransaction(staff,async () => {
        assert.equal(await lockPaymentResultContext(c,staff,lease),true);
        const beforeRole = await currentRole(c);
        assert.equal(beforeRole,"authenticated");
        const ticket = await beginPaymentCenter(c,staff,{leaseId:lease,paymentId:id,action:"confirm"});
        assert.equal(await currentRole(c),beforeRole);
        assert.ok(ticket);
        assert.equal((await c.query(`UPDATE public.payments SET status='confirmed',confirmed_by=$2,confirmed_at=now() WHERE id=$1`,[id,staff.userId])).rowCount,1);
        await c.query(`SELECT app.b010_record_confirmation($1,true,'staff_ui')`,[id]);
        const source = await emitPaymentResult(c,id,"payment_confirmed");
        const beforeFinalize = await currentRole(c);
        assert.equal(beforeFinalize,"authenticated");
        await finalizePaymentCenter(c,ticket,source);
        assert.equal(await currentRole(c),beforeFinalize);
      });
      assert.deepEqual(await snapshot(id),before);
    });
    await t.test("staff denial at begin and finalize restores authenticated and retains private-table isolation", async () => {
      const id = await submitted();
      const before = await snapshot(id);
      await withAuthenticatedCenterTransaction(staff,async () => {
        await assertGateDenied(c,"authenticated",() => beginPaymentCenter(c,{...staff,role:null},{leaseId:lease,paymentId:id,action:"confirm"}));
        await assertPrivateReadDenied();
        const beforeRole = await currentRole(c);
        assert.equal(beforeRole,"authenticated");
        const ticket = await beginPaymentCenter(c,staff,{leaseId:lease,paymentId:id,action:"confirm"});
        assert.equal(await currentRole(c),beforeRole);
        assert.ok(ticket);
        // The payment is still submitted, not confirmed: finalize must deny.
        await assertGateDenied(c,"authenticated",() => finalizePaymentCenter(c,ticket,null));
        await assertPrivateReadDenied();
      });
      assert.deepEqual(await snapshot(id),before);
    });
    await t.test("tenant, wrong org, expired owner session and anonymous center context are denied", async () => {
      await deny(tenant);
      await deny(otherOrg,"errors.notFound");
      const expired = await newSession(owner.userId,"owner");
      await c.query(`UPDATE public.auth_sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`,[expired.sessionId]);
      await deny(expired);
      const grants = (await c.query(`SELECT has_function_privilege('anon','app.b028_center_context(uuid,uuid,text,uuid,text,text)','EXECUTE') AS anon,
        has_function_privilege('authenticated','app.b028_center_context(uuid,uuid,text,uuid,text,text)','EXECUTE') AS authenticated,
        has_function_privilege('service_role','app.b028_center_context(uuid,uuid,text,uuid,text,text)','EXECUTE') AS service_role`)).rows[0];
      assert.deepEqual(grants,{anon:false,authenticated:false,service_role:false});
    });
    await t.test("center OFF: original owner-direct result, no center; other owner still denied", async () => {
      await flag("notification_center_v2",false);
      const id = await submitted();
      await confirmPayment(owner,id);
      await checkConfirmed(id,owner,"owner_direct",null,"owner_portal",false);
      await deny(otherOwner);
    });
    await t.test("center ON: unchanged staff proxy and management confirmations; same outbound queue as owner", async () => {
      await flag("notification_center_v2",true);
      await deny(staff,"errors.proxyOwnerConfirmRequired");
      const proxy = await submitted();
      await confirmPayment(staff,proxy,{proxyOwnerConfirmed:true});
      await checkConfirmed(proxy,staff,"staff_proxy",ownerContact,"staff_ui");
      await c.query(`DELETE FROM app.b010_lease_collectors WHERE org_id=$1 AND lease_id=$2`,[ORG_ID,lease]);
      await deny(owner);
      const management = await submitted();
      await confirmPayment(staff,management);
      await checkConfirmed(management,staff,"management",null,"staff_ui");
    });
    await t.test("OWN-38-AC9: M176 collecting owner quiet reject restores role at both center gates; other owner, co-owner and tenant denied", async () => {
      await setOwnerPaymentFlags(c,true);
      const nonCollecting=await syntheticOwner(c);
      await assignOwner(property,nonCollecting.contact);
      await selectOwnerAccount(c,ORG_ID,property,lease,ownerContact);
      const id=await submitted();
      const before=await snapshot(id);
      // Authenticate for the center ticket and the Q508 emitter. Only the
      // submitted payment mutation runs in the existing elevated savepoint.
      await withAuthenticatedCenterTransaction(owner,async()=>{
        assert.equal(await currentRole(c),"authenticated");
        const ticket=await beginPaymentCenter(c,owner,{leaseId:lease,paymentId:id,action:"reject"});
        assert.ok(ticket);
        assert.equal(await currentRole(c),"authenticated");
        await ownerElevated(c,owner,async scoped=>{
          assert.equal(await currentRole(scoped),"service_role");
          assert.equal((await scoped.query("UPDATE public.payments SET status='rejected',rejected_reason='Synthetic' WHERE id=$1 AND org_id=$2 AND status='submitted'",[id,ORG_ID])).rowCount,1);
        });
        assert.equal(await currentRole(c),"authenticated");
        const source=await emitQuietPaymentRejection(c,ORG_ID,id);
        assert.equal(await currentRole(c),"authenticated");
        await finalizePaymentCenter(c,ticket,source);
        assert.equal(await currentRole(c),"authenticated");
        // Existing helper rolls back the test; observe the center result in
        // the same transaction before rollback, not merely its return value.
        await c.query("RESET ROLE");
        const rows=await center(id);
        assert.equal(rows.length,1);
        assert.equal(rows[0].kind,"payment_rejected");
        assert.equal(rows[0].actor_id,owner.userId);
        assert.equal(rows[0].principal_user_id,tenant.userId);
        assert.deepEqual(await delivery(id),[]);
        // Spec-Change: PLT-55 (CoS 12/23): the owner's own bell line about the report, without a message. Still nothing for the payer.
        assert.deepEqual(await handoff(id),[{kind:"owner_payment_reported",persona:"owner",contact_id:ownerContact,principal_id:owner.userId,status:null,notification_id:null,email_attempt_id:null}]);
      });
      assert.deepEqual(await snapshot(id),before);
      for (const actor of [otherOwner,nonCollecting.session,tenant]) {
        const rejected=await submitted(), prior=await snapshot(rejected);
        await withOwnerCenterTransaction(actor,async scoped=>{
          await assertGateDenied(scoped,"service_role",()=>beginPaymentCenter(scoped,actor,{leaseId:lease,paymentId:rejected,action:"reject"}));
          assert.equal(await currentRole(scoped),"service_role");
        });
        assert.deepEqual(await snapshot(rejected),prior);
      }
    });
  } finally {
    await c.end();
  }
});
