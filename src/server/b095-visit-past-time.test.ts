import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { POST } from "../app/api/vendor-jobs/visit-propose/route";
import { createVisitController } from "../components/v3/vendor/vendor-visit-controller";
import { VendorVisitTimeForm } from "../components/v3/vendor/vendor-visit-time";
import { vendorVisitCopy as copy } from "../i18n/lanes/brand-v3-vendor-visit";
import { visitDays, visitInstant } from "../lib/b095-visit-time";
import { parseProposeInput } from "./b095-vendor-visit";

const zone = "Asia/Taipei";
const day = "2026-12-07";
const ten = Date.parse("2026-12-07T10:00:00+08:00");

test("VEN-27-AC7: a button expires exactly at the start, even within the same minute", () => {
  const times = (now: number) => visitDays(new Date(now), zone, ["weekday_day"])[0].times;
  assert.deepEqual(times(ten - 1), ["10:00", "14:00", "16:00"]);
  assert.deepEqual(times(ten), ["14:00", "16:00"]);
  assert.deepEqual(times(ten + 1), ["14:00", "16:00"]);
  assert.deepEqual(times(Date.parse("2026-12-07T12:50:00+08:00")), ["14:00", "16:00"]);
});

test("VEN-27-AC7: evening only, exhausted today, and property midnight while UTC is still Sunday", () => {
  const midnight = Date.parse("2026-12-06T16:00:00Z");
  const before = visitDays(new Date(midnight - 1), zone, ["weekend", "weekday_evening"]);
  assert.deepEqual(before[0], { day: "2026-12-06", weekday: 0, times: [] });
  const after = visitDays(new Date(midnight), zone, ["weekday_evening"]);
  assert.equal(after.length, 7);
  assert.deepEqual(after[0], { day, weekday: 1, times: ["18:30", "19:30"] });
  const evening = visitDays(new Date("2026-12-07T18:31:00+08:00"), zone, ["weekday_evening"]);
  assert.deepEqual(evening[0].times, ["19:30"]);
  assert.deepEqual(evening[1].times, ["18:30", "19:30"]);
});

test("VEN-27-AC7/8: weekend after the DST gap, phone keeps its existing buttons", () => {
  const la = "America/Los_Angeles";
  assert.equal(visitInstant("2026-03-08", "02:30", la), null);
  const now = new Date("2026-03-08T17:01:00Z");
  assert.deepEqual(visitDays(now, la, ["weekend"])[0].times, ["14:00", "16:00"]);
  assert.deepEqual(visitDays(now, la, ["weekend"], "phone")[0].times, ["10:00", "14:00", "16:00"]);
});

test("VEN-27-AC2/7: exhausted today keeps Other and disables a typed past time", t => {
  // Seed the selected day, time and Other toggle for a server render.
  const useState = React.useState;
  const selection = [day, "15:59", true];
  t.mock.method(React, "useState", (initial: unknown) =>
    useState(typeof initial === "function" ? initial : selection.shift() ?? initial));
  const html = renderToStaticMarkup(React.createElement(VendorVisitTimeForm, {
    token: randomBytes(32).toString("base64url"), autoAgree: true, nowIso: "2026-12-07T16:01:00+08:00",
    visit: { timezone: zone, choice: "home", blocker: null, slots: ["weekday_day"],
      state: "none", start: null, phoneAgreed: false },
  }));
  assert.match(html, /aria-pressed="true" class="[^"]*v-visit-outside"[^>]*>12\/7/);
  assert.doesNotMatch(html, />(10:00|14:00|16:00)</);
  assert.ok(html.includes(copy.other) && html.includes(copy.invalid));
  assert.ok(!html.includes(copy.inside));
  assert.match(html, /type="submit" disabled/);
});

test("VEN-27-AC2/4: recheck a typed time on submit, allow only a pending exact retry after expiry", async t => {
  const start = visitInstant(day, "10:07", zone)!;
  let now = Date.parse(start) - 1;
  t.mock.method(Date, "now", () => now);
  const requests: string[] = [];
  const controller = createVisitController({
    fetch: async (_, init) => {
      requests.push(String(init.body));
      if (requests.length === 1) throw new Error("lost response");
      return Response.json({ status: "recorded" });
    },
    onRecorded: () => {}, onConflict: () => assert.fail(),
  });
  const fields = { start, reason: null };
  const bearer = randomBytes(32).toString("base64url");
  assert.equal(await controller.submit(bearer, fields), "retry");
  now += 60_000;
  assert.equal(await controller.submit(bearer, fields), "recorded");
  assert.equal(requests.length, 2);
  assert.ok(requests[0] === requests[1]);
  assert.equal(await controller.submit(bearer, fields), "invalid");
  assert.equal(requests.length, 2);
});

test("VEN-27-AC2/4: expired new writes roll back, exact replay still returns the appointment", async t => {
  let now = ten - 1;
  t.mock.method(Date, "now", () => now);
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "end", async () => {});
  const requestId = randomUUID(), appointmentId = randomUUID();
  const transactions: string[] = [];
  // Model the gateway's receipt for the first committed request only.
  t.mock.method(Client.prototype, "query", async (sql: string, params: unknown[]) => {
    if (sql === "ROLLBACK" || sql === "COMMIT") transactions.push(sql);
    if (!sql.includes("app.b095_vendor_propose")) return { rows: [] };
    const replayed = params[2] === requestId && transactions.includes("COMMIT");
    return { rows: [{ r: { status: "recorded", appointmentId, replayed } }] };
  });
  const token = randomBytes(32).toString("base64url");
  const send = (id: string) => POST(new Request("https://example.test/api/vendor-jobs/visit-propose", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, requestId: id, start: "2026-12-07T10:00:00+08:00" }),
  }));
  assert.deepEqual(await (await send(requestId)).json(), { status: "recorded", appointmentId, replayed: false });
  now = ten;
  const expired = await send(randomUUID());
  assert.equal(expired.status, 400);
  assert.deepEqual(await expired.json(), { status: "rejected_invalid" });
  now += 86400_000;
  assert.deepEqual(await (await send(requestId)).json(), { status: "recorded", appointmentId, replayed: true });
  assert.deepEqual(transactions, ["COMMIT", "ROLLBACK", "COMMIT"]);
});

test("only an ISO instant is accepted, so the app and the database compare the same moment", () => {
  const requestId = "00000000-0000-4000-8000-000000000001";
  for (const start of ["2026-12-22 10:00 UTC-08:00", "2026-12-22T10:00", "2026-12-22 10:00+08:00", "Dec 22 2026 10:00 +08:00"])
    assert.equal(parseProposeInput({ requestId, start, reason: null }), null, start);
  for (const start of ["2026-12-22T02:00:00.000Z", "2026-12-22T10:00:00+08:00"])
    assert.equal(parseProposeInput({ requestId, start, reason: null })?.start, start);
});
