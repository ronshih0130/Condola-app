"use client";

import React, { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { recordMoneyCopy as c } from "../../../../i18n/lanes/brand-v3-record-money";
import { moneyPageCopy } from "../../../../i18n/lanes/brand-v3-money";
import { ManagerStatusTag } from "../status-tag";

export type RecordMoneyChoice = {
  leaseId: string;
  tenant: string;
  spaceLabel: string;
  propertyName: string;
  currency: string;
  balanceMinor: number;
  paidMinor: number;
};

function money(minor: number, currency: string) {
  return (currency === "USD" ? "US$" : "NT$") + (minor / 100).toLocaleString("en-US", {
    minimumFractionDigits: currency === "USD" && minor % 100 !== 0 ? 2 : 0,
    maximumFractionDigits: 2,
  });
}

function errorLine(key: unknown) {
  return typeof key === "string" && Object.prototype.hasOwnProperty.call(c.errors, key)
    ? c.errors[key as keyof typeof c.errors] : c.fallback;
}

export function RecordMoneyForm({ choices, today, initialLeaseId, cancelHref, endpoint }: {
  choices: readonly RecordMoneyChoice[];
  today: string;
  initialLeaseId?: string | null;
  cancelHref: string;
  endpoint: string;
}) {
  const router = useRouter();
  const [leaseId, setLeaseId] = useState(() => choices.find(choice => choice.leaseId === initialLeaseId)?.leaseId ?? choices[0]?.leaseId ?? "");
  const [amount, setAmount] = useState("");
  const [paidOn, setPaidOn] = useState(today);
  const [method, setMethod] = useState<"cash" | "bank_transfer">("cash");
  const [last5, setLast5] = useState("");
  const [reference, setReference] = useState("");
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<{ remainder: number; paid: number; currency: string } | null>(null);
  const alertRef = useRef<HTMLParagraphElement>(null);
  // On a phone the line sits below the fold: bring it into view and announce it.
  useEffect(() => { if (error) { alertRef.current?.scrollIntoView?.({ block: "center" }); alertRef.current?.focus({ preventScroll: true }); } }, [error]);
  const lease = choices.find(choice => choice.leaseId === leaseId);
  const needsLast5 = method === "bank_transfer" && lease?.currency === "TWD";
  const partial = moneyPageCopy("zh-TW");

  function reset() {
    setAmount(""); setPaidOn(today); setMethod("cash"); setLast5(""); setReference("");
    setRequestId(crypto.randomUUID()); setError(""); setDone(null);
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!lease || inFlight.current) return;
    inFlight.current = true;
    setSaving(true); setError("");
    const amountMajor = Number(amount);
    try {
      const response = await fetch(endpoint, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ leaseId, amountMajor, paidOn, method, last5: method === "cash" ? "" : last5.trim(), reference, requestId }),
      });
      const result = await response.json();
      // A refusal ({ok:false}) rolled back and recorded nothing, so the next try is a new request: the same id with
      // corrected values would be a B-010 digest conflict. Only an uncertain failure (below) keeps the id.
      if (result.ok !== true) { setError(errorLine(result.error)); setRequestId(crypto.randomUUID()); return; }
      setDone({ remainder: lease.balanceMinor - amountMajor * 100, paid: lease.paidMinor + amountMajor * 100, currency: lease.currency });
      router.refresh();
    } catch {
      // Uncertain (network, or no readable answer): the save may have landed, so 「再試一次」 replays the same request id.
      setError(c.fallback);
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  return <>
    <link rel="stylesheet" href="/brand/v3/record-money.css" />
    {done ? <section className="v3-record-money" aria-live="polite">
      {/* The save is confirmed on both done states; a remainder adds 部分已繳 under it (CoS 12/05). */}
      <p>{c.done}</p>
      {done.remainder > 0 ? <>
        <div><ManagerStatusTag status={partial.partial}>{partial.partial}</ManagerStatusTag></div>
        <p>{partial.partialAmounts.replace("{paid}", money(done.paid, done.currency)).replace("{balance}", money(done.remainder, done.currency))}</p>
      </> : null}
      <button className="btn pri" type="button" onClick={reset}>{c.again}</button>
      <a className="v3-record-link" href={cancelHref}>{c.back}</a>
    </section> : <form className="v3-record-money" onSubmit={submit}>
      <fieldset className="v3-record-fields" disabled={saving}>
        <label>{c.tenant}
          <select required value={leaseId} onChange={event => {
            setLeaseId(event.target.value); setRequestId(crypto.randomUUID()); setLast5(""); setError("");
          }}>
            {choices.map(choice => <option key={choice.leaseId} value={choice.leaseId}>{c.option.replace("{tenant}", choice.tenant).replace("{spaceLabel}", choice.spaceLabel).replace("{propertyName}", choice.propertyName)}</option>)}
          </select>
        </label>
        {lease && <p className="v3-record-balance">{c.balance.replace("{money}", money(lease.balanceMinor, lease.currency))}</p>}
        <label>{c.amount}<input required type="number" min="1" step="1" value={amount} onChange={event => setAmount(event.target.value)} /></label>
        <label>{c.date}<input required type="date" value={paidOn} onChange={event => setPaidOn(event.target.value)} /></label>
        <fieldset className="v3-record-method"><legend>{c.method}</legend>
          <label><input type="radio" name="method" checked={method === "cash"} onChange={() => setMethod("cash")} />{c.cash}</label>
          <label><input type="radio" name="method" checked={method === "bank_transfer"} onChange={() => setMethod("bank_transfer")} />{c.transfer}</label>
        </fieldset>
        {needsLast5 && <label>{c.last5}<input required inputMode="numeric" maxLength={5} pattern="[0-9]{5}" value={last5} onChange={event => setLast5(event.target.value)} /></label>}
        <label>{c.reference}<textarea value={reference} onChange={event => setReference(event.target.value)} /></label>
        <button className="btn pri" type="submit" disabled={saving || !lease}>{c.submit}</button>
        {error && <><p role="alert" ref={alertRef} tabIndex={-1}>{error}</p><button className="v3-record-link" type="submit" disabled={saving || !lease}>{c.retry}</button></>}
      </fieldset>
      <a className="v3-record-link" href={cancelHref}>{c.cancel}</a>
    </form>}
  </>;
}
