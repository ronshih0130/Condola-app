import React from "react";
import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { renderToStaticMarkup } from "react-dom/server";
import type { Session } from "../../../../server/types";
import type { OverviewReach, TenantOverview } from "../../../../server/b3-tenant-one";
import { tenantsCopy } from "../../../../i18n/lanes/brand-v3-tenants";
import { reminderEvidenceCopy } from "../../../../i18n/lanes/notification-center";
import { TenantOverviewView } from "./tenant-overview";
import { ReminderEvidenceLines, type ReminderEvidence } from "./reminder-evidence";
import { overviewFixture, accountantFixture, id, lease, name, managerReach } from "./tenant-overview.fixtures";

// The LINE channel label and reminder copy come from the i18n lanes (demo.test.ts flags hardcoded product names in components).
const lineLabel = tenantsCopy("zh-TW").line;
const noChannel = reminderEvidenceCopy["zh-TW"].no_channel;

const due: ReminderEvidence = {
  invoiceId: "invoice", leaseId: "lease-id", month: "2026-11", kind: "rent_due",
  outcome: "sent", acceptedDate: "2026-11-03", acceptedAt: new Date("2026-11-02T18:00:00Z"), scheduledDate: "2026-11-01", channels: [lineLabel, "Email"],
};
const overdue: ReminderEvidence = {
  ...due, kind: "rent_overdue", outcome: "no_channel", acceptedDate: null, acceptedAt: null,
  scheduledDate: "2026-11-06", channels: [],
};
const render = (evidence: ReminderEvidence[], data: TenantOverview = overviewFixture) =>
  renderToStaticMarkup(<TenantOverviewView data={data} id={id} reminderEvidence={evidence} />);

test("MGT-181 AC1–AC4: matching unpaid month only, due/overdue separately, accepted channels and civil dates", () => {
  const html = render([overdue, due, { ...due, month: "2026-10" }, { ...due, leaseId: "other-lease" }]);
  assert.equal((html.match(/帳單到期提醒/g) ?? []).length, 1);
  assert.equal((html.match(/帳單逾期提醒/g) ?? []).length, 1);
  assert.ok(html.indexOf("帳單到期提醒") < html.indexOf("帳單逾期提醒"));
  assert.match(html, new RegExp(`已發送提醒（${lineLabel}、Email）`));
  assert.match(html, /datetime="2026-11-03"/i);
  assert.match(html, new RegExp(`v3-wide-danger[^>]*data-manager-status="${noChannel}"`));
  assert.match(html, /datetime="2026-11-06"/i);
  assert.doesNotMatch(html, /<button|<form|重新發送/);
  assert.deepEqual(html.match(/href="[^"]+"/g), render([]).match(/href="[^"]+"/g));
});

test("MGT-181 AC1/AC2: all unpaid statuses may show evidence; paid, stopped and unsent outcomes are hidden", () => {
  assert.ok(overviewFixture.payments?.state === "ready");
  const base = overviewFixture.payments.months[0];
  for (const status of ["partial", "overdue", "due_today", "future", "reported", "paid", "stopped"] as const) {
    const data: TenantOverview = { ...overviewFixture, payments: { ...overviewFixture.payments, months: [{ ...base, status }] } };
    assert.equal(render([due], data).includes("帳單到期提醒"), status !== "paid" && status !== "stopped");
  }
  assert.equal(render([{ ...due, outcome: "pending" }, { ...overdue, outcome: "not_sent" }]), render([]));
  assert.match(render([{ ...due, channels: ["Email"] }]), /已發送提醒（Email）/);
  assert.match(render([{ ...due, channels: [lineLabel] }]), new RegExp(`已發送提醒（${lineLabel}）`));
});

test("MGT-181: one no-channel line wins over a sent bill of the same kind and month", () => {
  for (const kind of ["rent_due", "rent_overdue"] as const) {
    const sent = { ...due, kind };
    const failed = { ...overdue, kind, invoiceId: "failed-invoice" };
    for (const evidence of [[sent, failed], [failed, sent]]) {
      const html = render(evidence);
      assert.equal((html.match(/class="v3-tenant-reminder"/g) ?? []).length, 1);
      assert.match(html, new RegExp(noChannel));
      assert.match(html, /datetime="2026-11-06"/i);
      assert.doesNotMatch(html, /已發送提醒|datetime="2026-11-03"/i);
    }
  }
});

test("MGT-181: pending or not-sent bills hide sent evidence of the same kind and month", () => {
  for (const kind of ["rent_due", "rent_overdue"] as const) {
    for (const outcome of ["pending", "not_sent"] as const) {
      const sent = { ...due, kind, channels: [lineLabel] };
      const unsent = { ...overdue, kind, outcome, invoiceId: "unsent-invoice" };
      for (const evidence of [[sent, unsent], [unsent, sent]]) {
        const html = render(evidence);
        assert.doesNotMatch(html, /已發送提醒|class="v3-tenant-reminder"/);
      }
    }
  }
});

test("MGT-181: no-channel remains visible alongside pending or not-sent bills", () => {
  for (const outcome of ["pending", "not_sent"] as const) {
    const unsent = { ...overdue, outcome, invoiceId: "unsent-invoice" };
    for (const evidence of [[overdue, unsent], [unsent, overdue]]) {
      const html = render(evidence);
      assert.equal((html.match(/class="v3-tenant-reminder"/g) ?? []).length, 1);
      assert.match(html, new RegExp(noChannel));
    }
  }
});

test("MGT-181: equal sent outcomes choose latest acceptance and only its channels, with invoice ID breaking ties", () => {
  const latest = { ...due, invoiceId: "a-latest", acceptedAt: new Date("2026-11-08T18:00:00Z"), acceptedDate: "2026-11-09", channels: ["Email"] };
  const tied = { ...latest, invoiceId: "z-latest", channels: [lineLabel] };
  for (const evidence of [[due, latest], [latest, due], [tied, latest], [latest, tied]]) {
    const html = render(evidence);
    assert.equal((html.match(/class="v3-tenant-reminder"/g) ?? []).length, 1);
    assert.match(html, /已發送提醒（Email）/);
    assert.match(html, /datetime="2026-11-09"/i);
    assert.doesNotMatch(html, new RegExp(`已發送提醒（${lineLabel}|datetime="2026-11-03"`, "i"));
  }
});

test("MGT-181 G4: English reminder copy renders both outcomes with localized channels and danger tone", () => {
  assert.ok(overviewFixture.payments?.state === "ready");
  const month = overviewFixture.payments.months[0];
  const html = renderToStaticMarkup(<ReminderEvidenceLines month={month} evidence={[due, overdue]} locale="en" />);
  assert.match(html, /Bill due reminder/);
  assert.match(html, new RegExp(String.raw`Reminder sent \(${lineLabel}, Email\)`));
  assert.match(html, /Overdue bill reminder/);
  assert.match(html, new RegExp(`v3-wide-danger[^>]*>.*${reminderEvidenceCopy.en.no_channel.replaceAll("'", "(?:&#x27;|')").replace(".", String.raw`\.`)}`));
});

test("MGT-181 AC5: page uses the tenant ID and existing payment reach; org-local acceptance date; logged errors and co-tenant empty evidence preserve bills", async () => {
  const file = resolve("src/components/v3/m/tenants/tenant-one-page.tsx");
  const load = createRequire(file);
  const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  let overview: TenantOverview = overviewFixture;
  let fail = false;
  let announce = false;
  const reads: Array<[Session, string]> = [];
  const errors: Array<[string, unknown]> = [];
  const readError = new Error("synthetic read failure");
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((module: string) => {
    if (module === "../../../../server/b3-tenant-one") return {
      tenantOverview: async (_session: Session, _id: string, deps: { onReach: (reach: OverviewReach) => void }) => {
        if (announce) deps.onReach(managerReach);
        return overview;
      },
      tenantReminderEvidence: async (session: Session, contactId: string) => {
        reads.push([session, contactId]);
        if (fail) throw readError;
        // 23:59 on November 2 in Los Angeles, already November 3 in Taipei.
        return contactId === id ? [{ ...due, acceptedAt: new Date("2026-11-03T07:59:00Z") }] : [];
      },
    };
    if (module === "../../../../server/paper-contract-ui") return {
      paperDateContext: async () => ({ timezone: "America/Los_Angeles", today: "2026-11-02" }),
    };
    if (module === "../../../../server/errors") return {
      ...load(module), logServerError: (tag: string, error: unknown) => errors.push([tag, error]),
    };
    return load(module);
  }, exports);
  const page = exports.TenantOneV3Page as typeof import("./tenant-one-page").TenantOneV3Page;
  const session: Session = { kind: "staff", role: "manager", locale: "zh-TW", orgId: "org", liveOrgId: "org", userId: "user",
    sessionId: "session", name: "synthetic", email: "", environment: "live", leaseId: null, calendar: "gregorian" };
  for (const role of ["admin", "manager", "accountant"] as const) {
    overview = role === "accountant" ? accountantFixture : overviewFixture;
    const actor = { ...session, role };
    const html = renderToStaticMarkup(await page({ session: actor, id }));
    assert.match(html, /帳單到期提醒/);
    assert.match(html, /datetime="2026-11-02"/i);
    assert.doesNotMatch(html, /datetime="2026-11-03"/i);
    assert.deepEqual(reads.pop(), [actor, id]);
  }
  overview = { ...overviewFixture, id: "co-tenant" };
  const coTenant = renderToStaticMarkup(await page({ session, id: "co-tenant" }));
  assert.doesNotMatch(coTenant, /帳單到期提醒/);
  assert.match(coTenant, /部分已繳/);
  assert.deepEqual(reads.pop(), [session, "co-tenant"]);
  overview = overviewFixture;
  fail = true;
  const failure = renderToStaticMarkup(await page({ session, id }));
  assert.match(failure, /部分已繳/);
  assert.doesNotMatch(failure, /帳單到期提醒|目前無法載入|synthetic read failure/);
  assert.deepEqual(reads.pop(), [session, id]);
  assert.deepEqual(errors.splice(0), [["b3_tenant_reminder_evidence", readError]]);
  overview = { state: "ready", id, name, lease };
  const maintenance = renderToStaticMarkup(await page({ session: { ...session, role: "maintenance" }, id }));
  assert.doesNotMatch(maintenance, /繳款|帳單到期提醒/);
  assert.deepEqual(reads, []);
  assert.ok(overviewFixture.payments?.state === "ready");
  overview = { ...overviewFixture, payments: { ...overviewFixture.payments, months: overviewFixture.payments.months.filter(month => month.status === "paid") } };
  assert.doesNotMatch(renderToStaticMarkup(await page({ session, id })), /帳單到期提醒/);
  assert.deepEqual(reads, []);

  // The normal admitted Suspense branch must also preserve the bill on failure.
  overview = overviewFixture;
  announce = true;
  const element = await page({ session, id });
  const suspense = React.Children.toArray(element.props.children).find(child => React.isValidElement(child) && child.type === React.Suspense);
  assert.ok(React.isValidElement<{ children: React.ReactNode }>(suspense));
  const body = suspense.props.children;
  if (!React.isValidElement<Record<string, unknown>>(body)) assert.fail("the Suspense child is an element");
  const bodyProps = body.props;
  const renderBody = body.type as (props: typeof bodyProps) => Promise<React.ReactElement>;
  assert.doesNotMatch(renderToStaticMarkup(await renderBody(bodyProps)), /帳單到期提醒|目前無法載入/);
  assert.deepEqual(reads.pop(), [session, id]);
  assert.deepEqual(errors.splice(0), [["b3_tenant_reminder_evidence", readError]]);
  fail = false;
  const bodyHtml = renderToStaticMarkup(await renderBody(body.props));
  assert.match(bodyHtml, /帳單到期提醒/);
  assert.match(bodyHtml, /datetime="2026-11-02"/i);
  assert.doesNotMatch(bodyHtml, /datetime="2026-11-03"/i);
  assert.deepEqual(reads.pop(), [session, id]);
});
