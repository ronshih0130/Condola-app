"use client";

import React, { useRef, useState } from "react";
import type { TaipowerCopy } from "../../../../i18n/lanes/brand-v3-taipower";
import type { actionChangeTaipowerPayer } from "../../../../server/taipower-action";

/** MGT-198-AC1: neither choice is selected in advance, and 「試算」 without one is refused here, beside the question. */
export function TaipowerChoice({ copy, value, refused = false }: { copy: TaipowerCopy; value?: "company" | "owner" | null; refused?: boolean }) {
  const [missing, setMissing] = useState(refused);
  const alert = useRef<HTMLParagraphElement>(null);
  return <fieldset className="v3-taipower-choice" data-testid="taipower-question" aria-describedby={missing ? "taipower-missing" : undefined}>
    <legend>{copy.question}</legend>
    {(["company", "owner"] as const).map(payer => <label key={payer}>
      <input type="radio" name="taipowerPayer" value={payer} required defaultChecked={value === payer}
        onInvalid={event => { event.preventDefault(); setMissing(true); alert.current?.scrollIntoView({ block: "center" }); }} onChange={() => setMissing(false)} />
      <span><b>{copy[payer]}</b><span className="muted">{copy[`${payer}Effect`]}</span></span>
    </label>)}
    <p ref={alert} id="taipower-missing" role="alert" className="v3-taipower-missing">{missing ? copy.missing : ""}</p>
  </fieldset>;
}

/** MGT-198-AC2: an administrator changes the answer on the property page. */
export function TaipowerChange({ copy, propertyId, value, action }: { copy: TaipowerCopy; propertyId: string; value: "company" | "owner" | null; action: typeof actionChangeTaipowerPayer }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  return <>
    <button type="button" className="btn" aria-haspopup="dialog" data-testid="taipower-change" onClick={() => dialog.current?.showModal()}>{copy.change}</button>
    <dialog ref={dialog} className="v3-esign-dialog" aria-label={copy.question}>
      <form action={action} aria-busy={busy} onSubmit={() => setBusy(true)}>
        <input type="hidden" name="propertyId" value={propertyId} />
        <TaipowerChoice copy={copy} value={value} />
        <p>{copy.changeNote}</p>
        <div className="v3-esign-actions">
          <button type="button" className="btn txt" onClick={() => dialog.current?.close()}>{copy.cancel}</button>
          <button type="submit" className="btn pri" disabled={busy}>{busy ? copy.saving : copy.save}</button>
        </div>
      </form>
    </dialog>
  </>;
}
