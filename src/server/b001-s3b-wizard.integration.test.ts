import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { ORG_ID, renewalHarness, USERS } from "./b071-renewal-fixtures";
import { updateLease } from "./domain";
import { EsignRepo } from "./esign/repo";
import { leaseIdentityReady } from "./id-docs";
import { identityRequiredForSigning } from "./id-sign-gate";
import { createLeaseFromForm } from "./lease-form";
import { readMgt180Bills, readMgt180Lease } from "./mgt180-lease-page";
import { cancelLease } from "./mgt190";
import { paperContractAvailableFor, paperContractView3, recordPaperContract3, stagePaperFile3 } from "./paper-contract-v3";

test("MGT-158-AC5/10/11/28 wizard to paper without ID photos, move-in bill, MGT-188/190 locks and online void", async t => {
  const h = await renewalHarness();
  t.after(h.cleanup);
  process.env.PAPER_CONTRACT_V3_ENABLED = "true";
  process.env.ESIGN_ENABLED = "false";
  const { db } = h, admin = h.session(), manager = h.session("manager");
  await db.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))
    WHERE key='id_sign_gate_v2'`, [ORG_ID]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags ||
    '{"paper_contract_v3":true,"esign":false,"id_sign_gate_v2":true}'::jsonb,
    settings=coalesce(settings,'{}') || '{"collect_id":true,"require_id_before_sign":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  assert.ok(await paperContractAvailableFor(manager));
  const property = randomUUID();
  await db.query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone)
    VALUES($1,$2,'Paper fixture','TW','TWD','Asia/Taipei')`, [property, ORG_ID]);
  async function wizard(label: string) {
    const roomId = randomUUID(), tenantMode = randomUUID();
    await db.query("INSERT INTO units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,$4,'whole_unit')",
      [roomId, ORG_ID, property, label]);
    await db.query("INSERT INTO contacts(id,org_id,is_tenant,display_name) VALUES($1,$2,true,'Tenant fixture')", [tenantMode, ORG_ID]);
    const form = new FormData();
    for (const [key, value] of Object.entries({ roomId, tenantMode, idempotencyKey: randomUUID(),
      startDate: "2027-01-01", months: "12", rent: "10000", dueDay: "5", depositMonths: "2" })) form.set(key, value);
    return createLeaseFromForm(manager, form);
  }
  async function page(id: string) {
    const result = await readMgt180Lease(manager, id);
    assert.equal(result.state, "ready");
    return result.lease;
  }
  const bytes = Buffer.from("%PDF-1.4\nfixture\n%%EOF");
  const stage = (leaseId: string) => stagePaperFile3(manager, { leaseId, requestId: randomUUID(), fileName: "signed.pdf", bytes });
  const { leaseId } = await wizard("A");
  const before = await page(leaseId);
  assert.deepEqual([before.status, before.esign, before.editor?.open], ["pending_signature", "sent", false]);
  assert.equal((await paperContractView3(manager, leaseId))?.upload, "allowed");
  const edit = { leaseId, updatedAt: before.editor!.version, rentMajor: 12000, depositMonths: 2, depositReason: "" };
  await updateLease(manager, edit);
  const pending = await page(leaseId);
  assert.ok(pending.cancel && "version" in pending.cancel && !pending.cancel.open);
  const cancel = { leaseId, version: pending.cancel.version, reason: "Fixture", idempotencyKey: randomUUID() };
  const staged = await stage(leaseId);
  assert.ok(staged.ok);
  const record = () => recordPaperContract3(manager, { leaseId, requestId: randomUUID(), signedOn: "2026-01-01", stagedIds: [staged.stagedId] });
  assert.equal(await identityRequiredForSigning(db, ORG_ID), true);
  assert.equal(await leaseIdentityReady(db, leaseId), false);
  assert.equal((await page(leaseId)).status, "pending_signature");
  const saved = await record();
  assert.ok(saved.ok && saved.activated && saved.invoiceId, JSON.stringify(saved));
  const after = await page(leaseId);
  assert.deepEqual([after.status, after.esign, after.editor, after.cancel], ["active", "fully_signed", undefined, undefined]);
  await assert.rejects(updateLease(manager, { ...edit, updatedAt: pending.editor!.version }), { key: "errors.staleLease" });
  await assert.rejects(cancelLease(manager, cancel), { key: "errors.staleLease" });
  const view = await paperContractView3(admin, leaseId);
  assert.equal(view?.contract?.id, saved.contractId);
  assert.equal(view?.upload, "signed");
  assert.deepEqual(await stage(leaseId), { ok: false, reason: "signed" });
  assert.deepEqual(await record(), { ok: false, reason: "signed" });
  assert.deepEqual((await db.query("SELECT id,status FROM invoices WHERE org_id=$1 AND lease_id=$2 AND source='move_in'",
    [ORG_ID, leaseId])).rows, [{ id: saved.invoiceId, status: "open" }]);
  assert.deepEqual((await db.query("SELECT charge_type,amount_minor::text FROM invoice_lines WHERE org_id=$1 AND invoice_id=$2 ORDER BY line_no",
    [ORG_ID, saved.invoiceId])).rows, [{ charge_type: "rent", amount_minor: "1200000" }, { charge_type: "deposit", amount_minor: "2400000" }]);
  const bills = await readMgt180Bills(manager, leaseId);
  assert.equal(bills.state, "ready");
  assert.deepEqual(bills.months.map(row => row.totalMinor), ["3600000"]);

  const { leaseId: other, tenantUserId } = await wizard("B");
  process.env.ESIGN_ENABLED = "true";
  await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"esign":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  const repo = new EsignRepo({ check: async () => false });
  const caseId = randomUUID(), versionId = randomUUID();
  await repo.createCase(admin, { caseId, versionId, leaseId: other, body: "Fixture", pdfBytes: bytes, signers: [
    { id: USERS.owner, role: "owner", email: "owner@example.invalid" },
    { id: tenantUserId, role: "tenant", email: "tenant@example.invalid" }] });
  assert.equal((await paperContractView3(admin, other))?.upload, "open");
  await repo.apply(admin, caseId, { type: "send", versionId, at: new Date().toISOString(), termsVersion: "esign-explicit-v1",
    presumedConsentDeadline: new Date(Date.now() + 7 * 86400000).toISOString() });
  process.env.ESIGN_ENABLED = "false";
  assert.equal((await paperContractView3(manager, other))?.upload, "open");
  assert.deepEqual(await stage(other), { ok: false, reason: "open" });
  process.env.ESIGN_ENABLED = "true";
  await repo.voidUnsigned(admin, caseId, versionId, "Fixture", new Date().toISOString());
  assert.equal((await paperContractView3(manager, other))?.upload, "allowed");
  const offer = (await page(other)).cancel;
  assert.ok(offer && "version" in offer && !offer.open);
  await cancelLease(manager, { ...cancel, leaseId: other, idempotencyKey: randomUUID(), version: offer.version });
  assert.equal((await page(other)).status, "cancelled");
  assert.equal((await paperContractView3(manager, other))?.upload, "cancelled");
});
