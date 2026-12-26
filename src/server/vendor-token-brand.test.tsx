import { withoutCopyC2Edits } from "./copy-limits-reviewed-edits";
import assert from "node:assert/strict";
import { VENDOR_LAST_ON_SQL } from "./vendor-line";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as i18n from "../i18n";
import * as notificationCopy from "../i18n/lanes/notification-center";
import * as linkCopy from "../i18n/lanes/vendor-link";
import * as relayCopy from "../i18n/lanes/brand-v3-party-relay";
import * as rules from "./vendor-repair-rules";
import { estimateDay } from "../lib/b066-estimate";
import { VendorCaseView } from "../components/v3/vendor/vendor-case";
import { VendorTokenShell } from "../components/v3/vendor/token-shell";
import { VendorLineDone, VendorLineSection } from "../components/v3/vendor/line-connect";
import { vendorLineReturn } from "../lib/vendor-line-return";
import * as cookieNames from "../lib/cookie-names";
import { statusKey } from "../components/ui";
import type { VendorVisit } from "./b095-vendor-visit";
import type { VendorReopenFacts } from "./b097-vendor-close";
import type { VendorJobPage } from "./vendor-repair";
import { NotificationCenter, NotificationCenterBusy } from "../components/notification-center";
import { TokenNotificationSignIn } from "../components/v3/notifications/preferences";
import type { CenterAdmission, CenterPage } from "./notification-center";
import type { VendorTokenBrand } from "./vendor-token-brand";

const requireHere = createRequire(import.meta.url);
const source = (path: string) => readFileSync(path, "utf8");
function compile(text: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name === "next/link") name = "@/components/link"; // Historical source uses the original module.
    if (name in mocks) return mocks[name];
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked dependency (including any history reader): ${name}`);
  }, exports);
  return exports;
}
const token = Buffer.alloc(32, 1).toString("base64url");
const context: VendorTokenBrand = { name: "Vendor A", company: "Company A", property: "Property A", status: "assigned", accounts: true };
const job: VendorJobPage = { title: "This job only", description: "Description", address: "Address A", place: "Unit A", window: "Monday", currency: "TWD", reported: false,
  issuePhotos: [{ id: "issue-photo", name: "issue.jpg" }], donePhotos: [{ id: "done-photo", name: "done.jpg" }],
  // Spec-Change: VEN-01, the loader always says whether staff shared the repair.
  vendorLink: { capability: "write", sharingApproved: true, typeFields: [] } };
const pageSource = source("src/app/v/[token]/page.tsx");
const legacyNotificationSource = execFileSync("git", ["show", "3e87c93:src/components/notification-center-entry.tsx"], { encoding: "utf8" });
const baseline = execFileSync("git", ["show", "3e87c93:src/app/v/[token]/page.tsx"], { encoding: "utf8" });

type Scenario = { admission?: "enabled" | "busy" | "disabled" | "denied"; enabled?: boolean; v2?: boolean; locale?: i18n.Locale; job?: VendorJobPage | null; state?: Record<string, unknown> | null; line?: boolean; match?: boolean; vendorCase?: unknown; visit?: VendorVisit; visitWaits?: boolean; vendorPhone?: { phone: string } | null; reopenFacts?: VendorReopenFacts; renderCase?: boolean };
function page(text: string, scenario: Scenario) {
  const locale = scenario.locale ?? "zh-TW";
  const v2 = scenario.v2 ?? false;
  const calls: string[] = [];
  const details = compile(source("src/components/vendor-link-details.tsx"), {
    "@/server/brand-v2": { brandV2Enabled: () => v2 }, "@/i18n/lanes/vendor-link": linkCopy,
  });
  const notificationEntry = compile(text === baseline
    ? legacyNotificationSource
    : source("src/components/notification-center-entry.tsx"), {
    "@/components/link": { default: ({ prefetch, ...props }: React.ComponentProps<"a"> & { prefetch?: boolean }) => {
      assert.equal(prefetch, false); return <a {...props} />;
    } },
    "@/i18n/lanes/notification-center": notificationCopy,
    "@/server/notification-center": { centerVendorAdmission: async (value: string) => {
      assert.equal(value, token); return scenario.admission ?? "disabled";
    } },
  });
  async function resolveEntries(node: React.ReactNode): Promise<React.ReactNode> {
    if (Array.isArray(node)) return Promise.all(node.map(resolveEntries));
    if (!React.isValidElement(node)) return node;
    const element = node as React.ReactElement<{ children?: React.ReactNode }>;
    if (element.type === notificationEntry.VendorNotificationCenterEntry) {
      return (notificationEntry.VendorNotificationCenterEntry as (props: unknown) => Promise<React.ReactNode>)(element.props);
    }
    if (!("children" in element.props)) return element;
    const children = await resolveEntries(element.props.children);
    return Array.isArray(children) ? React.cloneElement(element, undefined, ...children)
      : React.cloneElement(element, undefined, children);
  }
  const mocks = {
    "@/i18n": i18n, "@/i18n/lanes/vendor-link": linkCopy, "@/i18n/lanes/brand-v3-party-relay": relayCopy,
    "@/components/v3/vendor/token-shell": { VendorTokenShell }, "@/components/v4/vendor-job-route": {},
    "@/components/v3/vendor/line-match-entry": { VendorLineMatchEntry: () => <aside data-testid="line-match-entry" /> },
    "@/server/vendor-token-brand": { vendorTokenBrand: async (value: string, shared: boolean) => {
      assert.equal(value, token); calls.push(`brand:${shared}`); return scenario.enabled ? { ...context, property: shared ? context.property : "" } : null;
    } },
    "@/server/vendor-repair": { loadVendorJob: async (value: string) => { assert.equal(value, token); calls.push("job"); return scenario.job === undefined ? job : scenario.job; } },
    "@/server/vendor-job": { resolveVendorJobState: async (value: string) => { assert.equal(value, token); calls.push("state"); return scenario.state ?? null; } },
    "@/server/brand-v2": { brandV2Enabled: () => v2 },
    "@/server/session": { requestPrefs: async () => ({ locale }) },
    "@/server/line/vendor-entry": { vendorLineEntryEnabled: async (_token: string, match = false) => { calls.push(match ? "line-match" : "line"); return match ? scenario.match ?? false : scenario.line ?? false; } },
    // Spec-Change: VEN-33, the 3.0 case asks once for the vendor's LINE. Nothing to say here, so nothing is drawn.
    "@/server/line/vendor-connect": { vendorJobLine: async (value: string, session: string | undefined, just: boolean) => {
      assert.deepEqual([value, session, just], [token, undefined, false]); calls.push("line-state"); return { state: "none" };
    } },
    "@/components/v3/vendor/line-connect": { VendorLineDone, VendorLineSection }, "@/lib/vendor-line-return": { vendorLineReturn },
    "@/lib/cookie-names": cookieNames, "next/headers": { cookies: async () => ({ get: () => undefined }) },
    "@/components/notification-center-entry": notificationEntry,
    "@/components/vendor-link-details": details,
    "@/components/ticket-photos": { TicketPhotoUpload: (props: { inputTestId: string; signPath: string; confirmPath: string; extra: { token: string } }) => {
      assert.equal(props.extra.token, token);
      return <div data-testid={props.inputTestId} data-sign={props.signPath} data-confirm={props.confirmPath} id={React.useId()} />;
    } },
    "@/components/ui": { statusKey, ErrorBanner: ({ error }: { error?: string }) => error ? <p role="alert">{error}</p> : null },
    "@/server/actions": { actionVendorReport: "/existing-vendor-report" },
    // B-105: the case loader answers null (vendor_job_v3 OFF) unless a scenario supplies a case.
    "@/server/b105-vendor-case": { loadVendorCase: async (value: string) => { assert.equal(value, token); calls.push("case"); return scenario.vendorCase ?? null; },
      vendorCaseStage: (value: { decision: string | null }) => value.decision === "accepted" ? "open" : "accept",
      // B-097: the 回報完工 stage flag; these scenarios have no 處理前 photo.
      vendorCaseReportReady: () => false },
    // B095 OFF for these parity scenarios; do not hit a real database.
    "@/server/b095-vendor-visit": { loadVendorVisit: async (value:string) => {
      assert.equal(value,token); return scenario.visit ?? null;
    }, vendorVisitWaits: async (value: string) => { assert.equal(value, token); return scenario.visitWaits ?? false; } },
    "@/server/b097-vendor-close": { loadVendorReopenFacts: async (value: string) => {
      assert.equal(value, token); calls.push("reopen-facts"); return scenario.reopenFacts ?? null;
    } },
    "@/server/b098-vendor-phone": { vendorTenantPhone: async (value: string) => {
      assert.equal(value, token); calls.push("reopen-phone"); return scenario.vendorPhone ?? null;
    } },
    // B-066: the estimate props from the same case read; these scenarios add none.
    "@/server/b066-estimate-versions": { b066CaseProps: () => ({}) },
    // PLT-52-AC9: the relay read; these scenarios draw none.
    "@/server/b3-vendor-case-relay": { loadVendorCaseRelay: async () => null, relayForPage: () => null },
    "@/lib/b066-estimate": { estimateDay },
    "@/components/v3/vendor/vendor-case": { VendorCaseView: scenario.renderCase || scenario.reopenFacts ? VendorCaseView
      : (props: { stage: string; heading: string; company: string }) => <section data-testid="vendor-case" data-stage={props.stage}>{props.heading}|{props.company}</section> },
    "./vendor-job-controls": { VendorJobControls: ({ children }: { children: React.ReactNode }) => <section data-testid="appointment-controls">{children}</section> },
    "./vendor-line-entry": { VendorLineEntry: () => <aside data-testid="line-entry" /> },
  };
  const render = compile(text, mocks).default as (props: { params: Promise<{token: string}>; searchParams: Promise<{error?: string}> }) => Promise<React.ReactNode>;
  return { calls, async html() { return renderToStaticMarkup(await resolveEntries(await render({ params: Promise.resolve({ token }), searchParams: Promise.resolve({ error: "existing-error" }) }))); } };
}

test("RM-REOPEN: 07:30 Asia/Taipei renders the property-local M/D when the visit read is null", async () => {
  const fixture: VendorJobPage = { ...job, vendorLink: { capability: "write", sharingApproved: true, typeFields: [] } };
  const current = page(pageSource, { enabled: true, job: fixture, vendorCase: { state: "ready",
    value: { decision: "accepted", company: "安居物業", scheduledOn: null, ownerWaitVersion: null, estimates: false } },
  reopenFacts: { date: "2026-12-01T23:30:00Z", reason: "仍漏水", timezone: "Asia/Taipei" } });
  assert.match(await current.html(), /<h1>安居物業已於 12\/2 重開本案：仍漏水<\/h1>/);
  assert.ok(current.calls.includes("reopen-facts"));
});

test("VEN-29-AC6: after a reopen the vendor's page offers no time until the tenant has chosen again", async () => {
  const fixture: VendorJobPage = { ...job, vendorLink: { capability: "write", sharingApproved: true, typeFields: [] } };
  const none: VendorVisit = { choice: null, state: "none", start: null, slots: [], phoneAgreed: false, timezone: "Asia/Taipei", blocker: "no_choice" };
  const shown = (over: Partial<Scenario>) => page(pageSource, { enabled: true, job: fixture, vendorPhone: { phone: "0900000000" }, visitWaits: true, visit: none,
    vendorCase: { state: "ready", value: { decision: "accepted", company: "安居物業", scheduledOn: null, ownerWaitVersion: null, estimates: false } },
    reopenFacts: { date: "2026-12-01T23:30:00Z", reason: "仍漏水", timezone: "Asia/Taipei" }, ...over }).html();
  const waits = "本案已重開。租客確認方便的時段後，即可再約時間。";
  // Also while an estimate comes first, and when the visit can't be read because the work is not allowed yet.
  for (const visit of [none, { ...none, blocker: "no_version" as const }, undefined]) {
    const html = await shown({ visit });
    assert.match(html, /<h1>安居物業已於 12\/2 重開本案：仍漏水<\/h1>/);
    assert.ok(html.includes(`<p role="status">${waits}</p>`));
    assert.doesNotMatch(html.replace(waits, ""), /b095-case-visit|\/time"|約時間/);
  }
  assert.ok((await shown({ locale: "en" })).includes("This repair was reopened. You can offer a time once the tenant has confirmed new times."));
  // The tenant answered: the button is back and the sentence is gone. An answer between the two reads counts too.
  for (const visitWaits of [false, true]) {
    const html = await shown({ visitWaits, visit: { ...none, choice: "home", slots: ["weekend"], blocker: null } });
    assert.match(html, /data-testid="b095-case-visit">約時間<\/a>/);
    assert.ok(!html.includes(waits));
  }
});

test("OFF parity: actual page serialization is byte-identical to 3e87c93, including photo useId and all existing states", async () => {
  const states = [null, { locked: true }, { locked: false, requestId: "request", versionId: "version", currentEvent: "vendor_completion_submitted" }];
  const reported = [false, true].map(checked => ({ ...job, reported: true, costSent: { company: "安居物業", checked } }));
  const jobs: VendorJobPage[] = [job, ...reported,
    ...[true, false].flatMap(sharingApproved => (["write", "read_only"] as const).map(capability => ({
      ...job, vendorLink: { capability, sharingApproved, typeFields: [{ key: "fixture", label: "Type", value: "Existing field" }] },
    }))),
  ];
  let comparisons = 0;
  for (const locale of ["zh-TW", "en"] as const) for (const v2 of [false, true]) for (const fixture of jobs) for (const state of states) for (const line of [false, true]) for (const admission of ["enabled", "busy", "disabled", "denied"] as const) {
    const scenario = { job: fixture, locale, v2, state, line, admission, enabled: false };
    // Spec-Change: MGT-218-AC9 (for all repairs, 2026-12-22): one sentence differs, after the report. It named 屋主支出, now the company and
    // whether it has checked the cost. Every other byte is the old page's; two reported jobs are compared, not one.
    // The old sentence is no longer in the catalogs, so the old page shows its key.
    const was = await page(baseline, scenario).html(), old = "i_vendor_sent";
    assert.equal(was.split(old).length - 1, fixture.costSent && !state?.locked ? 1 : 0);
    assert.equal(await page(pageSource, scenario).html(), fixture.costSent ? was.replace(old, relayCopy.vendorCostLine(locale, fixture.costSent)) : was); comparisons++;
  }
  assert.equal(comparisons, 672);
});

test("invalid / expired / revoked / unshared-invalid token response stays identical and never asks for brand", async () => {
  for (const fixture of [null, { ...job, vendorLink: { capability: "invalid" as const, sharingApproved: false, typeFields: [] } }]) {
    const current = page(pageSource, { enabled: true, job: fixture });
    assert.equal(await current.html(), await page(baseline, { job: fixture }).html());
    assert.deepEqual(current.calls, ["job"]);
  }
});

test("ON: exact token job only; existing photo, report and appointment forms survive with their original write boundaries", async () => {
  const current = page(pageSource, { enabled: true, state: { locked: false, requestId: "request", versionId: "version" } });
  const html = await current.html();
  // B101 adds a read-only match gate on the ON branch; the legacy/OFF snapshot is unchanged.
  // Spec-Change: VEN-01, a shared link always asks for the case first.
  assert.deepEqual(current.calls, ["job", "brand:true", "case", "state", "line-match"]);
  for (const marker of ["v-token-v3", "vendor-issue-photo", "vendor-done-photo", "vendor-photo", "vendor-submit", "vendor-propose", "vendor-reject", "vendor-complete"]) assert.ok(html.includes(`data-testid="${marker}"`), marker);
  for (const path of ["/existing-vendor-report", "/api/vendor-job-response", "/api/vendor-job-completion", "/api/vendor-jobs/photos/sign", "/api/vendor-jobs/photos/confirm"]) assert.ok(html.includes(path));
  assert.match(html, /name="requestId" value="request"/); assert.match(html, /name="versionId" value="version"/);
  assert.match(html, /existing-error/);
  assert.doesNotMatch(html, /legacy-notifications|line-entry|href="\/login|Other job|History job/);
});

test("ON token page: no header bell and 通知 links to the token notifications page (VEN-16-AC6 / PLT-55-AC13)", async () => {
  // Spec-Change: hub 07-brand/brand-3.0-1113/stories.md § Round 10 batch 2 (VEN-16-AC6, Q33) and Grill 5 = A
  // (10-product/workbench-four-party-1112/screens.md:107): the header has no bell.
  // Spec-Change: PLT-55-AC13, CoS 12/19 (66c704db): the notification tab opens the token page;
  // the other two tabs retain their sheet, and the legacy entry stays as before.
  for (const admission of ["enabled", "busy", "disabled", "denied"] as const) {
    for (const fixture of [job, ...[false, true].flatMap(sharingApproved =>
      (["write", "read_only"] as const).map(capability => ({ ...job, vendorLink: { capability, sharingApproved, typeFields: [] } })))]) {
      const legacy = await page(baseline, { admission, job: fixture }).html();
      const html = await page(pageSource, { admission, job: fixture, enabled: true }).html();
      const legacyHref = legacy.match(/data-testid="notification-center-entry" href="([^"]+)"/)?.[1];
      if ((!fixture.vendorLink || fixture.vendorLink.sharingApproved) && (admission === "enabled" || admission === "busy")) assert.equal(legacyHref, `/v/${encodeURIComponent(token)}/notifications`);
      else assert.equal(legacyHref, undefined);
      assert.doesNotMatch(html, /class="v-token-bell"/);
      assert.equal((html.match(/aria-haspopup="dialog"/g) ?? []).length, 2);
      assert.equal(html.split(`href="/v/${encodeURIComponent(token)}/notifications"`).length, 2);
      assert.match(html, /<nav class="v-token-tabs"[^>]*>.*<a href="[^"]*\/notifications">.*<span>通知<\/span><\/a><\/nav>/);
    }
  }
});

test("ON enhanced sharing and approval locks preserve all original capability restrictions", async () => {
  for (const sharingApproved of [false, true]) for (const capability of ["write", "read_only"] as const) for (const locked of [false, true]) {
    const current = page(pageSource, { enabled: true, job: { ...job, ...(sharingApproved ? {} : { title: "", address: "", description: "", window: "", issuePhotos: [], donePhotos: [] }), vendorLink: { capability, sharingApproved, typeFields: [] } }, state: { locked } });
    const html = await current.html();
    const canWrite = sharingApproved && capability === "write" && !locked;
    assert.equal(html.includes('data-testid="vendor-submit"'), canWrite);
    assert.equal(html.includes('>回報進度</a>'), canWrite);
    if (!sharingApproved) assert.doesNotMatch(html, /Property A|Address A|This job only|vendor-photo/);
    if (!sharingApproved || capability === "read_only") assert.ok(!current.calls.includes("state"));
  }
});

test("VEN-29-AC4a: above 「送出回報」 and 「完工回報」 stands how many after photos go along, and nowhere else", async () => {
  const texts = {
    "zh-TW": { 1: "1 張處理後照片會一起送出，之後無法移除。", 3: "3 張處理後照片會一起送出，之後無法移除。" },
    en: { 1: "1 after photo will be sent with this and can't be removed afterwards.", 3: "3 after photos will be sent with this and can't be removed afterwards." },
  } as const;
  const state = { locked: false, currentEvent: "none", requestId: "r", versionId: "v" };
  const link: NonNullable<VendorJobPage["vendorLink"]> = { capability: "write", sharingApproved: true, typeFields: [] };
  for (const enabled of [true, false]) for (const v2 of [true, false]) for (const locale of ["zh-TW", "en"] as const) {
    const draw = async (extra: Partial<VendorJobPage>, current: Record<string, unknown> | null = state) =>
      (await page(pageSource, { enabled, v2, locale, job: { ...job, vendorLink: link, ...extra }, state: current }).html()).replace(/&#x27;/g, "'");
    const count = (html: string) => html.split('data-testid="vendor-photos-go"').length - 1;
    for (const n of [1, 3] as const) {
      const html = await draw({ unsentPhotos: n });
      const line = `<p data-testid="vendor-photos-go">${texts[locale][n]}</p>`;
      assert.equal(html.split(line).length, 3, "above both buttons");
      assert.match(html.slice(html.indexOf(line) + line.length), /^<button[^>]*data-testid="vendor-submit"/);
      assert.match(html.slice(html.lastIndexOf(line) + line.length), /^<button[^>]*data-testid="vendor-complete"/);
    }
    assert.equal(count(await draw({})), 0, "no photo waits");
    assert.equal(count(await draw({ unsentPhotos: 1 }, null)), 1, "no estimate: only the cost");
    assert.equal(count(await draw({ unsentPhotos: 1, reported: true }, null)), 0, "reported: no step left");
    assert.equal(count(await draw({ unsentPhotos: 1 }, { ...state, locked: true })), 0, "waiting for the owner: neither step can be taken");
    assert.equal(count(await draw({ unsentPhotos: 1, vendorLink: { ...link, capability: "read_only" } })), 0, "reading only");
    // The steps that don't finish the job, a time and a decline, say nothing.
    const html = await draw({ unsentPhotos: 1 });
    for (const step of ["vendor-propose", "vendor-reject"]) assert.doesNotMatch(html.slice(0, html.indexOf(`data-testid="${step}"`)).split("<form").at(-1)!, /vendor-photos-go/);
  }
});

test("VEN-29-AC4a: when no step is left that would send a photo, the sentence stands where the upload was", async () => {
  const link: NonNullable<VendorJobPage["vendorLink"]> = { capability: "write", sharingApproved: true, typeFields: [] };
  const texts = { "zh-TW": "此工單已回報，無法再新增照片。如需補照片，請聯絡安居物業。",
    en: "This work order has been reported, so no more photos can be added. To add photos, please contact 安居物業." } as const;
  for (const enabled of [true, false]) for (const v2 of [true, false]) for (const locale of ["zh-TW", "en"] as const) {
    const draw = (extra: Partial<VendorJobPage>) => page(pageSource, { enabled, v2, locale, job: { ...job, vendorLink: link, ...extra } }).html();
    const over = await draw({ reported: true, photosOver: "安居物業" });
    assert.equal(over.split(`<p data-testid="vendor-photos-over">${texts[locale]}</p>`).length, 2);
    assert.doesNotMatch(over, /data-testid="vendor-photo"/);
    // Something is still to be sent (or 「重開」 made it so): the upload, and no sentence.
    for (const extra of [{}, { reported: true }]) {
      const open = await draw(extra);
      assert.match(open, /data-testid="vendor-photo"/); assert.doesNotMatch(open, /vendor-photos-over/);
    }
  }
});

test("server brand reader: org comes only from bearer gateway; exact job/org/ticket joins, no list or writes", async () => {
  const sql: { query: string; params: unknown[] }[] = []; const flags: string[] = [];
  let enabled = true; let admitted = true; let disappear = false;
  const reader = compile(source("src/server/vendor-token-brand.ts"), {
    "./db": { svc: async (actor: unknown, work: (client: unknown) => unknown) => { assert.equal(actor, null); return work({ query: async (query: string, params: unknown[]) => {
      sql.push({ query, params });
      assert.ok(query.trim().startsWith("SELECT"));
      if (query.includes("AS property")) {
        assert.deepEqual(params, [rules.hashVendorToken(token), "job-a", "org-a", "ticket-a", true]);
        assert.match(query, /WHERE j.job_id = \$2 AND j.org_id = \$3 AND j.ticket_id = \$4/);
        assert.match(query, /p.org_id = t.org_id/); assert.match(query, /t.org_id = j.org_id/);
        return { rows: disappear ? [] : [context] };
      }
      assert.deepEqual(params, [rules.hashVendorToken(token)]);
      return { rows: admitted ? [{ job_id: "job-a", org_id: "org-a", ticket_id: "ticket-a" }] : [] };
    } }); } },
    "./brand-v4": { brandV4EnabledForOrg: async () => false },
    "./brand-v3": { brandV3EnabledForOrg: async (org: string) => { flags.push(org); return enabled; } },
    "./vendor-repair-rules": rules,
  }).vendorTokenBrand as (token: string, shared: boolean) => Promise<VendorTokenBrand | null>;
  assert.deepEqual(await reader(token, true), context);
  assert.deepEqual(flags, ["org-a"]); assert.equal(sql.length, 2);
  enabled = false; sql.length = 0;
  assert.equal(await reader(token, true), null); assert.equal(sql.length, 1, "OFF reads no metadata");
  admitted = false; flags.length = 0;
  assert.equal(await reader(token, true), null); assert.deepEqual(flags, []);
  sql.length = 0; assert.equal(await reader("invalid", true), null); assert.equal(sql.length, 0);
  admitted = true; enabled = true; disappear = true;
  assert.equal(await reader(token, true), null, "re-admission failure does not return stale metadata");
});

function tokenNotificationsPage(accountsEnabled: boolean, admission: CenterAdmission = "enabled") {
  const calls: string[] = [];
  const items: CenterPage = { items: [{ recipient_id: "recipient-a", kind: "vendor_job_assigned",
    occurred_at: "2026-12-19T00:00:00Z", read_at: "2026-12-19T01:00:00Z" }], continuation: null };
  const brandReader = compile(source("src/server/vendor-token-brand.ts"), {
    "./db": { svc: async (actor: unknown, work: (client: unknown) => unknown) => {
      assert.equal(actor, null);
      return work({ query: async (query: string, params: unknown[]) => {
        if (query.includes("AS property")) {
          assert.match(query, /AND app\.b026_accounts_enabled\(j\.org_id\)/);
          assert.deepEqual(params, [rules.hashVendorToken(token), "job-a", "org-a", "ticket-a", false]);
          calls.push("account gate");
          return { rows: accountsEnabled ? [context] : [] };
        }
        assert.deepEqual(params, [rules.hashVendorToken(token)]);
        return { rows: [{ job_id: "job-a", org_id: "org-a", ticket_id: "ticket-a" }] };
      } });
    } },
    "./brand-v4": { brandV4EnabledForOrg: async () => false },
    "./brand-v3": { brandV3EnabledForOrg: async (org: string) => {
      assert.equal(org, "org-a"); return true;
    } },
    "./vendor-repair-rules": rules,
  });
  const render = compile(source("src/app/v/[token]/notifications/page.tsx"), {
    "@/server/vendor-token-brand": brandReader,
    "@/server/session": { requestPrefs: async () => ({ locale: "zh-TW" }) },
    "@/server/repair-rules": { isUuid: () => false },
    "next/navigation": { notFound: () => { throw new Error("notFound"); } },
    "@/components/notification-center": { NotificationCenter, NotificationCenterBusy },
    "@/components/v3/vendor/token-shell": { VendorTokenShell },
    "@/components/v3/notifications/preferences": { TokenNotificationSignIn },
    "@/server/notification-center": {
      centerVendorAdmission: async (value: string) => {
        assert.equal(value, token); calls.push("center admission"); return admission;
      },
      centerVendorItems: async (value: string, mark: unknown, cursor: unknown) => {
        assert.equal(value, token); assert.equal(mark, null); assert.equal(cursor, undefined);
        calls.push("legacy items"); return items;
      },
    },
  }).default as (props: { params: Promise<{ token: string }>; searchParams: Promise<object> }) => Promise<React.ReactNode>;
  return { calls, items, html: async () => renderToStaticMarkup(await render({ params: Promise.resolve({ token }), searchParams: Promise.resolve({}) })) };
}

// Spec-Change: CoS 2026-12-19, PLT-55-AC13 requires center admission before the B-026-gated prompt.
for (const accountsEnabled of [true, false]) {
  test(`PLT-55 AC13 brand_v3 ON, vendor accounts ${accountsEnabled ? "ON shows sign-in prompt" : "OFF preserves token notification list"}`, async () => {
    const page = tokenNotificationsPage(accountsEnabled);
    const html = await page.html();
    if (accountsEnabled) {
      assert.match(html, /登入後才能設定通知。/);
      assert.match(html, /href="\/login\?next=%2Fvendor-account%2Fnotifications"/);
      assert.doesNotMatch(html, /data-testid="notification-center"|role="switch"/);
      assert.deepEqual(page.calls, ["center admission", "account gate"]);
    } else {
      assert.equal(html, renderToStaticMarkup(<div style={{maxWidth:560,margin:"24px auto"}}>
        <NotificationCenter page={page.items} locale="zh-TW" kind="vendor" />
      </div>));
      assert.match(html, /維修案件更新/);
      assert.match(html, /已讀/);
      assert.doesNotMatch(html, /登入後才能設定通知。/);
      assert.deepEqual(page.calls, ["center admission", "account gate", "legacy items"]);
    }
  });
}

test("PLT-55-AC13 vendor token notifications page 404s while notification_center_v2 is off", async () => {
  const off = tokenNotificationsPage(true, "disabled");
  await assert.rejects(off.html(), /^Error: notFound$/);
  assert.deepEqual(off.calls, ["center admission"]);

  const on = tokenNotificationsPage(true, "enabled");
  const html = await on.html();
  assert.match(html, /登入後才能設定通知。/);
  assert.match(html, /href="\/login\?next=%2Fvendor-account%2Fnotifications"/);
  assert.doesNotMatch(html, /data-testid="notification-center"|role="switch"/);
  assert.deepEqual(on.calls, ["center admission", "account gate"]);
});

test("server brand reader failure falls back to legacy without a new error or fabricated empty list", async () => {
  const reader = compile(source("src/server/vendor-token-brand.ts"), {
    "./db": { svc: async () => { throw new Error("unavailable"); } }, "./brand-v3": {}, "./brand-v4": {}, "./vendor-repair-rules": rules,
  }).vendorTokenBrand as (token: string, shared: boolean) => Promise<unknown>;
  assert.equal(await reader(token, true), null);
});

// Spec-Change: CoS 2026-12-11 RM-REOPEN expired-link ruling (a), dispatch insertion time.
test("estimate and document routes retain baseline bytes; dispatch stamps the post-lock insertion time", () => {
  for (const file of ["src/app/v/[token]/notifications/page.tsx", "src/app/v/[token]/estimate/page.tsx", "src/app/v/[token]/estimate/estimate-form.tsx", "src/app/v/documents/[token]/page.tsx", "src/components/vendor-documents-panel.tsx", "src/server/vendor-repair.ts", "src/app/v/[token]/vendor-job-controls.tsx"]) {
    // B-104 (app #182, PR-024 a) replaced vendor-repair.ts's direct B-013 read with a service-only helper, and
    // Batch 3b part (a) (d6d738a) extracted loadVendorJobOn for its single-snapshot vendor read (no new write);
    // that reviewed change is its baseline. Every other file must still equal the pre-V-TOKEN source.
    const baseline = file === "src/server/vendor-repair.ts" ? "d6d738a" : "3e87c93";
    // Spec-Change: copy audit Ruling 3, Z15
    let actual = file === "src/server/vendor-repair.ts" ? withoutVendorLine(withoutVen33(withoutLineSend(withoutUnsentPhotos(withoutContactMatch(withoutPlt55Pr3(withoutReopenDispatchClock(withoutClosedCost(withoutCostAsSaved(withoutVendorLinkOff(withoutCostPayer(withoutSharedBefore(withoutSecondConnection(withoutCostDay(source(file))))))))))))))) : source(file);
    actual = withoutPlt55Pr4(file, actual);
    actual = withoutPhotosOver(file, actual);
    assert.equal(withoutB066(file, withoutGs32(file, withoutCopyC2Edits(file, actual))), execFileSync("git", ["show", `${baseline}:${file}`], { encoding: "utf8" }).replace('import Link from "next/link";', 'import Link from "@/components/link";'));
  }
});

// Spec-Change: PLT-55-AC13, CoS 12/19. Strip only the gated token prompt additions.
function withoutPlt55Pr4(file: string, text: string) {
  if (file !== "src/app/v/[token]/notifications/page.tsx") return text;
  for (const addition of [
    '\nimport { vendorTokenBrand } from "@/server/vendor-token-brand";\nimport { VendorTokenShell } from "@/components/v3/vendor/token-shell";\nimport { TokenNotificationSignIn } from "@/components/v3/notifications/preferences";\n',
    '  const brand = await vendorTokenBrand(token, false, true);\n  if (brand) return <VendorTokenShell locale={prefs.locale} context={brand} title="" address="" window="" status="" reported={false} canReport={false} notificationOnly\n    caseView={<TokenNotificationSignIn locale={prefs.locale} />}>{null}</VendorTokenShell>;\n',
  ]) {
    assert.equal(text.split(addition).length, 2, addition);
    text = text.replace(addition, "");
  }
  return text;
}

// Spec-Change: CoS 2026-12-25, the month of the last job is read by the same SQL as on an expense (vendor-line.ts). It stands in for its name here.
function withoutVendorLine(text: string) {
  for (const [current, legacy] of [['import { VENDOR_LAST_ON_SQL } from "./vendor-line";\n', ""], ["${VENDOR_LAST_ON_SQL} AS last_on", `${VENDOR_LAST_ON_SQL} AS last_on`]] as const) {
    assert.equal(text.split(current).length, 2, current);
    text = text.replace(current, () => legacy);
  }
  return text;
}

// Spec-Change: PLT-55-AC1, after the commit the approved job is handed to the sender of LINE messages.
function withoutLineSend(text: string) {
  for (const addition of ['import { scheduleLineSend } from "./line/send-now";\n', '  scheduleLineSend("vendor_job", jobId, session);\n']) {
    assert.equal(text.split(addition).length, 2, addition);
    text = text.replace(addition, "");
  }
  return text;
}

// Spec-Change: VEN-29-AC4a, no upload when no step is left that would send a photo: a sentence stands there on the estimate page too.
function withoutPhotosOver(file: string, text: string) {
  if (file !== "src/app/v/[token]/estimate/page.tsx") return text;
  for (const [from, to] of [
    ['import { vendorPhotosOver } from "@/server/b097-vendor-photos";\n', ""],
    ["  const over = await vendorPhotosOver(token);\n", ""],
    ['{over !== null ? <p data-testid="vendor-photos-over">{t("i_vendor_photos_over", { company: over })}</p> : <TicketPhotoUpload ', "<TicketPhotoUpload "],
    [', over: t("i_vendor_photos_over") }}', " }}"],
    ["extra={{ token }} />}", "extra={{ token }} />"],
  ]) {
    assert.equal(text.split(from).length, 2, from);
    text = text.replace(from, () => to);
  }
  return text;
}

// Spec-Change: VEN-29-AC4a, a photo of the finished work that no report has sent isn't one staff can share.
function withoutUnsentPhotos(text: string) {
  for (const [from, to] of [
    [" AND app.b097_photo_shown(id, vendor_job_id, phase)", ""],
    [" AND app.b097_photo_shown(a.id, a.vendor_job_id, a.phase)", ""],
    ["  /** VEN-29-AC4a: how many photos of the finished work go along with the step that finishes the job. Absent when there is none. */\n  unsentPhotos?: number;\n  /** VEN-29-AC4a: no step is left that would send a photo, so none can be added. The company to ask instead. */\n  photosOver?: string;\n", ""],
    // No upload when no step is left that would send a photo: refused when it is signed, when it arrives, and under the lock.
    ["import { assertVendorPhotosOpen, discardVendorUpload, refuseVendorUpload, refuseVendorUploadOn, vendorPhotosOverOn } from \"./b097-vendor-photos\";\n",
      ""],
    ["  await assertVendorPhotosOpen(token);\n",
      ""],
    ["  return svc(null, async (client): Promise<string | { over: string }> => {\n    await lockVendorPhotoTicket(client, job);\n    const over = await refuseVendorUploadOn(client, hash, input.path);\n    if (over !== null) return { over };\n",
      "  return svc(null, async (client) => {\n    await lockVendorPhotoTicket(client, job);\n"],
    ["  const hash = hashVendorToken(token);\n  // VEN-29-AC4a: reported from another page meanwhile. This page then says so; nothing of the file is kept.\n  if (isTicketPhotoPath(input.path, job.org_id, job.ticket_id) && vendorUploadGrantMatches(hash, job.ticket_id, input.path, input.uploadToken ?? \"\")) {\n    await refuseVendorUpload(hash, input.path);\n  }\n  if (enhanced) {\n    await svc(null, (client) => lockedVendorLink(client, job, hash));\n  }\n  if (!isTicketPhotoPath(input.path, job.org_id, job.ticket_id)) throw new FlowError(\"errors.forbidden\");\n",
      "  if (enhanced) {\n    await svc(null, (client) => lockedVendorLink(client, job, hashVendorToken(token)));\n  }\n  if (!isTicketPhotoPath(input.path, job.org_id, job.ticket_id)) throw new FlowError(\"errors.forbidden\");\n  const hash = hashVendorToken(token);\n"],
    ["    const attached = await attachVendorPhoto(job, hash, {",
      "    return await attachVendorPhoto(job, hash, {"],
    ["    return typeof attached === \"string\" ? attached : await discardVendorUpload(attached.over, input.path);\n",
      ""],
    // VEN-01: the photo route follows the same rule as the page, photos while the job is theirs.
    ["            AND app.b097_photos_open(j.id) AND (a.vendor_job_id = j.id OR EXISTS (",
      "            AND ((a.vendor_job_id = j.id\n              AND t.status IN ('open', 'triaged', 'assigned', 'in_progress', 'on_hold', 'resolved')) OR EXISTS ("],
  ]) {
    assert.equal(text.split(from).length, 2, from);
    text = text.replace(from, () => to);
  }
  return text;
}

// Spec-Change: Design 2026-12-24, the form to share with a vendor starts with what staff shared last (brand_v3), read in the same statement.
function withoutSharedBefore(text: string) {
  for (const [from, to] of [
    ["  /** description: what staff last shared with a vendor about this repair, never the tenant's own words. */\n", ""],
    ["photos: { id: string; name: string }[]; description?: string };", "photos: { id: string; name: string }[] };"],
    ["maybe<{ approved: boolean; before: string | null }>(client,", "maybe<{ approved: boolean }>(client,"],
    [`        \`SELECT sharing_approved_at IS NOT NULL AS approved,
                (SELECT h.reviewed_text FROM repair_vendor_sharing_history h WHERE h.ticket_id = $2 AND h.org_id = $3
                    AND h.event_type = 'approval' ORDER BY h.reviewed_at DESC, h.id DESC LIMIT 1) AS before
           FROM repair_vendor_jobs
`, `        \`SELECT sharing_approved_at IS NOT NULL AS approved FROM repair_vendor_jobs
`],
    [" description: brandV3 && state?.before || undefined,", ""],
    [", ...(sharing.description ? { description: sharing.description } : {}) } } : {}),", " } } : {}),"],
  ] as const) {
    assert.equal(text.split(from).length, 2, from);
    text = text.replace(from, () => to);
  }
  return text;
}

// Spec-Change: the vendor's report reads the company's two switches on its own open connection. What is allowed or refused is the same.
function withoutSecondConnection(text: string) {
  for (const [from, to] of [
    ["import { FlowError, mapDbError } from \"./errors\";\n", "import { FlowError } from \"./errors\";\n"],
    ["/** `held`: the caller's open transaction. A second connection beside it can wait forever; a failed read is reported as `svc` reports it. */\nexport async function orgVendorDispatchPolicy(orgId: string, held?: Client) {\n  const read = (client: Client) =>\n    maybe<", "export async function orgVendorDispatchPolicy(orgId: string) {\n  const row = await svc(null, (client) =>\n    maybe<"],
    ["         FROM organizations WHERE id = $1`,\n      [orgId],\n    );\n  const row = await (held ? read(held).catch((error) => { throw mapDbError(error); }) : svc(null, read));\n  return {\n    dispatch:", "         FROM organizations WHERE id = $1`,\n      [orgId],\n    ),\n  );\n  return {\n    dispatch:"],
    ["export async function orgVendorDispatchEnabled(orgId: string, held?: Client) {\n  return (await orgVendorDispatchPolicy(orgId, held)).dispatch;", "export async function orgVendorDispatchEnabled(orgId: string) {\n  return (await orgVendorDispatchPolicy(orgId)).dispatch;"],
    ["if (await orgVendorDispatchEnabled(job.org_id, client) && await repairApprovalsEnabled(job.org_id, client)) {", "if (await orgVendorDispatchEnabled(job.org_id) && await repairApprovalsEnabled(job.org_id)) {"],
  ] as const) {
    assert.equal(text.split(from).length, 2, from);
    text = text.replace(from, () => to);
  }
  return text;
}

// Spec-Change: VEN-33-AC5 and AC7, the company's repair page says what became of the LINE message and links the vendor's page.
function withoutVen33(text: string) {
  for (const [from, to] of [
    ['import { brandV3EnabledForOrg } from "./brand-v3";\n', ""],
    ['import { vendorLineMessageOn, vendorPageHrefOn, type VendorLineMessage } from "./line/vendor-staff";\n', ""],
    [`  /** VEN-33-AC5: what became of the LINE message about this job. Absent: nothing to say. */
  lineMessage?: VendorLineMessage;
  /** VEN-33-AC7: the vendor's own page, for whoever may open it. */
  vendorHref?: string;
`, ""],
    // Spec-Change: the link to the vendor's page is read in the transaction that is open anyway, with the same rights.
    [`  const brandV3 = await brandV3EnabledForOrg(session.orgId);
  const { vendorHref, sharing } = can(session, "tickets.update")
`, "  const sharing = canTicketPhotos(session)\n"],
    [`      const vendorHref = brandV3 && job.vendor_contact_id ? await vendorPageHrefOn(client, session.orgId, session.userId, job.vendor_contact_id, ticketId) : undefined;
      if (!canTicketPhotos(session) || !(await vendorLinkEnabledOn(client, session.orgId))) return { vendorHref };
`, "      if (!(await vendorLinkEnabledOn(client, session.orgId))) return undefined;\n"],
    [`return { vendorHref, sharing: { approved: Boolean(state?.approved), photos: photos.rows,
        lineMessage: state?.approved && job.link_open ? await vendorLineMessageOn(client, session.orgId, job.id) : undefined } };
    }))
    : {};
`, `return { approved: Boolean(state?.approved), photos: photos.rows };
    }))
    : undefined;
`],
    [`      ...(sharing ? { sharing: { approved: sharing.approved, photos: sharing.photos } } : {}),
      ...(sharing?.lineMessage ? { lineMessage: sharing.lineMessage } : {}),
      ...(vendorHref ? { vendorHref } : {}),
`, "      ...(sharing ? { sharing } : {}),\n"],
  ] as const) {
    assert.equal(text.split(from).length, 2, from);
    text = text.replace(from, () => to);
  }
  return text;
}

// Spec-Change: CoS 2026-12-25, vendors with the same name and different phone numbers stay separate, and staff can tell them apart in the list.
function withoutSameName(text: string) {
  for (const [from, to] of [
    ["  vendorListName,\n", ""],
    [`/** The same name with another phone is another vendor: only the name and the phone together find a saved one. The only vendor of that name,
 * saved without a phone as an expense leaves it, never given a job and not connected to LINE, gets the phone. */
`, ""],
    [`  // Two at once: the second waits, and finds what the first one saved.
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [\`vendor-contact:\${orgId}:\${name}\`]);
`, ""],
    [`        AND (phone_e164 = $3 OR (phone_e164 IS NULL
          AND NOT EXISTS (SELECT 1 FROM contacts o WHERE o.org_id = $1 AND o.is_vendor AND o.archived_at IS NULL AND o.display_name = $2 AND o.id <> contacts.id)
          AND NOT EXISTS (SELECT 1 FROM repair_vendor_jobs j WHERE j.vendor_contact_id = contacts.id)
          AND NOT EXISTS (SELECT 1 FROM line_account_links l WHERE l.contact_id = contacts.id)))
`, ""],
    ["    [orgId, name, phone],\n", "    [orgId, name],\n"],
    ["    name: vendorListName(row, vendors.rows),\n", "    name: row.name,\n"],
  ]) {
    assert.equal(text.split(from).length, 2, from);
    text = text.replace(from, () => to);
  }
  return text;
}

// Spec-Change: MGT-177-AC9, naming a vendor job never matches or overwrites a tenant's or owner's saved phone.
function withoutContactMatch(text: string) {
  text = withoutSameName(text);
  for (const [from, to] of [
    ["AND is_vendor AND NOT is_tenant AND NOT is_owner AND archived_at IS NULL AND display_name", "AND is_vendor AND archived_at IS NULL AND display_name"],
    ["      LIMIT 1 FOR NO KEY UPDATE`,", "      LIMIT 1`,"],
    ["WHERE id = $1 AND org_id = $4 AND NOT is_tenant AND NOT is_owner`,", "WHERE id = $1 AND org_id = $4`,"],
  ]) {
    assert.equal(text.split(from).length, 2, from);
    text = text.replace(from, to);
  }
  return text;
}

// Spec-Change: MGT-218-AC4, a reported cost can be confirmed after the repair was closed or reopened, and the owner's month is locked first.
// Spec-Change: VEN-01, a link shows what staff shared or waits. The new loader is pinned; the earlier one stands in for it, so
// every other byte is still compared.
function withoutVendorLinkOff(text: string) {
  const prior = execFileSync("git", ["show", "3cb0c1d3c:src/server/vendor-repair.ts"], { encoding: "utf8" });
  const block = (value: string, start: string, end?: string) => {
    const from = value.indexOf(start), to = end ? value.indexOf(end, from) : value.length;
    assert.ok(from >= 0 && to > from, start);
    return value.slice(from, to);
  };
  const report = "export async function submitVendorReport(", stream = "/** Authorize and deliver private bytes in one transaction";
  const loader = block(text, "/** The open link of a repair of which nothing is shared", report);
  assert.equal(createHash("sha256").update(loader).digest("hex"), "2ce88f8c6390fa3e021ccbb2c07516e80f0bef2e1495de222b1510a9951951b4");
  return text
    .replace("export async function vendorLinkEnabledOn(", "async function vendorLinkEnabledOn(")
    // Spec-Change: MGT-184-AC8, staff get no link while the vendor can't open it.
    .replace("  /** An open job whose vendor reads nothing and gets no message, because the company's vendor_link is not in effect. No link is given. */\n  unreachable?: boolean;\n", "")
    .replace("  const unreachable = job.link_open && !(await vendorLinkEnabledForOrg(session.orgId));\n", "")
    .replace('      link: unreachable ? "" : link,\n', "      link,\n")
    .replace("      ...(unreachable ? { unreachable: true } : {}),\n", "")
    .replace("  removeRepairObject,\n  signRepairUpload,\n", "  removeRepairObject,\n  signRepairUpload,\n  signTicketPhotoUrls,\n")
    .replace(loader, () => block(prior, "/** Internal: caller owns", report))
    .replace(stream, () => block(prior, "export async function findVendorPhoto(", stream) + stream)
    .replace("export const openVendorPhoto = streamVendorPhoto;\n", () => block(prior, "export async function openVendorPhoto("));
}

// Spec-Change: MGT-218-AC5, a confirmed cost keeps the day the repair was completed; it took the day of confirming.
function withoutCostDay(text: string) {
  for (const [from, to] of [
    ["  completed_on: string | null;\n", ""],
    ["t.scheduled_on::text, t.completed_on::text, t.currency", "t.scheduled_on::text, t.currency"],
    ["      /** The day of the vendor's report in Taipei. */\n      reported_on: string;\n", ""],
    ["reported_at IS NOT NULL AS reported,\n              (reported_at AT TIME ZONE 'Asia/Taipei')::date::text AS reported_on\n", "reported_at IS NOT NULL AS reported\n"],
    ["    // MGT-218-AC5: the cost keeps its real day. The report may have written an appointment still ahead into completed_on (vendorCompletedOn), so the earlier day counts.\n    const incurredOn = ticket.completed_on && ticket.completed_on < job.reported_on ? ticket.completed_on : job.reported_on;\n", "    const incurredOn = vendorCompletedOn(ticket.scheduled_on, today);\n"],
    ["nextStatus, vendorCompletedOn(ticket.scheduled_on, today), openAgain, choice.payer]", "nextStatus, posted.incurred, openAgain, choice.payer]"],
  ]) {
    assert.equal(text.split(from).length, 2, from);
    text = text.replace(from, () => to);
  }
  return text;
}

/** Vendors with the same name: a confirmed cost is booked to the vendor who had the job, not looked up by name. */
function withoutCostVendor(text: string) {
  for (const [from, to] of [
    ["      vendor_name: string;\n      vendor_contact_id: string | null;\n      reported_cost: string | null;\n", "      vendor_name: string;\n      reported_cost: string | null;\n"],
    ["`SELECT id::text, vendor_name, vendor_contact_id::text, reported_cost_minor", "`SELECT id::text, vendor_name, reported_cost_minor"],
    ["      vendorId: job.vendor_contact_id,\n", ""],
  ]) {
    assert.equal(text.split(from).length, 2, from);
    text = text.replace(from, () => to);
  }
  return text;
}

// Spec-Change: MGT-218-AC1 to AC5 and AC9, 「核對費用」 books what is saved for whoever is chosen, a booked cost stays, and the vendor reads whether it is checked.
function withoutCostPayer(text: string) {
  text = withoutCostVendor(text);
  for (const [from, to] of [
    ["import { BOOKED_STATUSES, repairCostBooking } from \"./repair-cost-rules\";\n", ""],
    ["  COST_CHECKED_SQL,\n", "  booksWhatIsSaved,\n"],
    ["  /** Whether the reported cost still waits for 「核對費用」. */\n", "  /** Whether 「確認並記入屋主支出」 may be offered, and if not, why. */\n"],
    ["  /** MGT-218-AC9: the vendor has reported the cost: to whom, and whether that company has checked it. */\n  costSent?: { company: string; checked: boolean };\n", ""],
    ["      cost: reportedCostStands({ status: job.status, cost: job.saved_cost, hasExpense: job.has_expense }, job.reported_cost),\n", "      cost: reportedCostStands({ status: job.status, payer: job.saved_payer, cost: job.saved_cost, hasExpense: job.has_expense }, job.reported_cost),\n"],
    ["    const state = await maybe<LinkState & { status: string; sharing_approved_at: string | null; shared_description: string | null; company: string; checked: boolean }>(\n", "    const state = await maybe<LinkState & { status: string; sharing_approved_at: string | null; shared_description: string | null }>(\n"],
    ["              j.sharing_approved_at::text, j.shared_description,\n              (SELECT o.name FROM organizations o WHERE o.id = j.org_id) AS company, ${COST_CHECKED_SQL} AS checked\n", "              j.sharing_approved_at::text, j.shared_description\n"],
    ["      ...(sharingApproved && job.reported_at ? { costSent: { company: state.company, checked: state.checked } } : {}),\n", ""],
    ["              final_cost_minor = CASE WHEN EXISTS (SELECT 1 FROM expenses x WHERE x.org_id = $2 AND x.ticket_id = $1 AND x.status::text = ANY($6))\n                THEN final_cost_minor ELSE $3 END,\n", "              final_cost_minor = $3,\n"],
    ["      // A cost that staff have booked stays (MGT-218-AC5).\n      [ticket.id, job.org_id, cost, currency, completed, BOOKED_STATUSES],\n", "      [ticket.id, job.org_id, cost, currency, completed],\n"],
    ["export type CostChoice = {\n  payer: string;\n  /** Form text, read only for a split cost. */\n  ownerPart?: string;\n  /** What was saved when the page was opened: the payer, and the amount beside the button in minor units. */\n  seenPayer: string;\n  seenCost: string;\n};\n\n/**\n * MGT-218-AC1 to AC3: books the cost saved on the repair (what the vendor reported, unless staff changed it), once, for the payer\n * chosen beside the button. Refused when somebody changed the payer or the amount after the page was opened.\n */\nexport async function confirmVendorCost(session: Session, ticketId: string, jobId: string, choice: CostChoice) {\n", "export async function confirmVendorCost(session: Session, ticketId: string, jobId: string) {\n"],
    ["      reported: boolean;\n    }>(\n", "      reported: boolean;\n      confirmed: boolean;\n    }>(\n"],
    ["      `SELECT id::text, vendor_name, reported_cost_minor::text AS reported_cost, reported_at IS NOT NULL AS reported\n", "      `SELECT id::text, vendor_name, reported_cost_minor::text AS reported_cost,\n              reported_at IS NOT NULL AS reported, confirmed_at IS NOT NULL AS confirmed\n"],
    ["    if (!job || !job.reported || !job.reported_cost) throw new FlowError(\"errors.notFound\");\n", "    if (!job || !job.reported || job.confirmed || !job.reported_cost) throw new FlowError(\"errors.notFound\");\n"],
    ["    // Compared with the locked repair, whatever the page still showed.\n    if (choice.seenPayer !== ticket.cost_bearer) throw new FlowError(\"errors.expensePayerChanged\");\n    const cost = ticket.final_cost_minor ?? job.reported_cost;\n    if (choice.seenCost !== cost) throw new FlowError(\"errors.joinChanged\");\n    const amount = Number(cost), booking = repairCostBooking(choice.payer, amount, choice.ownerPart ?? \"\");\n", "    // Decided on the locked repair, whatever the page still showed.\n    if (!booksWhatIsSaved({ payer: ticket.cost_bearer, cost: ticket.final_cost_minor }, job.reported_cost)) throw new FlowError(\"errors.expenseState\");\n"],
    ["    const today = taipeiToday();\n", "    const amount = Number(job.reported_cost);\n    const today = taipeiToday();\n"],
    ["      amountCents: booking.amount,\n      incurredOn,\n      billTo: booking.billTo,\n", "      amountCents: amount,\n      incurredOn,\n"],
    ["              cost_bearer = $9::cost_bearer,\n", "              cost_bearer = 'owner',\n"],
    ["      [ticket.id, session.orgId, posted.expenseId, amount, currency, nextStatus, posted.incurred, openAgain, choice.payer],\n", "      [ticket.id, session.orgId, posted.expenseId, amount, currency, nextStatus, posted.incurred, openAgain],\n"],
    ["        WHERE id = $1 AND org_id = $2`,\n      [job.id, session.orgId, posted.expenseId, session.userId],\n", "        WHERE id = $1 AND org_id = $2 AND confirmed_at IS NULL`,\n      [job.id, session.orgId, posted.expenseId, session.userId],\n"],
    ["      { ticketId: ticket.id, jobId: job.id, expenseId: posted.expenseId, costMinor: amount, payer: choice.payer, bookedMinor: booking.amount },\n", "      { ticketId: ticket.id, jobId: job.id, expenseId: posted.expenseId, costMinor: amount },\n"],
  ]) {
    assert.equal(text.split(from).length, 2, from);
    text = text.replace(from, () => to);
  }
  return text;
}

// Spec-Change: MGT-218, the button books the vendor's cost only while the repair doesn't say something else.
function withoutCostAsSaved(text: string) {
  for (const [from, to] of [
    ["  booksWhatIsSaved,\n  REPAIR_HAS_EXPENSE_SQL,\n  reportedCostStands,\n  type ReportedCost,\n", ""],
    ["  final_cost_minor: string | null;\n  cost_bearer: string;\n", ""],
    ["  /** Whether 「確認並記入屋主支出」 may be offered, and if not, why. */\n  cost: ReportedCost;\n  savedPayer: string;\n  savedCost: string | null;\n", ""],
    ["t.assigned_vendor_contact_id::text, t.final_cost_minor::text, t.cost_bearer::text\n", "t.assigned_vendor_contact_id::text\n"],
    ["      status: string;\n      saved_cost: string | null;\n      saved_payer: string;\n      has_expense: boolean;\n", ""],
    ["              t.status::text, t.final_cost_minor::text AS saved_cost, t.cost_bearer::text AS saved_payer,\n              ${REPAIR_HAS_EXPENSE_SQL} AS has_expense,\n", ""],
    ["         JOIN maintenance_tickets t ON t.id = j.ticket_id AND t.org_id = j.org_id\n        WHERE j.ticket_id = $1 AND j.org_id = $2\n        ORDER BY", "        WHERE j.ticket_id = $1 AND j.org_id = $2\n        ORDER BY"],
    ["      cost: reportedCostStands({ status: job.status, payer: job.saved_payer, cost: job.saved_cost, hasExpense: job.has_expense }, job.reported_cost),\n      savedPayer: job.saved_payer,\n      savedCost: job.saved_cost,\n", ""],
    ["              j.revoked_at IS NOT NULL AS revoked,\n              (SELECT x.id::text FROM expenses x WHERE x.id = j.expense_id AND x.org_id = j.org_id AND x.ticket_id = j.ticket_id) AS expense_id\n", "              j.revoked_at IS NOT NULL AS revoked,\n              j.expense_id::text\n"],
    ["  /** What the button booked, while it still counts. Voiding takes the expense off the repair. */\n", ""],
    ["    // Decided on the locked repair, whatever the page still showed.\n    if (!booksWhatIsSaved({ payer: ticket.cost_bearer, cost: ticket.final_cost_minor }, job.reported_cost)) throw new FlowError(\"errors.expenseState\");\n", ""],
  ]) {
    assert.equal(text.split(from).length, 2, from);
    text = text.replace(from, () => to);
  }
  return text;
}

function withoutClosedCost(text: string) {
  for (const [from, to] of [
    ["import { lockOwnerMonths } from \"./owner-open-month\";\n", ""],
    ["  confirmableTicket,\n  openAgainAfterReport,\n", ""],
    ["/**\n * Confirming a cost normally closes the repair, and the database (app.b026_work_guard) refuses that while the vendor's\n * current estimate isn't approved. A repair that stays open never changes status, so the same check is asked here by\n * closing it inside a savepoint that is always rolled back. A refusal reads the same as for a repair that closes.\n */\nasync function assertEstimateLetsClose(client: Client, orgId: string, ticketId: string) {\n  await client.query(\"SAVEPOINT vendor_cost_estimate\");\n  try {\n    await client.query(\"UPDATE maintenance_tickets SET status = 'closed'::ticket_status WHERE id = $1 AND org_id = $2\", [ticketId, orgId]);\n  } finally { await client.query(\"ROLLBACK TO SAVEPOINT vendor_cost_estimate\"); }\n}\n\n", ""],
    ["    // The owner's month before the repair (lock order: owner-open-month.ts). Booking the cost takes it again.\n    await lockOwnerMonths(client, session.orgId);\n", ""],
    ["    // MGT-218-AC4: a reported cost can be confirmed until it is booked, also after the repair was closed. Never on a cancelled one.\n    if (!ticket || !confirmableTicket(ticket.status))", "    if (!ticket || !reportableTicket(ticket.status))"],
    ["    // A repair that staff took up again stays open: only the cost is booked, its status and dates are left alone.\n    const openAgain = openAgainAfterReport(ticket.status), nextStatus = openAgain ? ticket.status : \"closed\";\n    if (openAgain) await assertEstimateLetsClose(client, session.orgId, ticket.id);\n", ""],
    ["      incurredOn,\n    });\n    await client.query(\n      `UPDATE maintenance_tickets\n          SET expense_id", "      incurredOn,\n    });\n    const nextStatus = \"closed\";\n    await client.query(\n      `UPDATE maintenance_tickets\n          SET expense_id"],
    ["CASE WHEN $8 THEN completed_on ELSE COALESCE(completed_on, $7::date) END", "COALESCE(completed_on, $7::date)"],
    ["CASE WHEN $8 THEN resolved_at ELSE coalesce(resolved_at, now()) END", "coalesce(resolved_at, now())"],
    ["CASE WHEN $8 THEN closed_at ELSE coalesce(closed_at, now()) END", "coalesce(closed_at, now())"],
    ["nextStatus, posted.incurred, openAgain]", "nextStatus, posted.incurred]"],
  ]) {
    assert.equal(text.split(from).length, 2, from);
    text = text.replace(from, () => to);
  }
  return text;
}

function withoutReopenDispatchClock(text: string) {
  for (const [from, to] of [
    ["    // Use the insertion clock for reopen ordering after waiting on the ticket lock.\n", ""],
    ["         vendor_contact_id, created_at\n       ) VALUES (", "         vendor_contact_id\n       ) VALUES ("],
    ["now() + make_interval(days => $7), $8,$9, clock_timestamp()", "now() + make_interval(days => $7), $8,$9"],
  ]) {
    assert.equal(text.split(from).length, 2, from);
    text = text.replace(from, to);
  }
  return text;
}

// Spec-Change: PLT-55 PR 3 (AC11), read-only vendor notification-off label on the staff dispatch view.
function withoutPlt55Pr3(text: string) {
  for (const [from, to] of [
    ["  notificationOff?: boolean;\n", ""],
    ["      vendor_contact_id: string | null;\n", ""],
    ["`SELECT j.id::text, j.vendor_contact_id::text, j.vendor_name, j.vendor_phone, j.contact_window, j.expires_at::text,",
      "`SELECT j.id::text, j.vendor_name, j.vendor_phone, j.contact_window, j.expires_at::text,"],
    [`  const notificationOff = job.vendor_contact_id && choices.some(choice => choice.id === job.vendor_contact_id)
    ? await (await import("./contact-notification-state")).readVendorContactNotificationOff(session, job.vendor_contact_id)
    : false;
`, ""],
    ["      ...(notificationOff ? { notificationOff: true } : {}),\n", ""],
  ]) {
    assert.equal(text.split(from).length, 2, from);
    text = text.replace(from, to);
  }
  return text;
}

/** GS-32 (vendor_docs_v3, Round 7 batch 4) adds three imports, an optional searchParams and one gated early return
 * to the document page; strip exactly those (each must match once). No write path is added: the 3.0 views post to
 * the existing B-025 actions. */
function withoutGs32(file: string, text: string) {
  if (file !== "src/app/v/documents/[token]/page.tsx") return text;
  const cut = (from: string, to: string) => {
    const start = text.indexOf(from), end = text.indexOf(to, start);
    assert.ok(start >= 0 && end > start && text.indexOf(from, start + 1) < 0, from);
    text = text.slice(0, start) + text.slice(end);
  };
  const swap = (from: string, to: string) => { assert.equal(text.split(from).length, 2, from); text = text.replace(from, to); };
  swap('import { VendorTokenShell } from "@/components/v3/vendor/token-shell";\nimport { VendorDocsV3 } from "@/components/v3/vendor/vendor-docs-v3";\nimport { vendorDocsV3Brand, vendorDocsV3Stage } from "@/server/gs32-vendor-docs";\n', "");
  swap("({ params, searchParams }: { params: Promise<{ token: string }>; searchParams?: Promise<{ paper?: string; uploaded?: string }> })",
    "({ params }: { params: Promise<{ token: string }> })");
  cut("  // GS-32 (vendor_docs_v3 + brand_v3)", "  return <VendorDocumentsPanel");
  return text;
}

/** B-066 (VF-2, design note r3.1 §4.1) adds two imports, an optional searchParams, one gated early return after the
 * existing context read (the lock-free vendor_job_v3 probe, then the 3.0 page) and narrows the legacy form's
 * context to its four original keys; strip exactly those (each must match once). No write path is added: the 3.0
 * form posts to the existing B-026 route. */
function withoutB066(file: string, text: string) {
  if (file !== "src/app/v/[token]/estimate/page.tsx") return text;
  const swap = (from: string, to: string) => { assert.equal(text.split(from).length, 2, from); text = text.replace(from, to); };
  // Spec-Change: VEN-01, without vendor_link the estimate page goes to the link's waiting page; strip exactly that.
  swap('import { notFound, redirect } from "next/navigation";', 'import { notFound } from "next/navigation";');
  swap('import { vendorEstimateContext, vendorEstimateWaits } from', 'import { vendorEstimateContext } from');
  swap('  // VEN-01: without vendor_link the link is the waiting page.\n  if (!context && await vendorEstimateWaits(token)) redirect(`/v/${encodeURIComponent(token)}`);\n', "");
  swap('import { vendorCaseAdmitted } from "@/server/b105-vendor-case";\nimport { LEGACY, renderEstimateV3 } from "./estimate-v3";\n', "");
  swap(`({ params, searchParams }: {
  params: Promise<{ token: string }>; searchParams: Promise<{ compose?: string }>;
})`, "({ params }: { params: Promise<{ token: string }> })");
  swap(`  // B-066: the 3.0 page only after the existing lock-free, write-free vendor_job_v3 probe answers true; OFF, a
  // refusal or a failed probe keeps this legacy page with today's markup (design note r3.1 §4.1).
  if (await vendorCaseAdmitted(token)) {
    const v3 = await renderEstimateV3(token, (await searchParams).compose === "1");
    if (v3 !== LEGACY) return v3;
  }
`, "");
  swap(`requestId={randomUUID()}
      context={{ headId: context.headId, currency: context.currency, minorUnit: context.minorUnit, photos: context.photos }} />`,
  "requestId={randomUUID()} context={context} />");
  return text;
}

// VEN-31-AC1: only the gated Brand 3 shell offers login at the job and restricted-tab sheet.
test("B101 entry appears in both approved slots only when the combined matching gate is enabled", async () => {
 const on = await page(pageSource, { enabled: true, match: true }).html();
 assert.equal((on.match(/data-testid="line-match-entry"/g) ?? []).length, 2);
 const off = await page(pageSource, { enabled: true, match: false }).html();
 assert.ok(!off.includes('data-testid="line-match-entry"'));
 const legacy = await page(pageSource, { enabled: false, match: true }).html();
 assert.ok(!legacy.includes('data-testid="line-match-entry"'));
});

// B-105 (vendor_job_v3): an admitted case replaces only the job content; bar, tabs and token limits stay.
test("B-105 case view replaces the V-TOKEN job content; no legacy report, appointment or upload forms", async () => {
  const value = { company: "Company A", closed: false, decision: null, agreedCompletionOn: null, scheduledOn: null, ownerWaitVersion: null, estimates: false, photos: [], estimate: null };
  const shared = { ...job, title: "", vendorLink: { capability: "write" as const, sharingApproved: true, typeFields: [] } };
  const current = page(pageSource, { enabled: true, job: shared, state: { locked: false, requestId: "request", versionId: "version" }, vendorCase: { state: "ready", value } });
  const html = await current.html();
  // Spec-Change: CoS 2026-12-11 RM-REOPEN expired-link ruling (a), facts before acceptance.
  // Spec-Change: VEN-33-AC4, a new job also asks once what this link may say about the vendor's LINE.
  assert.deepEqual(current.calls, ["job", "brand:true", "case", "reopen-facts", "line-match", "line-state"], "no B-024 state read under the case view");
  assert.match(html, /data-testid="v-token-v3"/);
  assert.match(html, /data-testid="vendor-case" data-stage="accept">Property A\|Company A</);
  for (const marker of ["vendor-submit", "vendor-propose", "vendor-reject", "vendor-complete", "vendor-photo", "existing-error"]) assert.ok(!html.includes(marker), marker);
  assert.doesNotMatch(html, /v-token-warning|>回報進度</);
  // Spec-Change: PLT-55-AC13 — case view retains all three tabs; 通知 is a link.
  assert.equal((html.match(/aria-haspopup="dialog"/g) ?? []).length, 2, "workbench and collection sheets stay");
  assert.match(html, /<nav class="v-token-tabs"[^>]*>.*<a href="[^"]*\/notifications">.*<span>通知<\/span><\/a><\/nav>/);
  const unavailable = await page(pageSource, { enabled: true, job: shared, vendorCase: { state: "unavailable" } }).html();
  assert.match(unavailable, /data-stage="unavailable"/);
  for (const sharingApproved of [false]) {
    const unshared = page(pageSource, { enabled: true, vendorCase: { state: "ready", value }, job: { ...job, vendorLink: { capability: "write", sharingApproved, typeFields: [] } } });
    assert.doesNotMatch(await unshared.html(), /vendor-case/);
    assert.ok(!unshared.calls.includes("case"), "unshared links never ask for the case");
  }
});

test("VEN-01 J5.2: vendor case shows only the approved work description before acceptance", async () => {
  const description = "檢查浴室天花板漏水並確認水管接頭。";
  const privateTitle = "Private tenant title";
  const value = { company: "Company A", closed: false, decision: null, agreedCompletionOn: null, scheduledOn: null,
    ownerWaitVersion: null, estimates: false, photos: [], estimate: null };
  const scenario: Scenario = { enabled: true, renderCase: true, vendorCase: { state: "ready", value } };
  const fixture: VendorJobPage = { ...job, title: privateTitle, description,
    vendorLink: { capability: "write", sharingApproved: true, typeFields: [] } };

  for (const [locale, label] of [["zh-TW", "工作說明"], ["en", "Work description"]] as const) {
    const approved = await page(pageSource, { ...scenario, locale, job: fixture }).html();
    assert.match(approved, /data-stage="accept"/);
    assert.ok(approved.includes(description), "approved work description is visible in the case");
    assert.ok(approved.includes(label), "the work description has a localized label");
    assert.ok(approved.indexOf(description) < approved.indexOf('<form class="v-case-form"'), "description precedes the acceptance controls");
    assert.ok(!approved.includes(privateTitle), "the tenant title is never shown in the case");

    const empty = await page(pageSource, { ...scenario, locale, job: { ...fixture, description: "" } }).html();
    assert.ok(!empty.includes(label) && !empty.includes(privateTitle), "an empty shared description draws no row or private fallback");

    const unshared = page(pageSource, { ...scenario, locale, job: { ...fixture, title: "", address: "", place: "", window: "",
      issuePhotos: [], donePhotos: [], vendorLink: { capability: "write", sharingApproved: false, typeFields: [] } } });
    const waiting = await unshared.html();
    assert.match(waiting, /data-testid="vendor-sharing-waiting"/);
    assert.ok(!waiting.includes(description) && !waiting.includes(label) && !waiting.includes(privateTitle), "unapproved work details stay hidden");
    assert.ok(!unshared.calls.includes("case"), "the unapproved link never reads the case");
  }
});

test("VEN-01 J5.3: a shared job passes only its address, contact hours and current visit to the case", async () => {
  const shared = { ...job, title: "Private title", vendorLink: { capability: "write" as const, sharingApproved: true, typeFields: [] } };
  const scenario: Scenario = { enabled: true, renderCase: true, job: shared,
    vendorCase: { state: "ready", value: { decision: "accepted", company: "Company A" } },
    visit: { choice: "home", state: "agreed", start: "2026-12-21T02:00:00Z", slots: ["weekday_day"],
      phoneAgreed: false, timezone: "Asia/Taipei", blocker: null } };
  const html = await page(pageSource, scenario).html();
  assert.match(html, /<dt>地址<\/dt><dd>Address A<\/dd>.*約定到場.*2026-12-21 10:00.*聯絡時段.*Monday/);
  assert.doesNotMatch(html, /Private title|Unit A|issue.jpg|done.jpg/);
  for (const fixture of [null, { ...shared, vendorLink: { ...shared.vendorLink, capability: "invalid" as const } }]) {
    const denied = page(pageSource, { ...scenario, job: fixture });
    assert.doesNotMatch(await denied.html(), /Address A|Monday|10:00|約定到場/);
    assert.deepEqual(denied.calls, ["job"]);
  }
  assert.doesNotMatch(await page(pageSource, { ...scenario, vendorCase: { state: "unavailable" } }).html(),
    /Address A|Monday|10:00|約定到場/);
});
