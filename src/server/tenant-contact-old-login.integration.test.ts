// MGT-177-AC9. Uses only code that existed before the correction, so it can show the fault on the older version.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { password, setup, staff } from "./b005-s2b-test-fixture";
import { resetPassword } from "./auth";
import { buildStoredConsent } from "./consent";
import { query } from "./db";
import { createLease } from "./domain";
import { ORG_ID } from "./ids";
import { directoryContactEditView, editDirectoryContact } from "./tenant-directory-edit";
import { cloneTestDatabase } from "./test-database-clone";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, cleanup: Awaited<ReturnType<typeof setup>>;
test.before(async () => {
  clone = await cloneTestDatabase();
  cleanup = await setup();
  staff.consent = buildStoredConsent("reconsent");
  await query("UPDATE platform_settings SET value=$1 WHERE key='tenant_directory_edit'", [{ enabled: true, allowed_org_ids: [ORG_ID] }]);
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"tenant_directory_edit":true}'::jsonb WHERE id=$1`, [ORG_ID]);
});
test.after(async () => {
  try { await cleanup?.(); } finally { await clone?.cleanup(); }
});

test("MGT-177-AC9 after a corrected Email, the wrong mailbox can't use the tenant's unused sign-in", async () => {
  const property = randomUUID(), unit = randomUUID(), roomId = randomUUID();
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'P','TW','TWD','Asia/Taipei')", [property, ORG_ID]);
  await query("INSERT INTO units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'U','by_room')", [unit, ORG_ID, property]);
  await query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,'R','suite')", [roomId, ORG_ID, unit]);
  const wrong = `${randomUUID()}@example.com`, right = `${randomUUID()}@example.com`;
  const { tenantUserId } = await createLease(staff, { roomId, tenantName: "Fixture", tenantPhone: "+12025550101", tenantEmail: wrong,
    lineUserId: "", startDate: "2027-03-01", endDate: "2028-02-29", rentMajor: 9000, depositMonths: 2, depositReason: "", dueDay: 5,
    splitMethod: "even", periodStart: "2027-03-01", periodEnd: "2027-03-31", billTotalMajor: null, usageKwh: null, rateMajor: null,
    rateSource: "fixed_rate", overrideReason: "", subUsages: [], idempotencyKey: randomUUID() }, undefined, true);
  const contactId = (await query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2", [ORG_ID, tenantUserId])).rows[0].id;
  const token = randomUUID();
  await query("INSERT INTO auth_password_resets(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
    [tenantUserId, createHash("sha256").update(token).digest("hex")]);

  const view = await directoryContactEditView(staff, contactId);
  assert.ok(view.state === "enabled");
  const saved = await editDirectoryContact(staff, { contactId, requestId: randomUUID(), expected: view.expected,
    name: view.name, email: right, phone: view.phone ?? "" });
  assert.ok(saved.status === "recorded" && saved.outcome === "changed");

  assert.equal((await query("SELECT email FROM auth.users WHERE id=$1", [tenantUserId])).rows[0].email === right, true,
    "the sign-in still has the wrong Email");
  assert.deepEqual(await resetPassword(token, password, password), { ok: false, error: "expired" });
});
