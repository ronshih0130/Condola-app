"use client";

import { useEffect, useId, useRef, useState, useTransition } from "react";
import { actionApproveMatch, actionImportCsv, actionRecordByHand, actionRecordPayment, actionStatement } from "@/server/actions";
import type { RecordingQuestion } from "@/server/recording-question";
import type { WaitingReportRow } from "@/server/waiting-report-rows";
import { taipeiToday } from "@/server/money";
import { useLocale, useT } from "./locale";
import { partialPaymentCopy } from "@/i18n/copy-limits";
import { mgt226Copy } from "@/i18n/lanes/brand-v3-mgt226";
import { MaybeRecorded, StillWaiting, WaitingReports } from "./waiting-reports";
import { PaymentMonthNote } from "./v3/m/money/payment-month-note";

type ScrollMark = { el: HTMLElement | Window; left: number; top: number };

function captureScroll(from: HTMLElement | null): ScrollMark[] {
  const marks: ScrollMark[] = [{ el: window, left: window.scrollX, top: window.scrollY }];
  let node = from?.parentElement ?? null;
  while (node) {
    const style = window.getComputedStyle(node);
    if (/(auto|scroll|overlay)/.test(`${style.overflowY} ${style.overflowX}`)) {
      marks.push({ el: node, left: node.scrollLeft, top: node.scrollTop });
    }
    node = node.parentElement;
  }
  return marks;
}

function restoreScroll(marks: ScrollMark[]) {
  for (const mark of marks) {
    const el = mark.el;
    if (!(el instanceof HTMLElement)) {
      window.scrollTo(mark.left, mark.top);
      continue;
    }
    if (el.isConnected) el.scrollTo(mark.left, mark.top);
  }
}

/** Keep the saved position through the browser's focus scroll, which can land a frame later. */
function restoreAndHold(marks: ScrollMark[]) {
  restoreScroll(marks);
  const until = performance.now() + 500;
  const onScroll = () => {
    if (performance.now() > until) {
      window.removeEventListener("scroll", onScroll, true);
      return;
    }
    restoreScroll(marks);
  };
  window.addEventListener("scroll", onScroll, true);
  window.setTimeout(() => window.removeEventListener("scroll", onScroll, true), 520);
}

/** The date starts at today each time the dialog opens. Staff see which report a late one counts in (MGT-200-AC1); a tenant sees no note. */
function PaidOnField({ leaseId, disabled }: { leaseId: string | null; disabled: boolean }) {
  const locale = useLocale();
  const [day, setDay] = useState(taipeiToday);
  return <>
    <input className="inp" type="date" name="paidOn" disabled={disabled} value={day} onChange={(event) => setDay(event.target.value)} />
    {leaseId ? <PaymentMonthNote locale={locale} of={{ leaseId }} day={day} /> : null}
  </>;
}

export function PayDialog({
  leaseId,
  dueMinor,
  unpaidMinor,
  currency,
  label,
  returnTo,
  status,
  requestScope,
  ended = false,
  reports: initialReports = [],
}: {
  /** MGT-226-AC1: staff only, the reports of this lease that still wait. */
  reports?: readonly WaitingReportRow[];
  /** TEN-59-AC1: the lease has ended; the report leads back to its own page. */
  ended?: boolean;
  leaseId: string;
  dueMinor: number;
  unpaidMinor?: number;
  currency: string;
  label: string;
  returnTo: "staff" | "tenant";
  status?: string;
  requestScope?: { actorId:string; orgId:string; copy:{checking:string; recorded:string; unknown:string; unavailable:string; newPayment:string} };
}) {
  const t = useT();
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const paymentRequestId = useRef("");
  const [requestStatus, setRequestStatus] = useState<"checking" | "recorded" | "unknown" | "unavailable">("checking");
  const [requestCheck, setRequestCheck] = useState(0);
  const storageKey = requestScope ? `condola:payment-request:${requestScope.actorId}:${requestScope.orgId}:${leaseId}` : null;
  const titleId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const scrollMarks = useRef<ScrollMark[]>([]);
  // MGT-226: null while the question stands before the fields; then the reports the person said are another payment.
  const [arrived, setArrived] = useState<readonly WaitingReportRow[] | null>(null);
  const reports = arrived ?? initialReports;
  const [seen, setSeen] = useState<string[] | null>(null);
  const asks = returnTo === "staff" && open;
  const before = asks && seen === null && reports.length > 0 && arrived === null;
  const unseen = asks ? reports.filter(report => !seen?.includes(report.id)) : [];
  const [saving, startSaving] = useTransition();
  /** AC10: money that already counts and may be what was typed. Any change of the fields asks again. */
  const [maybe, setMaybe] = useState<{ question: RecordingQuestion; answer: "other" | "same" | null } | null>(null);
  const maybeRecorded = asks && !unseen.length && maybe?.answer === null, notAgain = asks && maybe?.answer === "same";
  const restart = () => { setSeen(null); setArrived(null); setMaybe(null); };
  /** Not a form action: that one empties the fields, and after a refusal they have to keep what was typed. */
  function record(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || maybeRecorded || notAgain) return;
    const form = event.currentTarget, data = new FormData(form);
    data.set("reportsShown", (seen ?? []).join(","));
    if (maybe?.answer === "other") data.set("recordedShown", maybe.question.shown);
    startSaving(async () => {
      const refused = await actionRecordByHand(data);
      if (!form.isConnected) return; // Closed meanwhile: opened again, the fields hold other values than the question.
      if (Array.isArray(refused)) setArrived(refused); else if (refused) setMaybe({ question: refused, answer: null });
    });
  }
  const other = () => setSeen(reports.map(report => report.id));
  const major = currency === "TWD" ? String(Math.round(dueMinor / 100)) : (dueMinor / 100).toFixed(2);
  const [amount, setAmount] = useState(major);
  const partial = locale === "zh-TW" && returnTo === "staff" && unpaidMinor !== undefined
    ? partialPaymentCopy(t, amount, unpaidMinor, currency) : "";

  useEffect(() => {
    if (!open) return;
    const marks = scrollMarks.current;
    const trigger = triggerRef.current;
    const dialog = dialogRef.current;
    dialog?.focus({ preventScroll: true });
    restoreScroll(marks);
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
    }
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      scrollMarks.current = [];
      restoreScroll(marks);
      trigger?.focus({ preventScroll: true });
      restoreAndHold(marks);
    };
  }, [open]);

  useEffect(() => {
    if (!open || !storageKey || !paymentRequestId.current) return;
    let current = true;
    setRequestStatus("checking");
    fetch("/api/payments/request-status", { method:"POST", headers:{"Content-Type":"application/json"}, cache:"no-store", body:JSON.stringify({leaseId,requestId:paymentRequestId.current}) })
      .then(async response => response.ok ? response.json() as Promise<{status:unknown}> : Promise.reject(new Error("unavailable")))
      .then(result => { if (current) setRequestStatus(result.status === "recorded" || result.status === "unknown" ? result.status : "unavailable"); })
      .catch(() => { if (current) setRequestStatus("unavailable"); });
    return () => { current = false; };
  }, [open, storageKey, leaseId, requestCheck]);

  function rememberScroll() {
    scrollMarks.current = captureScroll(triggerRef.current);
  }

  function openDialog() {
    if (storageKey) {
      try {
        let id = sessionStorage.getItem(storageKey);
        if (!id) {
          const count = Array.from({length:sessionStorage.length}, (_,i) => sessionStorage.key(i)).filter(key => key?.startsWith("condola:payment-request:")).length;
          if (count >= 40) throw new Error("storage full");
          id = crypto.randomUUID();
          sessionStorage.setItem(storageKey,id);
        }
        if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) throw new Error("invalid request");
        paymentRequestId.current = id;
        setRequestStatus("checking");
      } catch { paymentRequestId.current = ""; setRequestStatus("unavailable"); }
    } else if (!paymentRequestId.current) paymentRequestId.current = crypto.randomUUID();
    if (scrollMarks.current.length === 0) rememberScroll();
    restart();
    setOpen(true);
  }

  function newPayment() {
    if (!storageKey || requestStatus !== "recorded") return;
    try {
      const id=crypto.randomUUID();
      sessionStorage.setItem(storageKey,id);
      paymentRequestId.current=id;
      setRequestStatus("unknown");
    } catch { setRequestStatus("unavailable"); }
  }

  const dialog = open ? (
    <div
      className="modal-bg"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      ref={dialogRef}
      tabIndex={-1}
      onClick={(event) => {
        if (event.target === event.currentTarget) setOpen(false);
      }}
    >
      <form className="modal" {...(returnTo === "staff" ? { onSubmit: record, onChange: () => setMaybe(null) } : { action: actionRecordPayment })} onClick={(event) => event.stopPropagation()}>
        <div className="hd">
          <h3 id={titleId}>{label}</h3>
          <span className="sp" />
          <button className="btn ghost" type="button" data-testid="pay-dialog-close" aria-label={t("i_close")} onClick={() => setOpen(false)}>
            ✕
          </button>
        </div>
        <div className="bd">
          <input type="hidden" name="leaseId" value={leaseId} />
          <input type="hidden" name="requestId" value={paymentRequestId.current} />
          <input type="hidden" name="returnTo" value={returnTo === "tenant" ? "tenant" : "staff"} />
          {ended ? <input type="hidden" name="endedLease" value={leaseId} /> : null}
          {requestScope ? <div className="alert" data-testid="payment-request-status">{requestScope.copy[requestStatus]} {requestStatus === "recorded" ? <button className="btn sm" type="button" data-testid="payment-new-intent" onClick={newPayment}>{requestScope.copy.newPayment}</button> : null} {requestStatus === "unavailable" && paymentRequestId.current ? <button className="btn sm" type="button" onClick={() => setRequestCheck(n=>n+1)}>{requestScope.copy.checking}</button> : null}</div> : null}
          {status ? (
            <div className="alert" data-testid="pay-status">
              {status}
            </div>
          ) : null}
          {notAgain ? <div className="waiting-reports" role="status"><p data-testid="not-recorded-again">{mgt226Copy(locale).notAgain}</p>
            <button className="btn pri" type="button" onClick={() => { restart(); setAmount(""); }}>{mgt226Copy(locale).again}</button>
            <button className="btn txt" type="button" onClick={() => setOpen(false)}>{mgt226Copy(locale).back}</button></div>
          : before ? <WaitingReports locale={locale} reports={reports} onOther={other} /> : <>
          <div className="fg">
            <label className="f">{t("i_amount_label")}</label>
            <input
              className="inp"
              name="amount"
              data-testid="pay-amount"
              data-minor={dueMinor}
              disabled={saving}
              value={amount}
              inputMode="decimal"
              onChange={(event) => setAmount(event.target.value)}
            />
            <div className="hint">{t(returnTo === "tenant" ? "i_pay_hint_tenant" : "i_pay_hint")}</div>
            {partial ? <div className="hint" data-testid="partial-payment-hint">{partial}</div> : null}
          </div>
          <div className="fg">
            <label className="f">{t("i_paid_on")}</label>
            <PaidOnField leaseId={returnTo === "staff" ? leaseId : null} disabled={saving} />
          </div>
          <div className="fg">
            <label className="f">{t("i_last5")}</label>
            <input className="inp" name="last5" data-testid="pay-last5" disabled={saving} defaultValue="" placeholder={t("i_ph_last5")} inputMode="numeric" />
          </div>
          <div className="fg">
            <label className="f">{t("i_reference")}</label>
            <input className="inp" name="reference" disabled={saving} defaultValue="" />
          </div>
          <p className="small muted">{t("i_pay_direct", { brand: t("i_brand") })}</p>
          {asks && reports.length > 0 ? unseen.length ? <WaitingReports locale={locale} reports={unseen} onOther={other} /> : <StillWaiting locale={locale} /> : null}
          {maybeRecorded ? <MaybeRecorded key={maybe.question.shown} locale={locale} question={maybe.question} onSame={() => setMaybe({ ...maybe, answer: "same" })} onOther={() => setMaybe({ ...maybe, answer: "other" })} /> : null}
          </>}
        </div>
        {unseen.length || maybeRecorded || notAgain ? null : <div className="ft">
          <button className="btn pri" type="submit" data-testid="submit-payment" disabled={saving || Boolean(requestScope && requestStatus !== "unknown")}>
            {label}
          </button>
        </div>}
      </form>
    </div>
  ) : null;
  return (
    <>
      <button ref={triggerRef} className="btn sm pri" type="button" data-testid="record-payment" onPointerDown={rememberScroll} onClick={openDialog}>
        {label}
      </button>
      {dialog}
    </>
  );
}

export function StatementForm({
  owners,
  existing,
  month,
  canGenerate = true,
  deniedReason = "",
  primary = true,
}: {
  owners: { id: string; name: string }[];
  existing: { ownerId: string; month: string }[];
  month: string;
  canGenerate?: boolean;
  deniedReason?: string;
  primary?: boolean;
}) {
  const t = useT();
  const [owner, setOwner] = useState("");
  const [value, setValue] = useState(month);
  const exists = existing.some((row) => row.ownerId === owner && row.month === `${value}-01`);
  return (
    <form action={canGenerate ? actionStatement : undefined} className="card pad" style={{ maxWidth: 640 }}>
      <div className="fg">
        <label className="f">{t("i_owner")}</label>
        <select className="inp" name="ownerContactId" data-testid="statement-owner" value={owner} onChange={(event) => setOwner(event.target.value)}>
          <option value="">{t("i_choose")}</option>
          {owners.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </div>
      <div className="fg">
        <label className="f">{t("i_month")}</label>
        <input className="inp" type="month" name="month" data-testid="statement-month" value={value} onChange={(event) => setValue(event.target.value)} />
      </div>
      <p className="hint">{t("i_regenerate_hint")}</p>
      <button
        className={primary ? "btn pri" : "btn"}
        type="submit"
        data-testid="submit-statement"
        disabled={!owner || !canGenerate}
        title={canGenerate ? undefined : deniedReason}
        aria-disabled={!canGenerate}
      >
        {exists ? t("s_1bd133f") : t("s_705a524")}
      </button>
      {!canGenerate ? <p className="hint">{deniedReason}</p> : null}
    </form>
  );
}

/** Same action binding as the list form. A server-rendered form on the preview page did not submit. */
export function PreviewGenerateForm({ ownerId, month, label, fingerprint }: { ownerId: string; month: string; label: string; fingerprint?: string }) {
  return (
    <form action={actionStatement}>
      <input type="hidden" name="ownerContactId" value={ownerId} />
      <input type="hidden" name="month" value={month} />
      {fingerprint ? <input type="hidden" name="previewFingerprint" value={fingerprint} /> : null}
      <button className="btn pri" type="submit" data-testid="preview-generate" formAction={actionStatement}>
        {label}
      </button>
    </form>
  );
}

export function BankImport({ sample, primary = true }: { sample: string; primary?: boolean }) {
  const t = useT();
  const [csv, setCsv] = useState("");
  return (
    <form action={actionImportCsv} className="card pad">
      <p className="small">{t("i_bank_demo")}</p>
      <label className="f">{t("i_csv_label")}</label>
      <textarea className="inp" name="csv" data-testid="bank-csv" rows={6} value={csv} onChange={(event) => setCsv(event.target.value)} />
      <div className="row" style={{ marginTop: 10 }}>
        <button className="btn" type="button" data-testid="fill-sample" disabled={!sample} onClick={() => setCsv(sample)}>
          {t("i_sample")}
        </button>
        <button className={primary ? "btn pri" : "btn"} type="submit" data-testid="submit-import">
          {t("i_import")}
        </button>
      </div>
    </form>
  );
}

export function ApproveForm({ id }: { id: string }) {
  const t = useT();
  return (
    <form action={actionApproveMatch}>
      <input type="hidden" name="suggestionId" value={id} />
      <button className="btn sm pri" type="submit" data-testid="approve-match">
        {t("i_approve")}
      </button>
    </form>
  );
}
