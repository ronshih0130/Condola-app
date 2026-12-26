"use client";

import React, { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { makeT } from "@/i18n";
import { leaseEndCopy } from "@/i18n/lanes/b124-lease-end";
import { ownStatusCopy } from "@/i18n/lanes/brand-v3-own-status";
import { R3MO_COPY as c } from "@/i18n/lanes/brand-v3-r3mo";
import { sentSettlementCopy } from "@/i18n/lanes/brand-v3-sent-settlement";
import { countLines, openRentText } from "@/i18n/lanes/brand-v3-settled-staff";
import { brandV3TopupCopy } from "@/i18n/lanes/brand-v3-topup";
import { parseTopupAmount, refundedBeyond, TOPUP_NOTE_MAX, topupDay, topupMoney, topupOver } from "@/lib/deposit-topup";
import { OWNER_PARTS, partProblem, typedByHand } from "@/lib/owner-report-part";
import { decimal, removedInLaterVersion, validateLines, type EditableLine, type R3moRead, type R3moView } from "@/lib/r3mo-ui";
import { R3MO_ENDPOINT } from "@/lib/r3mo-files";
import { displaySampleName } from "@/sample-name";
import type { TopupView } from "@/server/mf3-deposit-topup";
import { ImplicitSubmitSink, blockImplicitEnter } from "../form-enter";
import { SettleCorrection } from "../v3/m/expenses/correct-form";
import type { CollectRent } from "../v3/settlement-r3mo/editor";
import { useEvidence } from "../v3/settlement-r3mo/use-evidence";
import { useRefund } from "../v3/settlement-r3mo/use-refund";
import { billProblem, billTitle, collectWords, ownerWords, useSettlement, type SettlementState } from "../v3/settlement-r3mo/use-settlement";
import { TopupEntries, type VoidDrawing } from "../v3/topup/entries";
import { TopupSheet, type TopupDrawing } from "../v3/topup/topup-sheet";
import { panelClosed } from "./panel-closed";

/** Brand 4.0 退租結算 for staff (hub wave6 `x-settle*`): first what goes back or is owed and the next step, then what it comes from. Every
 * figure, question and request is that of 3.0's page (useSettlement, useEvidence, useRefund, TopupSheet, TopupEntries). zh-TW only, like that page. */
const t = makeT("zh-TW"), sentWords = sentSettlementCopy("zh-TW"), topupWords = brandV3TopupCopy("zh-TW"), zero = BigInt(0);
/** 「應退 {a}・已退 {b}」: 4.0 writes a comma between two facts. */
const comma = (text: string) => text.replace(/\s?・\s?/g, "，");
const c_need = `（${c.required}）`;
const FILES = "image/jpeg,image/png,image/webp,application/pdf";
const Chevron = () => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>;
/** 「1800.00」 from the server stands in a field as 「1800」. */
const tidy = (amount: string) => amount.replace(/\.0+$/, "");
/** 「必填」 is written one way on this page: 「金額（必填）」 becomes 「金額 必填」. */
const Asked = ({ text }: { text: string }) => { const [name, need] = [text.replace(c_need, ""), text.includes(c_need)]; return <span>{name}{need ? <> <Need /></> : null}</span>; };
const Need = () => <small className="b4-m">{c.required}</small>;

/** A panel of this page. `held`: something is being sent, or its answer is still missing, so it can't be closed. */
function Panel({ open, title, held, small, close, children, ...rest }: { open: boolean; title: string; held?: boolean; small?: boolean; close: () => void; children: ReactNode } & React.ComponentProps<"dialog">) {
  const box = useRef<HTMLDialogElement>(null), id = useId();
  useLayoutEffect(() => { const dialog = box.current; if (open && dialog && !dialog.open) dialog.showModal(); else if (!open && dialog?.open) dialog.close(); }, [open]);
  const leave = () => { if (!held) close(); };
  return <dialog {...rest} ref={box} className={small ? "b4-dlg box" : "b4-dlg"} aria-labelledby={id} onCancel={event => { if (event.target !== box.current) return; event.preventDefault(); leave(); }}
    onClose={() => { if (open) panelClosed(box.current, !!held, close); }}>
    <div className={small ? "b4-pn box" : "b4-pn"}><div className="hd"><h2 id={id} className="b4-h1">{title}</h2>
      <button type="button" className="b4-x" aria-label={t("i_close")} disabled={held} onClick={leave}><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button></div>
      {children}</div>
  </dialog>;
}

type Page = { leaseId: string; address: string; tenant: string; owner: string | null; initial: R3moRead; collect?: CollectRent;
  /** 記錄已收 and 作廢 on this page: what the page of its own reads (MGT-151), while the settlement sent last owes or got something. */ topup?: TopupView | null };

export function SettlementV4(props: Page) {
  const s = useSettlement({ leaseId: props.leaseId, initial: props.initial, readSaved: true }), { leaseId } = props;
  const body = s.start && !s.begun && !s.loading && !s.error ? <div className="b4-empty" data-testid="r3mo-start"><p className="b4-say">{c.noNotice}</p>
      {s.start.canStart ? <button type="button" className="b4-btn pri" onClick={() => s.setBegun(true)}>{c.start}</button> : null}
      {s.start.canStart && s.start.recordNotice ? <a className="b4-lk" href={`/m/handover/${leaseId}`}>{c.recordNotice}</a> : null}</div>
    : s.loading ? <div className="b4-sk" aria-busy="true"><i /><i /><i /></div>
    : s.noPermission ? <p role="alert">{c.noPermission}</p>
    : s.unavailable || !s.view ? <div className="b4-empty" role="alert"><p>{c.readFailed}</p><button type="button" className="b4-btn" onClick={() => void s.refresh()}>{c.retry}</button></div>
    : <Settlement {...props} s={s} view={s.view} />;
  return <section className="b4-settle" aria-label={c.title} data-testid="settlement-v4">{body}</section>;
}

function Settlement({ leaseId, address, tenant, owner, collect, topup, s, view }: Page & { s: SettlementState; view: R3moView }) {
  const { amount, editable, lines, busy, confirm, conflict, uploadsPending, ownerReport, deposit, paid, unrecorded, toast } = s;
  const router = useRouter(), frozen = busy || confirm || uploadsPending, stopped = frozen || !!conflict;
  const [open, setOpen] = useState<{ clientId: string; lineId?: string; before: EditableLine | null } | null>(null);
  // Saving gives a line of the server its own id here; the panel over it stays open.
  const opened = open ? lines.find(l => l.clientId === open.clientId) ?? lines.find(l => !!l.lineId && l.lineId === open.lineId) : undefined;
  useEffect(() => { const lineId = opened?.lineId; if (open && lineId && lineId !== open.lineId) setOpen(now => now && now.clientId === open.clientId ? { ...now, lineId } : now); }, [open, opened]);
  // 取消 after the panel's values were saved: what stood there before is saved again, once it is back in the list.
  const again = useRef(false);
  useEffect(() => { if (again.current && !busy) { again.current = false; void s.run(false); } });
  // The button behind a new deduction was off while it was saved, so the browser can't give it the focus back.
  const adder = useRef<HTMLButtonElement>(null), toAdder = useRef(false);
  useEffect(() => { if (toAdder.current && !open && !stopped) { toAdder.current = false; adder.current?.focus(); } });
  const said = useRef<HTMLDivElement>(null), sent = !s.draftActive && !!view.sentVersion, top = toast !== "" && toast !== c.draftSaved;
  // The button that was pressed is gone after 送出 and 記錄已退, so the answer takes the focus.
  useEffect(() => { if (top) said.current?.focus(); }, [top]);

  const left = BigInt(view.totals.remainingRefundMinor ?? "0"), owes = BigInt(view.totals.remainingTopupMinor ?? "0"), gone = BigInt(view.totals.refundedMinor);
  // While a panel is open, list and figures stay as they were: they follow once the deduction is added.
  const of = (line?: EditableLine | null) => line ? BigInt(validateLines([line], Number(view.minorUnit)).total) : zero, typed = opened && open ? of(opened) - of(open.before) : zero;
  const total = String(BigInt(s.total) - typed), net = s.net === null ? null : s.net + typed, back = s.back + typed;
  // All that the tenant has to pay: the deductions above the deposit, and what had already gone back to them (TEN-48 shows them the same).
  const owed = net !== null && gone - net > zero ? gone - net : zero;
  // The figures of 3.0's rows, and once money went back the whole sum that is owed; once sent, what moved since counts as well.
  const due = net === null ? null : gone > zero && owed > paid ? { label: c.topupDue, minor: owed } : paid > zero && back > zero ? { label: c.refundDue, minor: back } : net < zero ? { label: c.topupDue, minor: -net } : { label: c.refundDue, minor: net };
  const head = !due ? null : !sent ? due : owes > zero ? { label: c.topupDue, minor: owed } : left > zero ? { label: c.refundDue, minor: back }
    : gone > zero && !(net! < zero && paid > zero) ? { label: sentWords.refunded, minor: gone } : paid > zero ? { label: c.toppedUp, minor: paid } : due;
  const empty = deposit === "0" && paid === zero && gone === zero && (editable ? lines.length : view.lines.length) === 0;
  const position = c.refundPosition.replace("{a}", amount((back > zero ? back : zero).toString())).replace("{b}", amount(view.totals.refundedMinor));
  // Who pays it back, unless that is asked below; 「實際退了多少，送出後另外記。」 only until it is sent.
  const keeper = view.actualDeposit.state === "ready" && !(editable && ownerReport?.ask) ? view.actualDeposit.keeper : null, who = keeper === "owner" ? c.refundHint : keeper === "company" ? c.refundHintCompany : c.refundHintUnknown;
  const hint = sent ? who.replace(c.refundHintUnknown, "") : who;
  const less = (minor: string) => BigInt(minor) > zero ? `−${amount(minor)}` : amount(minor);
  const facts = <dl className="b4-facts"><Fact label={c.deposit}>{amount(deposit!)}</Fact><Fact label={c.total}>{less(total)}</Fact>
    {paid > zero && head?.label !== c.toppedUp ? <Fact label={c.toppedUp}>{amount(String(paid))}</Fact> : null}</dl>;
  // What this page needs from the page of the top-ups follows what was sent here a moment ago.
  // Money that went back counts here: 3.0's own condition leaves it out, and so would leave staff without the button.
  const wants = BigInt(view.publishedPosition?.remainingTopupMinor ?? "0") > zero && (sent || owed > paid), needsTopup = wants || BigInt(view.publishedPosition?.toppedUpMinor ?? "0") > zero, asked = useRef("");
  const key = `${view.settlementId}:${view.sentVersion}:${owed}`, behind = needsTopup && (topup === undefined || (sent && !!topup && topup.owedMinor !== String(owed)));
  useEffect(() => { if (behind && asked.current !== key) { asked.current = key; router.refresh(); } }, [behind, key, router]);
  const entries = topup && topup.settlementId === view.settlementId ? topup : null, canRecord = wants && !!entries?.canRecord;
  const start = (clientId: string | null) => { if (clientId) setOpen({ clientId, before: null }); };
  const row = { s, view, leaseId };

  return <>
    {conflict ? <div className="b4-note warn b4-settle-say" role="alert"><p>{conflict}</p><button type="button" className="b4-btn" disabled={busy} onClick={() => void s.latest()}>{c.latest}</button></div> : null}
    {editable && view.sentVersion ? <div className="b4-note b4-settle-say" role="status"><p>{c.correcting.replaceAll("{N}", String(view.sentVersion)).replace("{N+1}", String(Number(view.sentVersion) + 1))}</p>
      <button type="button" className="b4-lk" disabled={busy || uploadsPending} onClick={() => void s.correction("cancel_correction")}>{c.cancelCorrection}</button></div> : null}
    <div className="b4-settle-cols"><div className="b4-settle-money">
    <div className="b4-settle-toast" role="status" ref={said} tabIndex={-1}>{top ? <div className="b4-note"><p>{toast}</p>{toast === c.sent ? <p>{c.sentTell}</p> : null}</div> : null}</div>

    {unrecorded ? <div className="b4-settle-ask"><div className="b4-note warn b4-settle-say" data-testid="r3mo-unrecorded"><p>{c.unrecorded.replace("{金額}", amount(unrecorded))}</p>
        <a className="b4-lk" href={`/m/leases/${leaseId}/deposit`} onClick={event => void s.toDeposit(event)}>{c.unrecordedLink}</a></div>
      {editable ? <label className="b4-ck"><input ref={s.notReceivedBox} type="checkbox" aria-describedby={s.askDeposit && !s.notReceived ? "r3mo-ask-deposit" : undefined} checked={s.notReceived} disabled={busy || confirm}
        onChange={event => { s.setNotReceived(event.target.checked); s.setAskDeposit(false); }} /><span>{c.unrecordedNone}</span></label> : null}
      {s.askDeposit && !s.notReceived ? <p className="b4-err" role="alert" id="r3mo-ask-deposit">{c.unrecordedAsk}</p> : null}</div> : null}
    {unrecorded && !s.notReceived ? null : empty ? <p>{c.empty}</p> : head ? <div className="b4-settle-sum">
      <div className="b4-settle-head" data-testid="settlement-head"><p className="b4-say">{head.label}</p><p className="b4-amt num">{amount(String(head.minor))}</p>
        {owed > zero && (sent ? owes > zero || paid > zero : gone > zero && paid > zero) ? <p data-testid="topup-line">{comma(topupWords.line.replace("{owed}", amount(String(owed))).replace("{paid}", amount(String(paid))))}</p> : null}
        {gone > zero || (sent && left > zero) ? <p data-testid="settlement-position">{comma(position)}</p> : null}</div>
      {facts}
      {hint && back > zero && (!sent || left > zero) ? <p className="b4-m">{hint}</p> : null}
    </div> : null}
    {sent && left > zero ? <button type="button" className="b4-btn pri b4-settle-go" disabled={busy} onClick={() => s.setRefund(true)}>{c.refund}</button> : null}
    {entries ? <TopupSheet locale="zh-TW" leaseId={leaseId} settlementId={entries.settlementId} currency={entries.currency} minorUnit={entries.minorUnit} owedMinor={entries.owedMinor} paidMinor={entries.paidMinor} toOwner={entries.collector === "owner"}
      onSaved={() => void s.moneyAgain()} draw={d => <Topup d={d} view={entries} shown={canRecord} solid={sent} disabled={stopped} />} />
      : needsTopup ? <a className="b4-lk b4-settle-go" data-testid={wants ? "r3mo-record-topup" : "r3mo-see-topups"} href={`/m/leases/${leaseId}/settlement`}>{topupWords[wants ? "record" : "seeEntries"]}</a> : null}
    {entries?.entries.length ? <TopupEntries view={entries} locale="zh-TW" onSaved={() => void s.moneyAgain()} draw={d => <Entries d={d} view={entries} disabled={stopped} />} /> : null}

    </div>
    <div className="b4-settle-from">
    <OpenRent s={s} collect={collect} />
    <Bills s={s} view={view} stopped={stopped} />
    <Electricity s={s} view={view} stopped={stopped} start={start} />
    {editable && ownerReport?.ask ? <Choice legend={ownerWords.holder} value={s.holder} disabled={stopped} problem={s.askOwner && s.holder === null ? ownerWords.chooseHolder : null} testid="r3mo-holder"
      why={[ownerWords[ownerReport.ask], ownerWords.holderHint]} options={(["company", "owner"] as const).map(value => ({ value, label: ownerWords[value === "company" ? "byCompany" : "byOwner"] }))} onChange={s.chooseHolder} /> : null}

    <section><div className="b4-settle-h"><h2 className="b4-h2">{c.deductions}</h2>
        {sent && view.canEditTerms ? <button type="button" className="b4-lk" disabled={busy} onClick={() => void s.correction("begin_correction")}>{c.correct}</button> : null}</div>
      {editable && !lines.length ? <p className="b4-m">{c.guidance}</p> : null}
      {editable ? lines.length ? <ul className="b4-list b4-settle-lines">{lines.map(line => <Line key={line.clientId} {...row} line={line} adding={open?.before === null && line === opened}
          open={line === opened} hidden={open?.before === null && line === opened && !line.lineId} onOpen={() => setOpen({ clientId: line.clientId, lineId: line.lineId, before: line })} onClose={() => { toAdder.current = open?.before === null; setOpen(null); }} before={open?.before ?? null} saveAgain={() => { again.current = true; }} />)}</ul> : null
        : view.lines.length ? <ul className="b4-list b4-settle-lines">{view.lines.map(line => <li key={line.lineId} data-testid="r3mo-sent-line"><div className="b4-settle-line"><span><b>{line.category}</b>
            {line.note ? <span className="b4-m b4-settle-text">{line.note}</span> : null}<Files view={view} leaseId={leaseId} line={line} /><Counts s={s} lineId={line.lineId} /></span><b className="num">{less(line.amountMinor)}</b></div></li>)}</ul>
        : empty ? null : <p className="b4-m">{sentWords.noLines}</p>}
      {view.canEditTerms && s.retainedEdits.length ? <ul className="b4-list b4-settle-lines">{s.retainedEdits.map((line, n) => <li key={`${line.clientId}-${n}`} data-testid="r3mo-kept"><div className="b4-settle-line"><b>{line.category}</b><b className="num">{line.amount}</b></div>
          <p className="b4-err">{c.lineFailed}</p></li>)}</ul> : null}
      {editable ? <button ref={adder} type="button" className="b4-btn b4-settle-add" disabled={stopped} onClick={() => start(s.addLine())}>{c.add}</button> : null}
    </section>

    </div>
    <div className="b4-settle-end">
    {editable ? <div className="b4-settle-send">
      <Problems s={s} />
      {s.askParts && ownerReport?.hasOwner === false && lines.length > 0 ? <p className="b4-note" role="status" data-testid="r3mo-no-owner">{ownerWords.noOwner}</p> : null}
      {s.askReplaced ? s.replaced.map(r => <p className="b4-err" role="alert" key={r.line.clientId}>{s.replacedText(r)}</p>) : null}
      {s.uploadBlocked && uploadsPending ? <p className="b4-err" role="alert">{c.uploading}</p> : null}
      <div className="b4-acts"><button type="button" className="b4-btn pri wide" disabled={busy || confirm || !!conflict} onClick={s.askSend}>{c.sendAction}</button>
        <button type="button" className="b4-lk" disabled={stopped} onClick={() => void s.run(false)}>{busy ? c.saving : c.draft}</button></div>
      <p className="b4-settle-saved" role="status">{toast === c.draftSaved ? toast : ""}</p>
    </div> : <Problems s={s} />}

    <section><h2 className="b4-h2">{c.sharedVersion}</h2><dl className="b4-facts"><Fact label={c.tenant}>{tenant}</Fact><Fact label={c.owner}>{owner ?? "—"}</Fact><Fact label={c.version}>{view.sentVersion ? String(view.sentVersion) : c.unpublished}</Fact></dl>
      <p className="b4-m">{c.sharedHint}</p></section>
    <History view={view} amount={amount} shown={view.versions.length > 1 || (editable && view.versions.length > 0)} />

    </div></div>
    {s.refund ? <Refund leaseId={leaseId} view={view} context={`${address}，${tenant}`} position={comma(position)} close={() => s.setRefund(false)} saved={async text => { s.setRefund(false); s.setToast(text); await s.refresh(); }} /> : null}
    <Panel small open={editable && confirm} title={c.sendTitle} close={() => s.setConfirm(false)} data-testid="r3mo-confirm">
      <p className="b4-m">{address}，{tenant}</p>
      {due ? <dl className="b4-facts"><Fact label={c.deposit}>{amount(deposit!)}</Fact><Fact label={c.total}>{less(total)}</Fact>{paid > zero ? <Fact label={c.toppedUp}>{amount(String(paid))}</Fact> : null}<Fact label={due.label}><b>{amount(String(due.minor))}</b></Fact></dl> : null}
      {gone > zero ? <p>{comma(position)}</p> : null}
      {unrecorded ? <p>{c.unrecordedSend.replace("{零}", amount("0"))}</p> : null}
      {s.above.length ? <div className="b4-settle-ask"><div className="b4-note warn">{s.above.map(line => <p key={line.clientId}>{s.aboveText(line.registrationId)}</p>)}</div>
        <label className="b4-ck"><input type="checkbox" checked={s.checked} onChange={event => s.setCheckedAbove(event.target.checked ? s.aboveKey : "")} /><span>{c.electricityChecked}</span></label></div> : null}
      <p>{c.sendBody}</p>
      <div className="b4-acts"><button type="button" className="b4-btn pri wide" disabled={s.above.length > 0 && !s.checked} onClick={() => void s.run(true)}>{c.send}</button>
        <button type="button" className="b4-lk" onClick={() => s.setConfirm(false)}>{c.cancel}</button></div>
    </Panel>
  </>;
}
const Fact = ({ label, children }: { label: ReactNode; children: ReactNode }) => <div><dt>{label}</dt><dd className="num">{children}</dd></div>;

/** What kept the last save from being complete, with its 再試一次. On the page, and in the panel where a file was being added. */
function Problems({ s, close }: { s: SettlementState; close?: () => void }) {
  const inPanel = !!close;
  // A field that was put right since the last save isn't wrong any more.
  const wrong = s.editable && s.lines.some(line => s.fields[line.clientId] && Object.keys(validateLines([line], Number(s.view?.minorUnit ?? 0)).fields).length);
  const again = <button type="button" className="b4-btn" disabled={s.busy} onClick={s.retryFailed}>{c.retry}</button>;
  return <>
    {wrong ? <p className="b4-err" role="alert">{c.invalidFields}</p> : null}
    {close && s.conflict ? <div className="b4-note warn b4-settle-say" role="alert"><p>{s.conflict}</p><button type="button" className="b4-btn" disabled={s.busy} onClick={() => void s.latest().then(done => { if (done) close(); })}>{c.latest}</button></div> : null}
    {s.view?.canEditTerms && s.saveFailed && !s.conflict ? <div className="b4-note danger b4-settle-say" role="alert"><p>{c.saveFailed}</p>{inPanel ? null : again}</div> : null}
    {s.editable && s.ownerUnread && !s.conflict ? <div className="b4-note danger b4-settle-say" role="alert"><p>{ownerWords.unread}</p>{inPanel ? null : again}</div> : null}
  </>;
}

/** MGT-236-AC8, staff only. */
function Counts({ s, lineId }: { s: SettlementState; lineId?: string }) {
  const at = s.countsShown ? s.ownerReport!.counts.find(x => x.lineId === lineId) : undefined;
  return at ? <>{countLines(at, at.waitingMinor === "0" ? null : s.amount(at.waitingMinor), "zh-TW").map(text => <span className="b4-m b4-settle-text" key={text}>{text}</span>)}</> : null;
}
const evidenceUrl = (leaseId: string, view: R3moView, versionNo: number, lineId: string | undefined, evidenceId: unknown) =>
  `${R3MO_ENDPOINT}?${new URLSearchParams({ action: "evidence", leaseId, settlementId: view.settlementId, lineId: lineId ?? "", versionNo: String(versionNo), evidenceId: String(evidenceId) })}`;
function Files({ view, leaseId, line }: { view: R3moView; leaseId: string; line: R3moView["lines"][number] }) {
  if (!line.evidence.length) return <span className="b4-m b4-settle-text">{sentWords.noFile}</span>;
  return <span className="b4-row b4-settle-files">{line.evidence.map((file, n) => <a key={String(file.evidenceId)} className="b4-lk" target="_blank" rel="noreferrer" aria-label={`${line.category}，${sentWords.file(n + 1)}`}
    href={evidenceUrl(leaseId, view, Number(view.draftVersion ?? view.sentVersion), line.lineId, file.evidenceId)}>{sentWords.file(n + 1)}</a>)}</span>;
}

/** One question with its answers as boxes. Nothing is chosen for staff. */
function Choice<V extends string>({ legend, why = [], options, value, problem, disabled, testid, onChange }: { legend: string; why?: string[]; options: { value: V; label: string; hint?: string; off?: boolean }[]; value?: V | null; problem: string | null; disabled: boolean; testid: string; onChange: (value: V) => void }) {
  const id = useId();
  return <fieldset className="b4-settle-choice" data-testid={testid} disabled={disabled} aria-describedby={[why.length ? `${id}-why` : "", problem ? `${id}-ask` : ""].filter(Boolean).join(" ") || undefined}><legend className="b4-h2">{legend}</legend>
    {why.length ? <div id={`${id}-why`}>{why.map(text => <p className="b4-m" key={text}>{text}</p>)}</div> : null}
    {options.map(option => <label key={option.value} className="b4-ck"><input type="radio" name={id} value={option.value} checked={value === option.value} disabled={option.off} onChange={() => onChange(option.value)} />
      <span><b>{option.label}</b>{option.hint ? <span className="b4-m b4-t b4-settle-text">{option.hint}</span> : null}</span></label>)}
    {problem ? <p className="b4-err" role="alert" id={`${id}-ask`}>{problem}</p> : null}</fieldset>;
}

type LineProps = { s: SettlementState; view: R3moView; leaseId: string; line: EditableLine; open: boolean; adding: boolean; hidden: boolean; before: EditableLine | null; onOpen: () => void; onClose: () => void; saveAgain: () => void };
/** One deduction: its row, and the panel with its fields. The panel stays on the page while it is closed, so a file that failed can still be sent again. */
function Line({ s, view, leaseId, line, open, adding, hidden, before, onOpen, onClose, saveAgain }: LineProps) {
  const { amount, busy, confirm, uploadsPending, conflict, ownerReport } = s, frozen = busy || confirm || uploadsPending, stopped = frozen || !!conflict, id = useId();
  const [tried, setTried] = useState(false), saved = useRef(false), first = useRef<HTMLInputElement>(null);
  if (open && (uploadsPending || busy)) saved.current = true;
  useEffect(() => { if (open) { saved.current = false; setTried(false); if (adding) first.current?.focus(); } }, [open, adding]);
  const unit = Number(view.minorUnit), minor = s.minorOf(line.amount), shown = open && before ? before : line, own = tried || s.fields[line.clientId] ? validateLines([line], unit).fields[line.clientId] : undefined;
  const files = view.lines.find(row => row.lineId === line.lineId)?.evidence ?? [], whole = s.wholeOf(line.registrationId), taken = s.replaced.find(r => r.line.clientId === line.clientId);
  const above = s.above.some(a => a.clientId === line.clientId), rest = !taken && whole && minor !== null && BigInt(minor) > zero ? BigInt(whole.amountMinor) - BigInt(minor) : zero;
  const problem = line.invoiceId ? view.unpaidBills?.find(bill => bill.invoiceId === line.invoiceId)?.problem : undefined, part = s.askParts && typedByHand(line), unanswered = part && s.askOwner ? partProblem(line, ownerReport!) : null;
  const correct = taken?.row && taken.kind === "changed" && s.reasonOf(taken.row) === "correct" ? taken.row : null;
  const hints = <>
    {taken ? <div className="b4-note warn b4-settle-say"><p role="status">{s.replacedText(taken)}</p>{correct ? <a className="b4-lk" href={`/m/rent/utilities?run=${correct.runId}`} onClick={event => void s.toDeposit(event)}>{c.electricityCorrectLink}</a> : null}</div> : null}
    {!taken && above ? <p className="b4-st warn" role="status">{s.aboveText(line.registrationId)}</p> : null}
    {rest > zero ? <p className="b4-m" role="status">{c.electricityRest.replace("{金額}", amount(String(rest)))}</p> : null}
    {problem ? <p className="b4-err" role="alert" data-testid="r3mo-bill-problem">{billProblem(problem)}</p> : null}
    {line.failed ? <p className="b4-err" role="alert">{c.lineFailed}</p> : null}</>;
  /** 新增扣款 and 確定 save the draft, so nothing is lost with the page. If that fails, the panel stays with what was typed. */
  const done = async () => { setTried(true); if (Object.keys(validateLines([line], unit).fields).length) return; if (!line.dirty || await s.run(false)) onClose(); };
  /** 取消: the list as it was before the panel opened, also where an upload or a failed save already stored something. */
  const cancel = () => {
    onClose();
    if (adding) { if (line.lineId) void s.removeLine(line); else s.dropNew(line.clientId); return; }
    if (!before || (!line.dirty && before.category === line.category && before.amount === line.amount && before.note === line.note && before.ownerPart === line.ownerPart)) return;
    s.putBack({ ...before, clientId: line.clientId }, saved.current); if (saved.current) saveAgain();
  };
  return <li className={hidden ? "b4-settle-coming" : undefined} data-testid="r3mo-line" data-failed={line.failed || undefined}>
    {hidden ? null : <button type="button" className="b4-settle-line" disabled={frozen} aria-haspopup="dialog" onClick={onOpen}><span><b>{shown.category || c.category}</b>{shown.note ? <span className="b4-m b4-settle-text">{shown.note}</span> : null}
        <span className="b4-m b4-settle-text">{files.length ? `${c.evidence} ${files.length}` : sentWords.noFile}</span><Counts s={s} lineId={line.lineId} /></span>
      <b className="num">{s.minorOf(shown.amount) === null ? shown.amount : `−${amount(s.minorOf(shown.amount)!)}`}</b><Chevron /></button>}
    {open ? null : <>{hints}{own ? <p className="b4-err" role="alert">{[own.category, own.amount].filter(Boolean).join("")}</p> : null}
      {unanswered ? <p className="b4-err" role="alert">{unanswered === "part" ? ownerWords.choosePart : ownerWords.openBill}</p> : null}</>}
    <Panel open={open} title={adding ? line.registrationId ? c.electricityAddByHand : ADD : line.category || c.category} held={frozen} close={cancel} data-testid="r3mo-line-panel">
      {adding && !line.registrationId ? <p className="b4-m">{c.guidance}</p> : null}
      {whole?.byHand && !taken ? <p>{(whole.ownShare ? c.electricityOwnPart : c.electricityOnlyPart).replace("{金額}", s.wholeAmount(line.registrationId))}</p> : null}
      <form className="b4-form" noValidate onSubmit={event => { event.preventDefault(); void done(); }}>
        <div><label className="b4-f"><span>{c.category} <Need /></span><input ref={first} className="b4-inp" value={line.category} disabled={frozen} aria-invalid={!!own?.category || undefined} aria-describedby={own?.category ? `${id}-category` : undefined} onChange={event => s.change(line.clientId, "category", event.target.value)} /></label>
          {own?.category ? <p className="b4-err" role="alert" id={`${id}-category`}>{own.category}</p> : null}</div>
        <div><label className="b4-f"><span>{c.amount}（{s.currency === "TWD" ? "NT$" : s.currency}） <Need /></span><input className="b4-inp" inputMode="decimal" value={line.amount === before?.amount ? tidy(line.amount) : line.amount} disabled={frozen} aria-invalid={!!own?.amount || undefined} aria-describedby={own?.amount ? `${id}-amount` : undefined} onChange={event => s.change(line.clientId, "amount", event.target.value)} /></label>
          {own?.amount ? <p className="b4-err" role="alert" id={`${id}-amount`}>{own.amount}</p> : null}</div>
        {open ? hints : null}
        {/* MGT-168-AC13: only an electricity deduction has a description; every other one says what it is for in 類別. */}
        {line.registrationId ? <label className="b4-f">{c.description}<input className="b4-inp" value={line.note ?? ""} disabled={frozen} onChange={event => s.change(line.clientId, "note", event.target.value)} /></label> : null}
        {part ? <Choice legend={ownerWords.belongs} value={line.ownerPart} disabled={frozen} testid="r3mo-part" why={ownerReport!.openBill ? [ownerWords.openBill] : []} problem={unanswered === "part" ? ownerWords.choosePart : null}
          options={OWNER_PARTS.map(value => ({ value, label: ownerWords[value], hint: ownerWords[`${value}Hint`], off: value === "rent" && ownerReport!.openRent === true }))} onChange={value => s.change(line.clientId, "ownerPart", value)} /> : null}
        <Evidence s={s} view={view} leaseId={leaseId} line={line} files={files} disabled={stopped} />
        {open ? <Problems s={s} close={onClose} /> : null}
        <div className="b4-acts"><button type="submit" className="b4-btn pri wide" disabled={stopped}>{busy ? c.saving : adding ? line.registrationId ? c.electricityAddByHand : ADD : topupWords.confirm}</button>
          <button type="button" className="b4-lk" disabled={frozen} onClick={cancel}>{c.cancel}</button></div>
        {adding ? null : <button type="button" className="b4-btn del b4-settle-remove" disabled={stopped} onClick={() => { onClose(); void s.removeLine(line); }}>{c.removeItem}</button>}
      </form>
    </Panel>
  </li>;
}
/** 「＋ 新增扣款」 without its sign, as the title and the button of the panel. */
const ADD = c.add.replace(/^＋\s*/, "");

function Evidence({ s, view, leaseId, line, files, disabled }: { s: SettlementState; view: R3moView; leaseId: string; line: EditableLine; files: R3moView["lines"][number]["evidence"]; disabled: boolean }) {
  const e = useEvidence({ commandEpoch: s.commandEpoch, evidence: files, begin: () => s.evidenceBegin(line.clientId), finish: s.evidenceFinish, attach: s.evidenceAttach, changeLink: (op, id, request) => s.evidenceLink(line.lineId, op, id, request) });
  const off = disabled || e.pending, name = (file: Record<string, unknown>) => String(file.fileName);
  return <div className="b4-settle-evidence" role="group" aria-label={c.evidenceField}><p className="b4-f">{c.evidenceField}</p>
    {files.length ? <ul className="b4-settle-shots">{files.map(file => <li key={String(file.evidenceId)}><a href={evidenceUrl(leaseId, view, Number(view.draftVersion), line.lineId, file.evidenceId)} target="_blank" rel="noreferrer">
      {String(file.mime).startsWith("image/") ?
        /* eslint-disable-next-line @next/next/no-img-element */
        <img src={evidenceUrl(leaseId, view, Number(view.draftVersion), line.lineId, file.evidenceId)} alt={name(file)} /> : name(file)}</a>
      {file.kind !== "handover_attachment" || view.canPickHandover ? <button type="button" className="b4-lk" aria-label={`${c.removeFile}：${name(file)}`} disabled={off} onClick={() => void e.change("detach_evidence", String(file.evidenceId))}>{c.removeFile}</button> : null}</li>)}</ul> : null}
    {e.file ? <div className="b4-settle-new">{e.preview && e.file.type.startsWith("image/") ?
      /* eslint-disable-next-line @next/next/no-img-element */
      <img src={e.preview} alt="" /> : null}<span>{e.file.name}</span>{e.pending ? <span className="b4-m" role="status">{c.uploadingFile}</span> : null}</div> : null}
    {e.removed ? <div className="b4-row" role="status"><span>{c.removedFile}</span><button type="button" className="b4-lk" disabled={off} onClick={() => void e.change("restore_evidence", e.removed!)}>{c.undo}</button></div> : null}
    {e.error ? <p className="b4-err" role="alert">{e.error}</p> : null}
    {e.file && !e.pending ? <button type="button" className="b4-btn" disabled={disabled} onClick={() => void e.upload(e.file!)}>{c.retry}</button> : null}
    {e.photos ? <fieldset className="b4-settle-photos"><legend className="b4-h2">{c.pickTitle}</legend>{e.photos.length ? null : <p className="b4-m">{c.pickEmpty}</p>}
      {e.photos.length ? <div>{e.photos.map(photo => <button type="button" key={photo.attachmentId} disabled={e.pending} aria-pressed={e.selected.includes(photo.attachmentId)} onClick={() => e.setSelected(ids => ids.includes(photo.attachmentId) ? ids.filter(id => id !== photo.attachmentId) : [...ids, photo.attachmentId])}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={`/api/handover/${leaseId}/${photo.attachmentId}`} alt={photo.fileName} /></button>)}</div> : null}
      <div className="b4-row"><button type="button" className="b4-btn" disabled={e.pending || !e.selected.length} onClick={() => void e.addPhotos()}>{c.pickAdd.replace("{n}", String(e.selected.length))}</button><button type="button" className="b4-lk" disabled={e.pending} onClick={() => e.setPhotos(null)}>{c.cancel}</button></div></fieldset>
    : <div className="b4-row"><input hidden ref={e.picker} type="file" accept={FILES} aria-label={c.upload} onChange={event => { const chosen = event.currentTarget.files?.[0]; event.currentTarget.value = ""; if (chosen) void e.upload(chosen); }} />
      <button type="button" className="b4-btn" disabled={off} onClick={() => e.picker.current?.click()}>{c.upload}</button>
      {view.canPickHandover ? <button type="button" className="b4-lk" disabled={off} onClick={() => void e.openPicker()}>{c.pick}</button> : null}</div>}
  </div>;
}

/** MGT-236-AC12: rent that a correction still has to take back from the owner, and what was collected of it. */
function OpenRent({ s, collect }: { s: SettlementState; collect?: CollectRent }) {
  const report = s.ownerReport;
  return <>
    {report?.open.length ? <section className="b4-settle-ask b4-settle-collect" data-testid="r3mo-open-rent">{report.open.map(row => { const net = topupMoney(row.netMinor, row.currency, row.minorUnit), name = displaySampleName(row.owner);
      return <div key={row.ownerId}><p>{openRentText({ property: displaySampleName(row.property), owner: name, fee: row.rentMinor !== row.netMinor, rent: topupMoney(row.rentMinor, row.currency, row.minorUnit), net, collect: !!collect }, "zh-TW")}</p>
        {collect ? <SettleCorrection copy={collectWords} cancel={c.cancel} button={collectWords.recordCollect} ask={collectWords.askCollect.replace("{owner}", () => name).replace("{amount}", () => net)} amount={row.netMinor}
          fields={{ settlementId: row.settlementId, ownerId: row.ownerId }} today={collect.today} action={collect.action} onDone={() => void s.openRentAgain()} /> : null}</div>; })}</section> : null}
    {report?.collected?.length ? <section data-testid="r3mo-collected">{report.collected.map((row, n) => <p className="b4-m" key={n}>{collectWords.collected
      .replace(/\{(amount|date|name|note)\}/g, (_, key: "amount" | "date" | "name" | "note") => ({ amount: topupMoney(row.netMinor, row.currency, row.minorUnit), date: s.shortDate(row.on), name: row.by, note: row.note })[key])}</p>)}</section> : null}
  </>;
}

function Bills({ s, view, stopped }: { s: SettlementState; view: R3moView; stopped: boolean }) {
  const ended = leaseEndCopy("zh-TW").leaseEnded;
  if (!view.unpaidBills?.length) return null;
  return <section data-testid="r3mo-bills"><h2 className="b4-h2">{c.unpaidBills}</h2><ul className="b4-list">{view.unpaidBills.map(bill => <li key={bill.invoiceId} data-state={bill.state}>
      <div><b>{billTitle(bill)}</b><span className="b4-settle-text"><span className="num">{s.amount(bill.amountMinor)}</span>{bill.owed ? <> <span className="b4-st warn">{ended}</span></> : null}</span></div>
      {bill.state === "open" ? s.editable ? <button type="button" className="b4-btn" aria-label={`${c.electricityAdd} ${billTitle(bill)}`} disabled={stopped} onClick={() => void s.addBill(bill.invoiceId)}>{c.electricityAdd}</button> : null
        : bill.state === "added" ? <span className="b4-m">{c.electricityAdded}</span> : bill.state === "settled" ? <span>{c.electricityDeducted}</span> : null}</li>)}</ul>
    {view.canEditTerms && view.unpaidBills.some(bill => bill.state === "sent_locked") ? <p className="b4-m b4-settle-under">{c.electricitySentLocked}</p> : null}</section>;
}

function Electricity({ s, view, stopped, start }: { s: SettlementState; view: R3moView; stopped: boolean; start: (clientId: string | null) => void }) {
  if (!view.postLeaseElectricity?.length) return null;
  const { editable, currency, shortDate } = s;
  return <section data-testid="r3mo-electricity"><h2 className="b4-h2">{c.postLeaseElectricity}</h2><ul className="b4-list b4-settle-power">{view.postLeaseElectricity.map((p, at) => { const { place, open, rowUnit, ...said } = s.periodText(p, at), period = comma(said.period), details = comma(said.details), here = p.currency === currency;
      const act = place === "add" && editable && here ? <button type="button" className="b4-btn" aria-label={`${c.electricityAddByHand} ${period}`} disabled={stopped} onClick={() => start(s.addByHand(p.registrationId, `${shortDate(p.periodStart)}–${shortDate(p.periodEnd)}`))}>{c.electricityAddByHand}</button>
        : p.byHand && place === "locked" ? view.canEditTerms && here ? <span className="b4-m">{c.electricitySentLocked}</span> : null
        : p.byHand && p.state !== "deducted" ? null : p.state === "unbilled" && editable && here ? <button type="button" className="b4-btn" aria-label={`${c.electricityAdd} ${period}`} disabled={stopped} onClick={() => void s.addElectricity(p.registrationId)}>{c.electricityAdd}</button>
        : p.state === "added" ? <span className="b4-m">{c.electricityAdded}</span> : p.state === "deducted" ? <span>{p.deductedMinor ? c.electricityPart.replace("{金額}", topupMoney(p.deductedMinor, p.currency, rowUnit)) : c.electricityDeducted}</span> : null;
      return <li key={p.registrationId}><div><b>{period}</b><span className="b4-m b4-settle-text">{details}</span>{open ? <span className="b4-st warn b4-settle-text">{c.electricityUnbilled}</span> : null}</div>{p.byHand ? null : act}
        {p.byHand || p.unsignedNext ? <div className="b4-settle-more">{p.byHand ? <p className={open ? undefined : "b4-m"}>{open ? s.byHandText(p) : c.electricityByHandAdded}</p> : null}
          {p.byHand && open && s.reasonOf(p) === "correct" ? <a className="b4-lk" href={`/m/rent/utilities?run=${p.runId}`} onClick={event => void s.toDeposit(event)}>{c.electricityCorrectLink}</a> : null}
          {p.unsignedNext ? <p className="b4-m">{c.electricityOwnerUntilSigned.replace("{房間}", p.unsignedNext.space).replaceAll("{起租日}", shortDate(p.unsignedNext.start)).replace("{迄}", shortDate(p.unsignedNext.end))}</p> : null}
          {p.byHand ? act : null}</div> : null}</li>; })}</ul>
    {s.electricity.unspecified ? <p className="b4-settle-under">{c.electricityUnspecified}</p> : null}
    {view.canEditTerms && view.postLeaseElectricity.some(p => p.state === "sent_locked" && !p.byHand && p.currency === currency) ? <p className="b4-m b4-settle-under">{c.electricitySentLocked}</p> : null}</section>;
}

/** 更正紀錄: what each version held. A deduction that a later one dropped stays, crossed out. */
function History({ view, amount, shown }: { view: R3moView; amount: (minor: string) => string; shown: boolean }) {
  if (!shown) return null;
  return <section data-testid="r3mo-history"><h2 className="b4-h2">{c.history}</h2><ul className="b4-list b4-settle-versions">{[...view.versions].reverse().map(version => <li key={version.versionNo}><b>{c.version} {version.versionNo}</b>
    {version.lines.length ? <dl className="b4-facts">{version.lines.map(line => { const removed = removedInLaterVersion(view, version.versionNo, line.lineId);
      return <Fact key={line.lineId} label={removed ? <><s>{line.category}</s> <span className="b4-st mute">{c.deleted}</span></> : line.category}>{removed ? <s>{amount(line.amountMinor)}</s> : amount(line.amountMinor)}</Fact>; })}</dl> : <p className="b4-m">{sentWords.noLines}</p>}</li>)}</ul></section>;
}

/** What is still open, as 3.0 writes an amount in a field. */
const editableAmount = (view: R3moView) => decimal(view.totals.remainingRefundMinor ?? "0", Number(view.minorUnit));
/** 記錄已退 (`x-settle-refund*`). While an answer is missing it stays open: the same request has to be sent again. */
function Refund({ leaseId, view, context, position, close, saved }: { leaseId: string; view: R3moView; context: string; position: string; close: () => void; saved: (toast: string) => Promise<void> }) {
  const r = useRefund({ leaseId, view, saved, first: tidy(editableAmount(view)) }), id = useId();
  // One sentence at a time: about the day, about sending, or else about the amount.
  const at = !r.error ? null : r.error === c.invalidFields ? "date" : r.error === c.saveFailed ? "end" : "amount";
  return <Panel open title={c.refund} held={r.busy || !!r.attempt.current} close={close} data-testid="r3mo-refund"><div><p className="b4-m">{context}</p><p>{position}</p></div>
    <form className="b4-form" noValidate onSubmit={event => event.preventDefault()} onKeyDownCapture={blockImplicitEnter}><ImplicitSubmitSink />
      <div><label className="b4-f"><span>{c.amount}（{r.currency === "TWD" ? "NT$" : r.currency}） <Need /></span><input className="b4-inp" inputMode="decimal" disabled={r.busy} value={r.amount} aria-invalid={at === "amount" || undefined} aria-describedby={at === "amount" ? `${id}-error` : undefined} onChange={event => r.setAmount(event.target.value)} /></label>
        {at === "amount" ? <p className="b4-err" role="alert" id={`${id}-error`}>{r.error}</p> : null}</div>
      <div><label className="b4-f"><span>{c.date} <Need /></span><input className="b4-inp" type="date" disabled={r.busy} value={r.date} aria-invalid={at === "date" || undefined} aria-describedby={at === "date" ? `${id}-error` : undefined} onChange={event => r.setDate(event.target.value)} /></label>
        {at === "date" ? <p className="b4-err" role="alert" id={`${id}-error`}>{r.error}</p> : null}</div>
      <fieldset disabled={r.busy}><legend className="b4-f"><span>{c.method} <Need /></span></legend>{(["bank_transfer", "cash", "other"] as const).map((method, n) => <label key={method} className="b4-ra"><input type="radio" name={id} checked={r.method === method} onChange={() => r.setMethod(method)} />{[c.transfer, c.cash, c.other][n]}</label>)}</fieldset>
      <div className="b4-settle-evidence" role="group" aria-label={c.proof}><p className="b4-f">{c.proof}</p>
        <input hidden ref={r.picker} type="file" accept={FILES} aria-label={c.proof} onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; if (file) { r.uploadId.current = ""; void r.upload(file); } }} />
        {r.file ? <p>{r.file.name} {r.uploading ? <span className="b4-m" role="status">{c.uploadingFile}</span> : null}</p> : null}
        <div className="b4-row"><button type="button" className="b4-btn" disabled={r.busy || r.uploading} onClick={() => r.picker.current?.click()}>{c.upload}</button>
          {r.file && !r.proof && !r.uploading ? <button type="button" className="b4-btn" disabled={r.busy} onClick={() => void r.upload(r.file!)}>{c.retry}</button> : null}</div>
        {r.fileError ? <p className="b4-err" role="alert">{r.fileError}</p> : null}</div>
      {at === "end" ? <p className="b4-err" role="alert">{r.error}</p> : null}
      <div className="b4-acts"><button type="button" className="b4-btn pri wide" disabled={r.busy || r.uploading || (!!r.file && !r.proof)} onClick={() => void r.submit()}>{c.refund}</button>
        <button type="button" className="b4-lk" disabled={r.busy || !!r.attempt.current} onClick={close}>{c.cancel}</button></div>
    </form></Panel>;
}

/** 記錄已收 (`x-settle-topup*`). */
function Topup({ d, view, shown, solid, disabled }: { d: TopupDrawing; view: TopupView; shown: boolean; solid: boolean; disabled: boolean }) {
  const { state } = d, parsed = parseTopupAmount(state.amount, view.minorUnit), over = topupOver(view.owedMinor, view.paidMinor, parsed), money = (minor: string) => topupMoney(minor, view.currency, view.minorUnit);
  const step = view.minorUnit ? `0.${"0".repeat(view.minorUnit - 1)}1` : "1";
  return <>
    {shown ? <button type="button" ref={d.opener} className={solid ? "b4-btn pri b4-settle-go" : "b4-btn b4-settle-go"} data-testid="topup-record" disabled={disabled} onClick={d.open}>{topupWords.record}</button> : null}
    <Panel open={state.open} title={topupWords.record} held={state.saving} close={d.hide} data-testid="topup-sheet"><p>{comma(topupWords.line.replace("{owed}", money(view.owedMinor)).replace("{paid}", money(view.paidMinor)))}</p>
      <form className="b4-form" onSubmit={d.save}>
        <label className="b4-f"><Asked text={topupWords.amount} /><input ref={d.first} className="b4-inp" name="amount" type="number" inputMode="decimal" required min={step} step={step} value={state.amount} aria-invalid={(state.amount !== "" && !parsed) || undefined} data-testid="topup-amount" onChange={event => d.edit("amount")(event.target.value)} /></label>
        <label className="b4-f"><Asked text={topupWords.date} /><input className="b4-inp" name="date" type="date" required min="2000-01-01" max={d.today} value={state.date} data-testid="topup-date" onChange={event => d.edit("date")(event.target.value)} /></label>
        <label className="b4-f">{topupWords.note}<input className="b4-inp" name="note" type="text" maxLength={TOPUP_NOTE_MAX} value={state.note} data-testid="topup-note" onChange={event => d.edit("note")(event.target.value)} /></label>
        {view.collector === "owner" ? <p className="b4-note" data-testid="topup-to-owner">{ownStatusCopy("zh-TW").proxyNote}</p> : null}
        <div role="status" className="b4-settle-said" data-testid="topup-over">{over !== "0" ? <p className="b4-note warn">{topupWords.over.replace("{amount}", money(over))}</p> : null}</div>
        <div role="alert" className="b4-settle-said" data-testid="topup-failed">{state.failed ? <p className="b4-err">{topupWords.saveFailed}</p> : null}</div>
        <div className="b4-acts"><button type="submit" className="b4-btn pri wide" disabled={state.saving} aria-busy={state.saving || undefined} data-testid="topup-confirm">{state.failed ? topupWords.retry : topupWords.record}</button>
          <button type="button" className="b4-lk" disabled={state.saving} onClick={d.hide}>{topupWords.cancel}</button></div>
      </form></Panel>
    <div role="status" data-testid="topup-dup">{state.dupNotice ? <p className="b4-note">{topupWords.dup}</p> : null}</div>
  </>;
}

/** 收到的補款 with 作廢 (`x-settle-topvoid`, MGT-236-AC14). */
function Entries({ d, view, disabled }: { d: VoidDrawing; view: TopupView; disabled: boolean }) {
  const money = (minor: string) => topupMoney(minor, view.currency, view.minorUnit), id = useId(), entry = d.entry, beyond = entry ? refundedBeyond(view, entry.amountMinor) : "0";
  const which = (e: TopupView["entries"][number]) => topupWords.voidWhich.replace("{date}", topupDay(e.receivedOn)).replace("{amount}", money(e.amountMinor));
  return <section><h2 className="b4-h2">{topupWords.entries}</h2>
    <div className="b4-settle-toast" role="status" ref={d.message} tabIndex={-1} data-testid="topup-void-done">{d.done ? <p className="b4-note">{topupWords.voidDone}</p> : null}</div>
    <ul className="b4-list" data-testid="topup-entries">{view.entries.map(e => { const mark = typeof e.voided === "object" ? e.voided : null;
      return <li key={e.id} data-testid="topup-entry"><div><span className="num">{e.voided ? <><s>{money(e.amountMinor)}</s> <span className="b4-st mute">{topupWords.voided}</span></> : <b>{money(e.amountMinor)}</b>}</span>
          <time className="b4-m num b4-settle-text" dateTime={e.receivedOn}>{topupDay(e.receivedOn)}</time>
          {mark ? <span className="b4-m b4-settle-text">{topupWords.voidedWhy.replace(/\{(reason|name|date)\}/g, (_, key: "reason" | "name" | "date") => ({ reason: mark.reason, name: mark.by, date: topupDay(mark.on) })[key])}</span> : null}</div>
        {!e.voided && view.canVoid ? <button type="button" className="b4-lk" aria-label={`${topupWords.voidIt} ${which(e)}`} data-testid="topup-void" disabled={disabled} onClick={event => d.start(e, event.currentTarget)}>{topupWords.voidIt}</button> : null}</li>; })}</ul>
    {!view.canVoid && view.entries.some(e => !e.voided) ? <p className="b4-m b4-settle-under" data-testid="topup-void-others">{topupWords.voidByOthers}</p> : null}
    <Panel small open={!!entry} title={topupWords.voidAsk} held={d.saving} close={d.close} data-testid="topup-void-sheet">{entry ? <>
      <p className="num"><b>{which(entry)}</b></p><p>{topupWords.voidEffect}</p>
      {entry.counted ? <p data-testid="topup-void-counted">{topupWords.voidCounted}</p> : null}
      {beyond !== "0" ? <p className="b4-note warn" data-testid="topup-void-refunded">{topupWords.voidRefunded.replace("{amount}", money(beyond))}</p> : null}
      <form className="b4-form" noValidate onSubmit={d.save}>
        <div><label className="b4-f"><Asked text={topupWords.voidReason} /><input ref={d.first} className="b4-inp" name="reason" required maxLength={TOPUP_NOTE_MAX} value={d.reason} readOnly={d.saving} aria-invalid={d.problem === "missing" || undefined} aria-describedby={d.problem ? `${id}-problem` : undefined} data-testid="topup-void-reason" onChange={event => d.setReason(event.target.value)} /></label>
          <div role="alert" id={`${id}-problem`} data-testid="topup-void-problem">{d.problem ? <p className="b4-err">{d.problem === "missing" ? topupWords.voidReasonMissing : topupWords.saveFailed}</p> : null}</div></div>
        <div className="b4-acts"><button type="submit" className="b4-btn del wide" disabled={d.saving} aria-busy={d.saving || undefined} data-testid="topup-void-confirm">{topupWords.voidIt}</button>
          <button type="button" className="b4-lk" disabled={d.saving} onClick={d.close}>{topupWords.cancel}</button></div>
      </form></> : null}</Panel>
  </section>;
}
