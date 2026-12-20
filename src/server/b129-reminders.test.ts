// PLT-57-AC1/AC3. Synthetic inputs and captures only; never opens a DB or provider.
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { v2PlannerFixtureOutput } from "./b129-reminder-fixtures";
import type { query } from "./db";
import { deliverReminders, planLeaseReminders, planOverdueReminders, planV3TenantLeaseReminders, planV3TenantRentReminders,
  reminderBrands, loadLegacyLeaseRows, loadLegacyOverdueRows, runDueReminders,
  type LeaseReminderInput, type OverdueReminderInput, type V3ReminderRecipient } from "./reminders";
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
    // Spec-Change: copy audit G2/G3
    "租多啦｜信義路 2樓 12 月帳單尚未繳清");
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

test("G4 B-136 plans both available rent channels independently; lease expiry is unchanged", () => {
  for (const email of [null, " tenant@example.test "]) {
    const linked = [{ ...recipients[0], email, lineLinked: true }];
    const leasePlans = planV3TenantLeaseReminders(lease, "2026-12-01", linked);
    assert.deepEqual(leasePlans.map(plan => [plan.channel, plan.email]), [["line", null]]);
    for (const day of ["2026-12-02", "2026-12-06"]) {
      const plans = planV3TenantRentReminders(bill, day, linked);
      assert.deepEqual(plans.map(plan => [plan.channel, plan.email]),
        email ? [["line", null], ["email", "tenant@example.test"]] : [["line", null]]);
      assert.equal(new Set(plans.map(plan => plan.occurrenceKey)).size, 1);
      assert.equal(new Set(plans.map(plan => plan.dispatchKey)).size, plans.length);
    }
  }
  for (const day of ["2026-12-02", "2026-12-06"]) {
    assert.deepEqual(planV3TenantRentReminders(bill, day, recipients).map(plan => plan.channel), ["email"]);
    assert.deepEqual(planV3TenantRentReminders(bill, day, [{ ...recipients[0], lineLinked: null }]), []);
    assert.deepEqual(planV3TenantRentReminders(bill, day, [{ ...recipients[0], email: null }]), []);
    assert.deepEqual(planV3TenantRentReminders(bill, day, [{ ...recipients[0], email: "   " }]), []);
  }
});

test("PLT-57-AC3 staged bill intents have only two stable keys across replay, due-date edits and channel changes", () => {
  // An in-memory capture proves the key contract only, NOT production max-two or DB concurrency.
  const captured = new Map<string, string>();
  const dispatches = new Map<string, string>();
  for (const dueDate of ["2026-12-05", "2026-12-10"]) for (const lineLinked of [true, false])
    for (let day = -10; day <= 10; day++) {
      const plans = planV3TenantRentReminders({ ...bill, dueDate }, dateAfter(dueDate, day),
        [{ ...recipients[0], lineLinked }, { ...recipients[0], lineLinked }]);
      for (const plan of plans) {
        if (!captured.has(plan.occurrenceKey)) captured.set(plan.occurrenceKey, plan.kind);
        dispatches.set(plan.dispatchKey, plan.channel);
      }
    }
  assert.equal(captured.size, 2);
  assert.deepEqual([...captured.values()], ["rent_due_tenant", "rent_overdue_tenant"]);
  assert.equal(dispatches.size, 4);
  assert.equal([...dispatches.values()].filter(channel => channel === "line").length, 2);
  assert.equal([...dispatches.values()].filter(channel => channel === "email").length, 2);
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
  const io = { preferenceAllowed: async () => true, claim: async (p: (typeof plans)[number]) => {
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
  const v2Plans = [...planLeaseReminders({ ...lease, brandV3: false, leaseId: "v2-lease" }, "2026-12-01"),
    ...planOverdueReminders({ ...bill, brandV3: false, invoiceId: "v2-invoice" }, "2026-12-06")];
  assert.equal(await deliverReminders(v2Plans, io), 4, "v2 control retains staff and tenant mail");
  assert.equal(captured.filter(mail => mail.to === "tenant@example.test").length, 2);
});

test("PLT-57-AC1 loaders carry raw brand flags in their existing queries (B1 repro)", async () => {
  for (const load of [loadLegacyLeaseRows, loadLegacyOverdueRows]) {
    const statements: string[] = [];
    const execute = (async (sql: string) => { statements.push(sql); return { rows: [] }; }) as unknown as typeof query;
    await load(new Date("2026-12-01T01:00:00Z"), execute);
    assert.equal(statements.length, 1);
    assert.match(statements[0], /o\.feature_flags\s*->\s*'brand_v2'\s+AS brand_v2/i);
    assert.match(statements[0], /o\.feature_flags\s*->\s*'brand_v3'\s+AS brand_v3/i);
    if (load === loadLegacyOverdueRows) assert.match(statements[0], /i\.period_start::text AS period_start/);
  }
});

// Spec-Change: r16 tone (Ron 11/23; CoS 12/09)
test("PLT-57-AC3 interim v2 full planner output matches the frozen origin/main hash except r16 tone", () => {
  // Original origin/main b1a8fbe21cb83c832c3b78b8f6471670bb35ae7a output, with only the pronoun replaced.
  // SHA-256 of UTF-8 JSON.stringify with no projections: entire ordered plan/message objects including text and HTML.
  assert.equal(createHash("sha256").update(JSON.stringify(v2PlannerFixtureOutput(planLeaseReminders, planOverdueReminders))).digest("hex"),
    "d7918525e0c939cad063e13a19713b64bc0223cf56db31c6909e409d70ede8ff");
});

test("PLT-57-AC3 staff overdue link uses the money page's period month, not the due month", () => {
  // The actual money-page query buckets by period_start and excludes missing periods.
  const moneySql = readFileSync(new URL("./b3-money-month.ts", import.meta.url), "utf8");
  assert.match(moneySql, /date_trunc\('month', i\.period_start\)::date AS month/);
  const crossMonth = { ...bill, periodStart: "2026-11-01", dueDate: "2026-12-05" };
  const mail = planOverdueReminders(crossMonth, "2026-12-06")[0].messages[0];
  assert.match(mail.subject, /11 月/);
  assert.match(mail.text, /https:\/\/app\.example\.test\/m\/rent\?month=2026-11/);
  assert.match(mail.html, /href="https:\/\/app\.example\.test\/m\/rent\?month=2026-11"/);
  const v2 = planOverdueReminders({ ...crossMonth, brandV3: false }, "2026-12-06")[0].messages[0];
  assert.match(v2.html, /href="https:\/\/app\.example\.test\/m\/rent"/);
  const missingPeriod = planOverdueReminders({ ...crossMonth, periodStart: "" }, "2026-12-06")[0].messages[0];
  assert.match(missingPeriod.html, /href="https:\/\/app\.example\.test\/m\/rent"/,
    "a missing period has no money-page bucket; do not invent one from due_date");
});

test("PLT-57-AC1 explicit lookup compatibility isolates a failed org and still delivers v2 mail", async t => {
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args));
  const brands = await reminderBrands(["broken", "v2"], async org => {
    if (org === "broken") throw new Error("synthetic failure");
    return false;
  });
  assert.deepEqual([...brands], [["v2", false]]);
  assert.deepEqual(warnings, [["reminders skipped: brand read failed for org broken"]]);
  const captured: MailMessage[] = [];
  const plans = [...brands].flatMap(([orgId, brandV3]) => planLeaseReminders({ ...lease, orgId, brandV3 }, "2026-12-01"));
  assert.equal(await deliverReminders(plans, { preferenceAllowed: async () => true, claim: async p => `${p.orgId}:${p.kind}`, complete: async () => {},
    release: async () => assert.fail("capture succeeds"), send: async mail => {
      captured.push(mail); return { ok: true, provider: "cloudflare", messageId: String(captured.length) };
    } }), 2);
  assert.deepEqual(captured.map(mail => mail.to), ["staff@example.test", "tenant@example.test"]);
});

test("PLT-57-AC1/AC3 interim cron wires mixed brands; malformed org flags cannot stop v2 delivery", async () => {
  for (const envV2 of [undefined, "false", "true"]) {
    const flags = [
      { org: "v3", v2: true, v3: true }, { org: "v2", v2: true, v3: false },
      { org: "env-only", v2: false, v3: true }, { org: "malformed", v2: true, v3: { invalid: true } },
      { org: "string", v2: "true", v3: "true" }, { org: "absent", v2: null, v3: null },
    ];
    const leases = flags.map(f => ({ lease_id: `lease-${f.org}`, org_id: f.org, brand_v2: f.v2, brand_v3: f.v3,
      environment: "live", org_today: "2026-12-01", status: "active", renewal_status: "none", start_date: "2026-01-01",
      end_date: "2026-12-31", rent_minor: "1800000", org_name: common.orgName, contact_email: common.contactEmail,
      contact_phone: common.contactPhone, settings: {}, property_name: common.propertyName, address: common.address,
      unit_label: common.unitLabel, room_label: null, owner_name: lease.ownerName,
      tenants: [{ contactId: `contact-${f.org}`, name: "小陳", email: `tenant-${f.org}@example.test` }] }));
    const invoices = leases.map(row => ({ ...row, invoice_id: `invoice-${row.org_id}`, lease_status: "active",
      lease_terminated_on: null, lease_moved_out_on: null, org_timezone: "Asia/Taipei",
      due_date: "2026-11-30", period_start: "2026-11-01", balance_minor: "1800000" }));
    const staff = new Map(flags.map(f => [f.org, [{ name: "小林", email: `staff-${f.org}@example.test`, prefs: {} }]]));
    const captured: MailMessage[] = [];
    const claims: string[] = [];
    const reads: string[] = [];
    const result = await runDueReminders(new Date("2026-12-01T01:00:00Z"), {
      env: { BRAND_V2: envV2 }, ready: async () => ({ ok: true, provider: "cloudflare" }),
      origin: () => common.origin,
      loadLeases: async () => { reads.push("leases"); return leases; },
      loadInvoices: async () => { reads.push("invoices"); return invoices; },
      loadStaff: async orgIds => { assert.deepEqual(orgIds, flags.map(f => f.org)); reads.push("staff"); return staff; },
      store: { preferenceAllowed: async () => true, claim: async plan => { claims.push(`${plan.orgId}:${plan.kind}`); return String(claims.length); },
        complete: async () => {}, release: async () => assert.fail("capture succeeds"),
        send: async mail => { captured.push(mail); return { ok: true, provider: "cloudflare", messageId: String(captured.length) }; } },
    });
    assert.deepEqual(reads, ["leases", "invoices", "staff"], "only the existing loaders run");
    assert.deepEqual(result, { sent: envV2 === "true" ? 20 : 22, skipped: null });
    for (const f of flags) {
      const effective = (envV2 === "true" || f.v2 === true) && f.v3 === true;
      const staffMail = captured.filter(mail => mail.to === `staff-${f.org}@example.test`);
      assert.equal(staffMail.length, 2);
      const expectedLease = planLeaseReminders({ ...lease, brandV3: effective, leaseId: `lease-${f.org}`,
        staff: staff.get(f.org)! }, "2026-12-01")[0].messages;
      const expectedBill = planOverdueReminders({ ...bill, brandV3: effective, periodStart: "2026-11-01",
        dueDate: "2026-11-30", staff: staff.get(f.org)! }, "2026-12-01")[0].messages;
      assert.deepEqual(staffMail, [...expectedLease, ...expectedBill]);
      assert.equal(captured.filter(mail => mail.to === `tenant-${f.org}@example.test`).length, effective ? 0 : 2);
      assert.equal(claims.filter(key => key.startsWith(`${f.org}:`) && key.endsWith("_tenant")).length, effective ? 0 : 2);
    }
  }
});

// Spec-Change: copy audit G2/G3
test("G2 pure planners pass the bill balance, including a partial payment", () => {
  for (const [balanceMinor, amount] of [[1800000, "18,000"], [650000, "6,500"]] as const) {
    const row = { ...bill, balanceMinor };
    const manager = planOverdueReminders(row, "2026-12-06")[0].messages[0];
    const due = planV3TenantRentReminders(row, "2026-12-02", recipients)[0].mail;
    const overdue = planV3TenantRentReminders(row, "2026-12-06", recipients)[0].mail;
    assert.match(manager.text, /以下帳單已過繳款日，尚未繳清：/);
    assert.ok(manager.text.includes(`- 尚欠金額：NT$${amount}`));
    assert.ok(due.text.includes(`安居物業提醒你：12 月帳單尚欠 NT$${amount}，將於 2026年12月5日 到期。`));
    assert.ok(overdue.text.includes(`安居物業提醒你：12 月帳單尚欠 NT$${amount}，已過繳款日 2026年12月5日。`));
  }
});

test("G3 legacy and v3 planners never use the service address as the company contact when both contacts are absent", () => {
  const noContact = { contactEmail: null, contactPhone: null };
  const legacyLease = planLeaseReminders({ ...lease, ...noContact, brandV3: false }, "2026-12-01").find(p => p.kind === "lease_expiry_tenant")!.messages[0];
  const legacyRent = planOverdueReminders({ ...bill, ...noContact, brandV3: false }, "2026-12-06").find(p => p.kind === "rent_overdue_tenant")!.messages[0];
  const tenantMails = [legacyLease, legacyRent,
    planV3TenantLeaseReminders({ ...lease, ...noContact }, "2026-12-01", recipients)[0].mail,
    planV3TenantRentReminders({ ...bill, ...noContact }, "2026-12-02", recipients)[0].mail,
    planV3TenantRentReminders({ ...bill, ...noContact }, "2026-12-06", recipients)[0].mail];
  for (const mail of tenantMails) {
    assert.match(mail.text, /請聯絡安居物業。/);
    for (const rendered of [mail.subject, mail.text, mail.html]) assert.doesNotMatch(rendered.replace(/租多啦 Condola｜營運者[^<\n]*0975-317-990/g, ""), /service@condola\.app/);
  }
});
