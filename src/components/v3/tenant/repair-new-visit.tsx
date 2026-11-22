"use client";

import React, { useActionState } from "react";
import type { RepairCreateState } from "../../../server/b088-visit-rules";

/**
 * B-088 RT-REPAIR-NEW with the visit section (TEN-56-AC1), used only with brand_v3 and tenant_visit ON. Today's fields,
 * names and order, then 「師傅來的時候」 and 方便的時段, then 「送出報修」. All words come in `labels` from the server (verbatim
 * zh-TW, P52). GS-02 (Codex code r1 SHOULD): a failed save keeps every typed value (category, title, description, the
 * visit choice and the slots) and shows 「沒有存成功，請再試一次。」 with 「再試一次」, which resubmits the kept form; a missing
 * choice or slot shows today's required-fields line instead. The draft lives only in this page's state.
 */
export type NewRepairLabels = {
  heading: string; type: string; choose: string; categories: { value: string; label: string }[];
  short: string; titlePlaceholder: string; detail: string; submit: string; required: string;
  visitLabel: string; home: string; entry: string; entryNote: string; slotsLabel: string;
  slots: { value: string; label: string }[]; saveFailed: string; retry: string;
};
type Action = (state: RepairCreateState, formData: FormData) => Promise<RepairCreateState>;

export function NewRepairVisitForm({ leaseId, requestId, action, labels, initial = null }: {
  leaseId: string; requestId: string; action: Action; labels: NewRepairLabels; initial?: RepairCreateState;
}) {
  const [state, formAction, pending] = useActionState(action, initial);
  const draft = state?.draft;
  // A new attempt remounts the fields so their defaults are the kept draft.
  return <form action={formAction} key={state?.attempt ?? 0} data-testid="repair-new-visit">
    <input type="hidden" name="leaseId" value={leaseId} />
    <h3>{labels.heading}</h3>
    {state ? <div className="alert bad" role="alert" data-testid={state.error === "errors.required" ? "repair-visit-required" : "repair-visit-failed"}>
      <p>{state.error === "errors.required" ? labels.required : labels.saveFailed}</p>
      {state.error === "errors.required" ? null : <button className="t-rp-outline" type="submit" disabled={pending} data-testid="repair-visit-retry">{labels.retry}</button>}
    </div> : null}
    <div className="fg">
      <label className="f">{labels.type}</label>
      <select className="inp" name="category" data-testid="repair-category" defaultValue={draft?.category ?? ""}>
        <option value="">{labels.choose}</option>
        {labels.categories.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
      </select>
    </div>
    <div className="fg">
      <label className="f">{labels.short}</label>
      <input className="inp" name="title" data-testid="repair-title" placeholder={labels.titlePlaceholder} defaultValue={draft?.title ?? ""} />
    </div>
    <div className="fg">
      <label className="f">{labels.detail}</label>
      <textarea className="inp" name="description" defaultValue={draft?.description ?? ""} />
    </div>
    <fieldset className="fg t-rp-visit" data-testid="repair-visit">
      <legend className="f">{labels.visitLabel}</legend>
      <input type="hidden" name="requestId" value={draft?.requestId || requestId} />
      <label className="t-rp-option"><input type="radio" name="visit" value="home" required defaultChecked={draft?.visit === "home"} /> {labels.home}</label>
      <label className="t-rp-option"><input type="radio" name="visit" value="authorised_entry" required defaultChecked={draft?.visit === "authorised_entry"} /> {labels.entry}</label>
      <p className="t-rp-muted">{labels.entryNote}</p>
    </fieldset>
    <fieldset className="fg t-rp-visit" data-testid="repair-visit-slots">
      <legend className="f">{labels.slotsLabel}</legend>
      <div className="t-rp-pills">
        {labels.slots.map(s => <label key={s.value} className="t-rp-pill">
          <input type="checkbox" name="slots" value={s.value} defaultChecked={draft?.slots.includes(s.value) ?? false} /> {s.label}
        </label>)}
      </div>
    </fieldset>
    <button className="btn pri block" type="submit" disabled={pending} data-testid="submit-repair">{labels.submit}</button>
  </form>;
}
