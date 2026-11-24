// B001-S2 item 14 (B-001 triage row 14, CAP-M-01): in a formal org the server
// denies tenant-signature simulation and writes a durable audit row; in the
// sandbox the simulation is allowed and audited. The existing suite
// simulate-tenant-signature.integration.test.ts proves the denial, its audit
// count and the sandbox signature event. This suite adds the audit_log rows'
// content for both outcomes, which the existing suite does not assert.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { query } from "./db";
import { createProperty, simulateTenantSignature } from "./domain";
import { FlowError } from "./errors";
import { ORG_ID, USERS } from "./ids";
import { createLeaseFromForm } from "./lease-form";
import { taipeiToday } from "./money";
import { ensureSandbox } from "./sandbox";
import { disposableDbUrl } from "./test-disposable-db";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
test.before(async () => { clone = await cloneTestDatabase(); });
test.after(async () => { await clone?.cleanup(); });

type Audit = { org: string; actor: string; event: string; row: Record<string, unknown> };
async function audits(orgId: string, event: string): Promise<Audit[]> {
  return (await query<Audit>(
    `SELECT org_id::text AS org, actor_user_id::text AS actor, event_type AS event, new_row AS row
       FROM audit_log WHERE org_id=$1 AND event_type=$2 ORDER BY id`,
    [orgId, event],
  )).rows;
}

test("B001-S2 item 14: formal-org simulation denied and audited; sandbox allowed and audited", async () => {
  const sessionId = randomUUID();
  const token = randomUUID();
  const live: Session = { userId: USERS.admin, sessionId, email: "synthetic@example.invalid", name: "Synthetic staff", kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
  await query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`, [sessionId, USERS.admin, token]);
  const sandboxId = await ensureSandbox(live);
  const sandbox: Session = { ...live, orgId: sandboxId, environment: "sandbox" };
  async function makeLease(session: Session, tag: string) {
    const property = await createProperty(session, {
      name: `Item 14 ${tag} ${token}`, city: "台北市", district: "大安區", street: `測試路 ${token}`,
      currency: "TWD", ownerMode: "new", ownerName: "Synthetic owner", ownerPhone: "0912000888",
      ownerEmail: `${tag}.${token}@example.invalid`, canViewTenantPhone: false, unitLabel: "1", floor: "1",
      rentalMode: "by_room", rooms: [{ label: "A", roomType: "suite", baseRentMajor: 10000 }],
    });
    const form = new FormData();
    for (const [key, value] of Object.entries({ roomId: property.roomIds[0], tenantName: `Synthetic ${tag}`, tenantPhone: "0912345678", tenantEmail: `tenant.${tag}.${token}@example.invalid`, lineUserId: "", startDate: taipeiToday(), months: "12", rent: "10000", depositMonths: "2", depositReason: "", dueDay: "5", splitMethod: "even", billTotal: "", usage: "", rate: "", overrideReason: "" })) form.set(key, value);
    return createLeaseFromForm(session, form);
  }
  const signatures = async (leaseId: string) => (await query<{ status: string }>(
    `SELECT status::text FROM lease_signatures WHERE lease_id=$1 AND signer_role='tenant'`, [leaseId],
  )).rows.map((r) => r.status);

  // Formal org: denied, nothing signed, one denial audit row with the reason.
  const formal = await makeLease(live, "formal");
  const deniedBefore = await audits(ORG_ID, "tenant_signature_simulation_denied");
  const formalSignatures = await signatures(formal.leaseId);
  await assert.rejects(() => simulateTenantSignature(live, formal.leaseId), (error: unknown) => error instanceof FlowError);
  assert.deepEqual(await signatures(formal.leaseId), formalSignatures);
  const deniedAfter = await audits(ORG_ID, "tenant_signature_simulation_denied");
  assert.equal(deniedAfter.length, deniedBefore.length + 1);
  assert.deepEqual(deniedAfter.at(-1), { org: ORG_ID, actor: USERS.admin, event: "tenant_signature_simulation_denied", row: { event: "tenant_signature_simulation_denied", reason: "formal_organization" } });
  assert.equal((await audits(ORG_ID, "tenant_signature_simulated")).length, 0, "formal org must never record a simulated signature");

  // Sandbox: allowed once the tenant's ID is on file, and audited.
  const sandboxLease = await makeLease(sandbox, "sandbox");
  const party = (await query<{ id: string }>(`SELECT contact_id::text AS id FROM lease_parties WHERE lease_id=$1 AND role='primary'`, [sandboxLease.leaseId])).rows[0];
  const doc = (await query<{ id: string }>(`INSERT INTO identity_documents(org_id,contact_id,lease_id,doc_type,number_masked,storage_path,encryption_key_ref,review_status,created_by) VALUES($1,$2,$3,'passport','A**789',$4,'synthetic','pending_review',$5) RETURNING id::text`, [sandboxId, party.id, sandboxLease.leaseId, `item14/${token}/document`, USERS.admin])).rows[0];
  for (const slot of ["front", "selfie"]) await query(`INSERT INTO identity_document_photos(org_id,document_id,slot,storage_path,mime_type,size_bytes,sha256) VALUES($1,$2,$3,$4,'image/jpeg',4,'synthetic')`, [sandboxId, doc.id, slot, `item14/${token}/${slot}`]);
  const simulatedBefore = await audits(sandboxId, "tenant_signature_simulated");
  const sandboxDeniedBefore = await audits(sandboxId, "tenant_signature_simulation_denied");
  const result = await simulateTenantSignature(sandbox, sandboxLease.leaseId);
  assert.equal(result.esign, "partially_signed");
  assert.deepEqual(await signatures(sandboxLease.leaseId), ["signed"]);
  const simulatedAfter = await audits(sandboxId, "tenant_signature_simulated");
  assert.equal(simulatedAfter.length, simulatedBefore.length + 1);
  assert.deepEqual(simulatedAfter.at(-1), { org: sandboxId, actor: USERS.admin, event: "tenant_signature_simulated", row: { event: "tenant_signature_simulated", origin: "sandbox_simulation", leaseId: sandboxLease.leaseId } });
  assert.deepEqual(await audits(sandboxId, "tenant_signature_simulation_denied"), sandboxDeniedBefore);
});
