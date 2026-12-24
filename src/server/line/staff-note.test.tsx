import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { Client } from "pg";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConfirmedLine } from "../../components/v3/m/money/confirmed-line";
import { PayConfirmDrawer } from "../../components/v3/m/money/confirm-panel";
import { TicketVisitCard } from "../../components/v3/m/tickets/ticket-visit";
import { lineStaffNote } from "../../i18n/lanes/brand-v3-line-staff-note";
import type { PayConfirmPanel } from "../b057-pay-confirm";
import type { StaffVisit } from "../b095-vendor-visit";
import type { Session } from "../types";
import { TicketEstimatesV3 } from "../../components/v3/m/tickets/ticket-estimates";
import { agreedTimeLineNote, approvalLineNotes, handoverLineNotes, paymentLineNotes, reopenedLineNotes, visitLineNote } from "./staff-note";

// PLT-55-AC16: the sentences, where they stand, and who can get them.
const session = { userId: "u", orgId: "o", liveOrgId: "o", environment: "live", kind: "staff", role: "admin", locale: "zh-TW", calendar: "gregorian" } as unknown as Session;

test("the adopted sentences, word for word", () => {
  assert.deepEqual((["payment", "visit", "question", "confirmed", "approval", "reopened", "handover"] as const).flatMap(about => (["refused", "unclear"] as const).flatMap(state =>
    [lineStaffNote("zh-TW", about, state, "王小明"), lineStaffNote("en", about, state, "Amy")])), [
    "LINE 通知未送出，請直接告知王小明繳款結果。", "The LINE message wasn't sent. Please tell Amy the payment result directly.",
    "無法確認 LINE 通知是否送出，請直接告知王小明繳款結果。", "We can't confirm that the LINE message was sent. Please tell Amy the payment result directly.",
    "LINE 通知未送出，請直接告知王小明到場時間。", "The LINE message wasn't sent. Please tell Amy the visit time directly.",
    "無法確認 LINE 通知是否送出，請直接告知王小明到場時間。", "We can't confirm that the LINE message was sent. Please tell Amy the visit time directly.",
    "LINE 通知未送出，請直接聯絡王小明確認到場時間。", "The LINE message wasn't sent. Please contact Amy directly to confirm the visit time.",
    "無法確認 LINE 通知是否送出，請直接聯絡王小明確認到場時間。", "We can't confirm that the LINE message was sent. Please contact Amy directly to confirm the visit time.",
    // Spec-Change: PLT-55-AC16a, the vendor's sentence (VEN-33).
    "LINE 通知未送出，請直接告知王小明到場時間已確認。", "The LINE message wasn't sent. Please tell Amy directly that the visit time is confirmed.",
    "無法確認 LINE 通知是否送出，請直接告知王小明到場時間已確認。", "We can't confirm that the LINE message was sent. Please tell Amy directly that the visit time is confirmed.",
    "LINE 通知未送出，請直接聯絡王小明核准估價。", "The LINE message wasn't sent. Please contact Amy directly about approving the estimate.",
    "無法確認 LINE 通知是否送出，請直接聯絡王小明核准估價。", "We can't confirm that the LINE message was sent. Please contact Amy directly about approving the estimate.",
    "LINE 通知未送出，請直接告知王小明本案已重開。", "The LINE message wasn't sent. Please tell Amy directly that this repair was reopened.",
    "無法確認 LINE 通知是否送出，請直接告知王小明本案已重開。", "We can't confirm that the LINE message was sent. Please tell Amy directly that this repair was reopened.",
    "LINE 通知未送出，請直接聯絡王小明查看點交紀錄。", "The LINE message wasn't sent. Please contact Amy directly about the handover record.",
    "無法確認 LINE 通知是否送出，請直接聯絡王小明查看點交紀錄。", "We can't confirm that the LINE message was sent. Please contact Amy directly about the handover record."]);
});

test("under the payment's result, never while the payment is still open", () => {
  const note = lineStaffNote("zh-TW", "payment", "refused", "王小明");
  const drawer = (status: string, lineNote?: string) => renderToStaticMarkup(<PayConfirmDrawer session={session} closeHref="/m/payments" retryHref="/m/payments" returnTo="/m/payments"
    action={async () => {}} lineNote={lineNote} panel={{ state: "ready", id: "p", status, amountMinor: "1000", currency: "TWD", paidOn: "2026-12-01", last5: null, note: null, place: "A", tenant: "王小明" } as PayConfirmPanel} />);
  const confirmed = drawer("confirmed", note);
  assert.ok(confirmed.indexOf('data-testid="pay-confirmed"') < confirmed.indexOf(note) && confirmed.includes(note));
  assert.ok(drawer("rejected", note).includes(note));
  assert.ok(!drawer("submitted", note).includes(note));
  assert.equal(drawer("confirmed").includes("LINE"), false);
  const payment = { leaseId: "l", tenant: "王小明", amountMinor: "1000", currency: "TWD", month: "2026-12", deposit: null };
  assert.match(renderToStaticMarkup(<ConfirmedLine payment={payment} locale="zh-TW" lineNote={note} />), new RegExp(`已確認王小明 12 月的繳款.*data-testid="money-line-note">${note}`));
  assert.ok(renderToStaticMarkup(<ConfirmedLine payment={payment} locale="zh-TW" lineNote={note} proxied />).includes(note));
});

test("under the agreed time or the time the tenant is asked about, and only there", () => {
  const note = lineStaffNote("zh-TW", "visit", "unclear", "王小明");
  const card = (state: StaffVisit["state"]) => renderToStaticMarkup(<TicketVisitCard ticketId="t" subject="漏水" vendor="阿明" nowIso="2026-12-01T00:00:00Z" lineNote={note}
    visit={{ choice: "home", slots: [], currentSlots: [], state, start: "2026-12-05T06:00:00Z", phoneAgreed: false, timezone: "Asia/Taipei", blocker: null } as unknown as StaffVisit} />);
  assert.match(card("agreed"), new RegExp(`到場・已確認</p><p class="b095-line-note" data-testid="visit-line-note">${note}`));
  // Spec-Change (PLT-55-AC16a): a question that didn't reach the tenant gets its line too, beside 「記下電話約好的時間」.
  const question = card("question");
  assert.match(question, new RegExp(`師傅提出 [^<]+</p><p class="b095-line-note" data-testid="visit-line-note">${note}`));
  assert.ok(question.includes("記下電話約好的時間"));
  for (const state of ["waiting", "none", "informed"] as const) assert.ok(!card(state).includes(note), state);
});

test("PLT-55 K4 under 「待屋主核准」, one line for each owner, and only while the estimate waits", () => {
  const lines = ["甲", "乙"].map(owner => lineStaffNote("zh-TW", "approval", "refused", owner));
  const card = (state: string, lineNotes?: string[]) => renderToStaticMarkup(<TicketEstimatesV3 locale="zh-TW" lineNotes={lineNotes} estimates={{ state: "ready", rows: [{ versionId: "v", vendorJobId: "j",
    vendorName: "阿明", jobVersionNo: 1, versionNo: 1, isCurrent: true, amountMinor: "1000", currency: "TWD", minorUnit: 0, submittedAt: "2026-12-01T00:00:00Z", timezone: "Asia/Taipei", workScope: "換管", state }] } as never} />);
  const waiting = card("pending_approval", lines), at = waiting.indexOf("待屋主核准");
  assert.ok(at > 0 && at < waiting.indexOf(lines[0]) && waiting.indexOf(lines[0]) < waiting.indexOf(lines[1]));
  for (const state of ["approved", "rejected", "more_information"]) assert.ok(!card(state, lines).includes("LINE"), state);
  assert.ok(!card("pending_approval").includes("LINE"));
});

test("PLT-55 K5, K6 the reopened repair under the vendor, the handover record for staff only", () => {
  const read = (file: string) => readFileSync(file, "utf8");
  const vendor = read("src/components/vendor-dispatch.tsx"), handover = read("src/components/handover-page.tsx"), ticket = read("src/app/m/tickets/[id]/page.tsx");
  assert.ok(vendor.indexOf('data-testid="vendor-job-summary"') < vendor.indexOf('data-testid="reopened-line-note"')
    && vendor.indexOf('data-testid="reopened-line-note"') < vendor.indexOf('t("i_vendor_link")'));
  assert.match(ticket, /relay && canWrite && dispatch\?\.job \? await reopenedLineNotes\(session, ticket\.id\) : \[\]/);
  // The tenant opens the same page: the server isn't even asked.
  assert.match(handover, /const lineNotes = session\.kind === "staff"\n\s+\? new Map\(/);
  assert.equal(handover.match(/handoverLineNotes\(/g)?.length, 1);
});

test("nobody but staff of a live company can get a sentence, and only staff pages ask for one", async t => {
  const id = "11111111-1111-4111-8111-111111111111", asked = t.mock.method(Client.prototype, "connect", async () => { throw new Error("not asked"); });
  t.mock.method(Client.prototype, "end", async () => {});
  t.mock.method(console, "error", () => {});
  const readers = { payment: async (who: Session) => (await paymentLineNotes(who, [id])).size, visit: async (who: Session) => (await visitLineNote(who, id)) ? 1 : 0,
    question: async (who: Session) => (await visitLineNote(who, id, "question")) ? 1 : 0, confirmed: async (who: Session) => (await visitLineNote(who, id, "confirmed")) ? 1 : 0,
    // Spec-Change: the agreed time asks for the tenant and else for the vendor, with the same permission.
    agreed: async (who: Session) => (await agreedTimeLineNote(who, id)) ? 1 : 0, approval: async (who: Session) => (await approvalLineNotes(who, id)).length,
    reopened: async (who: Session) => (await reopenedLineNotes(who, id)).length, handover: async (who: Session) => (await handoverLineNotes(who, id)).length };
  const reads = async (over: object) => {
    const found: string[] = [];
    for (const [about, read] of Object.entries(readers)) {
      const before = asked.mock.callCount();
      assert.equal(await read({ ...session, ...over } as Session), 0, about);
      if (asked.mock.callCount() > before) found.push(about);
    }
    return found;
  };
  for (const who of [{ kind: "tenant" }, { kind: "owner" }, { kind: "vendor" }, { environment: "sandbox" }, { liveOrgId: "x" }]) assert.deepEqual(await reads(who), [], JSON.stringify(who));
  // Maintenance staff never get the owner's line: the database, which answers with the owner's name, isn't asked for them.
  // Spec-Change: PLT-55-AC16a, whoever works on the repair also reads the vendor's line.
  assert.deepEqual(await reads({ role: "maintenance" }), ["visit", "question", "confirmed", "agreed", "reopened"]);
  assert.deepEqual(await reads({}), Object.keys(readers));
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? files(path.join(dir, entry.name)) : /\.tsx?$/.test(entry.name) && !/^test-|\.test\.tsx?$/.test(entry.name) ? [path.join(dir, entry.name)] : []);
  assert.deepEqual(files("src").filter(file => /line\/staff-note"/.test(readFileSync(file, "utf8"))).sort(),
    ["src/app/m/tickets/[id]/page.tsx", "src/components/handover-page.tsx", "src/components/v3/m/money/page.tsx", "src/server/b169-history.ts"]);
});
