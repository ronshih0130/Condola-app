import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadQuickActions, quickActionsFor, recordMoneyEnabledForOrg } from "./b074-quick-action-access";
import { photoRepairEnabledForOrg } from "./b074-photo-repair";
import { recordMoneyBackHref } from "./b074-record-money";
import type { Session } from "./types";

// B-074 / MGT-143-AC2, AC5 (R6-FAB): the 「＋」 actions come from the server session, never the client.
const base = { userId: "u", sessionId: "s", email: "", name: "n", orgId: "o", liveOrgId: "o", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null } as const;
const staff = (role: "admin" | "manager" | "accountant" | "maintenance", customRole?: Session["customRole"]): Session =>
  ({ ...base, kind: "staff", role, ...(customRole ? { customRole } : {}) }) as Session;

test("MGT-143-AC2: native roles get only the actions their keys allow; 拍照建立報修 is not offered before its writer (A3)", () => {
  assert.deepEqual(quickActionsFor(staff("admin"), true), ["record-money", "expense"]);
  assert.deepEqual(quickActionsFor(staff("manager"), true), ["record-money", "expense"]);
  assert.deepEqual(quickActionsFor(staff("accountant"), true), ["record-money", "expense"]);
  assert.deepEqual(quickActionsFor(staff("maintenance"), true), [], "maintenance: no pay.record, no exp.add, photo pending → no 「＋」 (AC5)");
});

test("MGT-143-AC2: an assigned custom role gets only its own keys", () => {
  const role = (keys: string[]) => ({ orgId: "o", userId: "u", sessionId: "s", nativeRole: "manager", assigned: true, keys, photos: true }) as unknown as Session["customRole"];
  assert.deepEqual(quickActionsFor(staff("manager", role(["pay.record"])), true), ["record-money"]);
  assert.deepEqual(quickActionsFor(staff("manager", role(["exp.add"])), true), ["expense"]);
  assert.deepEqual(quickActionsFor(staff("manager", role([])), true), []);
  // A policy bound to another session is not valid for this one: nothing.
  assert.deepEqual(quickActionsFor(staff("manager", { ...role(["pay.record", "exp.add"])!, sessionId: "other" } as Session["customRole"]), true), []);
});

test("MGT-143-AC5: tenants and owners never get 「＋」", () => {
  assert.deepEqual(quickActionsFor({ ...base, kind: "tenant", role: null } as Session, true), []);
  assert.deepEqual(quickActionsFor({ ...base, kind: "owner", role: null } as Session, true), []);
});

test("record-money back link: only a same-site /m path", () => {
  for (const ok of ["/m", "/m/payments", "/m/tenants/1?tab=x"]) assert.equal(recordMoneyBackHref(ok), ok);
  for (const bad of [undefined, ["/m"], "", "/", "/mx", "/o", "//evil.example/m", "https://evil.example/m", "/m\\..\\x", "javascript:alert(1)", "/m/payments/record", "/m/payments/record?from=%2Fm"]) {
    assert.equal(recordMoneyBackHref(bad), "/m/payments", String(bad));
  }
});

test("R6-FAB mount: the v3 shell receives the server-derived actions; the legacy shell does not", () => {
  const layout = readFileSync("src/app/m/layout.tsx", "utf8");
  assert.equal((layout.match(/quickActions=\{await loadQuickActions\(session\)\}/g) ?? []).length, 1);
  const v3 = layout.slice(layout.indexOf("<ManagerShellV3"), layout.indexOf("</ManagerShellV3>"));
  assert.ok(v3.includes("loadQuickActions(session)"), "passed to ManagerShellV3 only");
  const shell = readFileSync("src/components/v3/shell/manager-shell.tsx", "utf8");
  assert.ok(shell.includes("{quickActions.length ? <QuickActionsHost locale={locale} available={quickActions} /> : null}"));
});

test("R6-FAB 記錄收到的錢 (CoS 12/05): no 收款 sub-link is current on /m/payments/record; other sub-links unchanged", async () => {
  const { subLinkCurrent, crumbsForAreas, areasFor } = await import("./nav-v3");
  for (const path of ["/m/payments/record", "/m/payments/record/", "/m/payments/record?from=%2Fm"]) {
    assert.equal(subLinkCurrent(path, "/m/payments"), false, path);
    assert.equal(subLinkCurrent(path, "/m/rent"), false, path);
  }
  assert.equal(subLinkCurrent("/m/payments", "/m/payments"), true);
  assert.equal(subLinkCurrent("/m/payments/", "/m/payments"), true);
  assert.equal(subLinkCurrent("/m/payments/list", "/m/payments"), true, "existing nested pages keep their chip");
  assert.equal(subLinkCurrent("/m/payments/recorded", "/m/payments"), true, "only the exact record page is excluded");
  const areas = areasFor(staff("manager"));
  assert.deepEqual(crumbsForAreas("/m/payments/record", areas, "zh-TW"), ["收款"]);
});

test("MGT-143-AC4 (CoS 12/05 a): 記錄收到的錢 only where the writer replays a request id (payment_results_v2)", async () => {
  assert.deepEqual(quickActionsFor(staff("manager"), false), ["expense"]);
  assert.deepEqual(quickActionsFor(staff("accountant"), false), ["expense"]);
  assert.deepEqual(quickActionsFor(staff("maintenance"), true), [], "availability never grants pay.record");
  assert.equal(await recordMoneyEnabledForOrg("o", async () => true), true);
  assert.equal(await recordMoneyEnabledForOrg("o", async () => false), false);
  assert.equal(await recordMoneyEnabledForOrg("o", async () => "true"), false, "only boolean true");
  assert.equal(await recordMoneyEnabledForOrg("o", async () => { throw new Error("lookup failed"); }), false, "a failed lookup hides it");
});


test("MGT-143-AC3: photo action requires both permissions and the effective flag", async () => {
  assert.deepEqual(quickActionsFor(staff("admin"), true, true), ["photo-repair", "record-money", "expense"]);
  assert.deepEqual(quickActionsFor(staff("manager"), true, true), ["photo-repair", "record-money", "expense"]);
  assert.deepEqual(quickActionsFor(staff("accountant"), true, true), ["record-money", "expense"]);
  assert.deepEqual(quickActionsFor(staff("maintenance"), false, true), ["photo-repair"]);
  assert.deepEqual(quickActionsFor(staff("maintenance"), false, false), []);
  const custom = (keys: string[], photos: boolean) => ({ orgId: "o", userId: "u", sessionId: "s", nativeRole: "manager", assigned: true, keys, photos }) as unknown as Session["customRole"];
  assert.deepEqual(quickActionsFor(staff("manager", custom(["tickets.update"], true)), false, true), ["photo-repair"]);
  assert.deepEqual(quickActionsFor(staff("manager", custom(["tickets.update"], false)), false, true), []);
  assert.deepEqual(quickActionsFor(staff("manager", custom([], true)), false, true), []);

  let reads = 0;
  const flags = { recordMoneyEnabledForOrg: async () => false, photoRepairEnabledForOrg: async () => { reads++; return true; } };
  assert.deepEqual(await loadQuickActions(staff("accountant"), flags), ["expense"]);
  assert.deepEqual(await loadQuickActions(staff("manager", custom(["tickets.update"], false)), flags), []);
  assert.deepEqual(await loadQuickActions(staff("manager", custom([], true)), flags), []);
  assert.equal(reads, 0, "no photo flag lookup without both permissions");
  assert.deepEqual(await loadQuickActions(staff("maintenance"), flags), ["photo-repair"]);
  assert.equal(reads, 1);
  assert.equal(await photoRepairEnabledForOrg("o", async () => true), true);
  assert.equal(await photoRepairEnabledForOrg("o", async () => false), false);
  assert.equal(await photoRepairEnabledForOrg("o", async () => "true"), false);
  assert.equal(await photoRepairEnabledForOrg("o", async () => { throw Error("lookup failed"); }), false);
  assert.deepEqual(await loadQuickActions(staff("maintenance"), { ...flags, photoRepairEnabledForOrg: org => photoRepairEnabledForOrg(org, async () => { throw Error("lookup failed"); }) }), []);
});
