import type { LeaseReminderInput, OverdueReminderInput, planLeaseReminders, planOverdueReminders } from "./reminders";

// Fixed synthetic inputs shared by the regression test and the origin/main hash calculation.
const common = {
  orgId: "snapshot-org", environment: "live", orgName: "安居 & 管理", contactEmail: " reply@example.test ",
  contactPhone: "02-1234-5678", settings: {}, propertyName: "信義 <一館>", address: "台北市信義路",
  unitLabel: "2樓", roomLabel: "A", origin: "https://app.example.test",
  tenants: [{ name: "小陳", email: " tenant@example.test " }, { name: "重複", email: "TENANT@example.test" },
    { name: "小李", email: "second@example.test" }, { name: "無信箱", email: "" }],
  staff: [{ name: "小林", email: " staff@example.test ", prefs: {} }, { name: "", email: "manager@example.test", prefs: {} },
    { name: "停用", email: "off@example.test", prefs: { lease_expiry: false, rent_overdue: "false" } }],
};
const lease: LeaseReminderInput = { ...common, leaseId: "snapshot-lease", status: "active", renewalStatus: "none",
  startDate: "2026-01-01", endDate: "2026-12-31", rentMinor: "1800000", ownerName: "陳先生" };
const bill: OverdueReminderInput = { ...common, invoiceId: "snapshot-invoice", dueDate: "2026-12-05",
  periodStart: "2026-11-01", balanceMinor: "1234567", leaseStatus: "active" };

export function v2PlannerFixtureOutput(leasePlanner: typeof planLeaseReminders, overduePlanner: typeof planOverdueReminders) {
  return [
    ...["2026-11-01", "2026-12-01", "2026-12-24", "2026-12-25"].map(today => leasePlanner(lease, today)),
    ...["2026-12-02", "2026-12-06", "2026-12-12"].map(today => overduePlanner(bill, today)),
    leasePlanner({ ...lease, contactEmail: null, contactPhone: null, ownerName: null, unitLabel: null,
      roomLabel: null, address: "", settings: { email_tenant_lease_expiry: false } }, "2026-12-01"),
    overduePlanner({ ...bill, contactEmail: null, contactPhone: null, periodStart: "", unitLabel: null,
      roomLabel: null, address: "", settings: { email_tenant_rent_overdue: "false" } }, "2026-12-06"),
    leasePlanner({ ...lease, orgToday: "2026-12-01" }, "2026-12-02"),
    overduePlanner({ ...bill, orgToday: "2026-12-06" }, "2026-12-07"),
    leasePlanner({ ...lease, environment: "sandbox" }, "2026-12-01"),
    overduePlanner({ ...bill, leaseMovedOutOn: "2026-12-05" }, "2026-12-06"),
  ];
}
