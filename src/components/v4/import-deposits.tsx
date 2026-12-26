"use client";

import React, { useId, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import Link from "@/components/link";
import { dictionary, type Locale } from "@/i18n";
import { importDepositCopy } from "@/i18n/lanes/import-deposit-list";
import {
  chosenDepositDate, depositBlockHref, depositDateAllowed, depositGroups, depositLeaseHref, depositOutcomes,
  depositRequestId, depositStorageKey, depositSummary, IMPORT_DEPOSITS_API, readDepositIds,
  type DepositIds, type DepositResult, type DepositRow, type Keeper,
} from "@/lib/import-deposit-list";
import { displaySampleName } from "@/sample-name";
import { formatDate, moneyLabel } from "@/server/format";
import type { CalendarMode } from "@/server/types";

type Mode = "" | "start" | "one";
type Dates = { mode: Mode; common: string; overrides: Record<string, string> };
type ResultRow = { row: DepositRow; status: DepositResult["status"] | "unknown" | "unsent" };
const nameOf = (row: DepositRow) => [row.place, row.tenant].filter((part): part is string => !!part).map(displaySampleName).join(" · ");
const dateOf = (row: DepositRow, today: string, dates: Dates) =>
  chosenDepositDate(row.start, today, dates.mode, dates.common, dates.overrides[row.leaseId]);

export function ImportDepositsFrame({ locale, children }: { locale: Locale; children: ReactNode }) {
  const c = importDepositCopy(locale);
  return <div className="b4"><div className="b4-region"><section className="b4-leases">
    <h1 className="b4-h1">{c.title}</h1>
    {children}
  </section></div></div>;
}

export function ImportDepositResult({ locale, results, busy = false }: { locale: Locale; results: readonly ResultRow[]; busy?: boolean }) {
  if (!results.length) return null;
  const c = importDepositCopy(locale);
  const saved = results.filter(item => item.status === "saved");
  const interrupted = !busy && results.some(item => item.status === "unknown" || item.status === "unsent");
  const details = results.filter(item => (item.status !== "saved" && item.status !== "unsent") || interrupted);
  return <section className="b4-note" aria-label={c.result(saved.length)}>
    <p><strong>{c.result(saved.length)}</strong></p>
    {interrupted && <p>{c.interrupted}</p>}
    {details.length > 0 && <ul>{details.map(({ row, status }) =>
      <li key={row.leaseId}>
        <Link className="b4-lk" href={status === "noKeeper" ? `/m/properties/${row.propertyId}/financial` : depositLeaseHref(row.leaseId)}>
          {nameOf(row)}
        </Link> · {status === "saved" ? c.saved : c.reasons[status]}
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
  // Large totals can lose minor units when converted to Number.
  if (code === "TWD") return `NT$${((minor + BigInt(50)) / scale).toLocaleString(lang)}`;
  const fraction = (minor % scale).toString().padStart(2, "0");
  return new Intl.NumberFormat(lang, {
    style: "currency", currency: code, minimumFractionDigits: 2, maximumFractionDigits: 2,
  }).formatToParts(minor / scale).map(part => part.type === "fraction" ? fraction : part.value).join("");
}

export function ImportDepositSummary({ locale, picked, valid, busy }: {
  locale: Locale; picked: readonly DepositRow[]; valid: boolean; busy: boolean;
}) {
  const c = importDepositCopy(locale);
  const { count, totals, company, owner } = depositSummary(picked);
  const amount = [...totals].map(([code, minor]) => `${code} ${totalLabel(minor, code, locale)}`).join(" · ");
  return <div className="b4-note">
    <p aria-live="polite">{c.summary(count, amount || "—", company, owner)}</p>
    {count > 0 && !valid && <p className="b4-m">{c.chooseDate}</p>}
    <button className="b4-btn pri" type="submit" disabled={busy || !valid}>{busy ? c.saving : c.save(count)}</button>
  </div>;
}

export function ImportDepositsV4({ rows, today, orgId, locale, calendar }: {
  rows: readonly DepositRow[]; today: string; orgId: string; locale: Locale; calendar: CalendarMode;
}) {
  const router = useRouter();
  const c = importDepositCopy(locale);
  const id = useId();
  const [dates, setDates] = useState<Dates>({ mode: "", common: "", overrides: {} });
  const [selected, setSelected] = useState(new Set<string>());
  const [results, setResults] = useState<ResultRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const sending = useRef(false);
  const saved = new Set(results.filter(item => item.status === "saved").map(item => item.row.leaseId));
  const remaining = rows.filter(row => !saved.has(row.leaseId));
  const selectable = remaining.filter((row): row is DepositRow & { keeper: Keeper } => row.block === null && row.keeper !== null);
  const picked = selectable.filter(row => selected.has(row.leaseId));
  const valid = picked.length > 0 && dates.mode !== "" && picked.every(row => depositDateAllowed(dateOf(row, today, dates), today));
  const storageKey = depositStorageKey(orgId);

  function store(ids: DepositIds) {
    if (Object.keys(ids).length) sessionStorage.setItem(storageKey, JSON.stringify(ids));
    else sessionStorage.removeItem(storageKey);
  }

  function changeDates(next: Dates) {
    try {
      const ids = readDepositIds(sessionStorage.getItem(storageKey));
      for (const row of selectable) {
        const prior = dateOf(row, today, dates), nextDate = dateOf(row, today, next);
        if (prior && prior !== nextDate && ids[row.leaseId]?.date !== nextDate) delete ids[row.leaseId];
      }
      store(ids);
      setDates(next);
      setStorageError(false);
    } catch {
      setStorageError(true);
    }
  }

  async function save() {
    if (!valid || sending.current) return;
    sending.current = true;
    setStorageError(false);
    setBusy(true);
    const current = new Map(results.map(item => [item.row.leaseId, item]));
    const publish = () => setResults([...current.values()]);
    try {
      let ids: DepositIds;
      let entries;
      try {
        ids = readDepositIds(sessionStorage.getItem(storageKey));
        entries = picked.map(row => {
          const receivedOn = dateOf(row, today, dates);
          const requestId = depositRequestId(ids, row.leaseId, receivedOn, () => crypto.randomUUID());
          return { leaseId: row.leaseId, requestId, receivedOn, amountMinor: row.amountMinor, keeper: row.keeper };
        });
        store(ids);
      } catch {
        setStorageError(true);
        return;
      }
      const byId = new Map(picked.map(row => [row.leaseId, row]));
      for (const row of picked) current.set(row.leaseId, { row, status: "unsent" });
      for (const group of depositGroups(entries)) {
        const groupIds = group.map(row => row.leaseId);
        let reply: DepositResult[];
        try {
          const response = await fetch(IMPORT_DEPOSITS_API, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(group),
          });
          if ([401, 403, 404].includes(response.status)) {
            reply = groupIds.map(leaseId => ({ leaseId, status: "notAllowed" }));
          } else if (response.status === 422) {
            reply = groupIds.map(leaseId => ({ leaseId, status: "unavailable" }));
          } else if (!response.ok) {
            throw new Error("Bulk receipt request failed");
          } else {
            reply = replyResults(await response.json(), groupIds);
          }
        } catch {
          for (const leaseId of groupIds) current.set(leaseId, { row: byId.get(leaseId)!, status: "unknown" });
          publish();
          return;
        }
        for (const { leaseId, status } of reply) {
          current.set(leaseId, { row: byId.get(leaseId)!, status });
          if (status === "saved") delete ids[leaseId];
        }
        publish();
        try { store(ids); } catch { setStorageError(true); }
      }
      if (![...current.values()].some(item => ["unknown", "unavailable"].includes(item.status))) router.refresh();
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return <ImportDepositsFrame locale={locale}>
    <p>{c.intro}</p>
    <p className="b4-m" id={`${id}-keeper`}>{c.keeperNote}</p>
    <div aria-live="polite"><ImportDepositResult locale={locale} results={results} busy={busy} /></div>
    {storageError && <p className="b4-err" role="alert">{c.storageError}</p>}
    {!remaining.length ? <p role="status">{c.empty}</p> : <form className="b4-form" noValidate onSubmit={event => { event.preventDefault(); void save(); }}>
      <fieldset disabled={busy} aria-describedby={`${id}-date-hint`}>
        <legend>{c.dateMode}</legend>
        <div className="b4-row" style={{ flexWrap: "wrap", gap: 12 }}>
          <label><input type="radio" name={`${id}-mode`} checked={dates.mode === "start"} onChange={() => changeDates({ ...dates, mode: "start" })} /> {c.startDates}</label>
          <label><input type="radio" name={`${id}-mode`} checked={dates.mode === "one"} onChange={() => changeDates({ ...dates, mode: "one" })} /> {c.oneDate}</label>
        </div>
        {dates.mode === "one" && <div className="b4-f">
          <label htmlFor={`${id}-common`}>{c.commonDate}</label>
          <input className="b4-inp" id={`${id}-common`} type="date" max={today} value={dates.common}
            onChange={event => changeDates({ ...dates, common: event.target.value })} />
        </div>}
        <p className="b4-m" id={`${id}-date-hint`}>{c.dateHint}</p>
      </fieldset>
      <ImportDepositSummary locale={locale} picked={picked} valid={valid} busy={busy} />
      {selectable.length > 0 && <button className="b4-btn" type="button" disabled={busy}
        onClick={() => setSelected(picked.length === selectable.length ? new Set() : new Set(selectable.map(row => row.leaseId)))}>
        {picked.length === selectable.length ? c.clear : c.selectAll}
      </button>}
      <ul className="b4-list" aria-label={c.title}>
        {remaining.map(row => {
          const name = nameOf(row), checked = row.block === null && selected.has(row.leaseId);
          const reasonId = `${id}-${row.leaseId}-reason`;
          const start = formatDate(row.start, locale, calendar, dictionary(locale));
          const receivedOn = dateOf(row, today, dates);
          return <li key={row.leaseId} style={{ gridTemplateColumns: "minmax(0, 1fr)", overflowWrap: "anywhere" }}>
            <div>
              <label><input type="checkbox" checked={checked} disabled={busy || !!row.block}
                aria-label={`${name} · ${c.start} ${start}`} aria-describedby={row.block ? reasonId : undefined}
                onChange={event => {
                  const next = new Set(selected);
                  if (event.target.checked) next.add(row.leaseId);
                  else next.delete(row.leaseId);
                  setSelected(next);
                }} /> <b>{name}</b></label>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 9rem), 1fr))", gap: 8 }}>
                <div><span className="b4-m b4-line">{c.start}</span><time dateTime={row.start}>{start}</time></div>
                <div><span className="b4-m b4-line">{c.amount}</span>{moneyLabel(row.amountMinor, row.currency, locale)}</div>
                <div aria-describedby={`${id}-keeper`}><span className="b4-m b4-line">{c.keeper}</span>{row.keeper ? c[row.keeper] : "—"}</div>
                <div className="b4-f"><span className="b4-m b4-line">{c.receiptDate}</span>
                  {checked && dates.mode ? <input className="b4-inp" id={`${id}-${row.leaseId}-date`} type="date" max={today}
                    aria-label={`${c.receiptDate} · ${name} · ${c.start} ${start}`} aria-describedby={`${id}-date-hint`}
                    aria-invalid={receivedOn !== "" && !depositDateAllowed(receivedOn, today)} style={{ minWidth: 0 }} disabled={busy} value={receivedOn}
                    onChange={event => changeDates({ ...dates, overrides: { ...dates.overrides, [row.leaseId]: event.target.value } })} /> : <span>—</span>}
                </div>
              </div>
              {row.block && <p id={reasonId}>{c.reasons[row.block]} <Link className="b4-lk" href={depositBlockHref(row)}
                aria-label={`${row.block === "noKeeper" ? c.financial : c.lease} · ${name}`}>{row.block === "noKeeper" ? c.financial : c.lease}</Link></p>}
            </div>
          </li>;
        })}
      </ul>
    </form>}
  </ImportDepositsFrame>;
}
