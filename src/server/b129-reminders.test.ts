// PLT-57-AC1/AC3. Synthetic inputs and captures only; never opens a DB or provider.
import assert from "node:assert/strict";
import test from "node:test";
import { deliverReminders, planLeaseReminders, planOverdueReminders, planV3TenantLeaseReminders, planV3TenantRentReminders,
  reminderBrands, type LeaseReminderInput, type OverdueReminderInput, type V3ReminderRecipient } from "./reminders";
import { brandV3ReadForOrg } from "./brand-v3";
import type { MailMessage } from "./mail";

const common = { orgId: "org-1", environment: "live", orgName: "安居物業", contactEmail: "firm@example.test",
  contactPhone: "02-1234-5678", settings: {}, propertyName: "信義路", address: "台北市信義路", unitLabel: "2樓",
  roomLabel: null, tenants: [{ contactId: "tenant-1", name: "小陳", email: "tenant@example.test" }],
  staff: [{ name: "小林", email: "staff@example.test", prefs: {} }], origin: "https://app.example.test" };
const lease: LeaseReminderInput & { brandV3: boolean } = { ...common, brandV3: true, leaseId: "lease-1", status: "active",
  renewalStatus: "none", startDate: "2026-01-01", endDate: "2026-12-31", rentMinor: 1800000, ownerName: "陳先生" };
const bill: OverdueReminderInput & { brandV3: boolean } = { ...common, brandV3: true, invoiceId: "invoice-1",
  dueDate: "2026-12-05", periodStart: "2026-12-01", balanceMinor: 1800000, leaseStatus: "active" };

test("PLT-57-AC3 effective-v3 cron staff plans use the approved copy", () => {
  assert.equal(planLeaseReminders(lease, "2026-12-01")[0].messages[0].subject,
    "租多啦｜信義路 2樓 的租約將於 2026年12月31日 到期");
  assert.equal(planOverdueReminders(bill, "2026-12-06")[0].messages[0].subject,
    "租多啦｜信義路 2樓 12 月租金尚無繳款紀錄");
});

test("PLT-57-AC3 v2 planner output stays identical, including recipients, links, reply-to and claim keys", () => {
  const legacyLease: LeaseReminderInput = { ...lease };
  const legacyBill: OverdueReminderInput = { ...bill };
  delete legacyLease.brandV3;
  delete legacyBill.brandV3;
  for (const today of ["2026-11-01", "2026-12-01", "2026-12-24"])
    assert.deepEqual(planLeaseReminders({ ...lease, brandV3: false }, today), planLeaseReminders(legacyLease, today));
  for (const today of ["2026-12-02", "2026-12-06", "2026-12-12"])
    assert.deepEqual(planOverdueReminders({ ...bill, brandV3: false }, today), planOverdueReminders(legacyBill, today));
});

test("PLT-57-AC1 the existing effective predicate covers env OR org v2, AND strict org v3", async () => {
  for (const env of [undefined, "false", "true"]) for (const v2 of [undefined, false, true, "true"])
    for (const v3 of [undefined, false, true, "true"]) {
      const lookup = async () => ({ v2, v3 });
      assert.equal(await brandV3ReadForOrg("org-1", { BRAND_V2: env }, lookup),
        (env === "true" || v2 === true) && v3 === true);
    }
  const reads: string[] = [];
  assert.deepEqual([...await reminderBrands(["a", "b", "a"], async id => { reads.push(id); return id === "a"; })],
    [["a", true], ["b", false]]);
  assert.deepEqual(reads, ["a", "b"]);
  await assert.rejects(reminderBrands(["a"], async () => { throw new Error("unavailable"); }), /unavailable/);
  await assert.rejects(brandV3ReadForOrg("a", {}, async () => { throw new Error("unavailable"); }), /unavailable/);
});

const dateAfter = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
const recipients: V3ReminderRecipient[] = [{ contactId: "tenant-1", name: "小陳", email: "tenant@example.test", actionRequired: true, lineLinked: false }];

test("PLT-57-AC3 exact approved schedule; v2 has no new rent-due intent", () => {
  for (let day = -65; day <= 10; day++) {
    const today = dateAfter(lease.endDate!, day);
    assert.equal(planLeaseReminders(lease, today).length, [-60, -30, -7].includes(day) ? 1 : 0, `staff lease ${day}`);
    assert.equal(planV3TenantLeaseReminders(lease, today, recipients).length, day === -30 ? 1 : 0, `tenant lease ${day}`);
  }
  for (let day = -10; day <= 10; day++) {
    const today = dateAfter(bill.dueDate, day);
    assert.equal(planOverdueReminders(bill, today).length, [1, 7].includes(day) ? 1 : 0, `staff rent ${day}`);
    assert.equal(planV3TenantRentReminders(bill, today, recipients).length, [-3, 1].includes(day) ? 1 : 0, `tenant rent ${day}`);
    assert.deepEqual(planV3TenantRentReminders({ ...bill, brandV3: false }, today, recipients), []);
  }
  assert.deepEqual(planOverdueReminders({ ...bill, brandV3: false }, "2026-12-02"), []);
});

test("PLT-57-AC3 own staff switches and both company/tenant switches are honoured", () => {
  const staff = [{ ...common.staff[0], prefs: { lease_expiry: false, rent_overdue: "false" } }];
  assert.deepEqual(planLeaseReminders({ ...lease, staff }, "2026-12-01"), []);
  assert.deepEqual(planOverdueReminders({ ...bill, staff }, "2026-12-06"), []);
  for (const actionRequired of [false, null]) {
    const disabled = [{ ...recipients[0], actionRequired }];
    assert.deepEqual(planV3TenantLeaseReminders(lease, "2026-12-01", disabled), []);
    for (const today of ["2026-12-02", "2026-12-06"]) assert.deepEqual(planV3TenantRentReminders(bill, today, disabled), []);
  }
  for (const off of [false, "false"]) {
    assert.deepEqual(planV3TenantLeaseReminders({ ...lease, settings: { email_tenant_lease_expiry: off } }, "2026-12-01", recipients), []);
    for (const today of ["2026-12-02", "2026-12-06"])
      assert.deepEqual(planV3TenantRentReminders({ ...bill, settings: { email_tenant_rent_overdue: off } }, today, recipients), []);
  }
});

test("PLT-57-AC3 planning picks LINE exclusively, including a linked tenant without email", () => {
  for (const email of [null, "tenant@example.test"]) {
    const linked = [{ ...recipients[0], email, lineLinked: true }];
    const plans = [...planV3TenantLeaseReminders(lease, "2026-12-01", linked),
      ...planV3TenantRentReminders(bill, "2026-12-02", linked), ...planV3TenantRentReminders(bill, "2026-12-06", linked)];
    assert.equal(plans.length, 3);
    assert.ok(plans.every(plan => plan.channel === "line" && plan.email === null));
  }
  assert.deepEqual(planV3TenantRentReminders(bill, "2026-12-02", [{ ...recipients[0], lineLinked: null }]), []);
  assert.deepEqual(planV3TenantRentReminders(bill, "2026-12-02", [{ ...recipients[0], email: null }]), []);
});

test("PLT-57-AC3 staged bill intents have only two stable keys across replay, due-date edits and channel changes", () => {
  // An in-memory capture proves the key contract only, NOT production max-two or DB concurrency.
  const captured = new Map<string, string>();
  for (const dueDate of ["2026-12-05", "2026-12-10"]) for (const lineLinked of [true, false])
    for (let day = -10; day <= 10; day++) {
      const plans = planV3TenantRentReminders({ ...bill, dueDate }, dateAfter(dueDate, day),
        [{ ...recipients[0], lineLinked }, { ...recipients[0], lineLinked }]);
      for (const plan of plans) if (!captured.has(plan.occurrenceKey)) captured.set(plan.occurrenceKey, plan.kind);
    }
  assert.equal(captured.size, 2);
  assert.deepEqual([...captured.values()], ["rent_due_tenant", "rent_overdue_tenant"]);
});

test("PLT-57-AC1 planned links are absolute and point to the corresponding page", () => {
  const plans = [...planV3TenantLeaseReminders(lease, "2026-12-01", recipients),
    ...planV3TenantRentReminders(bill, "2026-12-02", recipients), ...planV3TenantRentReminders(bill, "2026-12-06", recipients)];
  assert.deepEqual(plans.map(plan => [...plan.mail.html.matchAll(/href="([^"]+)"/g)].map(m => new URL(m[1]).pathname)),
    [["/t/lease"], ["/t/pay"], ["/t/pay"]]);
  assert.ok(plans.every(plan => plan.replyTo === "firm@example.test"));
});

test("PLT-57-AC3 / MGT-157-AC6 planning stops at termination, payment, sandbox and after move-out; uses org date", () => {
  for (const over of [{ environment: "sandbox" }, { leaseStatus: "terminated" }, { leaseTerminatedOn: "2026-12-01" },
    { balanceMinor: 0 }, { leaseMovedOutOn: "2026-12-01" }])
    assert.deepEqual(planV3TenantRentReminders({ ...bill, ...over }, "2026-12-02", recipients), []);
  assert.equal(planV3TenantRentReminders({ ...bill, leaseMovedOutOn: "2026-12-02" }, "2026-12-02", recipients).length, 1);
  const row = { ...bill, orgToday: "2026-12-02", orgTimeZone: "Asia/Taipei", leaseMovedOutOn: "2026-12-02" };
  assert.deepEqual(planV3TenantRentReminders(row, "2026-12-02", recipients, new Date("2026-12-02T16:00:00Z")), []);
  assert.equal(planV3TenantRentReminders({ ...bill, orgToday: "2026-12-02" }, "2026-12-03", recipients).length, 1);
  for (const over of [{ environment: "sandbox" }, { status: "terminated" }, { renewalStatus: "renewed" }, { endDate: null }])
    assert.deepEqual(planV3TenantLeaseReminders({ ...lease, ...over }, "2026-12-01", recipients), []);
});

test("PLT-57-AC3 unresolved v3 tenant integration cannot escape through legacy email delivery", async () => {
  const captured: MailMessage[] = [];
  const plans = [...planLeaseReminders(lease, "2026-12-01"), ...planOverdueReminders(bill, "2026-12-06")];
  const claims = new Set<string>();
  const io = { claim: async (p: (typeof plans)[number]) => {
    const key = `${p.orgId}:${p.targetId}:${p.kind}:${p.threshold}`;
    if (claims.has(key)) return null;
    claims.add(key); return key;
  }, complete: async () => {}, release: async () => assert.fail("capture succeeds"), send: async (mail: MailMessage) => {
    captured.push(mail); return { ok: true as const, provider: "cloudflare" as const, messageId: `capture:${captured.length}` };
  } };
  assert.equal(await deliverReminders(plans, io), 2);
  assert.equal(await deliverReminders(plans, io), 0);
  assert.ok(captured.every(mail => mail.to === "staff@example.test"));
  assert.deepEqual(planV3TenantRentReminders(bill, "2026-12-02", []), []);
});
