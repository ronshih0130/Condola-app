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

type Payload = { leaseId: string; amountMajor: number; paidOn: string; method: "cash" | "bank_transfer"; last5: string; reference: string; requestId: string };

/**
 * Refusals that prove a request id never recorded money: errors.amount and errors.last5 depend only on the payload (the
 * first try failed the same way), and errors.amountTooHigh is raised after the B-010 replay lookup in recordPayment.
 */
const PROVES_NOT_RECORDED = new Set(["errors.amount", "errors.last5", "errors.amountTooHigh"]);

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
  const [pending, setPending] = useState<Payload | null>(null);
  const [done, setDone] = useState<{ remainder: number; paid: number; currency: string } | null>(null);
  const alertRef = useRef<HTMLParagraphElement>(null);
  // On a phone the line sits below the fold: bring it into view and announce it.
  useEffect(() => { if (error) { alertRef.current?.scrollIntoView?.({ block: "center" }); alertRef.current?.focus({ preventScroll: true }); } }, [error]);
  const lease = choices.find(choice => choice.leaseId === leaseId);
  const needsLast5 = method === "bank_transfer" && lease?.currency === "TWD";
  const partial = moneyPageCopy("zh-TW");

  function reset() {
    setAmount(""); setPaidOn(today); setMethod("cash"); setLast5(""); setReference("");
    setRequestId(crypto.randomUUID()); setError(""); setDone(null); setPending(null);
  }

  // One attempt = one payload + request id. After an UNCERTAIN failure (no readable answer: the save may have committed)
  // the attempt stays pending: the inputs freeze and 「再試一次」 replays exactly that payload and id, which the B-010
  // replay answers with the original payment if it landed. Only a definite answer for that same payload releases it.
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!lease || inFlight.current) return;
    const payload: Payload = pending ?? { leaseId, amountMajor: Number(amount), paidOn, method, last5: method === "cash" ? "" : last5.trim(), reference, requestId };
    inFlight.current = true;
    setSaving(true); setError("");
    try {
      let result: { ok?: unknown; error?: unknown };
      try {
        const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
        result = await response.json();
      } catch {
        setPending(payload); setError(c.fallback);
        return;
      }
      if (result.ok !== true) {
        // A first try that is refused rolled back (with payment_results_v2 ON nothing runs after the commit), so a
        // corrected try is a new request. A refused REPLAY of an uncertain attempt proves nothing landed only when the
        // refusal comes from the payload itself or after the replay lookup (PROVES_NOT_RECORDED); anything else (e.g. a
        // transient failure before the lookup) keeps the attempt pending and the inputs frozen (Codex astra review r2).
        setError(errorLine(result.error));
        if (pending && !PROVES_NOT_RECORDED.has(String(result.error))) { setPending(payload); return; }
        setPending(null); setRequestId(crypto.randomUUID());
        return;
      }
      setPending(null);
      const chosen = choices.find(choice => choice.leaseId === payload.leaseId) ?? lease;
      const minor = Math.round(payload.amountMajor * 100);
      setDone({ remainder: chosen.balanceMinor - minor, paid: chosen.paidMinor + minor, currency: chosen.currency });
      router.refresh();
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
      <fieldset className="v3-record-fields" disabled={saving || pending !== null}>
        <label>{c.tenant}
          <select required value={leaseId} onChange={event => {
            setLeaseId(event.target.value); setRequestId(crypto.randomUUID()); setLast5(""); setError("");
          }}>
            {choices.map(choice => <option key={choice.leaseId} value={choice.leaseId}>{c.option.replace("{tenant}", choice.tenant).replace("{spaceLabel}", choice.spaceLabel).replace("{propertyName}", choice.propertyName)}</option>)}
          </select>
        </label>
        {lease && <p className="v3-record-balance">{c.balance.replace("{money}", money(lease.balanceMinor, lease.currency))}</p>}
        <label>{c.amount}<input required type="number" inputMode="decimal" min="0.01" step="0.01" value={amount} onChange={event => setAmount(event.target.value)} /></label>
        <label>{c.date}<input required type="date" value={paidOn} onChange={event => setPaidOn(event.target.value)} /></label>
        <fieldset className="v3-record-method"><legend>{c.method}</legend>
          <label><input type="radio" name="method" checked={method === "cash"} onChange={() => setMethod("cash")} />{c.cash}</label>
          <label><input type="radio" name="method" checked={method === "bank_transfer"} onChange={() => setMethod("bank_transfer")} />{c.transfer}</label>
        </fieldset>
        {needsLast5 && <label>{c.last5}<input required inputMode="numeric" maxLength={5} pattern="[0-9]{5}" value={last5} onChange={event => setLast5(event.target.value)} /></label>}
        <label>{c.reference}<textarea value={reference} onChange={event => setReference(event.target.value)} /></label>
        <button className="btn pri" type="submit" disabled={saving || !lease}>{c.submit}</button>
      </fieldset>
      {error && <><p role="alert" ref={alertRef} tabIndex={-1}>{error}</p><button className="v3-record-link" type="submit" disabled={saving || !lease}>{c.retry}</button></>}
      <a className="v3-record-link" href={cancelHref}>{c.cancel}</a>
    </form>}
  </>;
}
