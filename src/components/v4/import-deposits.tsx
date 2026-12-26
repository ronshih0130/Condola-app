"use client";

import React, { useEffect, useId, useRef, useState, useTransition, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import Link from "@/components/link";
import { dictionary, type Locale } from "@/i18n";
import { slashDay } from "@/i18n/lanes/brand-v4-expenses";
import { importDepositCopy } from "@/i18n/lanes/import-deposit-list";
import {
  chosenDepositDate, depositAnswerUnknown, depositBlockHref, depositDateAllowed, depositGroups, depositLeaseHref,
  depositOutcomes, depositRequestId, depositStorageKey, depositSummary, IMPORT_DEPOSITS_API, readDepositIds,
  type DepositEntry, type DepositIds, type DepositResult, type DepositRow, type Keeper,
} from "@/lib/import-deposit-list";
import { displaySampleName } from "@/sample-name";
import { BILLS_PATH } from "@/server/b169-paths";
import { formatDate, moneyLabel } from "@/server/format";
import type { CalendarMode } from "@/server/types";

type Mode = "" | "start" | "one";
type ResultRow = { row: DepositRow; status: DepositResult["status"] | "unknown" | "unsent" };
const dayOf = (day: string, locale: Locale, calendar: CalendarMode) => locale === "zh-TW" && calendar === "gregorian"
  ? slashDay(day) : formatDate(day, locale, calendar, dictionary(locale));
const nameOf = (row: DepositRow, locale: Locale) => [row.place, row.tenant].filter((part): part is string => !!part).map(displaySampleName).join(importDepositCopy(locale).comma);

export function ImportDepositsFrame({ locale, children }: { locale: Locale; children: ReactNode }) {
  const c = importDepositCopy(locale);
  return <div className="b4"><div className="b4-region"><section className="b4-leases b4-import-deposits">
    <h1 className="b4-h1">{c.title}</h1>
    {children}
  </section></div></div>;
}

function RowReason({ row, status, locale, canSetKeeper }: {
  row: DepositRow; status?: ResultRow["status"]; locale: Locale; canSetKeeper: boolean;
}) {
  const c = importDepositCopy(locale);
  const lease = <Link className="b4-lk" href={depositLeaseHref(row.leaseId)} aria-label={[c.lease, nameOf(row, locale)].join(c.comma)}>{c.lease}</Link>;
  if (status === "unknown" || status === "unavailable") return c.unknown;
  // Once the new list shows the row as blocked, the block's own sentence and link are what helps.
  if (!row.block && (status === "changed" || status === "startChanged")) return c.reasons[status];
  if (row.block === "partRecorded") return <>{c.partRecorded(moneyLabel(row.paidMinor, row.currency, locale))} {lease}</>;
  if (status === "noKeeper" || row.block === "noKeeper") return canSetKeeper
    ? <>{c.custodianMissingAdmin} <Link className="b4-lk" href={depositBlockHref({ ...row, block: "noKeeper" })}>{c.custodianSettings}</Link></>
    : c.custodianMissingStaff;
  const reason = row.block ?? status;
  if (!reason || reason === "saved") return null;
  return <>{c.reasons[reason]} {reason !== "unsent" && reason !== "invalidDate" ? lease : null}</>;
}

export function ImportDepositResult({ locale, results, visible = new Set<string>(), busy = false, canSetKeeper = false }: {
  locale: Locale; results: readonly ResultRow[]; visible?: ReadonlySet<string>; busy?: boolean; canSetKeeper?: boolean;
}) {
  if (busy || !results.length) return null;
  const c = importDepositCopy(locale);
  const saved = results.filter(item => item.status === "saved").length;
  const refused = results.filter(item => item.status !== "saved" && !depositAnswerUnknown(item.status)).length;
  const lost = results.filter(item => depositAnswerUnknown(item.status)).length;
  const details = results.filter(({ row, status }) => status !== "saved" && !visible.has(row.leaseId));
  return <section className="b4-note">
    {lost > 0 && <p><strong>{c.lost(lost)}</strong></p>}
    {!lost && saved > 0 && refused > 0 ? <p><strong>{c.resultPartial(saved, refused)}</strong></p> : <>
      {saved > 0 && <p><strong>{c.result(saved)}</strong></p>}
      {refused > 0 && <p><strong>{c.notRecorded(refused)}</strong></p>}
    </>}
    {details.length > 0 && <ul>{details.map(({ row, status }) => <li key={row.leaseId}>
      {nameOf(row, locale)}{c.colon}<RowReason row={row} status={status} locale={locale} canSetKeeper={canSetKeeper} />
    </li>)}</ul>}
  </section>;
}

function replyResults(value: unknown, ids: readonly string[]): DepositResult[] {
  const results = (value as { results?: DepositResult[] } | null)?.results;
  if (!Array.isArray(results) || results.length !== ids.length ||
      !results.every((result, i) => result?.leaseId === ids[i] && depositOutcomes.includes(result.status))) {
    throw new Error("Invalid bulk receipt response");
  }
  return results;
}

function totalLabel(minor: bigint, code: string, locale: Locale) {
  if (minor <= BigInt(Number.MAX_SAFE_INTEGER) / BigInt(4)) return moneyLabel(minor.toString(), code, locale);
  const lang = locale === "zh-TW" ? "zh-Hant-TW" : "en-US";
  const scale = BigInt(100);
  if (code === "TWD") return `NT$${((minor + BigInt(50)) / scale).toLocaleString(lang)}`;
  const fraction = (minor % scale).toString().padStart(2, "0");
  return new Intl.NumberFormat(lang, {
    style: "currency", currency: code, minimumFractionDigits: 2, maximumFractionDigits: 2,
  }).formatToParts(minor / scale).map(part => part.type === "fraction" ? fraction : part.value).join("");
}

function displayedSummary(picked: readonly DepositRow[], locale: Locale) {
  const summary = depositSummary(picked);
  const mixed = summary.totals.size > 1;
  const amount = [...summary.totals].map(([code, minor]) =>
    `${mixed || code !== "TWD" ? code + " " : ""}${totalLabel(minor, code, locale)}`).join(" · ");
  return { ...summary, amount: amount || "NT$0" };
}

export function ImportDepositSummary({ locale, picked, valid, busy, error }: {
  locale: Locale; picked: readonly DepositRow[]; valid: boolean; busy: boolean; error?: string;
}) {
  const c = importDepositCopy(locale);
  const { count, amount } = displayedSummary(picked, locale);
  // The bar is always in view, so what a press is refused for stands in it.
  return <div className="b4-import-deposits-bar">
    {error && <p className="b4-err" role="alert">{error}</p>}
    <p aria-live="polite">{c.bar(count, amount)}</p>
    <button className="b4-btn pri" type="submit" disabled={busy || !valid}>{busy ? c.saving : c.save(count)}</button>
  </div>;
}

export function ImportDepositConfirmation({ locale, picked, received, dialog, record }: {
  locale: Locale; picked: readonly DepositRow[]; received: string; dialog?: React.Ref<HTMLDialogElement>; record: () => void;
}) {
  const c = importDepositCopy(locale), title = useId();
  const { count, amount, company, owner } = displayedSummary(picked, locale);
  return <dialog ref={dialog} className="b4-dlg b4-import-deposits-confirm" aria-labelledby={title}>
    <div className="b4-pn">
      <h2 className="b4-h2" id={title}>{c.confirmTitle(count)}</h2>
      <p>{c.confirmSummary(amount, company, owner)}</p>
      <p>{received}</p>
      <p>{c.keeperNote}</p>
      <div className="b4-row">
        <button className="b4-btn" type="button" autoFocus onClick={event => event.currentTarget.closest("dialog")?.close()}>{c.cancel}</button>
        <button className="b4-btn pri" type="button" onClick={record}>{c.confirm}</button>
      </div>
    </div>
  </dialog>;
}

export function ImportDepositsV4({ rows, today, orgId, locale, calendar, canSetKeeper = false, billPreview = false }: {
  rows: readonly DepositRow[]; today: string; orgId: string; locale: Locale; calendar: CalendarMode; canSetKeeper?: boolean; billPreview?: boolean;
}) {
  const router = useRouter();
  const c = importDepositCopy(locale);
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const sending = useRef(false);
  const [mode, setMode] = useState<Mode>("");
  const [common, setCommon] = useState("");
  const [selected, setSelected] = useState(new Set<string>());
  const [results, setResults] = useState<ResultRow[]>([]);
  const [round, setRound] = useState<ReadonlySet<string>>(new Set());
  const outcome = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  // Until the list is new, a row's old state could be taken for its present one: nothing can be ticked or sent.
  const [refreshing, startRefresh] = useTransition();
  const locked = busy || refreshing;
  const [error, setError] = useState<"chooseLease" | "chooseDate" | "storageError" | null>(null);

  // The button that was pressed is gone or disabled by now; the result is what comes next.
  useEffect(() => { if (!busy && round.size) outcome.current?.focus({ preventScroll: true }); }, [busy, round]);
  // Once more when the new list is there: rows above it have gone or got a note.
  useEffect(() => { if (!busy && round.size && document.activeElement === outcome.current) outcome.current?.scrollIntoView({ block: "nearest" }); }, [busy, refreshing, round]);

  const byResult = new Map(results.map(item => [item.row.leaseId, item]));
  // A recorded row goes at once. If the server lists it again afterwards, its record was voided and it's open again.
  const remaining = rows.filter(row => { const result = byResult.get(row.leaseId); return result?.status !== "saved" || result.row !== row; });
  const startsLater = (row: DepositRow) => mode === "start" && row.start > today;
  const canPick = (row: DepositRow): row is DepositRow & { keeper: Keeper } => {
    const result = byResult.get(row.leaseId);
    return row.block === null && row.keeper !== null && !startsLater(row) &&
      !((result?.status === "changed" || result?.status === "startChanged") && result.row === row);
  };
  const selectable = remaining.filter(canPick);
  const picked = selectable.filter(row => selected.has(row.leaseId));
  const dateOf = (row: DepositRow) => chosenDepositDate(row.start, today, mode, common);
  const storageKey = depositStorageKey(orgId);

  function store(ids: DepositIds) {
    if (Object.keys(ids).length) sessionStorage.setItem(storageKey, JSON.stringify(ids));
    else sessionStorage.removeItem(storageKey);
  }

  function changeMode(next: Mode) {
    setMode(next);
    if (next === "start") setSelected(new Set([...selected].filter(leaseId =>
      remaining.some(row => row.leaseId === leaseId && row.start <= today))));
    setError(null);
  }

  function confirm() {
    if (!picked.length) setError("chooseLease");
    else if (!picked.every(row => depositDateAllowed(dateOf(row), today))) setError("chooseDate");
    else {
      setError(null);
      dialog.current?.showModal();
    }
  }

  async function save() {
    if (sending.current || !dialog.current?.open || !picked.length ||
        !picked.every(row => depositDateAllowed(dateOf(row), today))) return;
    sending.current = true;
    dialog.current.close();
    setError(null);
    setBusy(true);
    const current = new Map(byResult);
    const byId = new Map(picked.map(row => [row.leaseId, row]));
    const publish = () => setResults([...current.values()]);
    let refresh = false, sent = false;
    try {
      const ids = readDepositIds(sessionStorage.getItem(storageKey));
      for (const row of picked) current.set(row.leaseId, { row, status: "unsent" });
      for (const rows of depositGroups(picked)) {
        const group: DepositEntry[] = [];
        for (const row of rows) {
          const receivedOn = dateOf(row);
          // Another date gets another number. If the earlier request was saved after all, the writer refuses this one: the deposit is full.
          const requestId = depositRequestId(ids, row.leaseId, receivedOn, () => crypto.randomUUID());
          group.push({ leaseId: row.leaseId, requestId, receivedOn, fromStart: mode === "start", amountMinor: row.amountMinor, keeper: row.keeper });
        }
        store(ids);
        const groupIds = group.map(row => row.leaseId);
        let reply: DepositResult[];
        sent = true;
        try {
          const response = await fetch(IMPORT_DEPOSITS_API, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(group),
          });
          if (!response.ok) throw new Error("Bulk receipt request failed");
          reply = replyResults(await response.json(), groupIds);
        } catch {
          for (const leaseId of groupIds) current.set(leaseId, { row: byId.get(leaseId)!, status: "unknown" });
          break;
        }
        for (const { leaseId, status } of reply) {
          current.set(leaseId, { row: byId.get(leaseId)!, status });
          if (!depositAnswerUnknown(status)) {
            delete ids[leaseId];
            refresh = true;
          }
        }
        store(ids);
      }
    } catch {
      // Without a kept request number nothing is sent. Rows after a group that went out stay as not recorded.
      if (!sent) setError("storageError");
    } finally {
      if (sent) {
        setSelected(new Set());
        setRound(new Set(picked.map(row => row.leaseId)));
        publish();
      }
      if (refresh) startRefresh(() => router.refresh());
      sending.current = false;
      setBusy(false);
    }
  }

  function rowView(row: DepositRow, layout: "wide" | "phone") {
    const name = nameOf(row, locale);
    const start = dayOf(row.start, locale, calendar);
    const time = <time dateTime={row.start}>{start}</time>;
    const amount = moneyLabel(row.amountMinor, row.currency, locale);
    const keeper = row.keeper && c[row.keeper];
    const status = byResult.get(row.leaseId)?.status;
    const future = startsLater(row);
    const reasonId = `${id}-${layout}-${row.leaseId}-reason`, detailsId = `${id}-${row.leaseId}-details`;
    const why = row.block || status || future ? <p id={reasonId}>
      <RowReason row={row} status={status} locale={locale} canSetKeeper={canSetKeeper} />
      {future && <span className="b4-line">{c.startsLater}</span>}
    </p> : null;
    const tick = <input type="checkbox" checked={canPick(row) && selected.has(row.leaseId)} disabled={locked || !canPick(row)}
      aria-label={name} aria-describedby={[layout === "phone" && detailsId, why && reasonId].filter(Boolean).join(" ") || undefined}
      onChange={event => {
        const checked = event.target.checked;
        setSelected(previous => {
          const next = new Set(previous);
          if (checked) next.add(row.leaseId);
          else next.delete(row.leaseId);
          return next;
        });
        setError(null);
      }} />;
    const home = displaySampleName(row.place), tenant = row.tenant && displaySampleName(row.tenant);
    return layout === "wide" ? <tr key={row.leaseId}>
      <td>{tick}</td><td>{home}{why}</td><td>{tenant ?? "—"}</td><td>{time}</td><td>{amount}</td><td>{keeper ?? "—"}</td>
    </tr> : <li key={row.leaseId}>
      <label className="b4-import-deposits-row">
        {tick}<span><b>{home}</b><span id={detailsId}><span className="b4-line">{tenant && tenant + c.comma}{c.starts[0]}{time}{c.starts[1]}</span>
          <span className="b4-line">{amount}{keeper && c.comma + keeper}</span></span></span>
      </label>
      {why}
    </li>;
  }

  const allSelected = selectable.length > 0 && picked.length === selectable.length;
  const hasSaved = results.some(item => item.status === "saved");
  return <ImportDepositsFrame locale={locale}>
    <p>{c.intro}</p>
    <form className="b4-form" noValidate onSubmit={event => { event.preventDefault(); confirm(); }}>
      {remaining.length > 0 ? <>
        <fieldset className="b4-lock" disabled={locked}>
          <legend>{c.dateMode}</legend>
          <div className="b4-row b4-import-deposits-modes">
            <label><input type="radio" name={`${id}-mode`} checked={mode === "start"} onChange={() => changeMode("start")} /> {c.startDates}</label>
            <label><input type="radio" name={`${id}-mode`} checked={mode === "one"} onChange={() => changeMode("one")} /> {c.oneDate}</label>
          </div>
          {mode === "start" && <p className="b4-m">{c.dateHint}</p>}
          {mode === "one" && <div className="b4-f">
            <label htmlFor={`${id}-common`}>{c.commonDate}</label>
            <input className="b4-inp" id={`${id}-common`} type="date" max={today} value={common}
              aria-invalid={common !== "" && !depositDateAllowed(common, today)}
              onChange={event => { setCommon(event.target.value); setError(null); }} />
          </div>}
        </fieldset>
        {selectable.length > 0 && <label>
          <input type="checkbox" checked={allSelected} disabled={locked}
            onChange={() => { setSelected(allSelected ? new Set() : new Set(selectable.map(row => row.leaseId))); setError(null); }} /> {c.selectAll(selectable.length)}
        </label>}
        <div className="b4-import-deposits-wide">
          <table className="b4-tb" aria-label={c.title}>
            <thead><tr>{["", c.home, c.tenant, c.start, c.amount, c.keeper].map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
            <tbody>{remaining.map(row => rowView(row, "wide"))}</tbody>
          </table>
        </div>
        <ul className="b4-import-deposits-phone" aria-label={c.title}>{remaining.map(row => rowView(row, "phone"))}</ul>
      </> : !hasSaved && <p role="status">{c.empty}</p>}
      <div ref={outcome} tabIndex={-1} className="b4-import-deposits-result"><ImportDepositResult locale={locale} busy={busy}
        results={results.filter(item => round.has(item.row.leaseId) || depositAnswerUnknown(item.status))}
        visible={new Set(remaining.map(row => row.leaseId))} canSetKeeper={canSetKeeper} /></div>
      {!locked && hasSaved && billPreview && <Link className="b4-lk" href={BILLS_PATH}>{c.bills}</Link>}
      {(remaining.length > 0 || busy) && <ImportDepositSummary locale={locale} picked={picked} valid={remaining.length > 0 && !refreshing} busy={busy} error={error ? c[error] : undefined} />}
    </form>
    <ImportDepositConfirmation locale={locale} picked={picked} dialog={dialog}
      received={mode === "start" ? c.confirmStartDates : c.confirmDate(dayOf(common, locale, calendar))} record={() => void save()} />
  </ImportDepositsFrame>;
}
