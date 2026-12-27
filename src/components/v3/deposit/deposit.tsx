"use client";

import React, { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "@/components/link";
import { R3MO_COPY as copy } from "../../../i18n/lanes/brand-v3-r3mo";
import { mgt195Copy } from "../../../i18n/lanes/brand-v3-mgt195";
import { mgt224Copy } from "../../../i18n/lanes/brand-v3-mgt224";
import { checkTopupAmount, dateIn, depositRecordable, topupDay, topupMoney } from "../../../lib/deposit-topup";
import { blockImplicitEnter, ImplicitSubmitSink } from "../../form-enter";
import type { ReceiptAnswer, ReceiptForm, ReceiptCommand } from "../../../server/b011-receipts";

export type ReceiptRow = {
  receiptId: string; revision: number; eventType: "record" | "correct" | "void";
  voidReason: string | null; amountMinor: string; receivedOn: string;
  method: ReceiptForm["method"]; proofId: string | null; createdBy: string; createdAt: string;
  actorName?: string | null;
  sourceInvoiceId?: string | null;
};
export type ReceiptView = {
  status: "ready"; amountMinor: string; agreedMinor: string; currency: string;
  companyZone?: string; sourceRevision: string; receipts: ReceiptRow[]; lease: { address: string; tenant: string; start: string; state: string; minorUnit: number };
  /** MGT-195-AC3: a paid bill with a deposit that is not recorded in full. */
  paidDepositBill?: { month: string | null; amountMinor: string };
  /** MGT-224-AC5: the part of the agreed deposit that is on no bill and won't be billed by itself. */
  billDeposit?: { openMinor: string };
};
type Props = { initial: ReceiptAnswer; leaseId: string;
  /** Brand 4.0: what is owed and the payments stand apart, the payments under a heading, and an entry's links in one line. */ apart?: boolean };
const methods = { bank_transfer: "轉帳", cash: "現金", other: "其他" } as const;
const endpoint = "/api/deposit-receipts";
const freshId = () => crypto.randomUUID();
const actor = (row: ReceiptRow) => row.actorName ?? "";
const canRecord = depositRecordable;
const openPart = (view: ReceiptView) => /^[1-9]\d*$/.test(view.billDeposit?.openMinor ?? "");

export function receiptSourceLabel(row: Pick<ReceiptRow, "sourceInvoiceId">) {
  return row.sourceInvoiceId ? "來自第一期帳單" : null;
}

export function receiptConflictMessage(rows: ReceiptRow[]) {
  const name = rows.at(-1)?.actorName?.trim();
  return name ? `${name}剛才修改了押金紀錄。請先查看最新內容，你尚未儲存的修改會保留。` : "狀態已變更，請重新整理。";
}

/** B-135(b) PR 3 (CoS 2026-12-05): no custodian resolves for a new deposit. An admin can set it (link to 金流設定);
 * a manager or accountant is told to ask an admin, with no link to a page they cannot change. */
export function CustodianMissing({ propertyId, canSet }: { propertyId: string | null; canSet: boolean }) {
  // CoS 12/05: the page's blocking-alert banner (as the conflict refusal), not body text; the link never splits.
  return <div className="v3-topup-warn" role="alert" data-testid="deposit-custodian-missing">{canSet ? copy.custodianMissingAdmin : copy.custodianMissingStaff}
    {canSet && propertyId && <> <Link className="deposit-custodian-link" href={`/m/properties/${propertyId}/financial`}>{copy.custodianSettings}</Link></>}</div>;
}

export function receiptHeads(rows: ReceiptRow[]) {
  const groups = new Map<string, ReceiptRow[]>();
  for (const row of rows) groups.set(row.receiptId, [...(groups.get(row.receiptId) ?? []), row]);
  return [...groups.values()].map(group => group.sort((a, b) => a.revision - b.revision)).sort((a, b) =>
    b[0].createdAt.localeCompare(a[0].createdAt));
}
export function receiptDateError(value: string) {
  if (!value.trim()) return copy.dateRequired;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return copy.dateInvalid;
  const date = new Date(value + "T00:00:00.000Z");
  return !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value ? copy.dateInvalid : "";
}
function viewOf(answer: ReceiptAnswer): ReceiptView | null {
  const lease = answer.lease as ReceiptView["lease"] | undefined;
  return answer.status === "ready" && Array.isArray(answer.receipts) &&
    typeof answer.agreedMinor === "string" && typeof answer.amountMinor === "string" &&
    /^\d+$/.test(answer.agreedMinor) && /^\d+$/.test(answer.amountMinor) &&
    typeof answer.currency === "string" && typeof answer.sourceRevision === "string" &&
    !!lease && typeof lease.address === "string" && typeof lease.tenant === "string" && typeof lease.start === "string" &&
    typeof lease.state === "string" && Number.isInteger(lease.minorUnit) && lease.minorUnit >= 0 && lease.minorUnit <= 4
    ? answer as unknown as ReceiptView : null;
}
async function jsonRequest(url: string, init?: RequestInit): Promise<ReceiptAnswer> {
  try { return await (await fetch(url, { cache: "no-store", ...init })).json(); }
  catch { return { status: "unavailable" }; }
}
const post = (body: object) => jsonRequest(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
type Draft = { mode: "record" | "correct" | "void"; row?: ReceiptRow; requestId: string; date: string; amount: string; method: ReceiptForm["method"]; reason: string; proofId: string | null };

export function DepositView({ initial, leaseId, apart }: Props) {
  const [view, setView] = useState(() => viewOf(initial));
  const { address = "", tenant = "", start = "", state: leaseState = "", minorUnit = 0 } = view?.lease ?? {};
  const [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState(false);
  const [custodian, setCustodian] = useState<{ propertyId: string | null; canSet: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const sheetRef = useRef<HTMLElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const sheetOpen = draft !== null;
  useEffect(() => {
    if (sheetOpen) {
      sheetRef.current?.querySelector<HTMLElement>("input:not([type=file]), textarea")?.focus();
      const opener = openerRef.current;
      return () => opener?.focus();
    }
  }, [sheetOpen]);
  const [toast, setToast] = useState("");
  const [warning, setWarning] = useState<{ excessMinor: string; sourceRevision: string; agreedMinor: string } | null>(null);
  const [conflict, setConflict] = useState<ReceiptView | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const [history, setHistory] = useState<string | null>(null);
  const proofRequest = useRef<string | null>(null);
  const query = endpoint + "?leaseId=" + encodeURIComponent(leaseId);
  const money = (minor: string) => topupMoney(minor, view?.currency ?? "", minorUnit);
  const read = async () => viewOf(await jsonRequest(query));
  async function refresh() {
    setLoading(true);
    const latest = await read();
    setView(latest); setLoading(false);
  }
  function open(mode: Draft["mode"], row?: ReceiptRow) {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const amount = row ? money(row.amountMinor).replace(/^[^\d]+/, "").replace(/,/g, "") : "";
    setDraft({ mode, row, requestId: freshId(), date: row?.receivedOn ?? "", amount, method: row?.method ?? null, reason: "", proofId: null });
    setFile(null); proofRequest.current = null; setErrors({}); setFailure(false); setCustodian(null); setWarning(null); setToast(""); setMenu(null);
  }
  function change(patch: Partial<Draft>) {
    setDraft(current => current && ({ ...current, ...patch, requestId: freshId() }));
    setWarning(null); setFailure(false); setCustodian(null); setErrors({});
  }
  function close() { if (!locked.current) { setDraft(null); setWarning(null); setFile(null); } }
  async function save(ack = false) {
    if (!draft || !view || locked.current || conflict) return;
    const nextErrors: Record<string, string> = {};
    const amount = checkTopupAmount(draft.amount, minorUnit);
    if (draft.mode === "void") {
      if (!draft.reason.trim()) nextErrors.reason = "請填原因。";
    } else {
      const dateError = receiptDateError(draft.date);
      if (dateError) nextErrors.date = dateError;
      if (!amount.ok) nextErrors.amount = draft.amount.trim() ? copy.amountPositive : copy.amountRequired;
    }
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length) return;
    locked.current = true; setBusy(true); setFailure(false); setCustodian(null);
    try {
      // Avoid silently overwriting a newer receipt; the gateway also checks the selected receipt revision.
      // A retry after an ambiguous network failure must retain its original idempotency key.
      if (!failure) {
        const latest = await read();
        if (!latest) { setFailure(true); return; }
        if (latest.sourceRevision !== view.sourceRevision || latest.agreedMinor !== view.agreedMinor) {
          setConflict(latest); setWarning(null); return;
        }
      }
      let command: ReceiptCommand;
      if (draft.mode === "void" && draft.row) {
        command = { action: "void", form: { leaseId, requestId: draft.requestId, receiptId: draft.row.receiptId, expectedRevision: draft.row.revision, reason: draft.reason.trim() } };
      } else if (draft.mode !== "void" && amount.ok) {
        let proofId = draft.proofId;
        if (file && !proofId) {
          if (!["image/jpeg", "image/png", "image/webp", "application/pdf"].includes(file.type)) { setErrors({ proof: copy.uploadType }); return; }
          if (file.size < 1 || file.size > 5 * 1024 * 1024) { setErrors({ proof: copy.uploadSize }); return; }
          proofRequest.current ??= freshId();
          const prepared = await post({ action: "prepare", form: { leaseId, requestId: proofRequest.current, fileName: file.name, mime: file.type, size: file.size } });
          if (prepared.status !== "prepared" || typeof prepared.intentId !== "string") { setErrors({ proof: typeof prepared.message === "string" ? prepared.message : copy.saveFailed }); return; }
          const uploaded = await jsonRequest(query + "&intentId=" + encodeURIComponent(prepared.intentId), { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file });
          if (uploaded.status !== "uploaded" || uploaded.intentId !== prepared.intentId) { setErrors({ proof: typeof uploaded.message === "string" ? uploaded.message : copy.saveFailed }); return; }
          proofId = prepared.intentId;
          setDraft(current => current && ({ ...current, proofId }));
        }
        command = { action: draft.mode, form: { leaseId, requestId: draft.requestId, receivedOn: draft.date, amountMinor: amount.minor, method: draft.method, proofId,
          ...(draft.mode === "record" ? { expectedSourceRevision: view.sourceRevision } : {}),
          ...(draft.row ? { receiptId: draft.row.receiptId, expectedRevision: draft.row.revision } : {}),
          ...(ack && warning ? { confirm: { allowOver: true, sourceRevision: warning.sourceRevision, agreedMinor: warning.agreedMinor } } : {}) } };
      } else return;
      const result = await post(command);
      if (result.status === "over_receipt" && typeof result.excessMinor === "string" && typeof result.sourceRevision === "string" && typeof result.agreedMinor === "string") {
        setWarning({ excessMinor: result.excessMinor, sourceRevision: result.sourceRevision, agreedMinor: result.agreedMinor }); return;
      }
      if (result.status === "stale" || result.status === "conflict") {
        const latest = await read();
        if (latest) { setConflict(latest); setWarning(null); } else setFailure(true);
        return;
      }
      // B-135(b) PR 3: no custodian resolves for this property. Keep the draft; admins get the 金流設定 link.
      if (result.status === "custodian_missing") {
        setCustodian({ propertyId: typeof result.propertyId === "string" ? result.propertyId : null, canSet: result.canSet === true }); setWarning(null); return;
      }
      if (result.status !== "saved") { setFailure(true); return; }
      setToast(draft.mode === "void" ? "已作廢此筆紀錄" : draft.mode === "correct" ? "已更正" : "已記錄收到押金");
      setDraft(null); setWarning(null); setFile(null); await refresh();
    } finally { locked.current = false; setBusy(false); }
  }
  function acceptLatest() {
    if (!conflict) return;
    const latestRow = draft?.row ? conflict.receipts.filter(row => row.receiptId === draft.row?.receiptId).sort((a, b) => b.revision - a.revision)[0] : undefined;
    if (draft?.row && (!latestRow || latestRow.eventType === "void")) { setView(conflict); setFailure(true); return; }
    setView(conflict); setConflict(null); setWarning(null); setFailure(false);
    if (draft) setDraft({ ...draft, row: latestRow, requestId: freshId() });
  }
  const groups = view ? receiptHeads(view.receipts) : [];
  const difference = view ? BigInt(view.agreedMinor) - BigInt(view.amountMinor) : BigInt(0);
  // Only the history contains instants. The lease and receipt already carry calendar dates.
  function historyDay(at: string) {
    // An older response or an unsupported browser zone must still show the original instant.
    if (!view?.companyZone) return at;
    try { return topupDay(dateIn(view.companyZone, new Date(at))) || at; }
    catch (error) {
      if (error instanceof RangeError) return at;
      throw error;
    }
  }
  const revisions = (group: ReceiptRow[]) => group.map(row => <p key={row.revision}>{historyDay(row.createdAt)}・{actor(row)}・{money(row.amountMinor)} {row.eventType === "void" ? "作廢" : row.eventType === "correct" ? "更正" : "記錄"} {row.proofId && <a href={query + "&action=proof&intentId=" + encodeURIComponent(row.proofId)}>收款證明</a>}</p>);
  const parts = (due: ReactNode, kept: ReactNode) => apart ? <><div>{due}</div><section aria-labelledby="deposit-payments"><h2 id="deposit-payments">{"收款紀錄"}</h2>{kept}</section></> : <>{due}{kept}</>;
  const banner = conflict && <div className="v3-topup-warn" role="alert">{receiptConflictMessage(conflict.receipts)} <button type="button" className="btn sec" onClick={acceptLatest}>查看最新內容</button></div>;
  return <section className="v3-topup" data-testid="deposit-page">
    <div className="v3-topup-crumb"><Link href="/m/leases">租約</Link> › <Link href={"/m/leases/" + leaseId}>{address}</Link></div>
    <header className="v3-topup-head"><h1>押金・{tenant}</h1></header>
    {!draft && banner}
    <div role="status" className="toast v3-topup-toast">{toast}</div>
    {loading ? <section className="v3-topup-card" aria-busy="true"><div className="deposit-skeleton" /><div className="deposit-skeleton" /><div className="deposit-skeleton" /></section>
      : !view ? <section className="v3-topup-card" role="alert"><p>{copy.readFailed}</p><button type="button" className="btn sec" onClick={() => void refresh()}>再試一次</button></section>
      : <section className="v3-topup-card">
        {parts(<><div className="deposit-heading"><h2>押金</h2>{canRecord(leaseState) && <button className={groups.length ? "btn sec" : "btn pri"} type="button" onClick={() => open("record")}>記錄收到押金</button>}</div>
        <p className="v3-topup-kv"><span>約定押金</span><b>{money(view.agreedMinor)}</b></p>
        <p className="v3-topup-kv"><span>已收</span><b>{money(view.amountMinor)}</b></p>
        <p className="v3-topup-kv"><span>{difference < BigInt(0) ? "多收" : "還差"}</span><b>{money((difference < BigInt(0) ? -difference : difference).toString())}</b></p>
        {(view.paidDepositBill || !openPart(view)) && (!apart || view.paidDepositBill || difference > BigInt(0)) && <p>{view.paidDepositBill ? mgt195Copy("zh-TW").depositTab(view.paidDepositBill.month ? Number(view.paidDepositBill.month.slice(5)) : null, money(view.paidDepositBill.amountMinor)) : `${topupDay(start)} 起租。少收可以先存，之後再補記。`}</p>}
        {openPart(view) && <p data-testid="deposit-open">{mgt224Copy("zh-TW").open(money(view.billDeposit!.openMinor))}</p>}</>, <>
        {!groups.length && <div className="deposit-empty"><p>尚無收到押金的紀錄。</p></div>}
        {groups.map(group => {
          const head = group[group.length - 1], original = group[0], voided = head.eventType === "void", current = voided ? group[group.length - 2] ?? original : head;
          const label = <>{topupDay(current.receivedOn)} 收到 {money(current.amountMinor)}</>;
          const proof = current.proofId && <a href={query + "&action=proof&intentId=" + encodeURIComponent(current.proofId)}>收款證明</a>;
          return <div className="deposit-row" key={head.receiptId}>
            <div><b>{voided ? <s>{label}</s> : label} {voided ? <span className="deposit-mute">已作廢</span> : head.revision > 1 ? <span className="deposit-mute">已更正</span> : null}</b>
              <p>{current.method ? methods[current.method] + "・" : ""}{actor(original)} 記錄</p>
              {receiptSourceLabel(head) && <p>{receiptSourceLabel(head)}</p>}
              {voided ? <p>原因：{head.voidReason}・{actor(head)} {historyDay(head.createdAt)} 作廢</p> : head.revision > 1 && <p>原本 {money(original.amountMinor)}，{actor(head)} {historyDay(head.createdAt)} 更正</p>}
              {!apart && group.length > 1 && <details><summary>紀錄</summary>{revisions(group)}</details>}
              {!apart && proof}
            </div>
            {(!voided || apart && (group.length > 1 || current.proofId)) && <div className="deposit-actions">
              {apart && proof}
              {apart && group.length > 1 && <button type="button" className="btn txt" aria-expanded={history === head.receiptId} aria-controls={`history-${head.receiptId}`} onClick={() => setHistory(history === head.receiptId ? null : head.receiptId)}>紀錄</button>}
              {!voided && <>{canRecord(leaseState) && <button type="button" className="btn txt" onClick={() => open("correct", head)}>更正</button>}
              <button type="button" className="btn txt" aria-expanded={menu === head.receiptId} onClick={() => setMenu(menu === head.receiptId ? null : head.receiptId)}>更多</button>
              {menu === head.receiptId && <button type="button" className="btn txt" onClick={() => open("void", head)}>作廢</button>}</>}</div>}
            {apart && history === head.receiptId && <div className="deposit-history" id={`history-${head.receiptId}`}>{revisions(group)}</div>}
          </div>;
        })}</>)}
      </section>}
    <p>確認房租入帳和記錄押金是兩件事，押金不會算進租金收入。</p>
    {draft && view && <div className="v3-topup-layer"><div className="v3-topup-dim" /><section ref={sheetRef} className="v3-topup-sheet" role="dialog" aria-modal="true" aria-labelledby="deposit-sheet-title" onKeyDown={event => {
      if (event.key === "Escape") { event.preventDefault(); close(); }
      if (event.key === "Tab") {
        const controls = [...(sheetRef.current?.querySelectorAll<HTMLElement>('button:not([disabled]):not([hidden]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href]') ?? [])]
          .filter(control => !control.closest("fieldset[disabled]"));
        const first = controls[0], last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    }}>
      <span className="v3-topup-grab" aria-hidden="true" />
      <h2 id="deposit-sheet-title">{draft.mode === "void" ? "作廢此筆收款紀錄？" : draft.mode === "correct" ? "更正收款紀錄" : "記錄收到押金"}</h2>
      {banner}
      <form noValidate onKeyDownCapture={blockImplicitEnter} onSubmit={event => { event.preventDefault(); }}>
        <ImplicitSubmitSink />
        <fieldset disabled={busy} className="deposit-fields">
          {draft.mode === "void" ? <><p>作廢後此筆不計入已收押金，原始紀錄與原因會保留。</p><label className="v3-topup-field">原因<textarea required maxLength={500} value={draft.reason} onChange={event => change({ reason: event.target.value })} /></label>{errors.reason && <p role="alert">{errors.reason}</p>}</> : <>
            <p>已收 {money(view.amountMinor)}，{difference < BigInt(0) ? "多收" : "還差"} {money((difference < BigInt(0) ? -difference : difference).toString())}。少收也可以先存。</p>
            <label className="v3-topup-field">收到日期<input required type="text" placeholder="YYYY-MM-DD" value={draft.date} aria-invalid={!!errors.date} onChange={event => change({ date: event.target.value })} /></label>{errors.date && <p role="alert">{errors.date}</p>}
            <label className="v3-topup-field">金額（{view.currency === "TWD" ? "NT$" : view.currency}）<input required inputMode="decimal" value={draft.amount} aria-invalid={!!errors.amount} onChange={event => change({ amount: event.target.value })} /></label>{errors.amount && <p role="alert">{errors.amount}</p>}
            <label className="v3-topup-field">方式（選填）<select value={draft.method ?? ""} onChange={event => change({ method: (event.target.value || null) as Draft["method"] })}><option value=""></option>{Object.entries(methods).map(([value, name]) => <option key={value} value={value}>{name}</option>)}</select></label>
            {draft.row?.proofId && <p><a href={query + "&action=proof&intentId=" + encodeURIComponent(draft.row.proofId)}>收款證明</a></p>}
            <label className="v3-topup-field">收款證明（選填）<input ref={fileInput} type="file" accept="image/jpeg,image/png,image/webp,application/pdf" onChange={event => { setFile(event.target.files?.[0] ?? null); proofRequest.current = null; change({ proofId: null }); }} /></label>
            {(file || draft.proofId) && <p>{file?.name ?? "收款證明"} <button type="button" className="btn txt" onClick={() => { setFile(null); if (fileInput.current) fileInput.current.value = ""; proofRequest.current = null; change({ proofId: null }); }}>移除</button></p>}
            {errors.proof && <p role="alert">{errors.proof}</p>}
          </>}
          {Object.keys(errors).length > 0 && <p role="alert">{copy.invalidFields}</p>}
          {failure && <p role="alert">{copy.saveFailed}</p>}
          {custodian && <CustodianMissing {...custodian} />}
          {warning && <div className="v3-topup-warn" role="alert">比約定多收 {money(warning.excessMinor)}，確定嗎？</div>}
          <button type="button" className="btn pri block" disabled={!!conflict} onClick={() => void save(!!warning)}>{busy ? "儲存中…" : warning ? "仍要儲存" : failure ? "再試一次" : draft.mode === "void" ? "作廢" : "儲存"}</button>
          <button type="button" className="btn txt block" onClick={warning ? () => setWarning(null) : close}>{warning ? "改金額" : "取消"}</button>
        </fieldset>
      </form>
    </section></div>}
  </section>;
}
