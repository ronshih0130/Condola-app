import React from "react";
import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ReminderEvidenceLines, type ReminderEvidence } from "./reminder-evidence";
import { TenantOverviewView } from "./tenant-overview";
import { overviewFixture, id } from "./tenant-overview.fixtures";

test("MGT-181 suppressed reminder uses scheduled date and normal tone; failed wins and suppression outranks unsent", () => {
  assert.ok(overviewFixture.payments?.state === "ready");
  const month = overviewFixture.payments.months[0];
  const suppressed: ReminderEvidence = {
    invoiceId: "synthetic", leaseId: month.leaseId, month: month.month,
    kind: "rent_due", outcome: "suppressed_preference", acceptedAt: null, acceptedDate: null,
    scheduledDate: "2026-11-01", channels: [],
  };
  const sent: ReminderEvidence = { ...suppressed, invoiceId: "sent", outcome: "sent", acceptedAt: new Date("2026-11-03T00:00:00Z"), acceptedDate: "2026-11-03", channels: ["Email"] };
  const failed: ReminderEvidence = { ...suppressed, invoiceId: "failed", outcome: "no_channel" };
  const show = (evidence: ReminderEvidence[]) => renderToStaticMarkup(<ReminderEvidenceLines month={month} evidence={evidence} />);
  for (const evidence of [[sent, suppressed], [suppressed, sent]]) {
    const html = show(evidence);
    assert.match(html, /未發送提醒：租客已關閉通知。/);
    assert.match(html, /datetime="2026-11-01"/i);
    assert.doesNotMatch(html, /v3-wide-danger|已發送提醒/);
  }
  for (const evidence of [[failed, suppressed], [suppressed, failed]]) {
    const worst = show(evidence);
    assert.match(worst, /v3-wide-danger/);
    assert.match(worst, /無法發送提醒/);
    assert.doesNotMatch(worst, /未發送提醒：租客已關閉通知。/);
  }
  for (const outcome of ["pending", "not_sent"] as const) {
    const unsent = { ...suppressed, invoiceId: "unsent", outcome };
    for (const evidence of [[unsent, suppressed], [suppressed, unsent]]) {
      const html = show(evidence);
      assert.match(html, /未發送提醒：租客已關閉通知。/);
      assert.doesNotMatch(html, /v3-wide-danger|已發送提醒/);
    }
    assert.equal(show([unsent, sent]), "");
    assert.equal(show([sent, unsent]), "");
  }
});

test("PLT-55 AC11 tenant contact label appears only for action off", () => {
  assert.ok(overviewFixture.contact);
  for (const notificationOff of [true, false, undefined]) {
    const data = { ...overviewFixture, contact: { ...overviewFixture.contact, notificationOff } };
    const html = renderToStaticMarkup(<TenantOverviewView data={data} id={id} />);
    assert.equal(html.includes("通知：已關閉"), notificationOff === true);
  }
});

test("PLT-55 AC11 owner and vendor staff cards render only the read-only off label", async () => {
  const { createRequire } = await import("node:module");
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const { default: ts } = await import("typescript");
  const { makeT } = await import("../../../../i18n");
  const { contactNotificationCopy } = await import("../../../../i18n/lanes/notification-center");
  const t = makeT("zh-TW");
  const loadCard = (relative: string): Record<string, unknown> => {
    const file = resolve(relative);
    const require = createRequire(file);
    const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
    } }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", code)((name: string) => {
      if (name === "@/server/actions" || name === "@/server/vendor-link-actions") {
        return new Proxy({}, { get: () => () => undefined });
      }
      // Compile the owner's real phone field with the same automatic JSX runtime.
      if (name === "./phone-field") return loadCard("src/components/phone-field.tsx");
      return require(name);
    }, exports);
    return exports;
  };
  const OwnerForm = loadCard("src/components/owner-form.tsx").OwnerForm as typeof import("../../../owner-form").OwnerForm;
  const VendorDispatch = loadCard("src/components/vendor-dispatch.tsx").VendorDispatch as typeof import("../../../vendor-dispatch").VendorDispatch;
  for (const notificationOff of [false, true]) {
    const owner = renderToStaticMarkup(<OwnerForm t={t} action={() => undefined} ownerId="synthetic-owner"
      properties={[]} selected={[]} notificationLabel={notificationOff ? contactNotificationCopy["zh-TW"].off : ""} />);
    const vendor = renderToStaticMarkup(<VendorDispatch t={t} locale="zh-TW" calendar="gregorian" ticketId="synthetic-ticket"
      canDispatch={false} canConfirm={false} currency="TWD" selectedVendorId="" vendors={[]}
      job={{ jobId: "synthetic-job", vendorName: "Synthetic vendor", phone: "", window: "", expiresAt: "2026-11-01",
        link: "", linkOpen: false, reported: false, reportedCost: null, cost: "done", savedPayer: "undecided", savedCost: null, confirmed: false, revoked: false, expenseId: null, notificationOff }} />);
    for (const html of [owner, vendor]) {
      assert.equal(html.includes("通知：已關閉"), notificationOff);
      assert.doesNotMatch(html, /name="handoff(?:Action|Result)"/);
    }
  }
});
