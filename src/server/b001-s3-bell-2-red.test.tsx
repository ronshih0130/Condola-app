// TEN-60-AC7 / MGT-158-AC20 amendment, Round 22 Q4, R22-BELL-DOCCHECK.
// Base-compatible imports only; this file runs without a DB or any new helper.
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NotificationListV3 } from "../components/v3/notifications/notifications";
import { centerCopy } from "../i18n/lanes/notification-center";
import { ESIGN_CENTER_KINDS, type CenterKind, type CenterOpened } from "./notification-center";
import { sessionLanding } from "./b064-notification-landing";
import type { Session } from "./types";

const kind = "esign_document_checked" as CenterKind;
const version = "00000000-0000-4000-8000-000000000001";
const lease = "00000000-0000-4000-8000-000000000002";
const item = { recipient_id: version, kind, occurred_at: "2026-11-21T11:00:00Z", read_at: null,
  place: "信義路 2 樓", unit_label: null, org_timezone: "Asia/Taipei" };

test("R22-BELL-DOCCHECK: registered title and tenant/owner property・time row", () => {
  assert.equal((centerCopy("zh-TW").kinds as Record<string, string>)[kind], "證件已核對完成，請繼續簽署",
    "B001S3BELL2-RED: missing approved document-check bell title");
  assert.ok((ESIGN_CENTER_KINDS as readonly string[]).includes(kind));
  for (const party of ["t", "o"] as const) {
    const markup = renderToStaticMarkup(<NotificationListV3 page={{ items: [item], continuation: null }} locale="zh-TW" party={party}
      action="/api/notification-center/open" now={new Date("2026-11-21T12:00:00Z")} empty={null} />);
    assert.match(markup, /<span class="noti-title">證件已核對完成，請繼續簽署<\/span><span class="noti-sub">信義路 2 樓・1 小時前<\/span>/);
  }
});

test("TEN-60-AC7: reuses the authorized tenant/owner signing destination", async () => {
  const opened: CenterOpened = { item, destination: { kind: "esign", ref: version, lease, unit: null, room: null, property: null, month: null } };
  for (const kind of ["tenant", "owner"] as const) {
    const landing = await sessionLanding({ kind, leaseId: lease } as Session, opened, { billCursor: async () => { throw new Error("Unexpected billing read"); } });
    const url = new URL(landing.location, "https://example.invalid");
    assert.equal(url.pathname, kind === "tenant" ? "/t/lease" : `/o/leases/${lease}/esign`);
    assert.equal(url.searchParams.get("nk"), "esign_document_checked");
    if (kind === "tenant") assert.equal(landing.leaseCookie, lease);
  }
});
