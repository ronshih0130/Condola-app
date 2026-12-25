"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "@/components/link";
import { makeT } from "../../../../i18n";
import { errorText } from "../../../../i18n/errors";
import { mgt202 as copy, moveOutLineText } from "../../../../i18n/lanes/brand-v3-mgt202";
import { renewalV3Copy } from "../../../../i18n/lanes/brand-v3-renewal";
import { isDay, latestDay, moveOutLines, moveOutProblem, moveOutRemovalLines, type MoveOutFacts } from "../../../../lib/move-out-date";
import type { actionSaveMoveOutDate } from "../../../../server/move-out-date-action";
import { revealFormAlert } from "../../../submit-once";

const t = makeT("zh-TW");

function Blocked({ blocked }: { blocked: NonNullable<MoveOutFacts["blocked"]> }) {
  return blocked.by === "settlement" ? <>{copy.settlement}</>
    : <>{copy.renewal} <Link href={`/m/leases/${encodeURIComponent(blocked.leaseId)}`}>{copy.viewRenewal}</Link></>;
}

/** MGT-202: record, correct or remove the day the tenant moves out, inside 租約條件. The server checks everything again. */
export function MoveOutForm({ leaseId, facts: initial, settlementOn, idempotencyKey, action }: {
  leaseId: string; facts: MoveOutFacts; settlementOn: boolean; idempotencyKey: string; action: typeof actionSaveMoveOutDate;
}) {
  const [facts, setFacts] = useState(initial);
  const [day, setDay] = useState(initial.day ?? initial.planned ?? "");
  const [reason, setReason] = useState("");
  const [removing, setRemoving] = useState(false);
  const [problem, setProblem] = useState<ReturnType<typeof moveOutProblem>>(null);
  const [refusal, setRefusal] = useState<React.ReactNode>("");
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false), requestId = useRef(idempotencyKey);
  const alert = useRef<HTMLDivElement>(null), date = useRef<HTMLInputElement>(null), heading = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (refusal && alert.current) revealFormAlert(alert.current); }, [refusal]);
  useEffect(() => { if (problem) date.current?.focus(); }, [problem]);
  useEffect(() => { if (removing) heading.current?.focus(); }, [removing]);

  const page = `/m/leases/${encodeURIComponent(leaseId)}`;
  if (initial.blocked) return <p className="v3-lease-note" data-testid="mgt202-blocked"><Blocked blocked={initial.blocked} /></p>;

  const correcting = facts.day !== null;
  const lines = removing ? moveOutRemovalLines(facts) : isDay(day) && day !== facts.day && !moveOutProblem(facts, day) ? moveOutLines(facts, day) : [];
  const ready = !facts.blocked && (!correcting || !!reason.trim()) && (removing || (!!day && day !== facts.day));

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (submitting.current || !ready) return;
    const wrong = removing ? null : moveOutProblem(facts, day);
    setRefusal("");
    setProblem(wrong);
    if (wrong) return;
    submitting.current = true;
    setBusy(true);
    const result = await action({ leaseId, version: facts.version, day: removing ? null : day, reason, idempotencyKey: requestId.current })
      .catch(() => ({ state: "failed", error: "" }) as const);
    if (result.state === "saved") { window.location.replace(`${page}?saved=${result.day === null ? "moveout-removed" : "moveout"}#lease-terms`); return; }
    submitting.current = false;
    setBusy(false);
    // What was typed stays in every refusal.
    if (result.state === "overlap") {
      const next = result.startDate > facts.startDate;
      setRefusal(<>{!next ? copy.overlap(result.startDate, result.endDate) : removing ? copy.nextStays(result.startDate) : result.signed ? copy.nextSigned(result.startDate) : copy.nextUnsigned(result.startDate)} <Link href={`/m/leases/${encodeURIComponent(result.leaseId)}`}>{next ? copy.viewNext : copy.viewLease}</Link></>);
    }
    else if (result.state === "failed") setRefusal(result.error ? errorText(t, result.error) : renewalV3Copy("zh-TW").saveFailed);
    else if (result.state !== "stale") setProblem(result.state);
    else {
      if (result.facts) setFacts(result.facts);
      if (result.facts?.day === null || result.facts?.ended) setRemoving(false);
      requestId.current = crypto.randomUUID();
      setRefusal(copy.stale);
    }
  }

  return <form noValidate method="post" className="v3-move-out" data-testid="mgt202-form" aria-busy={busy} onSubmit={submit}>
    {(refusal || facts.blocked) && <div className="alert bad" role="alert" ref={alert}><span>{facts.blocked ? <Blocked blocked={facts.blocked} /> : refusal}</span></div>}
    {removing ? <p ref={heading} tabIndex={-1}>{facts.planned !== null && facts.tenantNotice ? copy.removeAskNotice(facts.planned) : <>{copy.removeAsk}{facts.planned === null && copy.removeAfter}</>}</p> : <>
      <p>{copy.intro}</p>
      {facts.planned !== null && !correcting && <p data-testid="mgt202-notice">{copy.notice(facts.planned)}</p>}
      <div className="fg"><label className="f" htmlFor="mgt202-day">{copy.label}</label>
        <input ref={date} className="inp" type="date" id="mgt202-day" min={facts.startDate} max={latestDay(facts)} value={day} disabled={busy}
          aria-invalid={problem ? true : undefined} aria-describedby={problem ? "mgt202-day-error" : undefined}
          onChange={event => { setDay(event.target.value); setProblem(null); }} />
        {problem && <p className="alert bad" role="alert" id="mgt202-day-error">{problem === "invalid" ? t("i_date_invalid") : copy[problem]}</p>}</div>
    </>}
    <div className="v3-move-out-effects" aria-live="polite" data-testid="mgt202-effects">{lines.map(line => {
      const text = moveOutLineText(line, facts, settlementOn);
      return <p key={text}>{text}</p>;
    })}</div>
    <div className="fg"><label className="f" htmlFor="mgt202-reason">{correcting ? copy.reason : copy.note}</label>
      <textarea className="inp" id="mgt202-reason" maxLength={2000} required={correcting} value={reason} disabled={busy} onChange={event => setReason(event.target.value)} /></div>
    <div className="v3-move-out-actions">
      <button className="btn pri" type="submit" disabled={busy || !ready}>{removing ? copy.remove : copy.save}</button>
      {removing ? <button className="btn txt" type="button" disabled={busy} onClick={() => setRemoving(false)}>{t("i_cancel")}</button> : <>
        <Link className="btn txt" href={page} scroll={false}>{t("i_cancel")}</Link>
        {correcting && !facts.ended && <button className="btn txt" type="button" disabled={busy} onClick={() => { setProblem(null); setRefusal(""); setRemoving(true); }}>{copy.stayed}</button>}
      </>}
    </div>
  </form>;
}
