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

/** Why a save was refused, and the lease that stands in its way. */
type Refusal = { text: string; link?: { href: string; text: string } };
/** What Brand 4.0's panel draws (`v4/move-out-day.tsx`): the state, the checks and the sending stay here. */
export type MoveOutDrawing = {
  page: string; facts: MoveOutFacts; day: string; reason: string; removing: boolean; correcting: boolean; busy: boolean; ready: boolean;
  problem: string; refusal: Refusal | null; lines: string[]; date: React.RefObject<HTMLInputElement | null>; alert: React.RefObject<HTMLDivElement | null>;
  setDay: (day: string) => void; setReason: (reason: string) => void; remove: (removing: boolean) => void; submit: (event: React.FormEvent) => void;
};

/** MGT-202: record, correct or remove the day the tenant moves out, inside 租約條件. The server checks everything again. */
export function MoveOutForm({ leaseId, facts: initial, settlementOn, idempotencyKey, action, draw }: {
  leaseId: string; facts: MoveOutFacts; settlementOn: boolean; idempotencyKey: string; action: typeof actionSaveMoveOutDate; draw?: (view: MoveOutDrawing) => React.ReactNode;
}) {
  const [facts, setFacts] = useState(initial);
  const [day, setDay] = useState(initial.day ?? initial.planned ?? "");
  const [reason, setReason] = useState("");
  const [removing, setRemoving] = useState(false);
  const [problem, setProblem] = useState<ReturnType<typeof moveOutProblem>>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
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
    setRefusal(null);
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
      setRefusal({ text: !next ? copy.overlap(result.startDate, result.endDate) : removing ? copy.nextStays(result.startDate) : result.signed ? copy.nextSigned(result.startDate) : copy.nextUnsigned(result.startDate),
        link: { href: `/m/leases/${encodeURIComponent(result.leaseId)}`, text: next ? copy.viewNext : copy.viewLease } });
    }
    else if (result.state === "failed") setRefusal({ text: result.error ? errorText(t, result.error) : renewalV3Copy("zh-TW").saveFailed });
    else if (result.state !== "stale") setProblem(result.state);
    else {
      if (result.facts) setFacts(result.facts);
      if (result.facts?.day === null || result.facts?.ended) setRemoving(false);
      requestId.current = crypto.randomUUID();
      setRefusal({ text: copy.stale });
    }
  }

  const wrong = !problem ? "" : problem === "invalid" ? t("i_date_invalid") : copy[problem];
  const change = (value: string) => { setDay(value); setProblem(null); }, remove = (on: boolean) => { if (on) { setProblem(null); setRefusal(null); } setRemoving(on); };
  if (draw) return draw({ page, facts, day, reason, removing, correcting, busy, ready, problem: wrong, refusal, lines: lines.map(line => moveOutLineText(line, facts, settlementOn)), date, alert, setReason, submit,
    // In the panel the other lease is what is wrong with this day; with another day it is not said any more.
    setDay: value => { change(value); if (refusal?.link) setRefusal(null); },
    // A refused removal says nothing about the day it goes back to.
    remove: on => { remove(on); if (!on && refusal?.link) setRefusal(null); } });

  return <form noValidate method="post" className="v3-move-out" data-testid="mgt202-form" aria-busy={busy} onSubmit={submit}>
    {(refusal || facts.blocked) && <div className="alert bad" role="alert" ref={alert}><span>{facts.blocked ? <Blocked blocked={facts.blocked} /> : refusal && <>{refusal.text}{refusal.link && <> <Link href={refusal.link.href}>{refusal.link.text}</Link></>}</>}</span></div>}
    {removing ? <p ref={heading} tabIndex={-1}>{facts.planned !== null && facts.tenantNotice ? copy.removeAskNotice(facts.planned) : <>{copy.removeAsk}{facts.planned === null && copy.removeAfter}</>}</p> : <>
      <p>{copy.intro}</p>
      {facts.planned !== null && !correcting && <p data-testid="mgt202-notice">{copy.notice(facts.planned)}</p>}
      <div className="fg"><label className="f" htmlFor="mgt202-day">{copy.label}</label>
        <input ref={date} className="inp" type="date" id="mgt202-day" min={facts.startDate} max={latestDay(facts)} value={day} disabled={busy}
          aria-invalid={problem ? true : undefined} aria-describedby={problem ? "mgt202-day-error" : undefined}
          onChange={event => change(event.target.value)} />
        {problem && <p className="alert bad" role="alert" id="mgt202-day-error">{wrong}</p>}</div>
    </>}
    <div className="v3-move-out-effects" aria-live="polite" data-testid="mgt202-effects">{lines.map(line => {
      const text = moveOutLineText(line, facts, settlementOn);
      return <p key={text}>{text}</p>;
    })}</div>
    <div className="fg"><label className="f" htmlFor="mgt202-reason">{correcting ? copy.reason : copy.note}</label>
      <textarea className="inp" id="mgt202-reason" maxLength={2000} required={correcting} value={reason} disabled={busy} onChange={event => setReason(event.target.value)} /></div>
    <div className="v3-move-out-actions">
      <button className="btn pri" type="submit" disabled={busy || !ready}>{removing ? copy.remove : copy.save}</button>
      {removing ? <button className="btn txt" type="button" disabled={busy} onClick={() => remove(false)}>{t("i_cancel")}</button> : <>
        <Link className="btn txt" href={page} scroll={false}>{t("i_cancel")}</Link>
        {correcting && !facts.ended && <button className="btn txt" type="button" disabled={busy} onClick={() => remove(true)}>{copy.stayed}</button>}
      </>}
    </div>
  </form>;
}
