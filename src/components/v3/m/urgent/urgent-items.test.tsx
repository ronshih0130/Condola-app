import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { helperUrgentAudience } from "@/server/helper-urgent";
import type { Session } from "@/server/types";
import { UrgentItems, UrgentItemsSection } from "./urgent-items";

const now = new Date("2026-12-22T04:00:00Z");
const item = { id: "i1", leaseId: "l1", word: "瓦斯", place: "範例公寓 3A", since: "2026-12-22T03:50:00Z", taken: false };
const render = (items: React.ComponentProps<typeof UrgentItems>["items"]) => renderToStaticMarkup(<UrgentItems items={items} locale="zh-TW" now={now} />);
const session = (over: object = {}) => ({ kind: "staff", role: "manager", orgId: "o", locale: "zh-TW", ...over }) as unknown as Session;

test("PLT-65 an urgent item: place, fixed word, time, 接手急件 and the lease link; no message and no name", () => {
  const html = render([item]);
  for (const text of ["急件待你處理", "範例公寓 3A", "瓦斯・10 分鐘前・等待接手", "接手急件", "查看本案", 'href="/m/leases/l1"', 'value="i1"']) assert.ok(html.includes(text), text);
  const taken = render([{ ...item, taken: true }]);
  assert.ok(taken.includes("已接手")); assert.ok(!taken.includes("接手急件") && !taken.includes("急件待你處理"));
  assert.equal(render([]), "");
  assert.match(render(null), /role="alert"/, "a failed read is said, never shown as nothing urgent");
});
test("PLT-65 the section reads nothing off staging or for anyone but an administrator or manager", async () => {
  const staging = { CONDOLA_ENV: "staging" };
  assert.equal(helperUrgentAudience(session(), staging), true);
  assert.equal(helperUrgentAudience(session({ role: "admin" }), staging), true);
  for (const over of [{ role: "maintenance" }, { role: "accountant" }, { kind: "tenant", role: null }, { kind: "owner", role: null },
    { role: "admin", customRole: { nativeRole: "accountant" } }]) assert.equal(helperUrgentAudience(session(over), staging), false);
  for (const env of [{}, { CONDOLA_ENV: "production" }]) assert.equal(helperUrgentAudience(session(), env), false);
  assert.equal(await UrgentItemsSection({ session: session({ role: "maintenance" }) }), null);
});
test("PLT-65 both v3 pages show the section above their list", () => {
  // Spec-Change: MGT-193 — 今天 hands the section the list it already read in the page's shared transaction.
  assert.match(readFileSync("src/app/m/page.tsx", "utf8"), /<UrgentItemsSection session=\{session\} read=\{urgent\} \/><TodayPage/);
  assert.match(readFileSync("src/app/m/notifications/page.tsx", "utf8"), /<UrgentItemsSection session=\{session\} \/><NotificationsV3Route/);
});
