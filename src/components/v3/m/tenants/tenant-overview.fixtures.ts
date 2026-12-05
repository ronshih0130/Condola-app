import type { OverviewReach, TenantOverview } from "../../../../server/b3-tenant-one";
type Ready = Extract<TenantOverview, { state: "ready" }>;
export const overviewFixture: Ready = {
  state: "ready", id: "contact-id", name: "測試租客",
  contact: { phone: "+19995550123", email: "tenant@example.test", lineLinked: true },
  lease: { state: "ready", leases: [{ id: "lease-id", place: "測試單位", status: "active", startDate: "2026-05-01", endDate: "2027-04-30", rentMinor: "1850000", currency: "TWD", rentFrequency: "monthly" }] },
  payments: { state: "ready", currentMonth: "2026-11", months: [
    { leaseId: "lease-id", month: "2026-11", status: "partial", currency: "TWD", dueDate: "2026-11-05", totalMinor: "1850000", confirmedMinor: "1500000", remainingMinor: "350000" },
    { leaseId: "lease-id", month: "2026-10", status: "paid", currency: "TWD", dueDate: "2026-10-05", totalMinor: "1850000", confirmedMinor: "1850000", remainingMinor: "0" },
  ] },
  repairs: { state: "ready", open: [{ id: "repair-id", number: 1, title: "測試報修", status: "in_progress", leaseId: "lease-id" }], total: 1 },
  messages: { state: "ready", latest: { threadId: "thread-id", leaseId: "lease-id", at: "2026-11-01T01:12:00Z", localDate: "2026-11-01", localTime: "09:12", today: "2026-11-01", fromTenant: true, preview: "測試訊息" } },
};
export const { id, name, lease, payments } = overviewFixture;
export const accountantFixture: Ready = { state: "ready", id, name, lease, payments };
export const managerReach: OverviewReach = { contact: true, lease: true, payments: true, repairs: true, messages: true };
export const accountantReach: OverviewReach = { contact: false, lease: true, payments: true, repairs: false, messages: false };
