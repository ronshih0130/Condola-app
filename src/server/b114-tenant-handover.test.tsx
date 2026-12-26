import assert from "node:assert/strict";
import test, { after } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import React, { Suspense } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as lane from "../i18n/lanes/brand-v3-tenant-handover";
import { brandV3TenantHandoverCopy } from "../i18n/lanes/brand-v3-tenant-handover";
import * as card from "../components/v3/tenant/handover-card";
import { TenantHomeV3 } from "../components/v3/tenant/home";
import { acceptableFile, recoverUpload, sendHandoverFile, type IntentStatus, type UploadItem, type UploadTransport } from "../components/v3/tenant/handover-upload";
import { tenantHandoverScreen } from "../components/v3/tenant/handover-screen";
import type { TenantHandoverDetail, TenantHandoverRead } from "./handover";
import type { Session } from "./types";
import { appReact, launchMountedBrowser } from "./mounted-browser";

// B-114 (TEN-58: RT-HO-CARD, RT-HO, RT-HO-DIS, R10-HO-PHASES, R10-HO-CAP). Stories: hub 07-brand/brand-3.0-1113/stories.md
// TEN-58-AC1…AC10; frames brand-3.0.html round 8 二、租客 and round 10 (Q23, Q29). Render, routing, page flow and the
// upload ladder with a fake transport; the database rules are in b114-tenant-handover.integration.test.ts.

const requireHere = createRequire(import.meta.url);
const source = (path: string) => readFileSync(path, "utf8");
function compile(text: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}
const link = { __esModule: true, default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> };
const LEASE = "11111111-1111-4111-8111-111111111111";
const zh = brandV3TenantHandoverCopy("zh-TW");
let controlsProps: Record<string, unknown> | null = null;
const view = compile(source("src/components/v3/tenant/handover.tsx"), {
  "@/components/link": link,
  "../../../i18n/lanes/brand-v3-tenant-handover": lane,
  "./handover-card": card,
  "./handover-client": { HandoverControls: (p: Record<string, unknown>) => { controlsProps = p; return <i data-stub="controls" />; } },
}) as typeof import("../components/v3/tenant/handover");
const detail = (over: Partial<TenantHandoverDetail> = {}): TenantHandoverDetail => ({
  phase: "move_out", shownVersionId: "v2", ordinal: 2, recordedOn: "2026-11-30", note: "客廳牆面有兩處釘孔；浴室矽利康發黑；冷氣濾網已清。",
  files: [{ id: "f1", name: "客廳牆面.jpg", mime: "image/jpeg" }, { id: "f2", name: "點交表.pdf", mime: "application/pdf" }], photoCount: 2, reply: null, ...over,
});

test("TEN-58-AC2 RT-HO: one phase, badge, date and company only, photos and PDFs, the three buttons and the deduction line", () => {
  controlsProps = null;
  const out = renderToStaticMarkup(<view.TenantHandoverRecord detail={detail()} company="安居物業" locale="zh-TW" leaseId={LEASE} />);
  assert.match(out, /^<section class="v3-tenant-handover" data-testid="tenant-handover-v3" data-phase="move_out"><link rel="stylesheet" href="\/brand\/v3\/tenant-handover.css"\/><h1 class="t-ho-lead">退租點交紀錄<\/h1>/);
  assert.match(out, /<h2>退租點交<\/h2><span class="t-ho-badge">第 2 版<\/span><\/div><p class="t-ho-meta">11\/30 安居物業・記錄<\/p>/);
  assert.match(out, new RegExp(`<img src="/api/handover/${LEASE}/f1" alt="客廳牆面.jpg" loading="lazy"/><span>客廳牆面.jpg</span>`));
  assert.match(out, new RegExp(`<a href="/api/handover/${LEASE}/f2">點交表.pdf</a>`));
  assert.match(out, /<p class="t-ho-note">客廳牆面有兩處釘孔；浴室矽利康發黑；冷氣濾網已清。<\/p><i data-stub="controls"><\/i>/);
  const captured = controlsProps as Record<string, unknown> | null;
  assert.deepEqual(captured && { ...captured, copy: undefined }, { leaseId: LEASE, phase: "move_out", shownVersionId: "v2", photoCount: 2, copy: undefined });
  assert.equal(captured?.copy, zh);
  // Only one phase on the page (TEN-58-AC10): no 入住 words, no switch.
  assert.doesNotMatch(out, /入住|data-testid="tenant-handover-list"/);
});

test("TEN-58-AC4 after replying: 「你 {date} 回覆：…」 in place of the buttons", () => {
  controlsProps = null;
  const confirm = renderToStaticMarkup(<view.TenantHandoverRecord detail={detail({ reply: { response: "confirm", on: "2026-12-01" } })} company="安居物業" locale="zh-TW" leaseId={LEASE} />);
  assert.match(confirm, /<p class="t-ho-replied" data-testid="tenant-handover-replied">你 12\/1 回覆：沒問題<\/p><\/div><\/section>$/);
  assert.equal(controlsProps, null, "no buttons after a reply");
  const disagree = renderToStaticMarkup(<view.TenantHandoverRecord detail={detail({ reply: { response: "disagree", on: "2026-12-02" } })} company="安居物業" locale="zh-TW" leaseId={LEASE} />);
  assert.match(disagree, /你 12\/2 回覆：有不同意見/);
});

test("TEN-58-AC10 R10-HO-PHASES list, AC7 empty / skeleton / read error", () => {
  const list = renderToStaticMarkup(<view.TenantHandoverList locale="zh-TW" leaseId={LEASE} phases={[
    { phase: "move_out", recordCreatedAt: "b", replied: false, repliedOn: null }, { phase: "move_in", recordCreatedAt: "a", replied: true, repliedOn: "2026-05-01" }]} />);
  assert.match(list, /<h1 class="t-ho-lead">點交<\/h1><ul class="t-ho-list">/);
  assert.match(list, new RegExp(`<a href="/t/handover/${LEASE}\\?phase=move_out" class="t-ho-item" data-phase="move_out"><span><b>退租點交</b><span class="t-ho-sub">待你查看</span></span><svg[^>]*aria-hidden="true">.*</svg></a></li><li><a href="/t/handover/${LEASE}\\?phase=move_in" class="t-ho-item" data-phase="move_in"><span><b>入住點交</b><span class="t-ho-sub">2026-05-01・已回覆</span>`));
  assert.match(renderToStaticMarkup(<view.TenantHandoverEmpty locale="zh-TW" />), /<p>尚無點交紀錄。<\/p>/);
  const loading = renderToStaticMarkup(<view.TenantHandoverLoading />);
  assert.match(loading, /aria-busy="true"/); assert.doesNotMatch(loading, /<img|點交/);
  assert.match(renderToStaticMarkup(<view.TenantHandoverError locale="zh-TW" href={card.handoverHref(LEASE, "move_in")} />),
    new RegExp(`role="alert"><p>目前無法載入，請再試一次。</p><a href="/t/handover/${LEASE}\\?phase=move_in" class="t-ho-outline">再試一次</a>`));
});

test("TEN-58-AC10 routing table: detail → that phase; no phase and both → the list; otherwise the empty state", () => {
  const row = (phase: "move_in" | "move_out") => ({ phase, recordCreatedAt: "x", replied: false, repliedOn: null });
  const read = (phases: ("move_in" | "move_out")[], d: TenantHandoverDetail | null): TenantHandoverRead => ({ phases: phases.map(row), detail: d });
  assert.deepEqual(tenantHandoverScreen(read([], null), undefined), { kind: "empty" });
  assert.deepEqual(tenantHandoverScreen(read(["move_in"], detail({ phase: "move_in" })), undefined).kind, "record");
  assert.deepEqual(tenantHandoverScreen(read(["move_out", "move_in"], null), undefined).kind, "list");
  assert.deepEqual(tenantHandoverScreen(read(["move_out", "move_in"], null), "nonsense").kind, "list", "an unknown phase is treated as absent");
  assert.deepEqual(tenantHandoverScreen(read(["move_out", "move_in"], null), ["move_in"]).kind, "list", "a repeated parameter is not a phase");
  assert.deepEqual(tenantHandoverScreen(read(["move_in"], null), "move_out"), { kind: "empty" }, "a requested phase without a record");
  assert.deepEqual(tenantHandoverScreen(read(["move_out", "move_in"], detail()), "move_out").kind, "record");
});

test("TEN-58-AC1 首頁 card: text link to its own phase, no solid button; drawing 07 hidden while a card shows", () => {
  const ready = { state: "ready" as const, headline: { kind: "paid" as const, month: "2026-11" }, waiting: false, redo: false, currency: "TWD", repairs: [] };
  const withCard = renderToStaticMarkup(<TenantHomeV3 view={ready} locale="zh-TW" name="陳怡君" company="安居物業" handover={["move_out", "move_in"]} leaseId={LEASE} />);
  assert.match(withCard, new RegExp(`<div class="t-home-card" data-testid="tenant-home-handover" data-phase="move_out"><h2>安居物業已留下退租點交紀錄，請查看。</h2><a class="t-home-text" href="/t/handover/${LEASE}\\?phase=move_out">去看</a></div>`));
  assert.match(withCard, /安居物業已留下入住點交紀錄，請查看。<\/h2><a class="t-home-text" href="\/t\/handover\/[^"]+\?phase=move_in">去看<\/a>/);
  assert.doesNotMatch(withCard, /tenant-home-empty|btn pri|t-pay-solid|t-ho-solid/);
  const none = renderToStaticMarkup(<TenantHomeV3 view={ready} locale="zh-TW" name="陳怡君" company="安居物業" />);
  assert.match(none, /tenant-home-empty/); assert.doesNotMatch(none, /tenant-home-handover/);
});

// ---------- the page: flag after consent and session; TEN-58-AC7 404 in both branches; no 403 anywhere ----------
async function runPage(opts: { v3: boolean; admitted: boolean; kind?: string; phase?: string }) {
  const calls: string[] = [];
  const notFound = () => { calls.push("notFound"); throw new Error("NEXT_NOT_FOUND"); };
  const page = compile(source("src/app/t/handover/[leaseId]/page.tsx"), {
    "next/navigation": { notFound },
    "@/server/consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
    "@/server/session": { getSession: async () => { calls.push("session"); return { orgId: "org", kind: opts.kind ?? "tenant", locale: "zh-TW" }; } },
    "@/server/brand-v3": { brandV3EnabledForOrg: async () => { calls.push("flag"); return opts.v3; } },
    "@/components/handover-page": { HandoverPage: async () => { calls.push("legacy"); return <i data-legacy="" />; } },
    "@/components/v3/tenant/handover-route": {
      admitTenantHandover: async () => { calls.push("admit"); if (!opts.admitted) notFound(); },
      TenantHandoverV3Route: (p: { leaseId: string; phase: unknown }) => { calls.push(`route:${String(p.phase)}`); return <i data-route={p.leaseId} />; },
    },
  }) as { default: (p: unknown) => Promise<React.ReactElement> };
  const props = { params: Promise.resolve({ leaseId: LEASE }), searchParams: Promise.resolve(opts.phase ? { phase: opts.phase } : {}) };
  try { const element = await page.default(props); if (element) renderToStaticMarkup(element); } catch (error) { if ((error as Error).message !== "NEXT_NOT_FOUND") throw error; }
  return calls;
}
test("TEN-58-AC7/AC10 page: consent → session → flag; ON admits before anything streams (404 for another lease) and passes the phase; OFF is the legacy page", async () => {
  assert.deepEqual(await runPage({ v3: true, admitted: true, phase: "move_in" }), ["consent", "session", "flag", "admit", "route:move_in"]);
  assert.deepEqual(await runPage({ v3: true, admitted: true }), ["consent", "session", "flag", "admit", "route:undefined"]);
  assert.deepEqual(await runPage({ v3: true, admitted: false }), ["consent", "session", "flag", "admit", "notFound"], "another lease → 404 in the v3 branch");
  assert.deepEqual(await runPage({ v3: false, admitted: false, phase: "move_in" }), ["consent", "session", "flag", "legacy"], "OFF: today's page, the phase ignored");
  assert.deepEqual(await runPage({ v3: true, admitted: true, kind: "staff" }), ["consent", "session", "notFound"]);
  // TEN-58-AC7 amended (404, not 403): no forbidden() anywhere in the app source.
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]);
  for (const path of walk("src").filter(p => /\.(ts|tsx)$/.test(p) && !/\.test\./.test(p))) assert.doesNotMatch(source(path), /\bforbidden\(\)|authInterrupts/, path);
  assert.doesNotMatch(source("next.config.ts"), /authInterrupts/);
});

test("TEN-58-AC1/AC10 我的租約 「點交」: shown only when the handover gate admits; no phase in the link", async () => {
  const entry = (admitted: boolean) => compile(source("src/components/v3/tenant/handover-entry.tsx"), {
    "@/components/link": link, "../../../i18n/lanes/brand-v3-tenant-handover": lane, "./handover-card": card,
    "../../../server/handover": { assertTenantHandoverAdmitted: async () => { if (!admitted) throw new Error("errors.notFound"); } },
  }) as typeof import("../components/v3/tenant/handover-entry");
  const session = { locale: "zh-TW" } as Session;
  const shown = renderToStaticMarkup(await entry(true).TenantHandoverLeaseEntry({ session, leaseId: LEASE }) as React.ReactElement);
  assert.match(shown, new RegExp(`<a href="/t/handover/${LEASE}" class="t-ls-ho-link">點交</a>`));
  assert.equal(await entry(false).TenantHandoverLeaseEntry({ session, leaseId: LEASE }), null);
  // The lease route renders it between the documents card and the firm line.
  // Spec-Change: MGT-203-AC6: the documents card is left out when it would be empty.
  assert.match(source("src/components/v3/tenant/lease-route.tsx"), /<\/div> : null\}\n\s+<TenantHandoverLeaseEntry session=\{session\} leaseId=\{leaseId\} \/>\n\s+<p className="fn">/);
});

test("the v3 route shows the skeleton while it reads", () => {
  const route = compile(source("src/components/v3/tenant/handover-route.tsx"), {
    "next/navigation": { notFound: () => { throw new Error("NEXT_NOT_FOUND"); } },
    "../../../server/errors": { FlowError: class extends Error {}, logServerError: () => undefined },
    "../../../server/handover": { assertTenantHandoverAdmitted: async () => undefined, readTenantHandover: async () => ({ phases: [], detail: null }), tenantHandoverPhase: () => null },
    "../../../server/queries": { tenantLeases: async () => [] },
    "./handover-screen": { tenantHandoverScreen: () => ({ kind: "empty" }) },
    "./handover": view,
  }) as typeof import("../components/v3/tenant/handover-route");
  const element = route.TenantHandoverV3Route({ session: { locale: "zh-TW" } as Session, leaseId: LEASE, phase: undefined });
  assert.equal(element.type, Suspense);
  assert.equal(renderToStaticMarkup((element.props as { fallback: React.ReactElement }).fallback), renderToStaticMarkup(<view.TenantHandoverLoading />));
});

// ---------- the upload ladder (design note "Upload protocol", r3 step 0), every branch ----------
function fake(script: { status?: (IntentStatus | null)[]; prepare?: { ok: boolean; reason?: string }[]; put?: boolean[]; finalize?: boolean[] }) {
  const calls: string[] = []; let ids = 0;
  const next = <T,>(list: T[] | undefined, fallback: T) => (list && list.length ? list.shift()! : fallback);
  const t: UploadTransport = {
    prepare: async id => { calls.push(`prepare:${id}`); return next(script.prepare, { ok: true }); },
    status: async id => { calls.push(`status:${id}`); return next(script.status, { status: "none", current: false }); },
    put: async id => { calls.push(`put:${id}`); return next(script.put, true); },
    finalize: async id => { calls.push(`finalize:${id}`); return next(script.finalize, true); },
    discard: async id => { calls.push(`discard:${id}`); return true; },
    newId: () => `new${++ids}`,
  };
  return { t, calls };
}
const jpg = new File([new Uint8Array([0xff, 0xd8, 0xff])], "a.jpg", { type: "image/jpeg" });
const item = (started = false): UploadItem => ({ intentId: "i1", started });
test("upload ladder: first attempt, step 0 replay, attached, pending/current, stale, the cap and transport errors", async () => {
  let f = fake({});
  assert.equal(await sendHandoverFile(item(), jpg, f.t), "done"); assert.deepEqual(f.calls, ["prepare:i1", "put:i1", "finalize:i1"]);
  f = fake({ prepare: [{ ok: false, reason: "photoLimit" }] });
  assert.equal(await sendHandoverFile(item(), jpg, f.t), "photoLimit"); assert.deepEqual(f.calls, ["prepare:i1"], "the cap: nothing is uploaded");
  f = fake({ prepare: [{ ok: false }] }); assert.equal(await sendHandoverFile(item(), jpg, f.t), "failed");
  // Step 0: `none` → replay prepare with the SAME id, then the status ladder.
  f = fake({ status: [{ status: "none", current: false }, { status: "pending", current: true }], finalize: [false, true] });
  const replay = item(true);
  assert.equal(await sendHandoverFile(replay, jpg, f.t), "done");
  assert.deepEqual(f.calls, ["status:i1", "prepare:i1", "status:i1", "finalize:i1", "put:i1", "finalize:i1"]); assert.equal(replay.intentId, "i1");
  f = fake({ status: [{ status: "none", current: false }], prepare: [{ ok: false, reason: "photoLimit" }] });
  assert.equal(await sendHandoverFile(item(true), jpg, f.t), "photoLimit");
  // A lost finalize response: `attached` → done, no PUT, no finalize.
  f = fake({ status: [{ status: "attached", current: false }] });
  assert.equal(await sendHandoverFile(item(true), jpg, f.t), "done"); assert.deepEqual(f.calls, ["status:i1"]);
  // Pending and current: finalize first (bytes already stored).
  f = fake({ status: [{ status: "pending", current: true }] });
  assert.equal(await sendHandoverFile(item(true), jpg, f.t), "done"); assert.deepEqual(f.calls, ["status:i1", "finalize:i1"]);
  // Pending and current, everything fails, but a last status read shows it attached.
  f = fake({ status: [{ status: "pending", current: true }, { status: "attached", current: true }], finalize: [false, false], put: [true] });
  assert.equal(await sendHandoverFile(item(true), jpg, f.t), "done");
  f = fake({ status: [{ status: "pending", current: true }, { status: "pending", current: true }], finalize: [false, false], put: [true] });
  assert.equal(await sendHandoverFile(item(true), jpg, f.t), "failed");
  // Stale (not current, expired, discarded): discard, a new id, then the first attempt.
  for (const stale of [{ status: "pending", current: false }, { status: "expired", current: true }, { status: "discarded", current: false }] as IntentStatus[]) {
    f = fake({ status: [stale] }); const it = item(true);
    assert.equal(await recoverUpload(it, jpg, f.t), "done");
    assert.deepEqual(f.calls, ["status:i1", "discard:i1", "prepare:new1", "put:new1", "finalize:new1"]); assert.equal(it.intentId, "new1");
  }
  // A failed status read is a plain failure (no guessing, no write).
  f = fake({ status: [null] }); assert.equal(await sendHandoverFile(item(true), jpg, f.t), "failed"); assert.deepEqual(f.calls, ["status:i1"]);
  // Thrown transport errors are failures, not crashes.
  const thrower: UploadTransport = { ...fake({}).t, prepare: async () => { throw new Error("network"); } };
  assert.equal(await sendHandoverFile(item(), jpg, thrower), "failed");
  // MGT-131-AC7 file rules on the client.
  assert.equal(acceptableFile({ type: "image/webp", size: 5 * 1024 * 1024, name: "a.webp" }), true);
  assert.equal(acceptableFile({ type: "application/pdf", size: 1, name: "a.pdf" }), true);
  assert.equal(acceptableFile({ type: "image/gif", size: 10, name: "a.gif" }), false);
  assert.equal(acceptableFile({ type: "image/png", size: 5 * 1024 * 1024 + 1, name: "a.png" }), false);
  assert.equal(acceptableFile({ type: "image/png", size: 0, name: "a.png" }), false);
});

// ---------- copy and style (P52) ----------
test("P52 copy: zh-TW verbatim from the approved ACs and frames; en carries the zh-TW strings; no banned words; the sheet is scoped tokens", () => {
  assert.deepEqual(zh, {
    phase: { move_in: "入住", move_out: "退租" },
    card: "{company}已留下{phase}點交紀錄，請查看。", go: "去看", title: "{phase}點交紀錄", heading: "{phase}點交", version: "第 {n} 版", recorded: "{date} {company}・記錄",
    confirm: "沒問題", disagree: "有不同意見", addPhotos: "補照片", disclaimer: "回「沒問題」只代表你看過這份紀錄，不代表同意任何扣款。",
    note: "說明", required: "必填", photosOptional: "照片（選填）", send: "送出", cancel: "取消", replied: "你 {date} 回覆：{response}", reupload: "重新上傳",
    photoFull: "這次點交的照片已經滿 8 張，不能再加。要補充請用文字說明。", empty: "尚無點交紀錄。", readFailed: "目前無法載入，請再試一次。", retry: "再試一次",
    listTitle: "點交", listReplied: "{date}・已回覆", listPending: "待你查看", entry: "點交",
  });
  assert.deepEqual(brandV3TenantHandoverCopy("en"), zh, "no unapproved English (design note O-6)");
  assert.equal(lane.handoverShortDate("2026-11-30"), "11/30");
  const files = ["src/i18n/lanes/brand-v3-tenant-handover.ts", "src/components/v3/tenant/handover.tsx", "src/components/v3/tenant/handover-client.tsx", "src/components/v3/tenant/handover-card.tsx",
    "src/components/v3/tenant/handover-entry.tsx", "src/components/v3/tenant/handover-route.tsx", "public/brand/v3/tenant-handover.css"];
  for (const file of files) assert.doesNotMatch(source(file), /收款|入帳|收租|代收|欠租/, file);
  // R10-HO-CAP words outside its new-words list are not used (design note O-9).
  for (const file of files) assert.doesNotMatch(source(file).replace(/^\/\/.*$/gm, ""), /寫下你看到的情況|2000 字以內|8／8/, file);
  const css = source("public/brand/v3/tenant-handover.css").replace(/\/\*[\s\S]*?\*\//g, "");
  for (const rule of css.split("}").map(r => r.trim()).filter(Boolean)) {
    // Split on top-level commas only (`:is(a, b)` stays one selector).
    const selectors = rule.replace(/^@media[^{]*\{/, "").split("{")[0].split(/,(?![^(]*\))/).map(s => s.trim()).filter(Boolean);
    for (const s of selectors) assert.ok(/^html\[data-brand="v2"\]\[data-brand-v3\] \.v3-tenant-(handover|lease)\b/.test(s), s);
  }
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgb\(|gradient/i, "tokens only, no gradients");
  // The form's limit is the amended TEN-58-AC3 (≤ 2000).
  assert.match(source("src/components/v3/tenant/handover-client.tsx"), /maxLength=\{2000\}/);
  assert.doesNotMatch(source("src/components/v3/tenant/handover-client.tsx"), /maxLength=\{4000\}/);
});

// ---------- Mounted: the real HandoverControls in a local headless browser (React events, real focus and form state).
// Every request is local; next/navigation and the server actions are stubs; the upload transport is injected. Skips
// (explicitly) when no browser exists, like b059-maint-unit-assign.test.tsx. ----------
test("HandoverControls mounted: required 說明, 2000 limit, failed sends keep the text with 「再試一次」 and the same request; the 8-photo line uploads nothing", { timeout: 240000 }, async t => {
  const { build } = await import("esbuild");
  const { chromium } = await import("@playwright/test");
  const { existsSync } = await import("node:fs");
  const system = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const executablePath = existsSync(chromium.executablePath()) ? undefined : existsSync(system) ? system : null;
  if (executablePath === null) { t.skip("No local Chromium or Chrome for the mounted controls test"); return; }
  const bundle = await build({
    stdin: { contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { HandoverControls } from "./src/components/v3/tenant/handover-client";
      import { brandV3TenantHandoverCopy } from "./src/i18n/lanes/brand-v3-tenant-handover";
      window.refreshed = 0; window.replies = []; window.transportCalls = []; window.prepareResult = { ok: true };
      const fake = {
        prepare: async id => { window.transportCalls.push("prepare"); return window.prepareResult; },
        status: async () => { window.transportCalls.push("status"); return { status: "none", current: false }; },
        put: async () => { window.transportCalls.push("put"); return true; },
        finalize: async () => { window.transportCalls.push("finalize"); return true; },
        discard: async () => { window.transportCalls.push("discard"); return true; },
        newId: () => "id-" + Math.random(),
      };
      window.mount = photoCount => createRoot(document.getElementById("root")).render(
        <HandoverControls leaseId="L" phase="move_out" shownVersionId="V" photoCount={photoCount} copy={brandV3TenantHandoverCopy("zh-TW")} transport={fake} />);
    `, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' },
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "next-navigation", namespace: "stub" }));
      b.onResolve({ filter: /b114-tenant-handover-actions$/ }, () => ({ path: "actions", namespace: "stub" }));
      b.onLoad({ filter: /^next-navigation$/, namespace: "stub" }, () => ({ contents: "export const useRouter = () => ({ refresh: () => { window.refreshed++; } });", loader: "js" }));
      b.onLoad({ filter: /^actions$/, namespace: "stub" }, () => ({ contents: `
        export const replyTenantHandoverAction = (...args) => new Promise(resolve => window.replies.push({ args, resolve }));
        export const prepareTenantHandoverUploadAction = async () => ({ ok: false });
        export const tenantHandoverIntentAction = async () => ({ ok: false });`, loader: "js" }));
    } }],
  });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const open = async (photoCount: number) => {
    const page = await browser.newPage();
    await page.route("**/*", route => route.request().url() === "http://127.0.0.1/" ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }) : route.abort());
    await page.goto("http://127.0.0.1/");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(n => (window as unknown as { mount: (n: number) => void }).mount(n), photoCount);
    return page;
  };
  type W = { replies: { args: unknown[]; resolve: (v: { ok: boolean }) => void }[]; refreshed: number; transportCalls: string[]; prepareResult: unknown };
  const state = (page: import("@playwright/test").Page) => page.evaluate(() => { const w = window as unknown as W; return { replies: w.replies.map(r => r.args), refreshed: w.refreshed, transport: [...w.transportCalls] }; });
  const answer = (page: import("@playwright/test").Page, ok: boolean) => page.evaluate(v => { const w = window as unknown as W; w.replies.at(-1)!.resolve({ ok: v }); }, ok);

  // 沒問題: a failed send shows 「再試一次」 and the retry reuses the same request id; success refreshes.
  let page = await open(2);
  await page.click('[data-testid="tenant-handover-confirm"]');
  let s = await state(page);
  assert.equal(s.replies.length, 1); assert.deepEqual(s.replies[0].slice(0, 3), ["L", "move_out", "V"]); assert.deepEqual(s.replies[0].slice(4), ["confirm", ""]);
  await answer(page, false);
  await page.waitForFunction(() => document.querySelector('[data-testid="tenant-handover-confirm"]')!.textContent === "再試一次");
  await page.click('[data-testid="tenant-handover-confirm"]');
  s = await state(page);
  assert.equal(s.replies.length, 2); assert.equal(s.replies[1][3], s.replies[0][3], "the same request id on retry");
  await answer(page, true);
  await page.waitForFunction(() => (window as unknown as W).refreshed === 1);
  assert.match(await page.textContent('[data-testid="tenant-handover-actions"]') ?? "", /回「沒問題」只代表你看過這份紀錄，不代表同意任何扣款。/);

  // 有不同意見: 說明 is required (no send while blank), maxLength 2000; a failed send keeps the text with 「再試一次」.
  page = await open(2);
  await page.click('[data-testid="tenant-handover-open-disagree"]');
  assert.equal(await page.textContent('[data-testid="tenant-handover-disagree"] h2'), "有不同意見");
  assert.equal(await page.getAttribute("textarea", "maxlength"), "2000");
  await page.fill("textarea", "   ");
  await page.click('[data-testid="tenant-handover-send"]');
  assert.equal((await state(page)).replies.length, 0, "blank 說明 is not sent");
  assert.equal(await page.getAttribute("textarea", "aria-invalid"), "true");
  assert.equal(await page.evaluate(() => document.activeElement?.tagName), "TEXTAREA");
  await page.fill("textarea", "釘孔是入住時就有的");
  await page.click('[data-testid="tenant-handover-send"]');
  s = await state(page);
  assert.equal(s.replies.length, 1); assert.deepEqual(s.replies[0].slice(4), ["disagree", "釘孔是入住時就有的"]);
  await answer(page, false);
  await page.waitForFunction(() => document.querySelector('[data-testid="tenant-handover-send"]')!.textContent === "再試一次");
  assert.equal(await page.inputValue("textarea"), "釘孔是入住時就有的", "what was typed is kept");
  assert.match(await page.textContent('[data-testid="tenant-handover-disagree"]') ?? "", /說明.*必填.*照片（選填）/);

  // TEN-58-AC9: with 8 photos, 補照片 shows the approved line and uploads nothing; the form shows the line, no picker.
  page = await open(8);
  assert.equal(await page.$('[data-testid="tenant-handover-full"]'), null, "the line shows only when the tenant tries to add more");
  await page.click('[data-testid="tenant-handover-add"]');
  assert.equal(await page.textContent('[data-testid="tenant-handover-full"]'), "這次點交的照片已經滿 8 張，不能再加。要補充請用文字說明。");
  assert.deepEqual((await state(page)).transport, [], "nothing is uploaded");
  await page.click('[data-testid="tenant-handover-open-disagree"]');
  assert.equal(await page.textContent('[data-testid="tenant-handover-full"]'), "這次點交的照片已經滿 8 張，不能再加。要補充請用文字說明。");
  assert.doesNotMatch(await page.textContent('[data-testid="tenant-handover-disagree"]') ?? "", /照片（選填）/);

  // The server refuses at the cap during 有不同意見: the line shows, and the reply with the text is still sent.
  page = await open(0);
  await page.evaluate(() => { (window as unknown as W).prepareResult = { ok: false, reason: "photoLimit" }; });
  await page.click('[data-testid="tenant-handover-open-disagree"]');
  await page.fill("textarea", "冷氣濾網沒清");
  await page.setInputFiles('[data-testid="tenant-handover-picker"]', { name: "a.jpg", mimeType: "image/jpeg", buffer: Buffer.from([0xff, 0xd8, 0xff]) });
  await page.click('[data-testid="tenant-handover-send"]');
  await page.waitForFunction(() => (window as unknown as W).replies.length === 1);
  s = await state(page);
  assert.deepEqual(s.transport, ["prepare"]); assert.deepEqual(s.replies[0].slice(4), ["disagree", "冷氣濾網沒清"]);
  assert.equal(await page.textContent('[data-testid="tenant-handover-full"]'), "這次點交的照片已經滿 8 張，不能再加。要補充請用文字說明。");
  assert.equal(await page.$('[data-testid="tenant-handover-uploads"] button'), null, "no 「重新上傳」 at the cap");
});

// Codex code r1: BLOCKING 1 (no double count after refresh), BLOCKING 2 (a retry resumes the rest of the batch),
// SHOULD 3 (leaving discards this session's unfinished intents). Same local headless browser harness as above; one
// test per finding so each is red on 4f87655f on its own.
type W = { refreshed: number; calls: string[]; putFailures: number; render: (n: number) => void; unmount: () => void;
  pausePut: boolean; releasePut: (ok: boolean) => void; holdDiscard: boolean; releaseDiscard: (ok: boolean) => void;
  pausePrepare: boolean; releasePrepare: (ok: boolean) => void };
async function codeR1Harness() {
  const { build } = await import("esbuild");
  const { chromium } = await import("@playwright/test");
  const { existsSync } = await import("node:fs");
  const system = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const executablePath = existsSync(chromium.executablePath()) ? undefined : existsSync(system) ? system : null;
  if (executablePath === null) return null;
  const bundle = await build({
    stdin: { contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { HandoverControls } from "./src/components/v3/tenant/handover-client";
      import { brandV3TenantHandoverCopy } from "./src/i18n/lanes/brand-v3-tenant-handover";
      window.refreshed = 0; window.calls = []; window.putFailures = 0;
      const names = new Map(), attached = new Set(), prepared = new Set();
      const fake = {
        prepare: async (id, meta) => { names.set(id, meta.fileName); window.calls.push("prepare:" + meta.fileName);
          if (window.pausePrepare) { window.pausePrepare = false; return new Promise(resolve => { window.releasePrepare = ok => { prepared.add(id); window.calls.push("prepared:" + meta.fileName); resolve({ ok }); }; }); }
          prepared.add(id); return { ok: true }; },
        status: async id => { window.calls.push("status:" + names.get(id)); return attached.has(id) ? { status: "attached", current: true } : prepared.has(id) ? { status: "pending", current: true } : { status: "none", current: false }; },
        put: async id => { window.calls.push("put:" + names.get(id));
          if (window.pausePut) { window.pausePut = false; return new Promise(resolve => { window.releasePut = resolve; }); }
          if (window.putFailures > 0) { window.putFailures--; return false; } return true; },
        finalize: async id => { window.calls.push("finalize:" + names.get(id)); attached.add(id); return true; },
        discard: async id => { window.calls.push("discard:" + names.get(id)); if (window.holdDiscard) return new Promise(resolve => { window.releaseDiscard = resolve; }); return true; },
        newId: () => "id-" + Math.random(),
      };
      let root;
      window.render = photoCount => { root = root || createRoot(document.getElementById("root"));
        root.render(<HandoverControls leaseId="L" phase="move_in" shownVersionId="V" photoCount={photoCount} copy={brandV3TenantHandoverCopy("zh-TW")} transport={fake}
          reloadPage={() => { window.calls.push("reload"); }} />); };
      window.unmount = () => root.unmount();
    `, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' },
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "next-navigation", namespace: "stub" }));
      b.onResolve({ filter: /b114-tenant-handover-actions$/ }, () => ({ path: "actions", namespace: "stub" }));
      b.onLoad({ filter: /^next-navigation$/, namespace: "stub" }, () => ({ contents: "export const useRouter = () => ({ refresh: () => { window.refreshed++; } });", loader: "js" }));
      b.onLoad({ filter: /^actions$/, namespace: "stub" }, () => ({ contents: "export const replyTenantHandoverAction = async () => { window.calls.push(\"reply\"); return { ok: true }; }; export const prepareTenantHandoverUploadAction = async () => ({ ok: false }); export const tenantHandoverIntentAction = async () => ({ ok: false });", loader: "js" }));
    } }],
  });
  const browser = await launchMountedBrowser();
  const open = async (photoCount: number) => {
    const page = await browser.newPage();
    await page.route("**/*", route => route.request().url() === "http://127.0.0.1/" ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }) : route.abort());
    await page.goto("http://127.0.0.1/");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(n => (window as unknown as W).render(n), photoCount);
    return page;
  };
  const jpeg = (name: string) => ({ name, mimeType: "image/jpeg", buffer: Buffer.from([0xff, 0xd8, 0xff, 1]) });
  const states = (page: import("@playwright/test").Page) => page.$$eval('[data-testid="tenant-handover-uploads"] li', lis => lis.map(li => li.getAttribute("data-state")));
  const calls = (page: import("@playwright/test").Page) => page.evaluate(() => [...(window as unknown as W).calls]);
  return { browser, open, jpeg, states, calls };

}
// One bundle and one browser for all the code-review mounted tests (each test opens its own page), so they add a single
// Chrome to a loaded machine rather than one per test.
let shared: ReturnType<typeof codeR1Harness> | null = null;
after(async () => { const h = shared && await shared; await h?.browser.close(); });
async function withHarness(t: { skip: (m: string) => void; after: (f: () => Promise<void>) => void }) {
  shared ??= codeR1Harness();
  const h = await shared;
  if (!h) { t.skip("No local Chromium or Chrome for the mounted controls test"); return null; }
  const pages: import("@playwright/test").Page[] = [];
  const open = async (photoCount: number) => { const page = await h.open(photoCount); pages.push(page); return page; };
  t.after(async () => { for (const page of pages) await page.close().catch(() => undefined); });
  return { ...h, open };
}
test("HandoverControls mounted (code r1 BLOCKING 1): a refreshed photo count is not double-counted", { timeout: 240000 }, async t => {
  const h = await withHarness(t); if (!h) return; const { open, jpeg, calls } = h;
  // BLOCKING 1: 6 photos, upload one, refresh → the server says 7. 補照片 must still open the picker (no false full line).
  const page = await open(6);
  await page.setInputFiles('[data-testid="tenant-handover-picker"]', jpeg("seventh.jpg"));
  await page.waitForFunction(() => (window as unknown as W).refreshed === 1);
  await page.evaluate(() => (window as unknown as W).render(7));
  await page.waitForFunction(() => !document.querySelector('[data-testid="tenant-handover-uploads"]'), undefined, { timeout: 5000 });
  const chooser = page.waitForEvent("filechooser", { timeout: 5000 });
  await page.click('[data-testid="tenant-handover-add"]');
  await (await chooser).setFiles(jpeg("eighth.jpg"));
  assert.equal(await page.$('[data-testid="tenant-handover-full"]'), null, "7 photos: no full line, the picker opened");
  await page.waitForFunction(() => (window as unknown as W).refreshed === 2);
  await page.evaluate(() => (window as unknown as W).render(8));
  await page.click('[data-testid="tenant-handover-add"]');
  assert.equal(await page.textContent('[data-testid="tenant-handover-full"]'), "這次點交的照片已經滿 8 張，不能再加。要補充請用文字說明。");
  assert.deepEqual((await calls(page)).filter(c => c.startsWith("prepare")), ["prepare:seventh.jpg", "prepare:eighth.jpg"], "exactly two uploads, nothing at 8");

});
test("HandoverControls mounted (code r1 BLOCKING 2): 重新上傳 on a failed file resumes the rest of the batch", { timeout: 240000 }, async t => {
  const h = await withHarness(t); if (!h) return; const { open, jpeg, states, calls } = h;
  // BLOCKING 2: a, b, c selected; a's PUT fails; 重新上傳 on a recovers it AND sends b and c.
  const page = await open(0);
  await page.evaluate(() => { (window as unknown as W).putFailures = 1; });
  await page.setInputFiles('[data-testid="tenant-handover-picker"]', [jpeg("a.jpg"), jpeg("b.jpg"), jpeg("c.jpg")]);
  await page.waitForFunction(() => document.querySelector('[data-testid="tenant-handover-uploads"] li[data-state="failed"]'));
  assert.deepEqual(await states(page), ["failed", "queued", "queued"]);
  assert.equal((await page.$$('[data-testid="tenant-handover-uploads"] button')).length, 1, "only the failed file has 「重新上傳」");
  await page.click('[data-testid="tenant-handover-uploads"] button');
  await page.waitForFunction(() => (window as unknown as W).refreshed === 1);
  assert.deepEqual(await states(page), ["done", "done", "done"]);
  assert.deepEqual(await calls(page), ["prepare:a.jpg", "put:a.jpg", "status:a.jpg", "finalize:a.jpg", "prepare:b.jpg", "put:b.jpg", "finalize:b.jpg", "prepare:c.jpg", "put:c.jpg", "finalize:c.jpg"]);

});
test("HandoverControls mounted (code r1 SHOULD 3): leaving the page discards this session's unfinished intents", { timeout: 240000 }, async t => {
  const h = await withHarness(t); if (!h) return; const { open, jpeg, calls } = h;
  // SHOULD 3: leaving the page (pagehide) and unmounting discard this session's unfinished intents, never finished ones.
  const page = await open(0);
  await page.evaluate(() => { (window as unknown as W).putFailures = 1; });
  await page.setInputFiles('[data-testid="tenant-handover-picker"]', [jpeg("left.jpg"), jpeg("never.jpg")]);
  await page.waitForFunction(() => document.querySelector('[data-testid="tenant-handover-uploads"] li[data-state="failed"]'));
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  assert.deepEqual((await calls(page)).filter(c => c.startsWith("discard")), ["discard:left.jpg"], "only the started, unfinished intent; the queued file never had one");
  await page.evaluate(() => (window as unknown as W).unmount());
  assert.deepEqual((await calls(page)).filter(c => c.startsWith("discard")), ["discard:left.jpg"], "unmount after pagehide does not discard twice");
  // The real discard goes to the session-bound v3 route with keepalive and no abort signal (code r2 BLOCKING 2).
  assert.match(source("src/components/v3/tenant/handover-client.tsx"), /discard: async intentId => \(await fetch\(`\$\{base\}\/discard`, \{ method: "POST", headers: json, body: JSON\.stringify\(\{ intentId \}\), keepalive: true \}\)\)\.ok,/);
});

// Codex code r2 BLOCKING 1: leaving the page stops the queue. Exactly the reviewed race: A and B selected, A's PUT paused,
// the component unmounts, the discard's response is held, then A's PUT resolves successfully. After cleanup nothing is
// prepared, PUT, finalized or replied: no finalize:a, nothing for B; only discards of A.
test("HandoverControls mounted (code r2 BLOCKING 1): unmount mid-PUT stops the queue — no finalize, no next file, only discards", { timeout: 240000 }, async t => {
  const h = await withHarness(t); if (!h) return; const { open, jpeg, calls } = h;
  const page = await open(0);
  await page.evaluate(() => { const w = window as unknown as W; w.pausePut = true; w.holdDiscard = true; });
  await page.setInputFiles('[data-testid="tenant-handover-picker"]', [jpeg("a.jpg"), jpeg("b.jpg")]);
  await page.waitForFunction(() => (window as unknown as W).calls.includes("put:a.jpg"));
  await page.evaluate(() => (window as unknown as W).unmount());
  const atUnmount = await calls(page);
  assert.deepEqual(atUnmount, ["prepare:a.jpg", "put:a.jpg", "discard:a.jpg"]);
  await page.evaluate(() => (window as unknown as W).releasePut(true));
  // Wait for the outcome (one more discard of A, or the reviewed bug: finalize:a / anything for B), not a fixed time.
  await page.waitForFunction(() => { const c = (window as unknown as W).calls; return c.filter(x => x === "discard:a.jpg").length === 2 || c.some(x => x === "finalize:a.jpg" || x.includes("b.jpg")); }, undefined, { timeout: 30000 });
  await page.evaluate(() => (window as unknown as W).releaseDiscard(true));
  await new Promise(resolve => setTimeout(resolve, 500));
  const after = (await calls(page)).slice(atUnmount.length);
  assert.ok(after.every(c => c === "discard:a.jpg"), `after cleanup only discards of A: ${after.join(",")}`);
  assert.deepEqual((await calls(page)).filter(c => /^(prepare|put|finalize|status):/.test(c)), ["prepare:a.jpg", "put:a.jpg"]);
  assert.equal((await calls(page)).some(c => c.includes("b.jpg")), false, "B is never prepared");
  assert.equal((await page.evaluate(() => (window as unknown as W).refreshed)), 0);
});

test("HandoverControls mounted (code r2 BLOCKING 1): pagehide mid-PUT in 有不同意見 stops the queue and sends no reply; the restore reloads", { timeout: 240000 }, async t => {
  const h = await withHarness(t); if (!h) return; const { open, jpeg, calls } = h;
  const page = await open(0);
  await page.click('[data-testid="tenant-handover-open-disagree"]');
  await page.fill("textarea", "牆上兩處釘孔入住就有");
  await page.evaluate(() => { (window as unknown as W).pausePut = true; });
  await page.setInputFiles('[data-testid="tenant-handover-picker"]', [jpeg("a.jpg"), jpeg("b.jpg")]);
  await page.click('[data-testid="tenant-handover-send"]');
  await page.waitForFunction(() => (window as unknown as W).calls.includes("put:a.jpg"));
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  await page.evaluate(() => (window as unknown as W).releasePut(true));
  await page.waitForFunction(() => { const c = (window as unknown as W).calls; return c.filter(x => x === "discard:a.jpg").length === 2 || c.some(x => x === "finalize:a.jpg" || x.includes("b.jpg")); }, undefined, { timeout: 30000 });
  await new Promise(resolve => setTimeout(resolve, 500));
  const afterLeave = await calls(page);
  assert.equal(afterLeave.includes("reply"), false, "no reply after leaving");
  assert.equal(afterLeave.some(c => c === "finalize:a.jpg" || c.includes("b.jpg")), false, afterLeave.join(","));
  assert.ok(afterLeave.filter(c => c === "discard:a.jpg").length >= 1);
  assert.equal(await page.inputValue("textarea"), "牆上兩處釘孔入住就有", "the typed text is kept until the page goes");
  // Back from the back-forward cache: PR-054 (a) — the page reloads; nothing more is sent.
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await page.waitForFunction(() => (window as unknown as W).calls.includes("reload"), undefined, { timeout: 10000 });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual((await calls(page)).slice(afterLeave.length), ["reload"]);
});

// Codex code r3 BLOCKING (PENDING-RON PR-054 (a)): a back-forward-cache restore must never revive abandoned work. The exact
// failing order: A and B selected in 有不同意見 → A's prepare paused → persisted pagehide → cleanup finishes → persisted
// pageshow → A's prepare resolves. After the leave: no PUT, no finalize, nothing for B, no reply; a reload is requested;
// A's stray intent (created by the late prepare) gets its discard.
test("HandoverControls mounted (code r3 BLOCKING): a bfcache restore with a prepare still pending reloads and never resumes the queue", { timeout: 240000 }, async t => {
  const h = await withHarness(t); if (!h) return; const { open, jpeg, calls } = h;
  const page = await open(0);
  await page.click('[data-testid="tenant-handover-open-disagree"]');
  await page.fill("textarea", "冷氣濾網沒清");
  await page.evaluate(() => { (window as unknown as W).pausePrepare = true; });
  await page.setInputFiles('[data-testid="tenant-handover-picker"]', [jpeg("a.jpg"), jpeg("b.jpg")]);
  await page.click('[data-testid="tenant-handover-send"]');
  await page.waitForFunction(() => (window as unknown as W).calls.includes("prepare:a.jpg"));
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  // Let the leave-time cleanup finish (the discard is issued and answered) before the restore.
  await page.waitForFunction(() => (window as unknown as W).calls.includes("discard:a.jpg"));
  await new Promise(resolve => setTimeout(resolve, 200));
  const atLeave = await calls(page);
  assert.deepEqual(atLeave, ["prepare:a.jpg", "discard:a.jpg"]);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await page.evaluate(() => (window as unknown as W).releasePrepare(true));
  // Wait for the outcome: the reload, or the reviewed bug (anything uploaded or replied).
  await page.waitForFunction(() => { const c = (window as unknown as W).calls; return c.includes("reload") || c.some(x => /^(put|finalize):|b\.jpg|^reply$/.test(x)); }, undefined, { timeout: 15000 });
  await new Promise(resolve => setTimeout(resolve, 500));
  const after = (await calls(page)).slice(atLeave.length);
  assert.equal(after.some(c => /^(put|finalize|status):/.test(c) || c.includes("b.jpg") || c === "reply"), false, `nothing resumes after the leave: ${after.join(",")}`);
  assert.ok(after.includes("reload"), `a reload is requested: ${after.join(",")}`);
  const prepared = after.indexOf("prepared:a.jpg"), stray = after.indexOf("discard:a.jpg", prepared);
  assert.ok(prepared >= 0 && stray > prepared, `A's stray intent gets its discard after the late prepare: ${after.join(",")}`);
  assert.ok(stray < after.indexOf("reload"), "the discard is sent before the page reloads");
});

test("upload ladder (code r2): stop() is checked before every step; a step in flight is followed only by a discard", async () => {
  let left = true;
  let f = fake({});
  assert.equal(await sendHandoverFile(item(), jpg, f.t, () => left), "cancelled"); assert.deepEqual(f.calls, [], "left before anything: nothing is sent");
  for (const [after, expected] of [
    ["prepare", ["prepare:i1", "discard:i1"]],
    ["put", ["prepare:i1", "put:i1", "discard:i1"]],
    ["finalize", ["prepare:i1", "put:i1", "finalize:i1", "discard:i1"]],
  ] as const) {
    f = fake({}); left = false;
    const t2: UploadTransport = { ...f.t, [after]: async (...args: unknown[]) => { const r = await (f.t[after] as (...a: unknown[]) => Promise<unknown>)(...args); left = true; return r; } };
    assert.equal(await sendHandoverFile(item(), jpg, t2, () => left), "cancelled", after);
    assert.deepEqual(f.calls, expected, after);
  }
  // In the recovery ladder too: leaving during the status read sends nothing more than one discard.
  f = fake({ status: [{ status: "pending", current: true }] }); left = false;
  const t3: UploadTransport = { ...f.t, status: async id => { const r = await f.t.status(id); left = true; return r; } };
  assert.equal(await sendHandoverFile(item(true), jpg, t3, () => left), "cancelled");
  assert.deepEqual(f.calls, ["status:i1", "discard:i1"]);
});
