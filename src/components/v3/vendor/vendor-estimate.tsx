"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import type { Locale } from "../../../i18n";
import { vendorCaseCopy } from "../../../i18n/lanes/brand-v3-vendor-case";
import { estimateStateCopy, vendorEstimateCopy } from "../../../i18n/lanes/brand-v3-vendor-estimate";
import { parseEstimateAmount } from "../../../lib/b066-estimate-money";
import { Illustration } from "../illustrations";
import { createEstimateSubmitter, persistDraft, restoreDraft } from "./vendor-estimate-controller";

/**
 * B-066 (VF-2) 3.0 estimate page content inside the V-TOKEN shell, vendor_job_v3 + vendor_estimates only.
 * States: est-empty, compose (est / est-v2 with R10-EST-HINT), est-over, est-ok, returned (R10-EST-BACK-VEN),
 * plus the loading skeleton and read error below. Labels are the one shared set (VEN-19-AC12 / MGT-123-AC7).
 * A superseded own version is not built (Q3s): the page renders the legacy page for it instead.
 * Amounts and times arrive formatted by the server (exact BigInt formatting, property time zone).
 */
export type EstimateCard = { jobVersionNo: number; amount: string; submittedAt: string; workScope: string; isCurrent: boolean };
export type EstimateLatest =
  | { kind: "over"; jobVersionNo: number; amount: string }
  | { kind: "ok"; jobVersionNo: number; amount: string }
  | { kind: "returned"; state: "rejected" | "more_information"; jobVersionNo: number; amount: string; day: string; reason: string | null };
export type VendorEstimateViewProps = {
  locale: Locale; token: string; heading: string; compose: boolean; requestId: string;
  headId: string | null; currency: string; minorUnit: number;
  /** This job's own versions, oldest first. */
  cards: EstimateCard[];
  /** This job's latest version's state; null when there is none. */
  latest: EstimateLatest | null;
};

export function EstimateStyles() {
  // eslint-disable-next-line @next/next/no-css-tags -- bearer-org ON-only stylesheet, scoped like vendor-case.css
  return <><link rel="stylesheet" href="/brand/v3/vendor-case.css" /><link rel="stylesheet" href="/brand/v3/vendor-estimate.css" /></>;
}

/** est-loading: no amount (never NT$0) and no text that could be read as a state (VEN-19-AC5). */
export function EstimateSkeleton() {
  return <>
    <EstimateStyles />
    <section className="v-token-card v-est-card" aria-busy="true" data-testid="vendor-estimate-loading">
      <span className="v-est-skel v-est-skel-title" /><span className="v-est-skel" /><span className="v-est-skel v-est-skel-short" />
    </section>
  </>;
}

/** est-error: 「這裡暫時讀不到，請再試一次。」 + 「再試一次」 in place (VEN-19-AC5). */
export function EstimateReadError({ locale, heading }: { locale: Locale; heading: string }) {
  const copy = vendorCaseCopy(locale);
  return <>
    <EstimateStyles />
    <section className="v-token-card v-est-card" aria-label={heading} data-testid="vendor-estimate-error">
      <h2>{heading}</h2>
      <div className="v-case-error" role="alert">
        <p>{copy.readError}</p>
        <button type="button" className="v-token-secondary" onClick={() => window.location.reload()}>{copy.retry}</button>
      </div>
    </section>
  </>;
}

function Amount({ value }: { value: string }) {
  return <span className="v-est-num">{value}</span>;
}

function Cards({ locale, cards }: { locale: Locale; cards: EstimateCard[] }) {
  const est = vendorEstimateCopy(locale);
  return <div className="v-est-cards">{cards.map(card => <div key={card.jobVersionNo} className="v-est-version" data-current={card.isCurrent}>
    <h3>{est.version.replace("{n}", String(card.jobVersionNo))}{card.isCurrent ? est.current : ""}</h3>
    <dl>
      <div><dt>{est.amount}</dt><dd><Amount value={card.amount} /></dd></div>
      <div><dt>{est.submittedAt}</dt><dd className="v-est-num">{card.submittedAt}</dd></div>
    </dl>
    <p className="v-est-scope">{card.workScope}</p>
  </div>)}</div>;
}

export function VendorEstimateView(props: VendorEstimateViewProps) {
  const est = vendorEstimateCopy(props.locale);
  const states = estimateStateCopy(props.locale);
  const job = `/v/${encodeURIComponent(props.token)}`;
  const page = `${job}/estimate`;
  if (props.compose) return <Compose {...props} />;
  if (props.latest === null) {
    return <>
      <EstimateStyles />
      <section className="v-token-card v-est-card v-est-empty" aria-label={props.heading} data-testid="vendor-estimate-empty">
        <Illustration name="22" />
        <p>{est.empty}</p>
        <a className="v-token-primary v-case-block" href={`${page}?compose=1`}>{est.fill}</a>
      </section>
    </>;
  }
  const latest = props.latest;
  if (latest.kind === "returned") {
    const [before, after = ""] = est.versionLine.replace("{n}", String(latest.jobVersionNo)).replace("{day}", latest.day).split("{amount}");
    return <>
      <EstimateStyles />
      <section className="v-token-card v-est-card" aria-label={props.heading} data-testid="vendor-estimate-returned">
        <h2>{props.heading}</h2>
        <p className="v-est-lead">{states[latest.state]}</p>
        {latest.reason ? <p>{est.reason.replace("{reason}", latest.reason)}</p> : null}
        <p>{before}<Amount value={latest.amount} />{after}</p>
        <a className="v-token-primary v-case-block" href={`${page}?compose=1`}>{est.sendAgain}</a>
        <a className="v-est-text" href={job}>{est.back}</a>
      </section>
    </>;
  }
  const over = latest.kind === "over";
  return <>
    <EstimateStyles />
    <section className="v-token-card v-est-card" aria-label={props.heading} data-testid={over ? "vendor-estimate-over" : "vendor-estimate-ok"}>
      <h2>{props.heading}</h2>
      <dl className="v-est-rows">
        <div><dt>{over ? est.rowVersion : est.rowApprovedVersion}</dt><dd>{est.version.replace("{n}", String(latest.jobVersionNo))}</dd></div>
        <div><dt>{est.amount}</dt><dd><Amount value={latest.amount} /></dd></div>
        <div><dt>{est.rowStatus}</dt><dd><span className={`v-case-badge v-case-badge-${over ? "warn" : "info"}`}>{over ? states.pending_approval : states.approved}</span></dd></div>
      </dl>
      <p className={over ? "v-est-warn" : "v-est-note"}>{over ? states.pendingLine : est.approvedRule}</p>
      <a className="v-token-primary v-case-block" href={job}>{est.back}</a>
      {/* VEN-19-AC10: shown directly while waiting for the owner (outline: GS-26 allows no second solid). */}
      {over ? <a className="v-token-secondary v-case-block" href={`${page}?compose=1`} data-testid="vendor-estimate-send-again">{est.sendAgain}</a> : null}
    </section>
  </>;
}

type Outcome = "idle" | "busy" | "failed";

function Compose(props: VendorEstimateViewProps) {
  const est = vendorEstimateCopy(props.locale);
  const caseCopy = vendorCaseCopy(props.locale);
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const [amount, setAmount] = useState("");
  const [scope, setScope] = useState("");
  const [outcome, setOutcome] = useState<Outcome>("idle");
  const job = `/v/${encodeURIComponent(props.token)}`;
  const page = `${job}/estimate`;
  const next = props.cards.length + 1;
  // One submitter per page: a retry replays the exact original payload; an edit after an unknown outcome is a new
  // submission sent only after the original is reconciled (Codex code r1). The draft is never dropped.
  const [submitter] = useState(() => createEstimateSubmitter({ fetch: (input, init) => fetch(input, init), token: props.token,
    currency: props.currency, minorUnit: props.minorUnit, headId: props.headId, firstRequestId: props.requestId }));
  const session = () => { try { return window.sessionStorage; } catch { return null; } };
  useEffect(() => {
    const kept = restoreDraft(session(), window.location.pathname);
    if (kept) { setAmount(kept.amount); setScope(kept.scope); }
  }, []);

  async function submit() {
    if (submitter.busy) return;
    const amountMinor = parseEstimateAmount(amount, props.minorUnit);
    if (amountMinor === null || !scope.trim()) { setOutcome("failed"); return; }
    setOutcome("busy");
    const result = await submitter.submit({ amountMinor, workScope: scope });
    if (result === "recorded") { window.location.assign(page); return; }
    // A conflict means the head moved: reload for the current head only when the typed draft survives the reload.
    if (result === "conflict" && persistDraft(session(), window.location.pathname, { amount, scope })) {
      window.location.assign(`${page}?compose=1`);
      return;
    }
    setOutcome("failed");
  }

  return <>
    <EstimateStyles />
    <section className="v-token-card v-est-card" aria-labelledby={`${id}-title`} data-testid="vendor-estimate-compose">
      <h2 id={`${id}-title`}>{est.fill}</h2>
      {props.cards.length ? <><p className="v-est-lead">{est.compareLead}</p><Cards locale={props.locale} cards={props.cards} /></> : null}
      <form ref={form} className="v-case-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <label className="v-case-field" htmlFor={`${id}-amount`}>{est.amount}</label>
        <input id={`${id}-amount`} className="v-case-input v-est-num" name="amount" inputMode="decimal" autoComplete="off" required
          value={amount} onChange={event => { setAmount(event.target.value); if (outcome === "failed") setOutcome("idle"); }} />
        <label className="v-case-field" htmlFor={`${id}-scope`}>{est.content}</label>
        <textarea id={`${id}-scope`} className="v-case-input" name="workScope" maxLength={8000} required
          value={scope} onChange={event => { setScope(event.target.value); if (outcome === "failed") setOutcome("idle"); }} />
        <p className="v-case-info" data-testid="vendor-estimate-hint">{est.hint}</p>
        {outcome === "failed" ? <div className="v-case-error" role="alert">
          <p>{caseCopy.saveError}</p>
          <button type="button" className="v-token-secondary" onClick={() => form.current?.requestSubmit()}>{caseCopy.retry}</button>
        </div> : null}
        <button type="submit" className="v-token-primary v-case-block" disabled={outcome === "busy"} aria-busy={outcome === "busy"}>
          {props.cards.length ? est.submitVersion.replace("{n}", String(next)) : est.submit}</button>
        <a className="v-est-text v-case-block" href={props.cards.length ? page : job}>{est.cancel}</a>
      </form>
    </section>
  </>;
}
