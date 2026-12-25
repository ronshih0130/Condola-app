import React from "react";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { makeT } from "../i18n";
import * as lane from "../i18n/lanes/brand-v3-messages";
import * as i18n from "../i18n";
import { ConversationMessages } from "./conversation";
import type { ConversationMessage } from "../server/conversations";

// MGT-207: the staff list, the staff conversation and the tenant conversation, rendered from the real page files.
const requireHere = createRequire(import.meta.url);
const link = { __esModule: true, default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> };
const said = (id: string, body: string, at: string, over: Partial<ConversationMessage>): ConversationMessage =>
  ({ id, body, at, mine: false, from: null, roommate: false, timezone: "Asia/Taipei", ...over });
const COMPANY = "安居物業", SHARED = "同一租約的其他租客也能查看此處的訊息及附件。請勿傳送證件或個人繳款資料。";
const forTenant = [
  said("1", "浴室天花板在滴水，越來越嚴重。", "2026-12-22T00:40:00Z", { mine: true }),
  said("2", "已收到，師傅今天下午會聯絡你。", "2026-12-22T00:53:00Z", { from: COMPANY }),
  said("3", "我房間的冷氣也是，可以一起看嗎？", "2026-12-22T01:02:00Z", { from: "林○美", roommate: true })];
const forStaff = [
  { ...forTenant[0], mine: false, from: "陳怡君" }, { ...forTenant[1], mine: true, from: "王經理" }, { ...forTenant[2], from: "林小美", roommate: false }];

type Locale = "zh-TW" | "en";
function page(file: string, locale: Locale, over: Record<string, unknown> = {}) {
  const code = ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true } }).outputText;
  const session = { locale, kind: "staff", orgId: "o", userId: "u" };
  const mocks: Record<string, unknown> = {
    "@/server/consent-gate": { requireCurrentConsent: async () => undefined }, "@/components/link": link, "@/i18n": i18n,
    "@/i18n/lanes/brand-v3-messages": lane, "@/components/conversation": { ConversationMessages },
    "@/components/ui": { ErrorBanner: () => null, PageHeader: (p: { title: React.ReactNode; crumb?: React.ReactNode }) => <div className="ph"><div><div className="crumb">{p.crumb}</div><h1>{p.title}</h1></div></div> },
    "@/components/management-empty-state": { ManagementEmptyState: () => <i data-stub="empty" /> },
    "@/server/actions": { actionMessage: "/message", actionStartTenantThread: "/start" }, "@/server/sandbox-data": requireHere("../sample-name"),
    "@/server/session": { getSession: async () => session }, "@/server/errors": { logServerError: () => undefined },
    "next/navigation": { notFound: () => { throw new Error("NOT_FOUND"); } }, "node:crypto": requireHere("node:crypto"),
    "@/i18n/lanes/brand-v3-mgt190": requireHere("../i18n/lanes/brand-v3-mgt190"),
    "@/server/tenant-thread": { tenantThreadCreateEnabled: async () => true }, "@/server/tenant-lease-history": { tenantCancelledThreads: async () => [] },
    // TEN-64-AC7: the page first opens the company of the lease it shows; here it is the open one.
    "@/lib/lease-open": { openLeaseCompany: () => undefined }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => true },
    "@/lib/tenant-lease": { selectedLease: async () => ({ session: { ...session, kind: "tenant" }, lease: { lease_id: "l", thread_id: "t", firm_name: COMPANY, property_name: "信義路", room_label: "2 樓" } }) },
    // Brand 4.0 is off here; its own drawing is tested in src/server/brand-v4-messages.test.tsx.
    "@/server/brand-v4": { pageBrandV4: async () => false }, "@/components/v4/messages": {}, "@/server/onboarding-progress": {},
    ...over,
  };
  const exports: { default?: (props: object) => Promise<React.ReactElement> } = {};
  new Function("require", "exports", "React", code)((name: string) => {
    if (name in mocks) return mocks[name];
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports, React);
  return async (props: object) => renderToStaticMarkup(await exports.default!(props));
}
const STAFF_ONE = "../app/m/messages/[id]/page.tsx", STAFF_LIST = "../app/m/messages/page.tsx", TENANT = "../app/t/messages/page.tsx";
const lines = (html: string) => [...html.matchAll(/data-testid="conversation-message"[^>]*><div class="small muted">([^<]*)<\/div>/g)].map(m => m[1]);

const staffOne = (locale: Locale, head: unknown = { leaseId: "lease-1", tenants: ["陳怡君", "林小美"], place: "信義路 2 樓" }) => page(STAFF_ONE, locale, {
  "@/server/conversations": { conversationHead: async () => head, conversationMessages: async () => forStaff } })({ params: Promise.resolve({ id: "t" }), searchParams: Promise.resolve({}) });
const staffList = (locale: Locale) => page(STAFF_LIST, locale, { "@/server/conversations": { listConversations: async () => [
  { id: "t", tenants: ["陳怡君", "林小美"], place: "信義路 2 樓", preview: forStaff[2].body, waiting: true },
  { id: "t2", tenants: ["張大文"], place: "和平東路 5 樓", preview: "已收到，謝謝。", waiting: false }] } })({});
const tenantOne = (locale: Locale, shared = true, over: Record<string, unknown> = {}) => page(TENANT, locale, {
  "@/server/conversations": { conversationMessages: async () => forTenant, sharesLease: async () => shared }, ...over })({ searchParams: Promise.resolve({}) });

test("MGT-207-AC1: a tenant's own message has only the time; the company and the masked roommate are named", async () => {
  const html = await tenantOne("zh-TW");
  assert.deepEqual(lines(html), ["12/22（二） 08:40", "安居物業・12/22（二） 08:53", "林○美（室友）・12/22（二） 09:02"]);
  assert.deepEqual(lines(await tenantOne("en")), ["Tue 12/22 08:40", "安居物業 · Tue 12/22 08:53", "林○美 (roommate) · Tue 12/22 09:02"]);
});

test("MGT-207-AC2: the line about roommates stands right above the box, only on a shared lease", async () => {
  const html = await tenantOne("zh-TW");
  assert.ok(html.indexOf("（室友）") < html.indexOf(SHARED) && html.indexOf(SHARED) < html.indexOf("<textarea"));
  assert.ok(!(await tenantOne("zh-TW", false)).includes(SHARED));
  // The first message on a shared lease: the box is there, so the line is too. No box, no line.
  const first = { "@/lib/tenant-lease": { selectedLease: async () => ({ session: { locale: "zh-TW", kind: "tenant" }, lease: { lease_id: "l", thread_id: null, firm_name: COMPANY, property_name: "信義路", room_label: null } }) } };
  assert.match(await tenantOne("zh-TW", true, first), new RegExp(`${SHARED}</p><form[^>]*data-testid="tenant-thread-start"`));
  assert.ok(!(await tenantOne("zh-TW", true, { ...first, "@/server/tenant-thread": { tenantThreadCreateEnabled: async () => false } })).includes(SHARED));
});

test("MGT-207: a failed read of an earlier, cancelled lease leaves the current conversation", async () => {
  const html = await tenantOne("zh-TW", true, { "@/server/tenant-lease-history": { tenantCancelledThreads: async () => { throw new Error("db"); } } });
  assert.equal(lines(html).length, 3);
});

test("MGT-207-AC1/AC3: staff see full names and time, the tenants and the home at the top, with the link to the lease", async () => {
  const html = await staffOne("zh-TW");
  assert.deepEqual(lines(html), ["陳怡君・12/22（二） 08:40", "王經理・12/22（二） 08:53", "林小美・12/22（二） 09:02"]);
  assert.match(html, /<h1>陳怡君、林小美<\/h1>/);
  assert.match(html, /<a href="\/m\/leases\/lease-1" data-testid="conversation-lease">信義路 2 樓<\/a>/);
  assert.match(await staffOne("zh-TW", { leaseId: "lease-1", tenants: [], place: "信義路 2 樓" }), new RegExp(`<h1>${makeT("zh-TW")("i_message")}</h1>`));
  await assert.rejects(staffOne("zh-TW", null), /NOT_FOUND/);
});

test("MGT-207-AC4: the list keeps the server's order and marks the conversation that waits", async () => {
  const html = await staffList("zh-TW");
  assert.ok(html.indexOf("陳怡君、林小美") < html.indexOf("張大文"));
  assert.deepEqual(html.match(/待你回覆/g), ["待你回覆"]);
  assert.match(html, /陳怡君、林小美<\/b><\/a> <span class="chip warn"[^>]*>待你回覆<\/span>/);
});
