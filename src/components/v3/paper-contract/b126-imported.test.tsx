// B-126 R25-IMPORT. Stories: hub 07-brand/brand-3.0-1113/stories.md MGT-158-AC26 (staff 簽約 card for an imported lease,
// optional MGT-158-AC5 paper upload, no 送出簽署) and TEN-60-AC15 (tenant / owner see the terms only). Screens
// R25-LEASE-IMPORTED, R25-TEN-LEASE-IMPORTED; frames 「第二十五輪」 「租約・既有租約（匯入）」 and 「租客・我的租約（既有租約）」.
// No browser, network, server action, database or secret configuration is loaded.
import React from "react";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import { renderToStaticMarkup as render } from "react-dom/server";
import { prerenderToNodeStream } from "react-dom/static";
import type { PaperCardProps } from "./card";
import type { PaperContractView } from "../../../server/paper-contract-v3";
import * as views from "./views";
import * as dates from "./dates";
import * as requests from "./request";
import * as esignCard from "../m/leases/esign-card";
import { paperCopy as c } from "./copy";
import { esignCopy } from "../../../i18n/lanes/brand-v3-esign";
import type { EsignCardProps } from "../m/leases/esign-card";
import type { OnlineSigning } from "../m/leases/esign-model";
import * as tenantLease from "../tenant/lease";
import { brandV3TenantLeaseRepairCopy } from "../../../i18n/lanes/brand-v3-tenant-lease-repair";

const e = esignCopy("zh-TW");
const requireHere = createRequire(import.meta.url);
const id = "00000000-0000-4000-8000-000000000001";
const file = { id: "00000000-0000-4000-8000-000000000002", name: "租約.pdf", mime: "application/pdf", size: 123 };
const empty: PaperContractView = { contract: null, legacy: [], voidedCount: 0, upload: "allowed" };
const live: PaperContractView = { contract: { id, signedOn: "2026-11-23", uploadedAt: "2026-11-23T08:40:00+00:00", uploadedBy: { id, name: "王怡君" }, files: [file] }, legacy: [], voidedCount: 0, upload: "signed" };
const base: PaperCardProps = { dates: { timezone: "Asia/Taipei", calendar: "gregorian", locale: "zh-TW" }, subtitle: "信義路 2 樓・陳怡君",
  leaseId: id, view: empty, role: "admin", today: "2026-11-24", canUpload: true, canVoid: false, online: null };
const data: EsignCardProps["data"] = { organization: { name: "安居物業", timezone: "Asia/Taipei", today: "2026-11-24", maximum: "2026-12-24", firm_kind: "firm", created_by: id },
  onlineSendBlocked: false, tenants: [{ name: "陳怡君", contactId: id, joined: true }], owners: [], ownerOption: false, companySigners: [{ id, name: "陳志明" }], defaultCompanySigner: id };
const open: OnlineSigning = { mode: "online", caseId: "case", versionId: "version", v3: true, state: "open", halted: null, pair: "company_tenant", signBy: "2026-12-24T16:00:00.000Z",
  signers: [{ userId: "tenant", contactId: id, name: "陳怡君", role: "tenant", represents: null, status: "pending", signedAt: null, foreign: false, documentCheckPending: false, haltedBy: false }],
  selfSign: false, canVoid: true, resend: null };
const electronic = (view: EsignCardProps["view"] = { mode: "none", canVoid: false }, role: EsignCardProps["role"] = "admin"): EsignCardProps => ({
  leaseId: id, role, view, log: [], data, locale: "zh-TW", calendar: "gregorian",
  send: async () => { throw Error("no send on an imported lease"); }, step: async () => { throw Error("no mutation during rendering"); } });
/** No online signing control of any kind: the send form, its file/deadline fields, reminders or resend. */
const NO_SEND = /送出簽署|v3-esign-send|name="pdf"|簽署期限|重新送出|再寄一次|前往簽署|改用紙本/;

function compile(path: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked ${name}`);
  }, exports);
  return exports;
}
const cardMocks = (react: unknown = React, refresh = () => {}) => ({ "../../../i18n/lanes/brand-v3-esign": { esignCopy }, "../m/leases/esign-card": esignCard, react, "./views": views, "./copy": { paperCopy: c },
  "./dates": dates, "./request": requests, "next/navigation": { useRouter: () => ({ refresh }) },
  "../../../server/esign/actions-v3": { actionEsignStep3: async () => { throw Error("unexpected online write"); } } });
const PaperCard = compile("src/components/v3/paper-contract/card.tsx", cardMocks()).PaperCard as React.FC<PaperCardProps>;
async function withRouter(node: React.ReactNode) {
  const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime");
  return render(<AppRouterContext.Provider value={{ refresh() {} } as NonNullable<React.ContextType<typeof AppRouterContext>>}>{node}</AppRouterContext.Provider>);
}

test("MGT-158-AC26 R25-LEASE-IMPORTED: admin and manager see 既有租約（匯入）, 匯入日 and the line; upload offered; no 送出簽署", async () => {
  for (const role of ["admin", "manager"] as const) for (const withOnline of [true, false]) {
    const html = await withRouter(<PaperCard {...base} role={role} imported="2026-11-24" electronic={withOnline ? electronic(undefined, role) : undefined} />);
    assert.equal((html.match(/<h2>簽約<\/h2>/g) ?? []).length, 1, `${role} ${withOnline}`);
    // Frame order: 方式, 匯入日 {date}, the line, then the one text button.
    assert.match(html, /<span>方式<\/span><b>既有租約（匯入）<\/b>[\s\S]*<span>匯入日<\/span><b>11\/24（二）<\/b>[\s\S]*<p>此租約匯入時已在履行，無須重新簽署。<\/p>[\s\S]*<button class="btn txt">上傳已簽署的紙本租約<\/button>/);
    // The button opens the MGT-158-AC5 dialog (its title, file picker, required 簽約日, 上傳).
    for (const text of [c.uploadTitle, c.choose, c.date, c.visibility, c.upload]) assert.ok(html.includes(text), text);
    assert.doesNotMatch(html, NO_SEND);
    assert.equal((html.match(/btn pri/g) ?? []).length, 1, "only the dialog's 上傳 is solid");
  }
  // A voided or expired online signing on the lease never brings back the send form or 重新送出.
  for (const state of ["voided", "expired"] as const) {
    const html = await withRouter(<PaperCard {...base} imported="2026-11-24" electronic={electronic({ ...open, state, resend: { pair: "company_tenant", companySignerId: id, previousVersionId: "version", leaseTerms: null, foreign: [] } })} />);
    assert.ok(html.includes(e.imported), state); assert.doesNotMatch(html, NO_SEND);
  }
  // Archived / ended leases keep the facts and offer no upload (canUpload is decided by the entry, unchanged).
  const closed = await withRouter(<PaperCard {...base} canUpload={false} imported="2026-11-24" electronic={electronic()} />);
  assert.ok(closed.includes(e.importedNote)); assert.doesNotMatch(closed, /<button class="btn txt">上傳已簽署的紙本租約<\/button>|type="file"/); assert.doesNotMatch(closed, NO_SEND);
});

test("MGT-158-AC26 → AC5: 「上傳已簽署的紙本租約」 opens the approved upload dialog", () => {
  const cells: unknown[] = []; let cursor = 0;
  const hooks = { ...React,
    useState(initial: unknown) { const at = cursor++; if (!(at in cells)) cells[at] = initial; return [cells[at], (v: unknown) => { cells[at] = typeof v === "function" ? v(cells[at]) : v; }]; },
    useRef(initial: unknown) { const at = cursor++; if (!(at in cells)) cells[at] = { current: initial }; return cells[at]; } };
  const Card = compile("src/components/v3/paper-contract/card.tsx", cardMocks(hooks)).PaperCard as (p: PaperCardProps) => React.ReactNode;
  type Node = React.ReactElement<Record<string, unknown>>;
  const dialogs: { label: unknown; open: boolean }[] = [];
  const expand = (value: React.ReactNode): React.ReactNode => {
    if (Array.isArray(value)) return value.map(expand);
    if (!React.isValidElement(value)) return value;
    const el = value as Node;
    if (typeof el.type === "function") return expand((el.type as (p: unknown) => React.ReactNode)(el.props));
    if (el.type === "dialog") { const ref = el.props.ref as { current: unknown };
      if (!ref.current) { const d = { label: el.props["aria-label"], open: false, showModal() { this.open = true; }, close() { this.open = false; } }; ref.current = d; dialogs.push(d); } }
    return React.cloneElement(el, undefined, expand(el.props.children as React.ReactNode));
  };
  const walk = (value: React.ReactNode): Node[] => Array.isArray(value) ? value.flatMap(walk) : React.isValidElement(value) ? [value as Node, ...walk((value as Node).props.children as React.ReactNode)] : [];
  cursor = 0;
  const buttons = walk(expand(Card({ ...base, imported: "2026-11-24", electronic: electronic() }))).filter(n => n.type === "button" && n.props.children === c.importedEntry);
  assert.equal(buttons.length, 1);
  (buttons[0].props.onClick as () => void)();
  assert.deepEqual(dialogs.filter(d => d.open).map(d => d.label), [c.uploadTitle]);
});

test("MGT-158-AC26 after a paper upload the card is 已簽約（紙本） (MGT-158-AC5), not the imported card", async () => {
  // The entry passes no 匯入日 once paper is recorded; even a stale one never paints over the recorded card.
  for (const imported of [null, "2026-11-24"]) {
    const html = await withRouter(<PaperCard {...base} canUpload={false} view={live} imported={imported} electronic={electronic()} />);
    for (const text of [c.done, c.signed, "王怡君", file.name]) assert.ok(html.includes(text), text);
    assert.doesNotMatch(html, /既有租約（匯入）|匯入日|<button class="btn txt">上傳已簽署的紙本租約<\/button>/); assert.doesNotMatch(html, NO_SEND);
  }
});

test("MGT-158-AC26 an online signing already open on an imported lease keeps its own status card", async () => {
  const html = await withRouter(<PaperCard {...base} canUpload={false} imported="2026-11-24" electronic={electronic(open)}
    online={{ caseId: "case", versionId: "version", halted: false, canVoid: true }} />);
  assert.ok(html.includes("待陳怡君簽署")); assert.doesNotMatch(html, /既有租約（匯入）|v3-esign-send/);
});

test("MGT-158-AC26 with paper upload OFF: the e-sign card shows the imported facts with no upload and no send", () => {
  for (const role of ["admin", "manager"] as const) {
    const html = render(<esignCard.EsignCardV3 {...electronic(undefined, role)} imported="2026-11-24" />);
    assert.match(html, /<h2>簽約<\/h2><dl class="v3-esign-method" data-testid="esign-imported"><dt>方式<\/dt><dd>既有租約（匯入）<\/dd><dt>匯入日<\/dt><dd>11\/24（二）<\/dd><\/dl><p class="v3-esign-note">此租約匯入時已在履行，無須重新簽署。<\/p><\/section>/);
    assert.doesNotMatch(html, NO_SEND); assert.doesNotMatch(html, /<button|上傳/);
  }
  for (const role of ["accountant", "maintenance", null] as const) assert.equal(render(<esignCard.EsignCardV3 {...electronic(undefined, role)} imported="2026-11-24" />), "");
});

test("MGT-191-AC5: unsigned lease actions distinguish online signing from paper only", async () => {
  const card = await withRouter(<PaperCard {...base} electronic={electronic()} />);
  assert.match(card, /<form[^>]*class="v3-esign-send"[\s\S]*送出簽署[\s\S]*改用紙本：上傳已簽署的租約<\/button><\/form>/);
  assert.doesNotMatch(card, /既有租約（匯入）|匯入日|<button class="btn txt">上傳已簽署的紙本租約<\/button>/);
  const paperOnly = await withRouter(<PaperCard {...base} />);
  assert.match(paperOnly, /<h2>簽約<\/h2><p>尚未簽約。<\/p><button[^>]*class="btn pri"[^>]*>上傳已簽署的紙本租約<\/button>/);
  assert.doesNotMatch(paperOnly, /既有租約（匯入）|匯入日|改用紙本|送出簽署/);
  const dates = { ...base.dates, locale: "en" as const };
  const enOnly = await withRouter(<PaperCard {...base} dates={dates} />);
  assert.match(enOnly, /<h2>Signing<\/h2><p>Not signed yet\.<\/p><button[^>]*class="btn pri"[^>]*>Upload the signed paper lease<\/button>/);
  const enBoth = await withRouter(<PaperCard {...base} dates={dates} electronic={{ ...electronic(), locale: "en" }} />);
  assert.match(enBoth, /Send for signing<\/button>[\s\S]*Switch to paper: Upload the signed lease<\/button>/);
  const esignOnly = await withRouter(<esignCard.EsignCardV3 {...electronic()} imported={null} />);
  assert.match(esignOnly, /送出簽署/); assert.doesNotMatch(esignOnly, /既有租約（匯入）|匯入日/);
});

test("MGT-158-AC26 entry reads 匯入日 only for an imported lease with no paper; a failed read is GS-02 with no send form", async () => {
  for (const s of [
    { esign: "imported", view: empty, reads: 1, imported: "2026-11-24", upload: true },
    { esign: "imported", view: live, reads: 0, imported: null, upload: false },
    { esign: "not_sent", view: empty, reads: 0, imported: null, upload: true },
    { esign: "fully_signed", view: empty, reads: 0, imported: null, upload: false },
  ]) {
    let passed: Record<string, unknown> = {}, reads = 0;
    const mod = compile("src/components/v3/paper-contract/entry.tsx", {
      "../../../server/paper-contract-v3": { paperContractAvailableFor: async () => true, paperContractView3: async () => s.view },
      "../../../server/paper-contract-ui": { paperDateContext: async () => ({ today: "2026-11-24", timezone: "Asia/Taipei" }),
        importedLeaseDay: async (_session: unknown, leaseId: string) => { reads++; assert.equal(leaseId, id); return "2026-11-24"; } },
      "../../../server/esign/access": { esignAvailableFor: async () => false }, "../../../server/esign/v3": {}, "../m/leases/esign-card": esignCard,
      "./card": { PaperCard: (props: Record<string, unknown>) => { passed = props; return null; } }, "./views": views,
    });
    render(await (mod.PaperContractEntry as (p: unknown) => Promise<React.ReactNode>)({ session: { kind: "staff", role: "admin", calendar: "gregorian", locale: "zh-TW" },
      leaseId: id, esign: s.esign, status: "active", archived: false, place: "信義路 2 樓", tenant: "陳怡君", electronic: electronic() }));
    assert.equal(reads, s.reads, JSON.stringify(s)); assert.equal(passed.imported, s.imported, JSON.stringify(s)); assert.equal(passed.canUpload, s.upload, JSON.stringify(s));
  }
  // A thrown read and a missing day (the lease says imported but no day comes back) are both GS-02, never the send form.
  for (const day of [async () => { throw Error("unavailable"); }, async () => null]) {
  const mod = compile("src/components/v3/paper-contract/entry.tsx", {
    "../../../server/paper-contract-v3": { paperContractAvailableFor: async () => true, paperContractView3: async () => empty },
    "../../../server/paper-contract-ui": { paperDateContext: async () => ({ today: "2026-11-24", timezone: "Asia/Taipei" }), importedLeaseDay: day },
    "../../../server/esign/access": { esignAvailableFor: async () => false }, "../../../server/esign/v3": {}, "../m/leases/esign-card": esignCard,
    "./card": { PaperCard: () => { throw Error("no card after a failed read"); } }, "./views": views,
  });
  const html = await withRouter(await (mod.PaperContractEntry as (p: unknown) => Promise<React.ReactNode>)({ session: { kind: "staff", role: "admin" }, leaseId: id,
    esign: "imported", status: "active", archived: false, place: "", tenant: "", electronic: electronic() }));
  assert.match(html, /role="alert">目前無法載入，請再試一次。/); assert.match(html, /<button(?=[^>]*name="tab")(?=[^>]*value="sign")[^>]*>再試一次<\/button>/); assert.doesNotMatch(html, NO_SEND);
  }
});

test("MGT-158-AC26 lease page panel with paper OFF reads 匯入日 for an imported lease only", async () => {
  for (const [esign, day] of [["imported", "2026-11-24"], ["not_sent", "2026-11-24"], ["imported", null]] as const) {
    let reads = 0;
    const api = compile("src/components/v3/m/leases/esign-panel.tsx", {
      react: React, "node:crypto": { randomUUID: () => "request" },
      "../../../../server/esign/v3": { esignFlowV3: { view: async () => ({ mode: "none", canVoid: false }), sendForm: async () => data, log: async () => [] } },
      "../../../../server/esign/actions-v3": { actionEsignSend3: async () => { throw Error("no send"); }, actionEsignStep3: async () => { throw Error("no step"); } },
      "../../../../server/invite-card": {}, "../../../../i18n/lanes/brand-v3-invite-card": {}, "../invite-card": {},
      "../../paper-contract/views": views,
      "../../paper-contract/entry": { PaperContractEntry: () => { throw Error("paper is OFF"); } },
      "../../../../server/paper-contract-v3": { paperContractAvailableFor: async () => false },
      "../../../../server/paper-contract-ui": { importedLeaseDay: async () => { reads++; return day; } },
      "./esign-card": esignCard, "../../../../server/esign/access": { management: () => true },
      "../../../../i18n/lanes/brand-v3-esign": { esignCopy },
    }) as { EsignPanelV3: (p: unknown) => Promise<React.ReactNode> };
    const html = await withRouter(await api.EsignPanelV3({ session: { role: "admin", kind: "staff", locale: "zh-TW", calendar: "gregorian" }, leaseId: id,
      paper: { esign, status: "active", archived: false, place: "信義路 2 樓", tenant: "陳怡君" } }));
    assert.equal(reads, esign === "imported" ? 1 : 0);
    if (day === null) { assert.match(html, /role="alert">目前無法載入，請再試一次。/); assert.doesNotMatch(html, NO_SEND); assert.doesNotMatch(html, /既有租約（匯入）/); }
    else if (esign === "imported") { assert.ok(html.includes("既有租約（匯入）")); assert.ok(html.includes("11/24（二）")); assert.doesNotMatch(html, NO_SEND); }
    else { assert.match(html, /送出簽署/); assert.doesNotMatch(html, /既有租約（匯入）/); }
  }
});

test("MGT-158-AC26 匯入日 reader: admin/manager only, session org, imported rows only, org-local day of created_at, read-only", async () => {
  const calls: { sql: string; args: unknown[]; scope: unknown; options: unknown }[] = [];
  const mod = compile("src/server/paper-contract-ui.ts", {
    "./b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => s },
    "./repair-rules": { isUuid: (s: string) => /^[0-9a-f-]{36}$/.test(s) },
    "./db": { tx: async (_user: string, work: (c: unknown) => Promise<unknown>, scope: unknown, options: unknown) => work({
      query: async (sql: string, args: unknown[]) => { calls.push({ sql, args, scope, options }); return { rows: [{ day: "2026-11-24" }] }; } }) },
  });
  const read = mod.importedLeaseDay as (s: unknown, lease: string) => Promise<string | null>;
  const staff = (role: string) => ({ kind: "staff", role, userId: "u", orgId: "org", environment: "live" });
  for (const role of ["admin", "manager"]) assert.equal(await read(staff(role), id), "2026-11-24");
  for (const session of [staff("accountant"), staff("maintenance"), { kind: "tenant", role: null, orgId: "org" }, { kind: "owner", role: null, orgId: "org" }]) assert.equal(await read(session, id), null);
  assert.equal(await read(staff("admin"), "not-a-uuid"), null);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.deepEqual(call.args, ["org", id]); assert.deepEqual(call.scope, { orgId: "org", environment: "live" }); assert.deepEqual(call.options, { readOnly: true });
    assert.match(call.sql, /\(l\.created_at AT TIME ZONE o\.timezone\)::date::text AS day/);
    assert.match(call.sql, /WHERE l\.org_id=\$1 AND l\.id=\$2 AND l\.esign_status='imported'/);
    assert.doesNotMatch(call.sql, /\b(INSERT|UPDATE|DELETE)\b/);
  }
});

async function prerender(node: React.ReactNode) {
  const { prelude } = await prerenderToNodeStream(<>{node}</>);
  let out = "";
  for await (const chunk of prelude) out += chunk;
  return out.replace(/<!--\/?\$-->/g, "");
}

test("TEN-60-AC15 R25-TEN-LEASE-IMPORTED: the tenant's 我的租約 shows the terms only; after paper upload TEN-60-AC4 applies", async () => {
  const copy = brandV3TenantLeaseRepairCopy("zh-TW").lease;
  for (const paper of [false, true]) {
    const mocks = {
      "@/components/link": { default: (p: { href: string; children: React.ReactNode }) => <a href={p.href}>{p.children}</a> },
      "../../../i18n/lanes/brand-v3-b089": { B089_COPY: { noLease: "no lease", loading: "loading" } },
      "../../../i18n": { makeT: () => (key: string) => key },
      "../../../i18n/tenant-signed-pdf": { tenantSignedPdfStrings: () => ({ title: "signed", notice: "", current: "", historical: "", uploaded: "", view: "", download: "" }) },
      "../../../server/b090-tenant-lease-repair": { tenantLeaseView: async () => ({ state: "ready", idGate: false, signedPdfs: [],
        money: { lease: { place: "信義路 2 樓", status: "active", start_date: "2026-03-01", end_date: "2027-02-28", firm: "安居物業", first_period_basis: null } },
        terms: { place: "信義路 2 樓", start: "2026-03-01", end: "2027-02-28", rentMinor: 1800000, depositMinor: 3600000, currency: "TWD", dueDay: 5 } }) },
      "../../../server/paper-lease-history-time": { signedPdfUploadedAt: () => null },
      // An imported lease has no signing case: no 「待簽署的租約」 view, no completed or voided signing.
      "../../../server/esign/signer-ui": { signerLeaseUI3: async () => null, signerCompletedUI3: async () => null, signerVoidedUI3: async () => null },
      "../../esign-signer-v3": { SignerPage3: ({ children }: { children: React.ReactNode }) => <>{children}</> },
      "../../../server/brand-v4": { pageBrandV4: async () => false }, "../../v4/signer-pages": {}, "../../v4/tenant-lease": {}, // 4.0 has its own test
      "../../esign-signer-v3-route": { SignerRoute3: () => <p>待簽署的租約</p>, SignerPaper3: async () => paper ? <section data-testid="signer-paper-v3">已簽約（紙本）</section> : null,
        TenantSignedFile3: () => null, SignerVoidedNotice3: () => null },
      "./intent-entry": { tenantIntentEntry: async () => null }, "../../../server/sandbox-data": { displaySampleName: (s: string) => s },
      "../../first-period-summary": { FirstPeriodSummary: () => null }, "../../pdf-download-button": { PdfDownloadButton: () => null },
      "./lease": tenantLease, "./handover-entry": { TenantHandoverLeaseEntry: () => null, TenantClosedLeaseHandoverEntry: () => null }, "../topup/entry": { TenantSettlementEntry: () => null },
    };
    const { TenantLeaseV3Route } = compile("src/components/v3/tenant/lease-route.tsx", mocks) as { TenantLeaseV3Route: React.FC<Record<string, unknown>> };
    const html = await prerender(<TenantLeaseV3Route session={{ kind: "tenant", locale: "zh-TW", calendar: "gregorian", orgId: "org", leaseId: id }} leaseId={id} />);
    for (const text of [copy.title, copy.place, "信義路 2 樓", copy.period, copy.rent, copy.deposit]) assert.ok(html.includes(text), text);
    assert.doesNotMatch(html, /待簽署的租約|送出簽署|前往簽署|既有租約（匯入）|匯入日|上傳/);
    assert.equal(html.includes("已簽約（紙本）"), paper);
  }
});

test("TEN-60-AC15 owner: an imported lease with no paper adds no contract entry; the contracts page shows the terms only", async () => {
  let fileReads = 0;
  const mod = compile("src/components/v3/paper-contract/owner-entry.tsx", {
    "@/components/link": { default: () => <a>link</a> },
    "../../../server/paper-contract-v3": { paperContractAvailableFor: async () => true, paperContractView3: async () => empty },
    "../../../server/paper-contract-ui": { ownerPaperLease: async () => id },
    // No signing case on an imported lease: neither a completed online contract nor a 3.0 signing.
    "../../../server/esign/signer-ui": { ownerLeaseFilesUI3: async () => { fileReads++; return { leaseId: id, completed: false, v3: false }; }, signerLeaseUI3: async () => null },
    "../../../lib/esign-signer-v3": { signerCanAct3: () => false }, "./copy": { paperCopy: c },
    "../../../server/brand-v4": { pageBrandV4: async () => assert.fail("nothing to draw") }, "../../v4/owner-unit": {},
  });
  assert.equal(await (mod.OwnerPaperEntry as (p: unknown) => Promise<unknown>)({ session: { kind: "owner" }, unitId: id, roomId: null }), null);
  assert.equal(fileReads, 1);
  const page = render(<views.OwnerPaperView leaseId={id} view={empty} tenant="陳怡君" period="2026/03/01–2027/02/28" dates={base.dates} />);
  for (const text of [c.ownerTitle, c.current, c.tenant, "陳怡君", c.period]) assert.ok(page.includes(text), text);
  assert.doesNotMatch(page, /簽署|簽約|既有租約（匯入）|匯入日|上傳/);
});

test("MGT-158-AC5/10/11/25/26 paper entry follows the staff read across signing switches and tenant join", async () => {
  const { esignV3PresentationFor } = await import("../../../server/esign/ui-v3");
  const { can } = await import("../../../server/perms");
  type Staff = import("../../../server/types").Session;
  let reads = 0, repeated = 0, enabled = true, signing = false;
  let view: PaperContractView | null = empty;
  const { PaperContractEntry } = compile("src/components/v3/paper-contract/entry.tsx", {
    "../../../server/paper-contract-v3": { paperContractAvailableFor: async () => enabled,
      paperContractView3: async (s: Staff) => { reads++; return can(s, "leases.edit") ? view : null; } },
    "../../../server/paper-contract-ui": {
      paperDateContext: async (s: Staff, key: string) => s.customRole && key !== "leases.edit" ? null : { today: base.today, timezone: base.dates.timezone },
      importedLeaseDay: async (s: Staff, _: string, key: string) => s.customRole && key !== "leases.edit" ? null : base.today },
    "../../../server/esign/access": { esignAvailableFor: async () => signing },
    "../../../server/esign/v3": { esignFlowV3: { view: async () => { repeated++; return { mode: "none" }; } } },
    "../m/leases/esign-card": esignCard, "./card": { PaperCard }, "./views": views,
  }) as { PaperContractEntry: (p: unknown) => Promise<React.ReactNode> };
  const page = { leaseId: id, esign: "sent", status: "pending_signature", archived: false, place: "", tenant: "" };
  for (const role of ["admin", "manager"] as const) {
    const session: Staff = { kind: "staff", role, orgId: id, sessionId: id, userId: id, liveOrgId: id,
      environment: "live", email: "staff@example.invalid", name: "Staff", leaseId: null, ...base.dates };
    const card = async (props = {}) => withRouter(await PaperContractEntry({ session, ...page, ...props }));
    for (const server of [false, true]) for (const company of [false, true]) for (const joined of [false, true]) {
      for (const state of ["none", "voided", "expired", "open", "halted"] as const) {
        const blocked = state === "open" || state === "halted";
        view = { ...empty, upload: blocked ? "open" : "allowed" };
        const panel = electronic(state === "none" ? undefined : { ...open, state, canVoid: blocked && role === "admin" }, role);
        panel.data = { ...data, tenants: [{ ...data.tenants[0], joined }] };
        reads = 0;
        signing = await esignV3PresentationFor(session, { enabled: () => server, org: async () => company, brand: async () => true });
        const html = await card({ electronic: signing ? panel : undefined });
        const label = JSON.stringify({ role, server, company, joined, state });
        assert.equal(reads, 1, label);
        assert.equal(html.includes(`>${c.entry}</button>`), signing && !blocked, label);
        assert.equal(html.includes("尚未簽約。"), !signing && !blocked, label);
        assert.equal(/<button[^>]*class="btn pri"[^>]*>上傳已簽署的紙本租約<\/button>/.test(html), !signing && !blocked, label);
        assert.doesNotMatch(html, /<h2>簽約<\/h2><\/section>/, label);
        if (state === "none") assert.equal(html.includes("送出簽署"), signing, label);
        assert.equal(html.includes(c.choose), !blocked, label);
        if (blocked) {
          assert.ok(html.includes(state === "halted" && server && company ? c.halted : c.blocked), label);
          if (server && company && role === "admin") assert.ok(html.includes(state === "halted" ? c.haltVoid : e.voidEntry), label);
        }
      }
    }
    view = empty;
    for (const props of [{ status: "draft" }, { esign: "declined" }, { esign: "partially_signed" },
      { status: "active", esign: "imported" }, { status: "ended", esign: "imported" }]) {
      assert.ok((await card(props)).includes(c.choose), JSON.stringify(props));
    }
    view = { ...empty, voidedCount: 1 };
    assert.ok((await card({ status: "active", esign: "not_sent" })).includes(c.choose));
    for (const props of [{ archived: true }, { status: "cancelled" }, { status: "active", esign: "fully_signed" }]) {
      assert.ok(!(await card(props)).includes(c.choose));
    }
    for (view of [live, { ...empty, legacy: [{ ...file, uploadedAt: "2026-11-24T00:00:00Z" }] }, { ...empty, upload: "signed" as const }]) {
      assert.ok(!(await card()).includes(c.choose));
    }
    // The panel only sees the latest version. An older open or completed version still controls the card.
    for (const upload of ["open", "signed"] as const) {
      view = { ...empty, upload };
      const html = await card({ electronic: electronic({ ...open, state: "voided" }, role) });
      assert.ok(html.includes(upload === "open" ? c.blocked : "此租約已簽署。"));
      assert.doesNotMatch(html, /v3-esign-send|type="file"|尚未簽約。/);
    }
    view = null;
    for (const online of [false, true]) for (const locale of ["zh-TW", "en"] as const) {
      const html = await card({ session: { ...session, locale }, electronic: online ? electronic(undefined, role) : undefined });
      assert.ok(html.includes(locale === "en" ? "Please try again." : "目前無法載入，請再試一次。"));
      assert.ok(html.includes(`action="/m/leases/${id}"`));
      assert.match(html, /<button(?=[^>]*name="tab")(?=[^>]*value="sign")[^>]*>/);
      assert.ok(html.includes(`>${locale === "en" ? "Try again" : "再試一次"}</button>`));
      assert.doesNotMatch(html, /v3-esign-send|type="file"|尚未簽約。|改用紙本/);
    }
    view = empty;
    const custom = (keys: string[]) => ({ ...session, customRole: { orgId: id, sessionId: id, userId: id, nativeRole: role, keys } });
    assert.ok(!(await card({ session: custom([]) })).includes(c.choose));
    assert.ok((await card({ session: custom(["leases.edit"]) })).includes(c.choose));
    assert.ok((await card({ session: custom(["leases.edit"]), status: "active", esign: "imported" })).includes(c.choose));
    enabled = false;
    reads = 0;
    assert.equal(await card(), "");
    enabled = true;
    assert.equal(await card({ session: { ...session, role: "accountant" } }), "");
    assert.equal(reads, 0);
  }
  assert.equal(repeated, 0, "reuse the panel instead of reading online signing again");
});

test("MGT-158-AC25: an admin may void a file on an active imported lease; then the card is 既有租約（匯入） again, with 作廢紀錄", async () => {
  const offered = async (role: "admin" | "manager", status = "active", archived = false, view: PaperContractView = live) => {
    let passed: Record<string, unknown> = {};
    const mod = compile("src/components/v3/paper-contract/entry.tsx", {
      "../../../server/paper-contract-v3": { paperContractAvailableFor: async () => true, paperContractView3: async () => view },
      "../../../server/paper-contract-ui": { paperDateContext: async () => ({ today: "2026-11-24", timezone: "Asia/Taipei" }), importedLeaseDay: async () => "2026-11-24" },
      "../m/leases/esign-card": esignCard, "./card": { PaperCard: (props: Record<string, unknown>) => { passed = props; return null; } }, "./views": views });
    render(await (mod.PaperContractEntry as (p: unknown) => Promise<React.ReactNode>)({ session: { kind: "staff", role, calendar: "gregorian", locale: "zh-TW" },
      leaseId: id, esign: "imported", status, archived, place: "信義路 2 樓", tenant: "陳怡君" }));
    return passed.canVoid;
  };
  assert.equal(await offered("admin"), true);
  assert.equal(await offered("manager"), false);
  assert.equal(await offered("admin", "ended"), false);
  assert.equal(await offered("admin", "active", true), false);
  assert.equal(await offered("admin", "active", false, empty), false);
  assert.match(await withRouter(<PaperCard {...base} canUpload={false} canVoid view={live} />), /作廢此份紙本租約<\/button>/);
  const after = await withRouter(<PaperCard {...base} view={{ ...empty, voidedCount: 1 }} imported="2026-11-24" />);
  for (const text of ["既有租約（匯入）", "已作廢紙本租約 1 份", c.historyEntry, "上傳已簽署的紙本租約"]) assert.ok(after.includes(text), text);
  assert.doesNotMatch(after, NO_SEND);
});
