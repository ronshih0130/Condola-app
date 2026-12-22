"use client";

import Link from "@/components/link";
import React, { useId, useRef, useState } from "react";
import { makeT, type Locale } from "../../../../i18n";
import { errorText } from "../../../../i18n/errors";
import { mgt169Copy } from "../../../../i18n/lanes/brand-v3-mgt169";
import { vendorCaseCopy } from "../../../../i18n/lanes/brand-v3-vendor-case";
import { staffReopenCopy, vendorCloseCopy } from "../../../../i18n/lanes/brand-v3-vendor-close";
import type { StaffReopenOffer } from "../../../../server/b097-vendor-close";

type Outcome = "reopened" | "invalid" | "expired" | "consent" | "forbidden" | "changed" | "retry" | "busy";
type Fetch = (input: string, init: RequestInit) => Promise<Pick<Response, "ok" | "status" | "json">>;

function validReason(reason: string): boolean {
  return reason.length <= 500 && !!reason.trim() && !/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/.test(reason.replace(/\r\n?/g, "\n"));
}

/** Same requestId for a retry of the same reason; no request for invalid input.
 * The existing API is the sole authority for closing the window and reopening. */
export function createReopenSaver(deps: { fetch: Fetch; refreshed: () => void; newId?: () => string }) {
  let pending = false, saved = false, attempt: { ticketId: string; reason: string; requestId: string } | null = null;
  return {
    async submit(ticketId: string, raw: string): Promise<Outcome> {
      if (pending || saved) return "busy";
      if (!validReason(raw)) return "invalid";
      const reason = raw.replace(/\r\n?/g, "\n").trim();
      if (!attempt || attempt.reason !== reason || attempt.ticketId !== ticketId) {
        attempt = { ticketId, reason, requestId: (deps.newId ?? (() => globalThis.crypto.randomUUID()))() };
      }
      pending = true;
      try {
        const response = await deps.fetch("/api/repairs/reopen", { method: "POST", credentials: "same-origin",
          headers: { "content-type": "application/json" }, body: JSON.stringify(attempt) });
        const result = await response.json().catch(() => null) as { status?: unknown; error?: unknown } | null;
        if (response.ok && result?.status === "reopened") {
          saved = true; deps.refreshed(); return "reopened";
        }
        if (response.status === 403 && result?.error === "errors.consentRequired") return "consent";
        if (response.status === 401 || response.status === 403 || response.status === 404) return "forbidden";
        if (result?.status === "rejected_expired") return "expired";
        if (result?.status === "rejected_conflict" || result?.status === "rejected_state") return "changed";
        if (result?.status === "rejected_invalid" || [400, 413, 415].includes(response.status)) return "invalid";
        return "retry";
      } catch {
        return "retry";
      } finally { pending = false; }
    },
  };
}

/** RM-REOPEN (MGT-146-AC3/4/5, row 989). Only the server-admitted offer is
 * serialized; the bearer and its photos never enter this component. */
export function TicketReopenV3({ ticketId, locale, offer }: { ticketId: string; locale: Locale; offer: StaffReopenOffer | null }) {
  const id = useId(), dialog = useRef<HTMLDialogElement>(null), opener = useRef<HTMLButtonElement>(null);
  const [reason, setReason] = useState(""), [pending, setPending] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [saver] = useState(() => createReopenSaver({ fetch: (url, init) => fetch(url, init), refreshed: () => window.location.reload() }));
  const copy = staffReopenCopy(locale), t = makeT(locale), errors = vendorCaseCopy(locale);
  if (!offer || outcome === "reopened") return null;
  if (offer.kind === "expired" || outcome === "expired") return <section className="card pad" data-testid="repair-reopen-expired">
    <p>{copy.reopenExpired}</p>
    <Link className="btn txt" href="/m/tickets?new=1#new-ticket">{t("i_repair_new")}</Link>
  </section>;
  const blocked = outcome === "forbidden" || outcome === "consent" || outcome === "changed";
  const error = outcome === "forbidden" ? errorText(t, "errors.forbidden")
    : outcome === "consent" ? errorText(t, "errors.consentRequired")
    : outcome === "invalid" ? errorText(t, "errors.generic")
    : outcome === "changed" ? mgt169Copy(locale).conflict
    : outcome === "retry" ? errors.saveError : null;
  async function submit() {
    if (pending || blocked || !validReason(reason)) return;
    setPending(true); setOutcome(null);
    const result = await saver.submit(ticketId, reason);
    setPending(false);
    if (result !== "busy") setOutcome(result);
    if (result === "reopened" || result === "expired") dialog.current?.close();
  }
  return <section className="card pad" data-testid="repair-reopen">
    {/* eslint-disable-next-line @next/next/no-css-tags -- scoped Brand 3.0 dialog */}
    <link rel="stylesheet" href="/brand/v3/ticket-reopen.css" />
    <button ref={opener} type="button" className="btn" aria-haspopup="dialog"
      onClick={() => dialog.current?.showModal()}>{copy.reopen}</button>
    <p className="muted">{copy.reopenDays.replace("{n}", String(offer.days))}</p>
    <dialog ref={dialog} className="v3-reopen-dialog" aria-labelledby={`${id}-title`}
      onCancel={event => { if (pending) event.preventDefault(); }} onClose={() => opener.current?.focus()}>
      <form onSubmit={event => { event.preventDefault(); void submit(); }}>
        <h2 id={`${id}-title`}>{copy.reopenTitle}</h2>
        <label className="f" htmlFor={`${id}-reason`}>{copy.reopenReason}</label>
        <textarea className="inp" id={`${id}-reason`} name="reason" required maxLength={500}
          aria-describedby={offer.canVendorSeeReason ? `${id}-privacy` : undefined} value={reason} disabled={pending || blocked}
          onChange={event => { setReason(event.target.value); setOutcome(null); }} />
        {offer.canVendorSeeReason ? <p id={`${id}-privacy`} className="muted">{copy.reopenPrivacy}</p> : null}
        {error ? <p role="alert">{error}</p> : null}
        <div className="v3-reopen-actions">
          <button type="submit" className="btn pri" disabled={pending || blocked || !validReason(reason)}
            aria-busy={pending}>{copy.reopenConfirm}</button>
          <button type="button" className="btn" disabled={pending} onClick={() => dialog.current?.close()}>{vendorCloseCopy(locale).cancel}</button>
        </div>
      </form>
    </dialog>
  </section>;
}
