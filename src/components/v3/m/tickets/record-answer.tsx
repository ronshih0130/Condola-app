"use client";

import React, { useActionState, useId, useState } from "react";
import { makeT, type Locale } from "../../../../i18n";
import { errorText } from "../../../../i18n/errors";
import { staffVisitAnswerCopy } from "../../../../i18n/lanes/brand-v3-staff-visit-answer";
import { brandV3TenantVisitCopy } from "../../../../i18n/lanes/brand-v3-tenant-visit";
import { vendorVisitCopy } from "../../../../i18n/lanes/brand-v3-vendor-visit";
import { displaySampleName } from "../../../../sample-name";
import { SLOT_KINDS, type SlotKind } from "../../../../server/b088-visit-rules";
import type { RecordAnswerState } from "../../../../server/staff-visit-actions";

type Action = (state: RecordAnswerState, formData: FormData) => Promise<RecordAnswerState>;

/** 「記下租客的回覆」 (MGT-205-AC2, AC4, AC5): the slots the tenant named, and which tenant staff spoke with when it can be more than one (AC12). */
export function RecordAnswerDialog({ ticketId, reopenId, tenants, slots: recorded, locale, action, initialOpen = false }: {
  ticketId: string; reopenId: string | null; tenants: { contactId: string; name: string }[]; slots: readonly SlotKind[]; locale: Locale; action: Action; initialOpen?: boolean;
}) {
  const copy = staffVisitAnswerCopy(locale), visit = brandV3TenantVisitCopy(locale), id = useId();
  const [state, formAction, pending] = useActionState(action, null);
  const [opened, setOpened] = useState(initialOpen), [slots, setSlots] = useState<SlotKind[]>([...recorded]), [tenant, setTenant] = useState("");
  // One id for one answer: the same answer sent again is recognized, a changed one is new.
  const [requestId, setRequestId] = useState("");
  const change = (run: () => void) => { run(); setRequestId(crypto.randomUUID()); };
  const ready = slots.length > 0 && (tenants.length < 2 || tenant !== "");
  if (!opened) return <button type="button" className="v-case-text" data-testid="record-answer-open"
    onClick={() => change(() => setOpened(true))}>{copy.record}</button>;
  return <div className="b095-phone-dialog" role="dialog" aria-labelledby={`${id}-title`} data-testid="record-answer">
    <h3 id={`${id}-title`}>{copy.record}</h3>
    <form action={formAction}>
      <input type="hidden" name="ticketId" value={ticketId} />
      <input type="hidden" name="requestId" value={requestId} />
      <input type="hidden" name="reopenId" value={reopenId ?? ""} />
      {tenants.length > 1 ? <fieldset className="v-visit-group" disabled={pending}><legend>{copy.whichAsked}</legend>
        <input type="hidden" name="tenant" value={tenant} />
        <div className="v-visit-options">{tenants.map(p => <button type="button" key={p.contactId} className="v-visit-choice" aria-pressed={tenant === p.contactId}
          onClick={() => change(() => setTenant(p.contactId))}>{displaySampleName(p.name)}</button>)}</div>
      </fieldset> : null}
      {slots.map(kind => <input type="hidden" key={kind} name="slots" value={kind} />)}
      <fieldset className="v-visit-group" disabled={pending}><legend>{copy.slotsLabel}</legend>
        <div className="v-visit-options">{SLOT_KINDS.map(kind => <button type="button" key={kind} className="v-visit-choice" aria-pressed={slots.includes(kind)}
          onClick={() => change(() => setSlots(slots.includes(kind) ? slots.filter(s => s !== kind) : [...slots, kind]))}>{visit.slots[kind]}</button>)}</div>
      </fieldset>
      {state ? <p role="alert">{state.error === "errors.generic" ? visit.saveFailed : errorText(makeT(locale), state.error)}</p> : null}
      <div className="b095-phone-actions">
        <button type="button" className="v-case-text" disabled={pending} onClick={() => setOpened(false)}>{vendorVisitCopy.cancel}</button>
        <button type="submit" className="v-token-primary" disabled={!ready || pending}>{visit.send}</button>
      </div>
    </form>
  </div>;
}
