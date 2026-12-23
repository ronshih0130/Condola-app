"use client";

import { RepairCategoryField } from "./repair-category";
import React, { useActionState } from "react";
import type { RepairCreateState, RepairDraft } from "../../../server/b088-visit-rules";

/**
 * B-088 RT-REPAIR-NEW (TEN-56-AC1), used only with brand_v3 and tenant_visit ON.
 * B-128 adds optional category chips (TEN-56-AC11); existing fields and visit requirements stay intact.
 * Existing words arrive in `labels`; category copy is verbatim Round 25. A failed save keeps the draft
 * and shows the existing GS-02 retry line. A missing slot shows the required-fields line. 在家 is the only choice until
 * 授權進入 can name who opens the door (MGT-205-AC9); the form says whom to ask instead.
 * The draft lives only in this page's state.
 */
export type NewRepairLabels = {
  heading: string;
  short: string; titlePlaceholder: string; detail: string; submit: string; required: string;
  visitLabel: string; home: string; nobodyHome: string; slotsLabel: string;
  slots: { value: string; label: string }[]; saveFailed: string; retry: string;
  /** Why this person can't report a repair here, by the key that createTicket refuses with. */ refused: Record<string, string>;
};
type Action = (state: RepairCreateState, formData: FormData) => Promise<RepairCreateState>;

export function NewRepairVisitForm({ leaseId, requestId, action, labels, initial = null, prefill, helperDraft, fromHelper }: {
  leaseId: string; requestId: string; action: Action; labels: NewRepairLabels; initial?: RepairCreateState;
  /** PLT-60 「修改」: the open LINE group draft. A failed save shows what was typed instead. */
  prefill?: RepairDraft;
  /** That draft's id: the server refuses the form when the draft is already confirmed or closed. */
  helperDraft?: string;
  /** Opened from the LINE group: afterwards it stays with the group's lease. */
  fromHelper?: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, initial);
  const draft = state?.draft ?? prefill;
  // A new attempt remounts the fields so their defaults are the kept draft.
  return <form action={formAction} key={state?.attempt ?? 0} data-testid="repair-new-visit">
    <input type="hidden" name="leaseId" value={leaseId} />
    {fromHelper ? <input type="hidden" name="from" value="helper" /> : null}
    {helperDraft ? <input type="hidden" name="helperDraft" value={helperDraft} /> : null}
    <h3>{labels.heading}</h3>
    {state ? <div className="alert bad" role="alert" data-testid={state.error === "errors.required" ? "repair-visit-required" : "repair-visit-failed"}>
      <p>{state.error === "errors.required" ? labels.required : labels.refused[state.error] ?? labels.saveFailed}</p>
      {state.error === "errors.required" || labels.refused[state.error] ? null : <button className="t-rp-outline" type="submit" disabled={pending} data-testid="repair-visit-retry">{labels.retry}</button>}
    </div> : null}
    <RepairCategoryField initial={draft?.repairCategory} />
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
      <input type="hidden" name="visit" value="home" />
      <p>{labels.home}</p>
      <p className="t-rp-muted">{labels.nobodyHome}</p>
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
