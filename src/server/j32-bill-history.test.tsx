import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BillHistoryPanel } from "../components/v3/m/money/bill-history";
import { parseRecordHistory } from "./b076-record-history";
import type { Session } from "./types";

const session: Session = { kind: "staff", role: "accountant", orgId: "org", liveOrgId: "org", userId: "user", sessionId: "session",
  name: "Synthetic", email: "", locale: "zh-TW", environment: "live", calendar: "gregorian", leaseId: null };
const props = { session, invoiceId: "00000000-0000-4000-8000-000000000001", place: "民生 3F", bill: "12 月帳單",
  closeHref: "/m/payments?month=2026-12&tab=all", historyHref: "/m/payments?month=2026-12&tab=all&billLog=00000000-0000-4000-8000-000000000001" };
const format = (data: React.ComponentProps<typeof BillHistoryPanel>["data"]) => renderToStaticMarkup(<BillHistoryPanel {...props} data={data} />);
test("MGT-136-AC1: R11/R5 panel title, close, skeleton, tone-r16 error, OFF", () => {
  assert.equal(format({ state: "off" }), "");
  const skeleton = format({ state: "loading" });
  assert.match(skeleton, /看紀錄・民生 3F 12 月帳單/);
  assert.match(skeleton, /關閉/);
  assert.match(skeleton, /v3-audit-skeleton/);
  const failed = format({ state: "unavailable" });
  assert.match(failed, /目前無法載入，請再試一次。/);
  assert.match(failed, /再試一次<\/a>/);
  assert.match(failed, /billLog=/);
});
test("MGT-136-AC1: approved C event line, invoice status change, masked accountant reason, newest first", () => {
  const row = { id: "2", occurredAt: "2026-12-06T10:00:00Z", at: "2026/12/06 18:00", table: "invoices", action: "update",
    event: "j32_first_bill_deposit_ambiguous", actorKind: "staff", actorRole: "manager", actorName: "王怡君", changes: [], other: false, reason: null };
  const parsed = parseRecordHistory({ kind: "invoice", projection: "accountant", currency: "TWD", rows: [row, { ...row, id: "1", event: null,
    changes: [{ field: "invoices.status", from: "open", to: "void" }], reason: "Synthetic correction 0912345678" }], next: null }, "invoice", "accountant")!;
  const html = format({ state: "ready", ...parsed });
  assert.match(html, /此租約已有押金紀錄，未自動記錄收到押金，請到押金頁確認。/);
  assert.match(html, /已作廢/);
  assert.match(html, /Synthetic correction.*•/);
  assert.doesNotMatch(html, /0912345678/);
  assert.ok(html.indexOf("此租約已有押金紀錄") < html.indexOf("已作廢"));
});

test("MGT-136-AC1: invoice history continuation, retry cursor and formatted changes", () => {
  const row = { id: "42", occurredAt: "2026-12-06T10:00:00Z", at: "2026/12/06 18:00", table: "invoices", action: "update",
    event: null, actorKind: "staff", actorRole: "manager", actorName: "王怡君", other: true, reason: null,
    changes: [{ field: "invoices.total_minor", from: "100000", to: "200000" },
      { field: "invoices.paid_minor", from: "30000", to: "50000" },
      { field: "invoices.due_date", from: "2026-12-10", to: "2026-12-15" }] };
  const parsed = parseRecordHistory({ kind: "invoice", projection: "accountant", currency: "TWD", rows: [row, { ...row, id: "41", changes: [] }], next: "41" }, "invoice", "accountant")!;
  const html = format({ state: "ready", ...parsed });
  assert.match(html, /NT\$1,000[^<]*NT\$2,000/);
  assert.match(html, /NT\$300[^<]*NT\$500/);
  assert.match(html, /2026年12月10日[^<]*2026年12月15日/);
  assert.equal((html.match(/其他欄位/g) ?? []).length, 2);
  assert.ok(html.includes(props.historyHref.replaceAll("&", "&amp;") + "&amp;billAfter=41"));
  const retry = renderToStaticMarkup(<BillHistoryPanel {...props} after="42" data={{ state: "unavailable" }} />);
  assert.ok(retry.includes(props.historyHref.replaceAll("&", "&amp;") + "&amp;billAfter=42"));
});
