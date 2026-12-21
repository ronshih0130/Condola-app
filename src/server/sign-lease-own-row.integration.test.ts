import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { many, one, svc } from "./db";
import { createLease, createProperty, signLease } from "./domain";
import { FlowError } from "./errors";
import { ORG_ID, USERS } from "./ids";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
test.before(async () => { clone = await cloneTestDatabase(); });
test.after(async () => { await clone?.cleanup(); });

// F20 review: a legacy tenant click-to-sign may only complete that caller's
// own pending signature, regardless of the other signers' signing order.
async function fixture(secondSignature = true) {
  const tag = randomUUID();
  const staff: Session = {
    userId: USERS.admin, sessionId: await svc(USERS.admin, c => insertTestAuthSession(c, USERS.admin)),
    kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live",
    locale: "en", calendar: "gregorian", leaseId: null, email: "staff@example.test", name: "Staff",
  };
  await svc(staff.userId, c => c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"brand_v3":false,"id_sign_gate_v2":false}'::jsonb WHERE id=$1`, [ORG_ID]));
  const property = await createProperty(staff, {
    name: `SIGN-OWN ${tag}`, city: "Sunnyvale", district: "", street: "Fixture 1", currency: "USD",
    ownerMode: "new", ownerName: "Fixture owner", ownerPhone: "0912000111", ownerEmail: `owner.${tag}@example.test`,
    canViewTenantPhone: false, unitLabel: "A", floor: "1", rentalMode: "by_room",
    rooms: [{ label: "A", roomType: "suite", baseRentMajor: 300 }],
  });
  const { leaseId, tenantUserId } = await createLease(staff, {
    roomId: property.roomIds[0], tenantName: "Tenant A", tenantPhone: "0912000222", tenantEmail: `a.${tag}@example.test`, lineUserId: "",
    startDate: "2026-12-16", endDate: "2027-11-30", rentMajor: 300, depositMonths: 2, depositReason: "", dueDay: 5,
    splitMethod: "even", periodStart: "2026-12-01", periodEnd: "2026-12-31", billTotalMajor: null, usageKwh: null,
    rateMajor: null, rateSource: "bill_average", overrideReason: "", subUsages: [],
  });
  const { a, b, unrelated } = await svc(staff.userId, async c => {
    async function tenantSession(userId: string, name: string): Promise<Session> {
      return { ...staff, userId, sessionId: await insertTestAuthSession(c, userId), kind: "tenant", role: null, name };
    }
    async function newTenant(name: string) {
      const email = `${randomUUID()}@example.test`;
      const user = await one<{ id: string }>(c, `SELECT app.provision_portal_user($1,$2,NULL) AS id`, [email, name]);
      const contact = await one<{ id: string }>(c, `INSERT INTO contacts(org_id,user_id,is_tenant,display_name,email)
        VALUES ($1,$2,true,$3,$4) RETURNING id`, [ORG_ID, user.id, name, email]);
      return { session: await tenantSession(user.id, name), contactId: contact.id };
    }
    const primary = await one<{ id: string }>(c, `SELECT contact_id AS id FROM lease_parties WHERE lease_id=$1 AND role='primary'`, [leaseId]);
    const doc = await one<{ id: string }>(c, `INSERT INTO identity_documents(org_id,contact_id,lease_id,doc_type,number_masked,storage_path,encryption_key_ref,review_status,created_by)
      VALUES ($1,$2,$3,'passport','A**789',$4,'fixture-key-ref','pending_review',$5) RETURNING id`, [ORG_ID, primary.id, leaseId, `${ORG_ID}/${leaseId}/fixture-doc`, staff.userId]);
    for (const slot of ["front", "selfie"]) {
      await c.query(`INSERT INTO identity_document_photos(org_id,document_id,slot,storage_path,mime_type,size_bytes,sha256)
        VALUES ($1,$2,$3,$4,'image/jpeg',4,'abc')`, [ORG_ID, doc.id, slot, `${ORG_ID}/${leaseId}/${slot}`]);
    }
    const b = await newTenant("Tenant B");
    await c.query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES ($1,$2,$3,'co_tenant')`, [ORG_ID, leaseId, b.contactId]);
    if (secondSignature) {
      // createLease inserted A with signing_order=1. B must sort after A on base.
      await c.query(`INSERT INTO lease_signatures(org_id,lease_id,signer_role,contact_id,status,signing_order,consent_text_key)
        VALUES ($1,$2,'tenant',$3,'pending',3,'lease.consent')`, [ORG_ID, leaseId, b.contactId]);
    }
    return { a: await tenantSession(tenantUserId, "Tenant A"), b: b.session, unrelated: (await newTenant("Unrelated tenant")).session };
  });
  const sign = (session: Session) => signLease(session, { leaseId, signedName: session.name, consent: true });
  assert.equal((await sign(staff)).esign, "partially_signed");
  return { leaseId, a, b, unrelated, sign };
}

async function tenantRows(leaseId: string) {
  return svc(USERS.admin, c => many<{ userId: string; status: string; signedName: string | null }>(c,
    `SELECT c.user_id AS "userId", s.status::text, s.signed_name AS "signedName"
       FROM lease_signatures s JOIN contacts c ON c.org_id=s.org_id AND c.id=s.contact_id
      WHERE s.lease_id=$1 AND s.signer_role='tenant' ORDER BY s.signing_order`, [leaseId]));
}

async function snapshot(leaseId: string) {
  return svc(USERS.admin, c => one(c, `SELECT
    (SELECT to_jsonb(l) FROM leases l WHERE l.id=$1) AS lease,
    (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM lease_signatures s WHERE s.lease_id=$1) AS signatures,
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM lease_signature_events e JOIN lease_signatures s ON s.id=e.signature_id WHERE s.lease_id=$1) AS events,
    (SELECT count(*) FROM invoices WHERE lease_id=$1) AS invoices,
    (SELECT count(*) FROM message_threads WHERE lease_id=$1) AS threads,
    (SELECT count(*) FROM notifications WHERE lease_id=$1) AS notifications,
    (SELECT count(*) FROM audit_log WHERE org_id=$2) AS audits`, [leaseId, ORG_ID]));
}

test("SIGN-OWN co-tenant B signing marks only B's row, then A signs their own row", async () => {
  const { leaseId, a, b, sign } = await fixture();
  const pendingA = { userId: a.userId, status: "pending", signedName: null };
  const pendingB = { userId: b.userId, status: "pending", signedName: null };
  const signedA = { userId: a.userId, status: "signed", signedName: a.name };
  const signedB = { userId: b.userId, status: "signed", signedName: b.name };
  assert.deepEqual(await tenantRows(leaseId), [pendingA, pendingB]);
  assert.equal((await sign(b)).esign, "partially_signed");
  assert.deepEqual(await tenantRows(leaseId), [pendingA, signedB]);

  const beforeRetry = await snapshot(leaseId);
  await assert.rejects(() => sign(b), (error: unknown) => error instanceof FlowError && error.key === "errors.alreadySigned");
  assert.deepEqual(await snapshot(leaseId), beforeRetry);

  assert.equal((await sign(a)).esign, "fully_signed");
  assert.deepEqual(await tenantRows(leaseId), [signedA, signedB]);
  const events = await svc(USERS.admin, c => many(c, `SELECT ct.user_id AS "userId", e.actor_user_id AS "actorUserId", e.event
      FROM lease_signature_events e JOIN lease_signatures s ON s.id=e.signature_id
      JOIN contacts ct ON ct.id=s.contact_id AND ct.org_id=s.org_id
      WHERE s.lease_id=$1 AND s.signer_role='tenant' AND e.event IN ('viewed_document','consented','signed')
      ORDER BY s.signing_order,e.id`, [leaseId]));
  assert.deepEqual(events, [a, b].flatMap(tenant => ["viewed_document", "consented", "signed"]
    .map(event => ({ userId: tenant.userId, actorUserId: tenant.userId, event }))));
});

test("SIGN-OWN unrelated tenant and co-tenant without a signature row are refused without writes", async () => {
  const { leaseId, b, unrelated, sign } = await fixture(false);
  const before = await snapshot(leaseId);
  await assert.rejects(() => sign(unrelated), (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden");
  assert.deepEqual(await snapshot(leaseId), before);
  await assert.rejects(() => sign(b), (error: unknown) => error instanceof FlowError && error.key === "errors.alreadySigned");
  assert.deepEqual(await snapshot(leaseId), before);
});
