"use client";

import React, { useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { Locale } from "../../../../i18n";
import { renewalV3Copy } from "../../../../i18n/lanes/brand-v3-renewal";
import { brandV3OwnerRenewalCopy } from "../../../../i18n/lanes/brand-v3-owner-renewal";
import { topupMoney } from "../../../../lib/deposit-topup";
import { estimateDay } from "../../../../lib/b066-estimate";
import type { OwnerRenewalAnswerResult, RenewalChoice, RenewalMoveOut, RenewalQuestion, RenewalSigned } from "../../../../server/b094-owner-renewal";
import { answerOwnerRenewalAction } from "../../../../server/b094-owner-renewal-actions";

type RenewalRequest = { requestId: string; leaseId: string; expectedRevision: number; expectedProposalRevision: number; choice: RenewalChoice };

/** Reuse the id only for an identical payload, including the revision. A confirmed undecided answer advances it. */
export function nextRequest(previous: RenewalRequest | null, leaseId: string, expectedRevision: number, expectedProposalRevision: number, choice: RenewalChoice,
  makeId: () => string = () => crypto.randomUUID()): RenewalRequest {
  if (previous?.leaseId === leaseId && previous.expectedRevision === expectedRevision && previous.expectedProposalRevision === expectedProposalRevision && previous.choice === choice) return previous;
  return { requestId: makeId(), leaseId, expectedRevision, expectedProposalRevision, choice };
}

type SavedQuestion = { revision: number; undecided: boolean };
export function afterRenewalAnswer(saved: SavedQuestion, result: OwnerRenewalAnswerResult | "threw") {
  if (result !== "threw" && result.ok) {
    if (result.choice === "undecided") return { saved: { revision: result.revision, undecided: true }, effect: "keep" } as const;
    return { saved, effect: "remove" } as const;
  }
  if (result !== "threw" && (result.reason === "conflict" || result.reason === "not_found")) return { saved, effect: "refresh" } as const;
  return { saved, effect: "retry" } as const;
}

/** OWN-36-AC1: a question requires a decision; a successful undecided answer remains in the task list. */
export function OwnerRenewalQuestion({ question, rule, locale, onRemove, onStale }: {
  question: RenewalQuestion; rule: string; locale: Locale; onRemove: () => void; onStale: (message: string) => void;
}) {
  const router = useRouter();
  const c = brandV3OwnerRenewalCopy(locale);
  const id = useId();
  const [saved, setSaved] = useState<SavedQuestion>({ revision: question.revision, undecided: question.undecided });
  const [busy, setBusy] = useState(false);
  const [failedChoice, setFailedChoice] = useState<RenewalChoice | null>(null);
  const inFlight = useRef(false);
  const request = useRef<RenewalRequest | null>(null);

  async function answer(choice: RenewalChoice) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setFailedChoice(null);
    onStale("");
    try {
      let result: OwnerRenewalAnswerResult | "threw";
      try {
        request.current = nextRequest(request.current, question.leaseId, saved.revision, question.proposalRevision, choice);
        result = await answerOwnerRenewalAction(request.current);
      } catch { result = "threw"; }
      const next = afterRenewalAnswer(saved, result);
      setSaved(next.saved);
      if (next.effect === "retry") setFailedChoice(choice);
      else if (next.effect === "remove") { onRemove(); router.refresh(); }
      else if (next.effect === "refresh") { request.current = null; onStale(renewalV3Copy(locale).stale); router.refresh(); }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const rent = question.proposalRent;
  const reasons: Record<string, string | null> = {
    ask_every_time: c.ruleReason,
    delegate_unless_lower: rent ? c.lowerRentReason.replace("{rent}", () => topupMoney(rent.rentMinor, rent.currency, rent.minorUnit)) : null,
  };
  const reason = Object.hasOwn(reasons, rule) ? reasons[rule] : null;
  return <div className="owner-renewal-question" data-testid="owner-renewal-question" role="group" aria-labelledby={id} aria-busy={busy}>
    <p id={id}>{c.question.replace("{date}", question.endDate).replace("{tenant}", () => question.tenant ?? c.tenantHidden)}</p>
    <button type="button" className="owner-action owner-primary" disabled={busy} onClick={() => void answer("renew")}>{c.renew}</button>
    <button type="button" className="owner-action" disabled={busy} onClick={() => void answer("decline")}>{c.decline}</button>
    <button type="button" className="owner-action owner-text" aria-pressed={saved.undecided} disabled={busy}
      onClick={() => void answer("undecided")}>{c.undecided}</button>
    {reason ? <p className="owner-renewal-rule">{reason}</p> : null}
    {/* OWN-36-AC4, one action on failure (CoS 2026-12-06): tapping the same answer again retries with the same request id. */}
    {failedChoice !== null ? <p role="alert" className="owner-renewal-failed">{c.saveFailed}</p> : null}
  </div>;
}

/** OWN-36-AC2/AC3: informational notices, never actionable. Dates are already calendar dates, not instants. */
export function OwnerRenewalNotices({ renewed, moveOuts, locale, company }: {
  renewed: RenewalSigned[]; moveOuts: RenewalMoveOut[]; locale: Locale; company: string;
}) {
  const c = brandV3OwnerRenewalCopy(locale);
  return <>
    {renewed.map(row => <p key={`renewed:${row.leaseId}`} className="owner-renewal-notice" data-testid="owner-renewal-notice">
      {(row.frequency === "monthly" ? c.renewed.replace("{rent}", () => topupMoney(row.rentMinor, row.currency, row.minorUnit)) : c.renewedNoRent)
        .replace("{date}", row.endDate ?? "—").replace("{tenant}", () => row.tenant ?? c.tenantHidden)}
    </p>)}
    {moveOuts.map(row => <p key={`move-out:${row.leaseId}`} className="owner-renewal-notice" data-testid="owner-renewal-notice">
      {c.moveOut.replace("{date}", estimateDay(`${row.plannedOn}T00:00:00Z`, "UTC")).replace("{company}", () => company)
        .replace("{tenant}", () => row.tenant ?? c.tenantHidden)}
    </p>)}
  </>;
}
