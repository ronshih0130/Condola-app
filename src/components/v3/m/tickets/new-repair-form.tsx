"use client";

import React, { useActionState, useId, useState } from "react";
import { makeT, type Locale } from "../../../../i18n";
import { errorText } from "../../../../i18n/errors";
import { staffVisitAnswerCopy } from "../../../../i18n/lanes/brand-v3-staff-visit-answer";
import { brandV3TenantVisitCopy } from "../../../../i18n/lanes/brand-v3-tenant-visit";
import { REPAIR_CATS, REPAIR_CAT_KEY } from "../../../../lib/repair-labels";
import { displaySampleName } from "../../../../sample-name";
import { SLOT_KINDS } from "../../../../server/b088-visit-rules";
import type { StaffRepairState } from "../../../../server/staff-visit-actions";

type Action = (state: StaffRepairState, formData: FormData) => Promise<StaffRepairState>;
type Lease = { id: string; label: string; tenants: { contactId: string; name: string }[] };

/**
 * 「代租客新增報修」 with brand_v3 and tenant_visit ON (MGT-205-AC1, AC5, AC7): today's fields, whose repair it is when the
 * lease has two or more tenants, and whether the tenant will be home. Nothing is chosen in advance. 授權進入 is the tenant's
 * own permission, so the form says what to do instead. A failed save keeps what was typed.
 */
export function StaffRepairForm({ leases, requestId, locale, action, outline = false, initial = null }: {
  leases: Lease[]; requestId: string; locale: Locale; action: Action; outline?: boolean; initial?: StaffRepairState;
}) {
  const [state, formAction, pending] = useActionState(action, initial);
  // A new attempt remounts the fields so their defaults are the kept draft.
  return <form id="new-ticket" className="card pad" action={formAction} key={state?.attempt ?? 0}>
    <Fields leases={leases} requestId={requestId} locale={locale} outline={outline} state={state} pending={pending} />
  </form>;
}

function Fields({ leases, requestId, locale, outline, state, pending }: {
  leases: Lease[]; requestId: string; locale: Locale; outline: boolean; state: StaffRepairState; pending: boolean;
}) {
  const t = makeT(locale), copy = staffVisitAnswerCopy(locale), slotName = brandV3TenantVisitCopy(locale).slots, id = useId();
  const draft = state?.draft;
  const [leaseId, setLeaseId] = useState(draft?.leaseId ?? "");
  const [answer, setAnswer] = useState(draft?.answer ?? "");
  const [slots, setSlots] = useState<string[]>(draft?.slots ?? []);
  const lease = leases.find(l => l.id === leaseId), tenants = lease?.tenants ?? [];
  return <>
    {state ? <div className="alert bad" role="alert">{errorText(t, state.error)}</div> : null}
    <input type="hidden" name="requestId" value={draft?.requestId || requestId} />
    <div className="fg">
      <label className="f" htmlFor={`${id}-lease`}>{t("i_select_lease")}</label>
      <select className="inp" id={`${id}-lease`} name="leaseId" required value={leaseId} onChange={e => setLeaseId(e.target.value)}>
        <option value="">{t("i_choose")}</option>
        {leases.map(l => <option key={l.id} value={l.id}>{l.label}</option>)}
      </select>
    </div>
    {tenants.length > 1 ? <fieldset className="fg new-repair-visit" key={leaseId} data-testid="new-repair-tenant">
      <legend className="f">{copy.whichTenant}</legend>
      {tenants.map(p => <label key={p.contactId} className="new-repair-choice">
        <input type="radio" name="tenant" value={p.contactId} required defaultChecked={draft?.leaseId === leaseId && draft.tenant === p.contactId} /> {displaySampleName(p.name)}
      </label>)}
    </fieldset> : null}
    <div className="fg">
      <label className="f" htmlFor={`${id}-category`}>{t("i_category")}</label>
      <select className="inp" id={`${id}-category`} name="category" defaultValue={draft?.category ?? ""}>
        <option value="">{t("i_choose")}</option>
        {REPAIR_CATS.map(cat => <option key={cat} value={cat}>{t(REPAIR_CAT_KEY[cat])}</option>)}
      </select>
    </div>
    <div className="fg">
      <label className="f" htmlFor={`${id}-title`}>{t("i_title")}</label>
      <input className="inp" id={`${id}-title`} name="title" required placeholder={t("i_ph_title")} defaultValue={draft?.title ?? ""} />
    </div>
    <div className="fg">
      <label className="f" htmlFor={`${id}-description`}>{t("i_description")}</label>
      <textarea className="inp" id={`${id}-description`} name="description" defaultValue={draft?.description ?? ""} />
    </div>
    {/* A lease without a tenant has nobody to ask. */}
    {lease && !tenants.length ? <input type="hidden" name="answer" value="not_asked" /> : <fieldset className="fg new-repair-visit" data-testid="new-repair-visit">
      <legend className="f">{copy.question}</legend>
      {([["home", copy.home], ["not_asked", copy.notAsked]] as const).map(([value, label]) => <label key={value} className="new-repair-choice">
        <input type="radio" name="answer" value={value} required checked={answer === value} onChange={() => setAnswer(value)} /> {label}
      </label>)}
      {answer === "home" ? <fieldset className="new-repair-visit" data-testid="new-repair-slots">
        <legend className="f">{copy.slotsLabel}</legend>
        {SLOT_KINDS.map(kind => <label key={kind} className="new-repair-choice">
          {/* At least one: the browser asks for it while none is ticked. */}
          <input type="checkbox" name="slots" value={kind} required={!slots.length} checked={slots.includes(kind)}
            onChange={e => setSlots(e.target.checked ? [...slots, kind] : slots.filter(s => s !== kind))} /> {slotName[kind]}
        </label>)}
      </fieldset> : null}
      <p className="hint">{copy.nobodyHome}</p>
    </fieldset>}
    <button className={outline ? "btn" : "btn pri"} type="submit" disabled={pending} data-testid="ticket-create">{t("i_repair_file_for_tenant")}</button>
  </>;
}
