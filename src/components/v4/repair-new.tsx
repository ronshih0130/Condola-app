"use client";

import { useActionState } from "react";
import type { RepairCreateState, RepairDraft } from "../../server/b088-visit-rules";
import { RepairCategoryField } from "../v3/tenant/repair-category";
import type { NewRepairLabels } from "../v3/tenant/repair-new-visit";

type FormAction = (formData: FormData) => void | Promise<void>;
type Lease = {
  leaseId: string;
  /** Opened from the LINE group: afterwards it stays with the group's lease. */
  fromHelper: boolean;
  /** That draft's id: the server refuses the form when the draft is already confirmed or closed. */
  helperDraft?: string;
};
/** `missingTitle` is the sentence under an empty 「簡短說明」. */
export type NewRepairWordsV4 = NewRepairLabels & { missingTitle: string };

function Fields({ words, draft, lease, titleError }: { words: NewRepairWordsV4; draft?: RepairDraft; lease: Lease; titleError?: string }) {
  return <>
    <input type="hidden" name="leaseId" value={lease.leaseId} />
    {lease.fromHelper ? <input type="hidden" name="from" value="helper" /> : null}
    {lease.helperDraft ? <input type="hidden" name="helperDraft" value={lease.helperDraft} /> : null}
    <RepairCategoryField initial={draft?.repairCategory} />
    <div>
      <label className="b4-f">{words.short}<input className="b4-inp" name="title" data-testid="repair-title" placeholder={words.titlePlaceholder} defaultValue={draft?.title ?? ""}
        {...(titleError ? { "aria-invalid": true, "aria-describedby": "repair-title-error", autoFocus: true } : {})} /></label>
      {titleError ? <p className="b4-err" id="repair-title-error" role="alert" data-testid="repair-title-required">{titleError}</p> : null}
    </div>
    <label className="b4-f">{words.detail}<textarea className="b4-inp" name="description" rows={3} defaultValue={draft?.description ?? ""} /></label>
  </>;
}

/** 新增報修 with the times the tenant is home (TEN-56-AC1). Same fields, names and action as NewRepairVisitForm; a missing field says so itself. */
export function NewRepairVisitFormV4({ requestId, action, words, initial = null, prefill, ...lease }: Lease & {
  requestId: string; action: (state: RepairCreateState, formData: FormData) => Promise<RepairCreateState>; words: NewRepairWordsV4; initial?: RepairCreateState; prefill?: RepairDraft;
}) {
  const [state, formAction, pending] = useActionState(action, initial);
  const draft = state?.draft ?? prefill, required = state?.error === "errors.required";
  const noTitle = required && !state!.draft.title.trim(), noTimes = required && !state!.draft.slots.length;
  const refused = state ? words.refused[state.error] : undefined;
  // A new attempt remounts the fields so their defaults are the kept draft.
  return <form className="b4-form" action={formAction} key={state?.attempt ?? 0} noValidate data-testid="repair-new-visit">
    {state && !noTitle && !noTimes ? <p className="b4-note danger" role="alert" data-testid={required ? "repair-visit-required" : "repair-visit-failed"}>{required ? words.required : refused ?? words.saveFailed}</p> : null}
    <Fields words={words} draft={draft} lease={lease} titleError={noTitle ? words.missingTitle : undefined} />
    <div data-testid="repair-visit">
      <p className="b4-legend">{words.visitLabel}</p>
      <p>{words.home}</p>
      <input type="hidden" name="requestId" value={draft?.requestId || requestId} />
      <input type="hidden" name="visit" value="home" />
    </div>
    <fieldset className="b4-pick" data-testid="repair-visit-slots" aria-describedby={noTimes ? "repair-times-error" : undefined}>
      <legend>{words.slotsLabel}</legend>
      <div>{words.slots.map(s => <label key={s.value}><input type="checkbox" name="slots" value={s.value} defaultChecked={draft?.slots.includes(s.value) ?? false} /><span>{s.label}</span></label>)}</div>
      {noTimes ? <p className="b4-err" id="repair-times-error" role="alert" data-testid="repair-times-required">{words.required}</p> : null}
    </fieldset>
    <p className="b4-m">{words.nobodyHome}</p>
    <button className="b4-btn pri wide" type="submit" disabled={pending} aria-busy={pending || undefined} data-testid="submit-repair">{state && !required && !refused ? words.retry : words.submit}</button>
  </form>;
}

/** The same without the times (tenant_visit off): today's action, which comes back with `?error=`. */
export function NewRepairFormV4({ action, words, prefill, ...lease }: Lease & { action: FormAction; words: NewRepairWordsV4; prefill?: RepairDraft }) {
  return <form className="b4-form" action={action} noValidate>
    <Fields words={words} draft={prefill} lease={lease} />
    <button className="b4-btn pri wide" type="submit" data-testid="submit-repair">{words.submit}</button>
  </form>;
}
