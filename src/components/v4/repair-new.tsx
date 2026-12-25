"use client";

import { useActionState, useRef } from "react";
import { repairDraft, type RepairCreateState, type RepairDraft } from "../../server/b088-visit-rules";
import { RepairCategoryField } from "../v3/tenant/repair-category";
import type { NewRepairLabels } from "../v3/tenant/repair-new-visit";
import { ReportPhotosV4, ReportSentV4, useReportPhotos, type ReportPhotoWords } from "./report-photos";

type FormAction = (formData: FormData) => void | Promise<void>;
type Lease = {
  leaseId: string;
  /** Opened from the LINE group: afterwards it stays with the group's lease. */
  fromHelper: boolean;
  /** That draft's id: the server refuses the form when the draft is already confirmed or closed. */
  helperDraft?: string;
};
/** `missingTitle` is the sentence under an empty 「簡短說明」; without `photo` there is no photo field. */
export type NewRepairWordsV4 = NewRepairLabels & { missingTitle: string; photo?: ReportPhotoWords };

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
  const photos = useReportPhotos(words.photo);
  /** What was sent when no answer came. It may have been saved, so the next try sends exactly that again: same words, same request id. */
  const unanswered = useRef<FormData | null>(null);
  const [state, formAction, pending] = useActionState(async (before: RepairCreateState, form: FormData): Promise<RepairCreateState> => {
    // A second tap in the same moment: the repair is there already.
    if (before?.sent) return before;
    const data = unanswered.current ?? form;
    if (photos.waiting().length) data.set("photos", "1"); else data.delete("photos");
    if (before && before.error !== "errors.required") data.set("again", "1");
    try { const answer = await action(before, data); unanswered.current = null; return answer; } catch (error) {
      const { digest, name } = (error ?? {}) as { digest?: unknown; name?: unknown };
      // A redirect, or a page older than the server: Next handles both.
      if (String(digest ?? "").startsWith("NEXT_") || name === "UnrecognizedActionError") throw error;
      unanswered.current = data;
      return { error: "errors.generic", draft: repairDraft(data), attempt: (before?.attempt ?? 0) + 1, lost: true };
    }
  }, initial);
  const draft = state?.draft ?? prefill, required = state?.error === "errors.required";
  const noTitle = required && !state!.draft.title.trim(), noTimes = required && !state!.draft.slots.length;
  const refused = state ? words.refused[state.error] : undefined;
  if (state?.sent && words.photo) return <ReportSentV4 control={photos} words={words.photo} sent={state.sent} />;
  // A new attempt remounts the fields so their defaults are the kept draft.
  return <form className="b4-form" action={formAction} key={state?.attempt ?? 0} noValidate data-testid="repair-new-visit">
    {state && !noTitle && !noTimes ? <p className="b4-note danger" role="alert" data-testid={required ? "repair-visit-required" : "repair-visit-failed"}>{required ? words.required : refused ?? words.saveFailed}</p> : null}
    <fieldset className="b4-lock" disabled={state?.lost}><Fields words={words} draft={draft} lease={lease} titleError={noTitle ? words.missingTitle : undefined} /></fieldset>
    {words.photo ? <ReportPhotosV4 control={photos} words={words.photo} disabled={pending} /> : null}
    <div data-testid="repair-visit">
      <p className="b4-legend">{words.visitLabel}</p>
      <p>{words.home}</p>
      <input type="hidden" name="requestId" value={draft?.requestId || requestId} />
      <input type="hidden" name="visit" value="home" />
    </div>
    <fieldset className="b4-pick" disabled={state?.lost} data-testid="repair-visit-slots" aria-describedby={noTimes ? "repair-times-error" : undefined}>
      <legend>{words.slotsLabel}</legend>
      <div>{words.slots.map(s => <label key={s.value}><input type="checkbox" name="slots" value={s.value} defaultChecked={draft?.slots.includes(s.value) ?? false} /><span>{s.label}</span></label>)}</div>
      {noTimes ? <p className="b4-err" id="repair-times-error" role="alert" data-testid="repair-times-required">{words.required}</p> : null}
    </fieldset>
    <p className="b4-m">{words.nobodyHome}</p>
    <button className="b4-btn pri wide" type="submit" disabled={pending || photos.preparing} aria-busy={pending || photos.preparing || undefined} data-testid="submit-repair">{state && !required && !refused ? words.retry : words.submit}</button>
  </form>;
}

/** The same without the times (tenant_visit off): today's action, which comes back with `?error=`. */
export function NewRepairFormV4({ action, words, prefill, ...lease }: Lease & { action: FormAction; words: NewRepairWordsV4; prefill?: RepairDraft }) {
  return <form className="b4-form" action={action} noValidate>
    <Fields words={words} draft={prefill} lease={lease} />
    <button className="b4-btn pri wide" type="submit" data-testid="submit-repair">{words.submit}</button>
  </form>;
}
