import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConfirmedLine } from "../../components/v3/m/money/confirmed-line";
import { PayConfirmDrawer } from "../../components/v3/m/money/confirm-panel";
import { TicketVisitCard } from "../../components/v3/m/tickets/ticket-visit";
import { lineStaffNote } from "../../i18n/lanes/brand-v3-line-staff-note";
import type { PayConfirmPanel } from "../b057-pay-confirm";
import type { StaffVisit } from "../b095-vendor-visit";
import type { Session } from "../types";
import { paymentLineNotes, visitLineNote } from "./staff-note";

// PLT-55-AC16: the sentences, where they stand, and who can get them.
const session = { userId: "u", orgId: "o", liveOrgId: "o", environment: "live", kind: "staff", role: "admin", locale: "zh-TW", calendar: "gregorian" } as unknown as Session;

test("the adopted sentences, word for word", () => {
  assert.deepEqual((["payment", "visit"] as const).flatMap(about => (["refused", "unclear"] as const).flatMap(state =>
    [lineStaffNote("zh-TW", about, state, "王小明"), lineStaffNote("en", about, state, "Amy")])), [
    "LINE 通知未送出，請直接告知王小明繳款結果。", "The LINE message wasn't sent. Please tell Amy the payment result directly.",
    "無法確認 LINE 通知是否送出，請直接告知王小明繳款結果。", "We can't confirm that the LINE message was sent. Please tell Amy the payment result directly.",
    "LINE 通知未送出，請直接告知王小明到場時間。", "The LINE message wasn't sent. Please tell Amy the visit time directly.",
    "無法確認 LINE 通知是否送出，請直接告知王小明到場時間。", "We can't confirm that the LINE message was sent. Please tell Amy the visit time directly."]);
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

test("under the agreed time, and only there", () => {
  const note = lineStaffNote("zh-TW", "visit", "unclear", "王小明");
  const card = (state: StaffVisit["state"]) => renderToStaticMarkup(<TicketVisitCard ticketId="t" subject="漏水" vendor="阿明" nowIso="2026-12-01T00:00:00Z" lineNote={note}
    visit={{ choice: "home", slots: [], currentSlots: [], state, start: "2026-12-05T06:00:00Z", phoneAgreed: false, timezone: "Asia/Taipei", blocker: null } as unknown as StaffVisit} />);
  assert.match(card("agreed"), new RegExp(`到場・已確認</p><p class="b095-line-note" data-testid="visit-line-note">${note}`));
  for (const state of ["question", "waiting", "none", "informed"] as const) assert.ok(!card(state).includes(note), state);
});

test("nobody but staff of a live company can get a sentence, and only staff pages ask for one", async () => {
  const id = "11111111-1111-4111-8111-111111111111", saved = process.env;
  process.env = { ...saved, LINE_PLATFORM_ENABLED: "true", B137_LINE_PUSH_ENABLED: "true", LINE_LIVE_TRANSPORT: "true", LINE_PUSH_QUOTA_GUARD: "true",
    LINE_PUSH_MONTHLY_LIMIT: "180", CONDOLA_SITE_URL: "https://staging.condola.app", CONDOLA_ENV: "staging", DATABASE_URL: "" };
  try {
    for (const who of [{ kind: "tenant" }, { kind: "owner" }, { kind: "vendor" }, { environment: "sandbox" }, { liveOrgId: "x" }, { role: "maintenance" }]) {
      assert.equal((await paymentLineNotes({ ...session, ...who } as Session, [id])).size, 0, JSON.stringify(who));
      if (!("role" in who)) assert.equal(await visitLineNote({ ...session, ...who } as Session, id), undefined, JSON.stringify(who));
    }
  } finally { process.env = saved; }
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? files(path.join(dir, entry.name)) : /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path.join(dir, entry.name)] : []);
  assert.deepEqual(files("src").filter(file => /line\/staff-note"/.test(readFileSync(file, "utf8"))).sort(),
    ["src/app/m/tickets/[id]/page.tsx", "src/components/v3/m/money/page.tsx", "src/server/b169-history.ts"]);
});
