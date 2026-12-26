// The first bill of a lease and the entry of a confirmed payment carry the day it is where the company is. The database's own date (UTC) is
// another one around midnight: in Taiwan it is still yesterday until 08:00, on the west coast it is already tomorrow from 16:00.
// A cloned disposable database, the real writers and readers, synthetic data only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { tenantHomeView } from "./b090-tenant-home";
import { tenantPayView } from "./b090-tenant-pay";
import { buildStoredConsent } from "./consent";
import { confirmPayment, createLease, createProperty } from "./domain";
import { EsignRepo } from "./esign/repo";
import { joinSigners } from "./esign/signing-party-fixture";
import { readMoneyPage } from "./money-page";
import { recordPaperContract3, stagePaperFile3 } from "./paper-contract-v3";
import { ORG_ID, USERS, scheduleHarness } from "./r34-handover-schedule-fixtures";
import { inRequest } from "./test-request-cache";
import type { Session } from "./types";

let h: Awaited<ReturnType<typeof scheduleHarness>>;
let admin: Session;
const pdf = { bytes: Buffer.from("%PDF-1.4\nfixture\n%%EOF\n"), fileName: "signed.pdf" };
const q = async <T extends object = { id: string }>(sql: string, values: unknown[] = []) => (await h.db.query(sql, values)).rows as T[];
const flags = (values: Record<string, boolean>) => q("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, values]);
const phone = () => "09" + Math.floor(1e7 + Math.random() * 8e7);

test.before(async () => {
  h = await scheduleHarness();
  admin = { userId: USERS.admin, sessionId: h.sessions.admin, email: "staff@example.invalid", name: "Synthetic", kind: "staff", role: "admin",
    orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("signup") };
  for (const key of ["id_sign_gate_v2", "tenant_payment_history"]) await q(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [key, ORG_ID]);
  await flags({ id_sign_gate_v2: true, tenant_payment_history: true, esign: true, paper_contract_v3: true });
  // The clock of new connections: now() in a statement of the app is test_clock.now(), the real one while no moment is set.
  await q("CREATE SCHEMA test_clock");
  await q("CREATE TABLE test_clock.at AS SELECT NULL::timestamptz AS at");
  await q("CREATE FUNCTION test_clock.now() RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS 'SELECT coalesce((SELECT at FROM test_clock.at), pg_catalog.now())'");
  await q("GRANT USAGE ON SCHEMA test_clock TO PUBLIC"); await q("GRANT EXECUTE ON FUNCTION test_clock.now() TO PUBLIC");
  const { name, path } = (await q<{ name: string; path: string }>("SELECT current_database() AS name, current_setting('search_path') AS path"))[0];
  await q(`ALTER ROLE CURRENT_USER IN DATABASE "${name}" SET search_path = test_clock, pg_catalog, ${path}`);
});
test.after(async () => { await h?.cleanup(); });

/** A new lease from the real form. The home is where the company is, unless `home` says another zone. */
async function newLease(zone: string, startDate: string, home = zone) {
  await q("UPDATE organizations SET timezone=$2 WHERE id=$1", [ORG_ID, zone]);
  const property = await createProperty(admin, { name: "Test " + randomUUID(), city: "台北市", district: "大安區", street: "測試路3號", currency: "TWD", ownerMode: "new",
    ownerName: "合成屋主", ownerPhone: phone(), ownerEmail: randomUUID() + "@example.invalid", canViewTenantPhone: false, unitLabel: "3F", floor: "3", rentalMode: "by_room",
    rooms: [{ label: "A", roomType: "suite", baseRentMajor: 10000 }] } as never);
  await q("UPDATE properties p SET timezone=$2 FROM units u JOIN rooms r ON r.unit_id=u.id WHERE r.id=$1 AND p.id=u.property_id", [property.roomIds[0], home]);
  const { leaseId } = await createLease(admin, { roomId: property.roomIds[0], tenantName: "林", tenantPhone: phone(), tenantEmail: randomUUID() + "@example.invalid", lineUserId: "",
    startDate, endDate: "2032-12-31", rentMajor: 10000, depositMonths: 2, depositReason: "", dueDay: 5, splitMethod: "even", periodStart: startDate,
    periodEnd: "2032-12-31", billTotalMajor: null, usageKwh: null, rateMajor: null, rateSource: "bill_average", overrideReason: "", subUsages: [] });
  return leaseId;
}
/** The two ways a new lease comes into force. Each prepares everything and answers with the last step, which makes the bill. */
const ways = {
  "signed on paper": async (leaseId: string) => {
    await flags({ brand_v3: true });
    const stage = await stagePaperFile3(admin, { requestId: randomUUID(), leaseId, ...pdf });
    assert.ok(stage.ok);
    return async () => {
      const saved = await recordPaperContract3(admin, { requestId: randomUUID(), leaseId, signedOn: "2026-12-06", stagedIds: [stage.stagedId] });
      assert.ok(saved.ok && saved.activated);
    };
  },
  "signed online": async (leaseId: string) => {
    await flags({ brand_v3: false });
    const repo = new EsignRepo({ check: async () => true }, undefined, () => true);
    const staff = { ...admin, kind: "staff" as const }, caseId = randomUUID(), versionId = randomUUID();
    await joinSigners(h.db, leaseId, { owner: [USERS.owner], tenant: [USERS.tenant] });
    const state = await repo.createCase(staff, { leaseId, caseId, versionId, body: "Synthetic contract", pdfBytes: pdf.bytes,
      signers: [{ id: USERS.owner, role: "owner", email: "owner@example.invalid" }, { id: USERS.tenant, role: "tenant", email: "tenant@example.invalid" }] });
    const at = new Date().toISOString(), expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    await repo.apply(staff, caseId, { type: "send", versionId, at, presumedConsentDeadline: expiresAt, termsVersion: "fixture" });
    const step = async (kind: "owner" | "tenant") => {
      const signerId = USERS[kind], actor = { ...admin, userId: signerId, sessionId: h.sessions[kind], kind, role: null };
      await repo.apply(actor, caseId, { type: "consent", versionId, signerId, kind: "explicit", at });
      await repo.apply(actor, caseId, { type: "issue_identity", versionId, signerId, method: "email", expiresAt, attemptCap: 3, at });
      await repo.recordEmailStep(actor, caseId, { versionId, signerId, response: "fixture", at });
      await repo.apply(actor, caseId, { type: "review", versionId, signerId, scrolledToEnd: true, at });
      return () => repo.recordSignature(actor, caseId, { versionId, signerId, at, documentDigest: state.versions[0].documentDigest,
        strokes: [[{ x: 0, y: 0 }, { x: 8, y: 12 }, { x: 20, y: 4 }]], imageBytes: Buffer.from("fixture-image"), ip: "127.0.0.1", device: "fixture", userAgent: "fixture",
        finalPdfBytes: kind === "tenant" ? Buffer.from("%PDF-1.4 signed") : undefined });
    };
    await (await step("owner"))();
    const last = await step("tenant");
    return async () => { assert.equal((await last()).versions[0].status, "completed"); };
  },
};
/** The person the bill is for, with an account of their own. */
async function tenantOf(leaseId: string): Promise<Session> {
  const userId = randomUUID(), sessionId = randomUUID(), consent = buildStoredConsent("signup");
  await q("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [userId, randomUUID() + "@example.invalid"]);
  await q("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,'2099-01-01')", [sessionId, userId, randomUUID()]);
  await q("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)",
    [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  await q("UPDATE contacts c SET user_id=$2 FROM lease_parties p WHERE p.lease_id=$1 AND p.role='primary' AND p.contact_id=c.id", [leaseId, userId]);
  return { ...admin, userId, sessionId, kind: "tenant", role: null, consent };
}
/** The tenant reports the whole bill, and staff confirm it. */
async function pay(leaseId: string) {
  const { id } = (await q(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,payer_account_last5,submitted_by)
    SELECT l.org_id,l.property_id,l.id,lp.contact_id,l.currency,i.balance_minor,'2026-12-07','bank_transfer','submitted','tenant_portal','12345',$2
    FROM leases l JOIN lease_parties lp ON lp.lease_id=l.id AND lp.role='primary' JOIN invoices i ON i.lease_id=l.id AND i.status='open' WHERE l.id=$1 RETURNING id::text`, [leaseId, USERS.tenant]))[0];
  await confirmPayment(admin, id, { source: "staff_ui" });
}
/** Every date the two writers saved, and `today`: the day the save was made, by the real clock, where the company is. */
async function saved(leaseId: string) {
  const bills = await q<{ issued: string; due: string; ledger: string; today: string }>(`SELECT i.issue_date::text AS issued, i.due_date::text AS due, t.effective_date::text AS ledger,
      (i.created_at AT TIME ZONE o.timezone)::date::text AS today
    FROM invoices i JOIN organizations o ON o.id=i.org_id LEFT JOIN ledger_transactions t ON t.source_table='invoices' AND t.source_id=i.id WHERE i.lease_id=$1`, [leaseId]);
  const payments = await q<{ ledger: string; today: string }>(`SELECT t.effective_date::text AS ledger, (t.created_at AT TIME ZONE o.timezone)::date::text AS today
    FROM payments p JOIN organizations o ON o.id=p.org_id JOIN ledger_transactions t ON t.source_table='payments' AND t.source_id=p.id WHERE p.lease_id=$1`, [leaseId]);
  assert.deepEqual([bills.length, payments.length], [1, 1], "one bill and one payment, each with one entry");
  return { bill: bills[0], payment: payments[0] };
}
const weekAfter = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10);

// The two zones are 25 hours apart, so they are never on the same date, and the database's own date is wrong for at least one of them at any hour.
for (const [way, prepare] of Object.entries(ways)) test(`${way}, by the real clock: a company far east and one far west each have their own day`, async () => {
  for (const zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
    const lease = await newLease(zone, "2032-01-01");
    await (await prepare(lease))();
    await pay(lease);
    const { bill, payment } = await saved(lease);
    assert.deepEqual({ issued: bill.issued, due: bill.due, ledger: bill.ledger, payment: payment.ledger },
      { issued: bill.today, due: weekAfter(bill.today), ledger: bill.today, payment: payment.today }, zone);
  }
});

const TAIWAN = { name: "Taiwan", zone: "Asia/Taipei", utc: "+08:00" }, COAST = { name: "west coast", zone: "America/Los_Angeles", utc: "-08:00" };
const CASES = [
  // The first of a year, the last of a month and an ordinary day.
  ...[TAIWAN, COAST].flatMap(company => ["2032-01-01", "2032-01-31", "2032-02-17"].map(day => ({ ...company, day, home: company.zone }))),
  // The home is in the other zone: the company's day counts, not the home's.
  { ...TAIWAN, name: "Taiwan with a home on the west coast", day: "2032-02-17", home: COAST.zone },
  { ...COAST, name: "west coast with a home in Taiwan", day: "2032-02-17", home: TAIWAN.zone },
];
for (const { name, zone, utc, day, home } of CASES) for (const [way, prepare] of Object.entries(ways))
  test(`${name}, ${day}, ${way}: issued that day, due a week later, booked that day, at 00:00, 07:59, 08:00 and 23:59`, async t => {
    const got: Record<string, unknown> = {}, wanted: Record<string, unknown> = {};
    for (const time of ["00:00", "07:59", "08:00", "23:59"]) {
      const at = `${day}T${time}:00${utc}`, start = new Intl.DateTimeFormat("en-CA", { timeZone: home }).format(new Date(at));
      const lease = await newLease(zone, start, home), sign = await prepare(lease), tenant = await tenantOf(lease);
      await q("UPDATE test_clock.at SET at=$1", [at]);
      t.mock.timers.enable({ apis: ["Date"], now: new Date(at) });
      try {
        await sign();
        await flags({ brand_v3: true });
        const pages = [];
        for (const view of [await tenantHomeView(tenant, lease), await tenantPayView(tenant, lease)]) {
          assert.ok(view.state === "ready" && view.detail, "the tenant reads the bill");
          pages.push(view.detail.dueOn);
        }
        const money = await inRequest(() => readMoneyPage(admin, { month: start.slice(0, 7), bill: lease }));
        assert.ok(money.bills.state === "ready", "staff read 收款");
        pages.push(money.bills.rows.find(row => row.leaseId === lease)?.dueDate);
        await pay(lease);
        const { bill, payment } = await saved(lease);
        got[time] = { issued: bill.issued, due: bill.due, ledger: bill.ledger, pages, payment: payment.ledger };
        wanted[time] = { issued: day, due: weekAfter(day), ledger: day, pages: Array(3).fill(weekAfter(day)), payment: day };
      } finally {
        t.mock.timers.reset();
        await q("UPDATE test_clock.at SET at=NULL");
      }
    }
    assert.deepEqual(got, wanted);
  });
