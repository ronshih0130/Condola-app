import type { R3moView } from "../lib/r3mo-ui";
import type { TopupView } from "./mf3-deposit-topup";
import { appReact } from "./mounted-browser";

// 退租結算 for staff in a browser, with 3.0's page and 4.0's side by side on one made-up server. Names, homes and amounts are invented.
export const LEASE = "10000000-0000-4000-8000-000000000001", SETTLEMENT = "10000000-0000-4000-8000-000000000002";
export const uuid = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const cents = (n: number) => String(n * 100);
export type Line = R3moView["lines"][number];
export const line = (n: number, category: string, amount: number, more: object = {}) => ({ lineId: uuid(n), category, amountMinor: cents(amount), note: null, evidence: [], evidenceCount: 0, copiedFromLineId: null, ...more }) as unknown as Line;
export const photo = (n: number, fileName = "窗簾.jpg", mime = "image/jpeg") => ({ evidenceId: uuid(n), fileName, mime, kind: "settlement_upload" });
export type Settled = { deposit?: number; lines?: Line[]; refunded?: number; paid?: number; /** Sent versions, oldest first; the last is the current one. */ sent?: Line[][]; draft?: boolean } & Record<string, unknown>;

/** One view as the server gives it: figures follow from the lines, like in the real read. */
export function settled({ deposit = 19000, lines = [], refunded = 0, paid = 0, sent = [], draft = !sent.length, ...more }: Settled = {}): R3moView {
  const now = draft ? lines : sent[sent.length - 1], sum = (all: Line[]) => all.reduce((n, l) => n + Number(l.amountMinor), 0);
  const money = (all: Line[]) => { const net = deposit * 100 - sum(all) - refunded * 100 + paid * 100; return { depositMinor: cents(deposit), totalMinor: String(sum(all)), refundedMinor: cents(refunded), toppedUpMinor: cents(paid), remainingRefundMinor: String(Math.max(net, 0)), remainingTopupMinor: String(Math.max(-net, 0)) }; };
  return { settlementId: SETTLEMENT, revision: "7", currency: "TWD", minorUnit: 2, receiptSourceRevision: "1", draftVersion: draft ? sent.length + 1 : null, sentVersion: sent.length, lines: now,
    versions: sent.map((all, n) => ({ receiptSourceRevision: "1", versionNo: n + 1, sentAt: "2026-12-21T03:05:00Z", depositMinor: cents(deposit), totalMinor: String(sum(all)), lines: all, removed: (sent[n - 1] ?? []).filter(l => !all.some(x => x.copiedFromLineId === l.lineId)).map(l => ({ copiedFromLineId: l.lineId })) })),
    totals: money(now), actualDeposit: { state: "ready", amountMinor: cents(deposit), keeper: "company" }, refunds: [], publishedPosition: sent.length ? money(sent[sent.length - 1]) : null, canEditTerms: true, canPickHandover: true, ...more } as unknown as R3moView;
}
export const topups = (view: R3moView, entries: Partial<TopupView["entries"][number]>[] = [], more: Partial<TopupView> = {}): TopupView => {
  const t = view.totals, owed = Math.max(0, Number(t.totalMinor) - Number(t.depositMinor) + Number(t.refundedMinor));
  return { settlementId: SETTLEMENT, leaseId: LEASE, tenant: "林雅筑", currency: "TWD", minorUnit: 2, depositMinor: t.depositMinor!, deductionMinor: t.totalMinor!, owedMinor: String(owed), paidMinor: t.toppedUpMinor,
    entries: entries.map((entry, n) => ({ id: uuid(900 + n), amountMinor: t.toppedUpMinor, receivedOn: "2026-12-22", ...entry })) as TopupView["entries"], canRecord: owed > Number(t.toppedUpMinor), collector: "company", canVoid: true, ...more };
};

/** The page in the browser. `look`: which of the two draws. `window.calls` holds every request, `window.next` answers the next one instead. */
export async function settlementScript(look: "3.0" | "4.0"): Promise<string> {
  const { build } = await import("esbuild");
  const source = `import React from "react"; import { createRoot } from "react-dom/client";
import { SettlementEditor } from "./src/components/v3/settlement-r3mo/editor"; import { SettlementV4 } from "./src/components/v4/settlement";
const Page = ${look === "3.0" ? "SettlementEditor" : "SettlementV4"}, copy = x => JSON.parse(JSON.stringify(x));
window.calls = []; window.next = []; window.refreshed = 0;
window.mount = ({ view, initial, topup, collect, leaseId }) => {
  let n = 500; const id = () => "30000000-0000-4000-8000-" + String(n++).padStart(12, "0");
  const bump = () => { view.revision = String(Number(view.revision) + 1); return view.revision; };
  const figures = () => { const total = view.lines.reduce((sum, l) => sum + Number(l.amountMinor), 0), t = view.totals, net = Number(t.depositMinor) - total - Number(t.refundedMinor) + Number(t.toppedUpMinor);
    Object.assign(t, { totalMinor: String(total), remainingRefundMinor: String(Math.max(net, 0)), remainingTopupMinor: String(Math.max(-net, 0)) }); if (view.draftVersion === null) view.publishedPosition = copy(t); };
  const answer = c => {
    if (c.action === "open") { delete view.unsaved; view.settlementId = "${SETTLEMENT}"; view.draftVersion = 1; return { ok: true }; }
    if (c.action === "saveDraft") { const rows = c.lines.map(l => { const lineId = l.form.lineId ?? id(), old = view.lines.find(x => x.lineId === lineId), said = { category: l.form.category, amountMinor: l.form.amountMinor, note: l.form.note, ...(l.form.ownerPart ? { ownerPart: l.form.ownerPart } : {}), ...(l.form.registrationId ? { sourceElectricityRegistrationId: l.form.registrationId } : {}) };
        if (old) Object.assign(old, said); else view.lines.push({ lineId, evidence: [], evidenceCount: 0, copiedFromLineId: null, ...said }); const period = view.postLeaseElectricity?.find(x => x.registrationId === l.form.registrationId); if (period) period.state = "added"; return { clientId: l.clientId, result: { ok: true, lineId, revision: bump() } }; }); return { ok: true, revision: view.revision, rows }; }
    if (c.action === "edit") { const f = c.form;
      if (f.op === "remove_line") view.lines = view.lines.filter(l => l.lineId !== f.lineId);
      if (f.op === "set_keeper") Object.assign(view.ownerReport, { keeper: f.keeper, answer: f.keeper });
      if (f.op === "begin_correction") { view.draftVersion = view.sentVersion + 1; view.lines = view.lines.map(l => ({ ...copy(l), copiedFromLineId: l.lineId, lineId: id() })); }
      if (f.op === "cancel_correction") { view.draftVersion = null; view.lines = copy(view.versions[view.versions.length - 1].lines); }
      return { ok: true, revision: bump() }; }
    if (c.action === "addElectricity") { const p = view.postLeaseElectricity.find(x => x.registrationId === c.form.registrationId); p.state = "added"; view.lines.push({ lineId: id(), category: "電費", amountMinor: p.amountMinor, note: "12/1–12/20，140 度", evidence: [], evidenceCount: 0, copiedFromLineId: null, sourceElectricityRegistrationId: p.registrationId }); return { ok: true, revision: bump() }; }
    if (c.action === "addBill") { const b = view.unpaidBills.find(x => x.invoiceId === c.form.invoiceId); b.state = "added"; view.lines.push({ lineId: id(), category: "逾期未繳的租金", amountMinor: b.amountMinor, note: null, evidence: [], evidenceCount: 0, copiedFromLineId: null, sourceInvoiceId: b.invoiceId }); return { ok: true, revision: bump() }; }
    if (c.action === "picker") return { ok: true, items: [1, 2, 3].map(k => ({ attachmentId: "40000000-0000-4000-8000-00000000000" + k, recordId: "r", versionId: "v", fileName: "點交照片 " + k + ".jpg", mime: "image/jpeg" })) };
    if (c.action === "attach") { const l = view.lines.find(x => x.lineId === c.form.lineId); l.evidence.push({ evidenceId: c.form.evidenceId, fileName: "點交照片.jpg", mime: "image/jpeg", kind: c.form.source.kind }); return { ok: true, revision: bump() }; }
    if (c.action === "evidenceLink") { const l = view.lines.find(x => x.lineId === c.form.lineId); if (c.form.op === "detach_evidence") { window.dropped = l.evidence.find(e => e.evidenceId === c.form.evidenceId); l.evidence = l.evidence.filter(e => e.evidenceId !== c.form.evidenceId); } else l.evidence.push(window.dropped); return { ok: true, revision: bump() }; }
    if (c.action === "refund") { view.totals.refundedMinor = String(Number(view.totals.refundedMinor) + Number(c.form.amountMinor)); return { ok: true, revision: bump() }; }
    if (c.action === "send") { view.sentVersion += 1; view.draftVersion = null; view.versions.push({ versionNo: view.sentVersion, sentAt: "2026-12-22T03:05:00Z", depositMinor: view.totals.depositMinor, totalMinor: "0", lines: copy(view.lines), removed: [] }); return { ok: true, revision: bump() }; }
    return { ok: false, reason: "invalid" };
  };
  window.server = view; window.wait = null;
  window.fetch = async (url, init) => {
    if (init?.method !== "POST") { if (window.unread) { window.unread = false; return new Response("", { status: 500 }); } return Response.json(copy(window.none ?? { state: "ready", view })); }
    const command = JSON.parse(init.body); window.calls.push(command); if (window.wait) await window.wait;
    const refused = window.next.shift(); if (refused === "lost") throw new TypeError("network"); if (refused) return Response.json(refused);
    const reply = answer(command); figures(); return Response.json(reply);
  };
  window.topupAnswer = kind => async input => { window.calls.push({ action: kind, form: input }); const refused = window.next.shift(); if (refused) return refused;
    const entry = window.topup.entries.find(e => e.id === input.topupId), t = view.totals; if (kind === "topup") { t.toppedUpMinor = String(Number(t.toppedUpMinor) + Number(input.amountMinor)); window.topup.entries.push({ id: id(), amountMinor: input.amountMinor, receivedOn: input.receivedOn }); }
    else { entry.voided = { reason: input.reason, by: "陳安禾", on: "2026-12-22" }; t.toppedUpMinor = String(Number(t.toppedUpMinor) - Number(entry.amountMinor)); bump(); }
    figures(); window.topup.paidMinor = t.toppedUpMinor; window.topup.canRecord = Number(window.topup.owedMinor) > Number(t.toppedUpMinor); return { ok: true, replayed: false, paidMinor: t.toppedUpMinor, overMinor: "0" }; };
  window.topup = topup; const root = createRoot(document.getElementById("root")), props = { leaseId, address: "中和景平路套房 406", tenant: "謝詩涵", owner: "吳國華", initial: initial ?? { state: "ready", view: copy(view) }, collect: collect ? { today: "2026-12-24", action: async state => state } : undefined };
  const draw = () => root.render(<${look === "4.0" ? 'div className="b4"><div className="b4-region"><Page {...props} topup={window.topup && copy(window.topup)} /></div></div' : "Page {...props} /"}>); window.redraw = () => { window.refreshed++; draw(); }; draw();
};`;
  const stub = { name: "stubs", setup(b: Parameters<typeof appReact.setup>[0]) {
    b.onResolve({ filter: /^next\/navigation$|components\/link$|mf3-deposit-topup-actions$/ }, ({ path }) => ({ path: path.replace(/.*\//, ""), namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({ loader: "js" as const, resolveDir: process.cwd(), contents: path === "navigation" ? "export const useRouter=()=>({push(){},refresh(){window.redraw()}});"
      : path === "link" ? "import React from 'react';export default ({prefetch,scroll,...p})=>React.createElement('a',p);" : "export const recordDepositTopupAction=i=>window.topupAnswer('topup')(i);export const voidDepositTopupAction=i=>window.topupAnswer('void')(i);" }));
  } };
  return (await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", jsx: "automatic", alias: { "@": `${process.cwd()}/src` }, plugins: [stub, appReact],
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' }, define: { "process.env.NODE_ENV": '"test"' } })).outputFiles[0].text;
}
