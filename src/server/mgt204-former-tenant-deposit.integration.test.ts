import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { HeldLeases } from "../components/v3/m/money/held-leases";
import { receiptAction } from "./b011-receipts";
import { buildStoredConsent } from "./consent";
import { addCoTenant } from "./cotenants";
import { createLease, createProperty } from "./domain";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { readFullBillPreview } from "./j32-full-bill-preview";
import { recordPaperContract3, stagePaperFile3 } from "./paper-contract-v3";
import { ORG_ID, USERS, scheduleHarness } from "./r34-handover-schedule-fixtures";
import type { Session } from "./types";

// MGT-204 with the deposit rule of MGT-185a on (full_bill_v1 and billing_previews): the added person rented the same room until the day
// before. The deposit is then left for staff to confirm, 帳單預覽 says so by name, and once it is recorded nothing is billed twice.
let h: Awaited<ReturnType<typeof scheduleHarness>>;
let admin: Session;
const paper = process.env.PAPER_CONTRACT_V3_ENABLED;
const phone = () => "09" + Math.floor(1e7 + Math.random() * 8e7);
const said = "押金尚未確認，未列入。收到押金後，請到租約的「押金」記錄。";

test.before(async () => {
  h = await scheduleHarness();
  process.env.PAPER_CONTRACT_V3_ENABLED = "true";
  admin = { userId: USERS.admin, sessionId: h.sessions.admin, email: "staff@example.com", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID,
    environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("signup") };
  for (const key of ["billing_previews", "monthly_rent_posting"])
    await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)) WHERE key=$1", [key, ORG_ID]);
  await h.db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"paper_contract_v3":true,"cotenant_portal_invite":true,"billing_previews":true,"monthly_rent_posting":true}'::jsonb,
    settings=coalesce(settings,'{}')||'{"collect_id":false,"require_id_before_sign":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  await enableFullBillForTest(h.db, ORG_ID);
});
test.after(async () => {
  if (paper === undefined) delete process.env.PAPER_CONTRACT_V3_ENABLED; else process.env.PAPER_CONTRACT_V3_ENABLED = paper;
  await h?.cleanup();
});

const stamp = async (id: string) => (await h.db.query("SELECT deposit_hold FROM leases WHERE id=$1", [id])).rows[0].deposit_hold;
const deposits = async (id: string) => (await h.db.query(`SELECT il.amount_minor::text AS amount FROM invoice_lines il JOIN invoices i ON i.id=il.invoice_id
  WHERE i.lease_id=$1 AND i.status<>'void' AND il.charge_type='deposit'`, [id])).rows.map(x => x.amount);
/** Two leases of one room, one after the other, with different tenants. The earlier one was imported. */
async function pair() {
  const property = await createProperty(admin, { name: "Test " + randomUUID(), city: "台北市", district: "大安區", street: "測試路3號", currency: "TWD", ownerMode: "new", ownerName: "合成屋主",
    ownerPhone: phone(), ownerEmail: randomUUID() + "@example.com", canViewTenantPhone: false, unitLabel: "3F", floor: "3", rentalMode: "by_room",
    rooms: [{ label: "A", roomType: "suite", baseRentMajor: 10000 }] } as never);
  const make = async (tenantName: string, startDate: string, endDate: string) => (await createLease(admin, { roomId: property.roomIds[0], tenantName, tenantPhone: phone(), tenantEmail: randomUUID() + "@example.com",
    lineUserId: "", startDate, endDate, rentMajor: 10000, depositMonths: 2, depositReason: "", dueDay: 5, splitMethod: "even", periodStart: startDate, periodEnd: endDate, billTotalMajor: null,
    usageKwh: null, rateMajor: null, rateSource: "bill_average", overrideReason: "", subUsages: [] })).leaseId;
  const earlier = await make("合成前租客", "2031-01-01", "2031-12-31");
  await h.db.query("UPDATE leases SET esign_status='imported' WHERE id=$1", [earlier]);
  const lease = await make("合成新租客", "2032-01-01", "2032-12-31");
  assert.equal(await stamp(lease), null);
  const former = (await h.db.query("SELECT contact_id::text AS id FROM lease_parties WHERE lease_id=$1 AND role='primary'", [earlier])).rows[0].id as string;
  return { lease, former };
}
/** Signed on paper, which starts the lease. */
async function start(leaseId: string) {
  const stage = await stagePaperFile3(admin, { leaseId, requestId: randomUUID(), fileName: "contract.pdf", bytes: Buffer.from("%PDF-1.4\nfixture\n%%EOF\n") });
  assert.ok(stage.ok);
  const signedOn = (await h.db.query("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date::text AS day")).rows[0].day;
  assert.ok((await recordPaperContract3(admin, { leaseId, requestId: randomUUID(), signedOn, stagedIds: [stage.stagedId] })).ok);
  await enableFullBillForTest(h.db, ORG_ID); // The property now has a started lease, so it needs somebody who keeps the deposits.
}
async function preview(leaseId: string, month: string) {
  const p = await readFullBillPreview(admin, month);
  assert.ok(p.state === "ready");
  const row = p.rows.find(x => x.leaseId === leaseId), held = p.held?.filter(x => x.leaseId === leaseId) ?? [];
  assert.ok(row);
  return { row, held, page: held.length ? renderToStaticMarkup(createElement(HeldLeases, { held, count: held.length, locale: "zh-TW" })) : "" };
}
async function issue(leaseId: string, month: string, digest: string | null) {
  const c = await h.begin();
  try { const out = await h.call(c, "j32_full_bill_issue", [randomUUID(), leaseId, month + "-01", digest]); await c.query("COMMIT"); return out.status; } finally { await h.close(c); }
}

test("MGT-204/MGT-185a: a former tenant of the room is added: 帳單預覽 names the lease, no bill has the deposit, and once it is recorded nothing is billed twice", async () => {
  const { lease, former } = await pair();
  assert.deepEqual(await addCoTenant(admin, { leaseId: lease, contactId: former, confirmedJoined: true, idempotencyKey: randomUUID() }), { state: "saved", contactId: former });
  assert.equal(await stamp(lease), "pending");
  await start(lease);
  assert.deepEqual(await deposits(lease), []);

  const first = await preview(lease, "2032-01");
  assert.ok(first.page.includes(said), first.page);
  assert.ok(first.page.includes("合成新租客"), "the lease by its main tenant");
  assert.ok(first.page.includes(`href="/m/leases/${lease}?tab=deposit"`));
  assert.deepEqual([first.row.state, first.row.totalMinor], ["ready", "1000000"], "the rent alone");
  assert.equal(await issue(lease, "2032-01", first.row.digest), "created");
  assert.deepEqual(await deposits(lease), []);
  assert.ok((await preview(lease, "2032-02")).page.includes(said), "still named until somebody answers");

  const saved = await receiptAction(admin, async () => ({ action: "record", form: { requestId: randomUUID(), leaseId: lease, receivedOn: "2032-01-05", amountMinor: "2000000", expectedSourceRevision: "0" } }));
  assert.equal(saved.status, "saved");
  const again = await preview(lease, "2032-01"), next = await preview(lease, "2032-02");
  assert.deepEqual([again.held, next.held], [[], []], "off the list");
  assert.equal(again.row.state, "generated");
  assert.deepEqual([next.row.state, next.row.totalMinor], ["ready", "1000000"], "the rent alone");
  assert.equal(await issue(lease, "2032-02", next.row.digest), "created");
  assert.deepEqual(await deposits(lease), []);
  assert.deepEqual((await h.db.query("SELECT period_start::text AS month, count(*)::int AS n FROM invoices WHERE lease_id=$1 AND status<>'void' GROUP BY 1 ORDER BY 1", [lease])).rows,
    [{ month: "2032-01-01", n: 1 }, { month: "2032-02-01", n: 1 }]);
});

test("MGT-204: somebody who never rented the room is added: the deposit is billed once, as before", async () => {
  const { lease } = await pair();
  assert.equal((await addCoTenant(admin, { leaseId: lease, name: "合成同住人", phone: phone(), email: "", idempotencyKey: randomUUID() })).state, "saved");
  assert.equal(await stamp(lease), null);
  await start(lease);
  const p = await preview(lease, "2032-01");
  assert.deepEqual(p.held, []);
  if (p.row.state === "ready") assert.equal(await issue(lease, "2032-01", p.row.digest), "created");
  assert.deepEqual(await deposits(lease), ["2000000"]);
});
