import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import { b120BellMessage, b120Message } from "../i18n/b120-handoff";
import { sessionLanding, vendorLanding } from "./b064-notification-landing";
import { centerSessionOpen, centerSessionPage, type CenterOpened } from "./notification-center";
import type { Session } from "./types";

// Spec-Change: J7 step 5 (OWN-29, MGT-26)
const id = "11111111-1111-4111-8111-111111111111";
const reportKind = "report_version_recorded";
const vars = { company: "測試公司", month: "10", version_no: "1" };
const row = {
  recipient_id: id, kind: reportKind, occurred_at: "2026-11-01T12:00:00Z", read_at: null,
  place: "原有物件", unit_label: null, org_timezone: "Asia/Taipei", continuation: null,
  dest_kind: "report", dest_ref: id, dest_lease: null, dest_unit: null, dest_room: null,
  dest_property: null, dest_month: "2026-10",
};
const session = (kind: Session["kind"]): Session => ({
  userId: id, sessionId: id, orgId: id, liveOrgId: id, kind, role: kind === "staff" ? "manager" : null,
  environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: id, name: "Synthetic", email: "synthetic@example.invalid",
});
const deps = { billCursor: async () => assert.fail("report notices never look up a bill cursor") };

test("J7: first and newer monthly report titles; invalid facts and unapproved locale have no title", () => {
  for (const [version_no, title] of [["1", "10 月月報已出"], ["2", "10 月月報已更新"], ["7", "10 月月報已更新"]]) {
    assert.equal(b120Message(reportKind, "zh-TW", { ...vars, version_no }), title);
  }
  for (const key of ["month", "version_no"]) {
    for (const value of [undefined, "", " ", "garbled", "NaN", "Infinity"]) {
      assert.equal(b120Message(reportKind, "zh-TW", { ...vars, [key]: value }), null, key + ": " + value);
    }
  }
  assert.equal(b120Message(reportKind, "en", vars), null);
});

test("the bell tells staff who use English that a tenant or an owner has joined; LINE and Email get no new sentence", () => {
  assert.equal(b120BellMessage("tenant_joined", "en", { tenant: "Test Tenant" }), "Test Tenant has joined");
  assert.equal(b120BellMessage("owner_joined", "en", { owner: "Test Owner" }), "Test Owner has joined");
  assert.equal(b120BellMessage("tenant_joined", "zh-TW", { tenant: "測試租客" }), "測試租客已加入");
  assert.equal(b120BellMessage("tenant_joined", "en", {}), null); assert.equal(b120BellMessage("tenant_joined", "en", { tenant: "x\nextra" }), null);
  for (const kind of ["handover_published", "payment_report_edited", reportKind, "constructor"]) assert.equal(b120BellMessage(kind, "en", { ...vars, phase: "move_in" }), null, kind);
  for (const kind of ["tenant_joined", "owner_joined"]) assert.equal(b120Message(kind, "en", { tenant: "a", owner: "a" }), null, kind);
});

test("J7: bellCopy enriches only the report place, drops missing titles and preserves other titles", async t => {
  t.mock.method(Client.prototype, "connect", async () => undefined);
  t.mock.method(Client.prototype, "end", async () => undefined);
  const fixtures = [
    { kind: reportKind, vars: { ...vars, property_count: "1", property: "信義路" }, title: "10 月月報已出", place: "信義路" },
    { kind: reportKind, vars: { ...vars, version_no: "2", property_count: "3" }, title: "10 月月報已更新", place: "3 個物件" },
    { kind: reportKind, vars, title: "10 月月報已出", place: row.place },
    { kind: reportKind, vars: { ...vars, property_count: "0" }, title: "10 月月報已出", place: row.place },
    { kind: reportKind, vars: { ...vars, property_count: "2.5" }, title: "10 月月報已出", place: row.place },
    { kind: reportKind, vars: { ...vars, property_count: "garbled" }, title: "10 月月報已出", place: row.place },
    { kind: "tenant_joined", vars: { tenant: "測試租客", property_count: "3" }, title: "測試租客已加入", place: row.place },
    { kind: "owner_joined", locale: "en", vars: { owner: "Test Owner" }, title: "Test Owner has joined", place: row.place },
    { kind: "handover_published", vars: { company: "測試公司", phase: "move_in", property_count: "1", property: "另一物件" }, title: "測試公司已留下入住點交紀錄，請查看。", place: row.place },
    { kind: "repair_approval_requested", vars: { property: "信義路", item: "水管", amount_minor: "120000" }, title: "信義路水管估價 NT$1,200，要你核准。", place: row.place },
    { kind: "payment_report_edited", vars: {}, title: "租客已修改回報", place: row.place },
    { kind: "payment_report_withdrawn", vars: {}, title: "租客已撤回回報", place: row.place },
    // Spec-Change: the bell uses the approved sentence that LINE and Email already use (hub line-push-v1-strings.md).
    { kind: "vendor_time_confirmed", vars: { date: "2026-11-02", time: "10:00", address: "信義路", property: "信義公寓" }, title: "信義公寓的到場時間 2026-11-02 10:00 已確認。", place: row.place },
    { kind: "vendor_acceptance_recorded", vars: { company: "測試公司", date: "2026-11-02" }, title: "測試公司已記錄你接下此案（2026-11-02）。", place: row.place },
    { kind: reportKind, vars: { month: "10" }, title: null, place: row.place },
  ];
  const recipient = (n: number) => `11111111-1111-4111-8111-${String(n + 1).padStart(12, "0")}`;
  const rows = fixtures.map((f, n) => ({ ...row, kind: f.kind, recipient_id: recipient(n) }));
  const content = fixtures.map((f, n) => ({ recipient_id: recipient(n), context: { kind: f.kind, locale: "locale" in f ? f.locale : "zh-TW", vars: f.vars } }));
  t.mock.method(Client.prototype, "query", async (sql: string, args: unknown[] = []) => {
    if (sql.includes("app.b064_center_session")) return { rows: sql.includes("$6,$7,NULL") ? rows.filter(r => r.recipient_id === args[6]) : rows };
    if (sql.includes("app.b120_bell_content")) return { rows: content.filter(r => (args[1] as string[]).includes(r.recipient_id)) };
    assert.ok(/^(BEGIN|COMMIT|SELECT set_config|SET LOCAL )/.test(sql), `unexpected SQL: ${sql.slice(0, 40)}`);
    return { rows: [] };
  });
  const page = await centerSessionPage(session("owner"));
  assert.deepEqual(page.items.map(({ recipient_id, title, place }) => ({ recipient_id, title, place })),
    fixtures.flatMap((f, n) => f.title ? [{ recipient_id: recipient(n), title: f.title, place: f.place }] : []));
  const opened = await centerSessionOpen(session("owner"), recipient(1));
  assert.equal(opened?.item.title, "10 月月報已更新");
  assert.equal(opened?.item.place, "3 個物件");
  assert.equal(opened?.destination?.kind, "report");
  assert.equal(opened?.destination?.month, "2026-10");
});

test("J7: only owners land on the report month with the usual notification context", async () => {
  const opened: CenterOpened = {
    item: { ...row, kind: "report_version_recorded" },
    destination: { kind: "report", ref: id, month: "2026-10", lease: null, unit: null, room: null, property: null },
  };
  assert.deepEqual(await sessionLanding(session("owner"), opened, deps), {
    location: "/o/statements?month=2026-10&via=n&nk=report_version_recorded&nt=2026-11-01T12%3A00%3A00.000Z&nz=Asia%2FTaipei",
  });
  for (const month of [null, "2026-1", "bad"]) {
    assert.deepEqual(await sessionLanding(session("owner"), { ...opened, destination: { ...opened.destination!, month } }, deps),
      { location: "/o/notifications?denied=1" });
  }
  // Even with a lease and valid month, never fall through to pay or the staff money page.
  const withLease = { ...opened, destination: { ...opened.destination!, lease: id } };
  assert.deepEqual(await sessionLanding(session("tenant"), withLease, deps), { location: "/t/notifications?denied=1" });
  assert.deepEqual(await sessionLanding(session("staff"), withLease, deps), { location: "/m/notifications?denied=1", noticeCookie: true });
  assert.deepEqual(vendorLanding(withLease), { location: "/vendor-account/notifications?denied=1" });
});
