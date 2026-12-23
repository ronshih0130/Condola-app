import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { tx } from "./db";
import { buildStoredConsent } from "./consent";
import { tenantPaymentHistory } from "./tenant-payment-history";
import { tenantHomeRead } from "./b090-tenant-home-reader";
import { tenantPayRead } from "./b090-tenant-pay-reader";
import { tenantLeaseMoney } from "./queries";
import { tenantHomeHeadline } from "./b090-tenant-home-rules";
import { assertWithinUnreported } from "./b087-report-guard";
import type { Session } from "./types";
import { cloneTestDatabase } from "./test-database-clone";

const org = randomUUID(), foreignOrg = randomUUID();
const property = randomUUID(), unit = randomUUID(), lease = randomUUID();
const staff = randomUUID(), accountant = randomUUID(), foreignTenant = randomUUID();
const party = (role: "primary" | "co_tenant" | "occupant") => ({
  role, user: randomUUID(), contact: randomUUID(), payment: randomUUID(), signature: randomUUID(),
});
const primary = party("primary"), cotenant = party("co_tenant"), occupant = party("occupant");
const unrelated = { user: randomUUID(), contact: randomUUID() };
const parties = [primary, cotenant, occupant];
const invoice = randomUUID(), sharedInvoice = randomUUID(), caseId = randomUUID(), version = randomUUID(), ticket = randomUUID();
const ownNullPayer = randomUUID(), unidentifiedPayment = randomUUID(), managerSignature = randomUUID();
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
let db: Client;

const fixtureAddress = (id: string) => `${id}@f20.example.invalid`;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const scope = { orgId: org, environment: "live" as const };
const read = <T>(user: string, fn: (client: Client) => Promise<T>) =>
  tx(user, fn, scope, { isolation: "repeatable read", readOnly: true });

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  await db.query("BEGIN");
  try {
    for (const user of [...parties.map(p => p.user), unrelated.user, foreignTenant, staff, accountant]) {
      await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')",
        [user, fixtureAddress(user)]);
    }
    for (const id of [org, foreignOrg]) {
      await db.query(`INSERT INTO organizations(id,name,country_code,default_currency,environment,feature_flags)
        VALUES($1,'F20 fixture','TW','TWD','live','{}')`, [id]);
    }
    await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active'),($1,$3,'accountant','active')", [org, staff, accountant]);
    await db.query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone)
      VALUES($1,$2,'F20 property','TW','TWD','Asia/Taipei')`, [property, org]);
    await db.query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'F20 unit')", [unit, org, property]);
    await db.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
      VALUES($1,$2,$3,$4,$4,'active','imported',current_date+1,current_date+365,'TWD',100000)`, [lease, org, property, unit]);
    await db.query("UPDATE leases SET start_date=current_date-30 WHERE id=$1", [lease]);

    for (const p of [...parties, unrelated]) {
      await db.query("INSERT INTO contacts(id,org_id,user_id,display_name,is_tenant) VALUES($1,$2,$3,'F20 tenant',true)",
        [p.contact, org, p.user]);
    }
    const foreignContact = randomUUID();
    await db.query("INSERT INTO contacts(id,org_id,user_id,display_name,is_tenant) VALUES($1,$2,$3,'F20 foreign tenant',true)",
      [foreignContact, foreignOrg, foreignTenant]);
    const foreignProperty = randomUUID();
    await db.query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone)
      VALUES($1,$2,'F20 foreign property','TW','TWD','Asia/Taipei')`, [foreignProperty, foreignOrg]);
    for (const [otherOrg, otherProperty, contact] of [[org, property, unrelated.contact], [foreignOrg, foreignProperty, foreignContact]]) {
      const otherUnit = randomUUID(), otherLease = randomUUID();
      await db.query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'F20 separate unit')", [otherUnit, otherOrg, otherProperty]);
      await db.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
        VALUES($1,$2,$3,$4,$4,'active','imported',current_date-30,current_date+365,'TWD',100000)`,
        [otherLease, otherOrg, otherProperty, otherUnit]);
      await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [otherOrg, otherLease, contact]);
    }
    await db.query(`INSERT INTO maintenance_tickets(id,org_id,ticket_number,property_id,lease_id,title,status)
      VALUES($1,$2,1,$3,$4,'F20 shared lease repair','open')`, [ticket, org, property, lease]);

    for (const [i, p] of parties.entries()) {
      await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role,rent_share_bp) VALUES($1,$2,$3,$4,$5)",
        [org, lease, p.contact, p.role, i === 0 ? 6000 : i === 1 ? 4000 : 0]);
      await db.query(`INSERT INTO payments(id,org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,
        payer_account_last5,reference,status,source,submitted_by)
        VALUES($1,$2,$3,$4,$5,'TWD',1000,current_date,'bank_transfer',$6,$7,'submitted','tenant_portal',$8)`,
        [p.payment, org, property, lease, p.contact, String(10000 + i), `fixture-ref-${i}`, p.user]);
      await db.query(`INSERT INTO lease_signatures(id,org_id,lease_id,signer_role,contact_id,status,signed_name,
        document_sha256,signed_at,ip_address,user_agent)
        VALUES($1,$2,$3,'tenant',$4,'signed',$5,$6,now(),'192.0.2.1','fixture-agent')`,
        [p.signature, org, lease, p.contact, `fixture-signer-${i}`, digest(Buffer.from(p.role))]);
      await db.query("INSERT INTO lease_signature_events(org_id,signature_id,event,actor_user_id) VALUES($1,$2,'signed',$3)",
        [org, p.signature, p.user]);
    }
    await db.query(`INSERT INTO lease_signatures(id,org_id,lease_id,signer_role,member_id,status,signed_name,document_sha256,signed_at)
      SELECT $1,$2,$3,'manager',id,'signed','F20 manager',$4,now()
      FROM org_members WHERE org_id=$2 AND user_id=$5`, [managerSignature, org, lease, digest(Buffer.from("manager")), staff]);
    await db.query("INSERT INTO lease_signature_events(org_id,signature_id,event,actor_user_id) VALUES($1,$2,'signed',$3)",
      [org, managerSignature, staff]);
    await db.query(`INSERT INTO payments(id,org_id,property_id,lease_id,currency,amount_minor,paid_on,method,reference,status,source,submitted_by)
      VALUES($1,$3,$4,$5,'TWD',500,current_date,'bank_transfer','own-null-payer','submitted','tenant_portal',$6),
            ($2,$3,$4,$5,'TWD',500,current_date,'bank_transfer','unidentified','submitted','manager_entry',$7)`,
      [ownNullPayer, unidentifiedPayment, org, property, lease, primary.user, staff]);

    // The primary's contact-addressed bill plus an unaddressed lease bill.
    for (const [id, contact, amount] of [[invoice, primary.contact, 80000], [sharedInvoice, null, 20000]] as const) {
      await db.query(`INSERT INTO invoices(id,org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,status)
        VALUES($1,$2,$3,$4,$5,$6,'TWD',current_date+10,'open')`, [id, org, property, lease, contact, randomUUID()]);
      await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
        VALUES($1,$2,1,'rent','F20 bill',$3,$4)`, [org, id, amount, amount]);
    }
    for (const p of parties) {
      await db.query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,100)",
        [org, p.payment, sharedInvoice]);
    }

    const pdf = Buffer.from("F20 synthetic document"), image = Buffer.from("F20 synthetic evidence");
    const documentDigest = digest(pdf), at = new Date().toISOString();
    await db.query("INSERT INTO esign_cases(id,org_id,lease_id,created_by,retention_until) VALUES($1,$2,$3,$4,'infinity')",
      [caseId, org, lease, staff]);
    await db.query(`INSERT INTO esign_versions(id,case_id,body,pdf_bytes,content_digest,state,retention_until)
      VALUES($1,$2,'F20 fixture',$3,$4,$5::jsonb,'infinity')`,
      [version, caseId, pdf, documentDigest, JSON.stringify({ id: version, body: "F20 fixture", documentDigest, status: "draft" })]);
    for (const p of [primary, cotenant]) {
      await db.query(`INSERT INTO esign_signers(version_id,id,party_role,email,email_step_state,state)
        VALUES($1,$2,'tenant',$3,'completed',$4::jsonb)`, [version, p.user, fixtureAddress(p.user),
        JSON.stringify({ id: p.user, role: "tenant", status: "pending_signature", consent: { at }, reviewedAt: at })]);
      await db.query(`INSERT INTO esign_signature_images(version_id,signer_id,image_bytes,image_digest,document_digest,signed_at,
        ip_address,device_id,user_agent) VALUES($1,$2,$3,$4,$5,$6,'192.0.2.1','fixture-device','fixture-agent')`,
        [version, p.user, image, digest(image), documentDigest, at]);
      await db.query("UPDATE esign_signers SET signed_at=$3 WHERE version_id=$1 AND id=$2", [version, p.user, at]);
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
});

test.after(async () => {
  try { await db?.end(); } finally { await clone?.cleanup(); }
});

test("F20 co-tenant cannot read another party's payment refs, account digits or payer identification", async () => {
  await read(cotenant.user, async c => {
    // This assertion is red on the pre-F20 policy, before any new RPC is called.
    const foreign = await c.query(`SELECT reference,payer_account_last5,payer_contact_id
      FROM public.payments WHERE org_id=$1 AND lease_id=$2 AND id=$3`, [org, lease, primary.payment]);
    assert.equal(foreign.rowCount, 0, "F20_OTHER_PARTY_PAYMENT_VISIBLE");
    const own = await c.query(`SELECT 1 FROM public.payments WHERE org_id=$1 AND lease_id=$2
      AND id=$3 AND payer_contact_id=$4 AND reference='fixture-ref-1' AND payer_account_last5='10001'`,
      [org, lease, cotenant.payment, cotenant.contact]);
    assert.equal(own.rowCount, 1, "own report remains readable");
  });
});

test("F20 primary, co-tenant and occupant see only their own party, payment and legacy signature rows", async () => {
  for (const [i, p] of parties.entries()) {
    await read(p.user, async c => {
      const ownParty = await c.query("SELECT 1 FROM public.lease_parties WHERE lease_id=$1 AND contact_id=$2 AND rent_share_bp=$3",
        [lease, p.contact, i === 0 ? 6000 : i === 1 ? 4000 : 0]);
      assert.equal(ownParty.rowCount, 1);
      assert.equal((await c.query("SELECT contact_id,rent_share_bp FROM public.lease_parties WHERE lease_id=$1", [lease])).rowCount, 1);
      assert.equal((await c.query("SELECT 1 FROM public.payments WHERE lease_id=$1 AND payer_contact_id=$2", [lease, p.contact])).rowCount, 1);
      assert.equal((await c.query("SELECT 1 FROM public.payments WHERE lease_id=$1", [lease])).rowCount, i === 0 ? 2 : 1);
      assert.equal((await c.query("SELECT 1 FROM public.payments WHERE id=$1", [ownNullPayer])).rowCount, i === 0 ? 1 : 0);
      assert.equal((await c.query("SELECT 1 FROM public.payments WHERE id=$1", [unidentifiedPayment])).rowCount, 0);
      assert.equal((await c.query("SELECT payment_id FROM public.payment_allocations WHERE org_id=$1", [org])).rowCount, 1);
      const signature = await c.query(`SELECT 1 FROM public.lease_signatures
        WHERE lease_id=$1 AND id=$2 AND contact_id=$3 AND signed_name=$4 AND status='signed'`,
        [lease, p.signature, p.contact, `fixture-signer-${i}`]);
      assert.equal(signature.rowCount, 1);
      assert.equal((await c.query(`SELECT signed_name,signature_file_id,document_sha256,ip_address,user_agent
        FROM public.lease_signatures WHERE lease_id=$1`, [lease])).rowCount, 1);
      assert.equal((await c.query("SELECT 1 FROM public.lease_signature_events WHERE org_id=$1", [org])).rowCount, 0);
      // Spec-Change: MGT-204-AC9b. A repair that names no tenant is the main tenant's on a lease with more people.
      assert.equal((await c.query("SELECT 1 FROM public.maintenance_tickets WHERE id=$1", [ticket])).rowCount, i === 0 ? 1 : 0);
      assert.equal((await c.query("SELECT 1 FROM public.contacts WHERE id=$1", [p.contact])).rowCount, 1);
      assert.equal((await c.query("SELECT 1 FROM public.contacts WHERE id=$1", [parties[(i+1)%parties.length].contact])).rowCount, 0);
    });
  }
});

test("F20 invoice party references stay private while every lease party receives the same total due", async () => {
  for (const p of parties) {
    await read(p.user, async c => {
      assert.equal((await c.query("SELECT bill_to_contact_id FROM public.invoices WHERE id=$1", [invoice])).rowCount,
        p === primary ? 1 : 0);
      assert.equal((await c.query("SELECT 1 FROM public.invoice_lines WHERE invoice_id=$1", [invoice])).rowCount,
        p === primary ? 1 : 0);
      assert.equal((await c.query("SELECT 1 FROM public.invoices WHERE id=$1", [sharedInvoice])).rowCount, 1);
      const total = await c.query("SELECT balance_minor::text, pending_minor::text FROM app.f20_lease_due($1,$2)", [org, lease]);
      assert.deepEqual(total.rows, [{ balance_minor: "100000", pending_minor: "3500" }]);
    });
  }
});

test("F20 tenant billing readers retain the total and report limit without the other party's bill or payment details", async () => {
  const consent = buildStoredConsent("signup");
  const sessionId = randomUUID();
  await db.query(`INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source)
    VALUES($1,$2,$3,$4,$5)`,
    [cotenant.user, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  await db.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at)
    VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`, [sessionId, cotenant.user, randomUUID()]);
  await db.query(`INSERT INTO platform_settings(key,value)
    VALUES('tenant_payment_history',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`, [org]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"tenant_payment_history":true}'::jsonb
    WHERE id=$1`, [org]);
  const session: Session = {
    userId: cotenant.user, sessionId, name: "F20 tenant", email: "", kind: "tenant", role: null,
    orgId: org, liveOrgId: org, environment: "live", locale: "en", calendar: "gregorian", leaseId: lease, consent,
  };
  const history = await tenantPaymentHistory(session, lease, { view: "current", turn: true });
  assert.equal(history.state, "ready");
  if (history.state !== "ready") throw new Error("Missing own history");
  assert.equal(history.bill.balanceMinor, 100000);
  assert.equal(history.lease.canReport, true);
  assert.equal(history.reports.length, 1);
  assert.ok(history.reports.every(r => r.id === cotenant.payment), "history is self-only");
  assert.equal(history.bill.lines.reduce((sum, line) => sum + line.amountMinor, 0), 20000);
  const legacy = await tenantLeaseMoney(session, lease);
  assert.equal(legacy?.dueMinor, 100000);
  assert.equal(legacy?.rentLines.reduce((sum, line) => sum + Number(line.amount), 0), 20000);
  const home = await tenantHomeRead(session, lease);
  assert.equal(home.state, "ready");
  if (home.state !== "ready") throw new Error("Missing home facts");
  // Spec-Change: MGT-204-AC7, a co-tenant reads the bill's month and state too, like the main tenant.
  assert.deepEqual(tenantHomeHeadline(home.bill, home.facts), { kind: "partial", month: home.facts.nextDue?.month, restMinor: 96500 });
  const pay = await tenantPayRead(session, lease);
  assert.equal(pay.state, "ready");
  if (pay.state !== "ready") throw new Error("Missing pay facts");
  assert.equal(pay.bill.balanceMinor, 100000);
  assert.equal(pay.facts.pendingMinor, 3500);
  assert.equal(pay.pay.lastLast5, "10001");
  assert.equal(pay.pay.ownPending.length, 1);
  assert.ok(pay.pay.ownPending.every(r => r.id === cotenant.payment), "pending rows are self-only");

  // The maximum includes pending reports by all payers, even though their
  // individual rows are invisible. The existing advisory lock is retained.
  await tx(cotenant.user, c => assertWithinUnreported(c, org, lease, 96500), scope);
  await assert.rejects(tx(cotenant.user, c => assertWithinUnreported(c, org, lease, 96501), scope),
    /errors.amountOverUnreported/);
});

test("F20 e-sign status stays self-only and staff retain signature evidence", async () => {
  for (const p of parties) {
    await read(p.user, async c => {
      const signers = await c.query("SELECT id,party_role,signed_at FROM public.esign_signers WHERE version_id=$1", [version]);
      assert.equal(signers.rowCount, p === occupant ? 0 : 1);
      assert.ok(signers.rows.every(s => s.id === p.user), "only the caller's signer is visible");
      const summary = await c.query("SELECT signer_id FROM app.esign_audit_summary($1)", [caseId]);
      assert.equal(summary.rowCount, p === occupant ? 0 : 1);
      assert.ok(summary.rows.every(s => s.signer_id === p.user), "only the caller's audit summary is visible");
      assert.equal((await c.query("SELECT signer_id,image_bytes FROM public.esign_signature_images WHERE version_id=$1", [version])).rowCount, 0);
    });
  }
  await read(staff, async c => {
    assert.equal((await c.query("SELECT contact_id,rent_share_bp FROM public.lease_parties WHERE lease_id=$1", [lease])).rowCount, 3);
    assert.equal((await c.query("SELECT payer_contact_id,reference,payer_account_last5 FROM public.payments WHERE lease_id=$1", [lease])).rowCount, 5);
    assert.equal((await c.query("SELECT payment_id FROM public.payment_allocations WHERE org_id=$1", [org])).rowCount, 3);
    assert.equal((await c.query("SELECT bill_to_contact_id FROM public.invoices WHERE lease_id=$1", [lease])).rowCount, 2);
    assert.equal((await c.query("SELECT signed_name,document_sha256,ip_address FROM public.lease_signatures WHERE lease_id=$1", [lease])).rowCount, 4);
    assert.equal((await c.query("SELECT id,signed_at FROM public.esign_signers WHERE version_id=$1", [version])).rowCount, 2);
    assert.equal((await c.query("SELECT signer_id,image_bytes FROM public.esign_signature_images WHERE version_id=$1", [version])).rowCount, 2);
    assert.equal((await c.query("SELECT 1 FROM public.lease_signature_events WHERE org_id=$1", [org])).rowCount, 4);
  });
  // Accounting keeps the existing member read policy, but gains no e-sign
  // management authority.
  await read(accountant, async c => {
    assert.equal((await c.query("SELECT 1 FROM public.payments WHERE lease_id=$1", [lease])).rowCount, 5);
    assert.equal((await c.query("SELECT 1 FROM public.lease_signatures WHERE lease_id=$1", [lease])).rowCount, 4);
    assert.equal((await c.query("SELECT id FROM public.esign_signers WHERE version_id=$1", [version])).rowCount, 0);
  });
});

test("F20 unrelated, cross-organization and anonymous callers have no party data or aggregate access", async () => {
  for (const user of [unrelated.user, foreignTenant, ""]) {
    await read(user, async c => {
      for (const table of ["lease_parties", "payments", "lease_signatures", "invoices"] as const) {
        assert.equal((await c.query(`SELECT 1 FROM public.${table} WHERE lease_id=$1`, [lease])).rowCount, 0, table);
      }
      assert.equal((await c.query("SELECT 1 FROM public.payment_allocations WHERE org_id=$1", [org])).rowCount, 0);
      assert.equal((await c.query("SELECT id FROM public.esign_signers WHERE version_id=$1", [version])).rowCount, 0);
      assert.equal((await c.query("SELECT * FROM app.f20_lease_due($1,$2)", [org, lease])).rowCount, 0);
      assert.equal((await c.query("SELECT 1 FROM public.maintenance_tickets WHERE id=$1", [ticket])).rowCount, 0);
    });
  }
  await read(cotenant.user, async c => {
    assert.equal((await c.query("SELECT * FROM app.f20_lease_due($1,$2)", [foreignOrg, lease])).rowCount, 0);
  });
  await tx(cotenant.user, async c => {
    assert.equal((await c.query("SELECT 1 FROM public.payments WHERE lease_id=$1", [lease])).rowCount, 0);
    assert.equal((await c.query("SELECT * FROM app.f20_lease_due($1,$2)", [org, lease])).rowCount, 0);
  }, { orgId: foreignOrg, environment: "live" }, { readOnly: true });
  const acl = await db.query(`SELECT has_function_privilege('anon','app.f20_lease_due(uuid,uuid)','EXECUTE') AS aggregate_exec,
    has_function_privilege('anon','app.f20_owns_lease_party(uuid,uuid,uuid)','EXECUTE') AS party,
    has_table_privilege('anon','public.payments','SELECT') AS payments`);
  assert.deepEqual(acl.rows, [{ aggregate_exec: false, party: false, payments: false }]);
});

test("F20 a reported payment's explicit payer takes precedence over the submitting user", async () => {
  const attributed = randomUUID();
  await db.query(`INSERT INTO payments(id,org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,
    payer_account_last5,reference,status,source,submitted_by)
    VALUES($1,$2,$3,$4,$5,'TWD',500,current_date,'bank_transfer','10000','fixture-attributed','submitted','tenant_portal',$6)`,
    [attributed, org, property, lease, primary.contact, cotenant.user]);
  await read(cotenant.user, async c => {
    assert.equal((await c.query("SELECT reference,payer_account_last5,payer_contact_id FROM payments WHERE id=$1", [attributed])).rowCount, 0);
  });
  await read(primary.user, async c => {
    assert.equal((await c.query("SELECT 1 FROM payments WHERE id=$1", [attributed])).rowCount, 1);
  });
});
