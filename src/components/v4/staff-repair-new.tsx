"use client";

import React, { useActionState, useState, type ReactNode } from "react";
import { makeT, type Locale } from "../../i18n";
import { errorText } from "../../i18n/errors";
import { brandV3NavigationCopy } from "../../i18n/lanes/brand-v3";
import { staffVisitAnswerCopy } from "../../i18n/lanes/brand-v3-staff-visit-answer";
import { brandV3TenantVisitCopy } from "../../i18n/lanes/brand-v3-tenant-visit";
import { REPAIR_CATS, REPAIR_CAT_KEY } from "../../lib/repair-labels";
import { displaySampleName } from "../../sample-name";
import { SLOT_KINDS } from "../../server/b088-visit-rules";
import type { StaffRepairState } from "../../server/staff-visit-actions";
import Link from "../link";

type Lease = { id: string; label: string; tenants: { contactId: string; name: string }[] };

/** 「‹ 維修」 and the heading of the page. */
export function StaffRepairNewFrame({ locale, children }: { locale: Locale; children: ReactNode }) {
  return <div className="b4"><div className="b4-region b4-repair b4-repair-new" data-testid="staff-repair-new-v4">
    <Link className="b4-back" href="/m/tickets"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>{brandV3NavigationCopy(locale).maintenance}</Link>
    <h1 className="b4-h1">{makeT(locale)("i_repair_new")}</h1>{children}</div></div>;
}

/** 代租客新增報修 (hub wave6 `d-new*`): the fields, names and action of StaffRepairForm (MGT-205-AC1, AC5, AC7) on a page of its own.
 * Nothing is chosen in advance, and a failed save keeps what was typed. */
export function StaffRepairNewV4({ leases, requestId, locale, action, initial = null }: {
  leases: Lease[]; requestId: string; locale: Locale; action: (state: StaffRepairState, formData: FormData) => Promise<StaffRepairState>; initial?: StaffRepairState;
}) {
  const [state, formAction, pending] = useActionState(action, initial);
  // A new attempt remounts the fields so their defaults are the kept draft.
  return <form id="new-ticket" className="b4-form" action={formAction} key={state?.attempt ?? 0}><Fields leases={leases} requestId={requestId} locale={locale} state={state} pending={pending} /></form>;
}

function Fields({ leases, requestId, locale, state, pending }: { leases: Lease[]; requestId: string; locale: Locale; state: StaffRepairState; pending: boolean }) {
  const t = makeT(locale), copy = staffVisitAnswerCopy(locale), slotName = brandV3TenantVisitCopy(locale).slots, draft = state?.draft;
  const [leaseId, setLeaseId] = useState(draft?.leaseId ?? ""), [answer, setAnswer] = useState(draft?.answer ?? ""), [slots, setSlots] = useState<string[]>(draft?.slots ?? []);
  const lease = leases.find(l => l.id === leaseId), tenants = lease?.tenants ?? [];
  return <>
    {state ? <p className="b4-note danger" role="alert">{errorText(t, state.error)}</p> : null}
    <input type="hidden" name="requestId" value={draft?.requestId || requestId} />
    <label className="b4-f">{t("i_select_lease")}<select className="b4-inp" name="leaseId" required value={leaseId} onChange={e => setLeaseId(e.target.value)}>
      <option value="">{t("i_choose")}</option>{leases.map(l => <option key={l.id} value={l.id}>{l.label}</option>)}</select></label>
    {tenants.length > 1 ? <fieldset key={leaseId} data-testid="new-repair-tenant"><legend className="b4-legend">{copy.whichTenant}</legend>
      {tenants.map(p => <label key={p.contactId} className="b4-ra"><input type="radio" name="tenant" value={p.contactId} required defaultChecked={draft?.leaseId === leaseId && draft.tenant === p.contactId} />{displaySampleName(p.name)}</label>)}</fieldset> : null}
    <label className="b4-f">{t("i_category")}<select className="b4-inp" name="category" defaultValue={draft?.category ?? ""}>
      <option value="">{t("i_choose")}</option>{REPAIR_CATS.map(cat => <option key={cat} value={cat}>{t(REPAIR_CAT_KEY[cat])}</option>)}</select></label>
    <label className="b4-f">{t("i_title")}<input className="b4-inp" name="title" required placeholder={t("i_ph_title")} defaultValue={draft?.title ?? ""} /></label>
    <label className="b4-f">{t("i_description")}<textarea className="b4-inp" name="description" rows={3} defaultValue={draft?.description ?? ""} /></label>
    {/* A lease without a tenant has nobody to ask. */}
    {lease && !tenants.length ? <input type="hidden" name="answer" value="not_asked" /> : <>
      <fieldset data-testid="new-repair-visit"><legend className="b4-legend">{copy.question}</legend>
        {([["home", copy.home], ["not_asked", copy.notAsked]] as const).map(([value, label]) => <label key={value} className="b4-ra">
          <input type="radio" name="answer" value={value} required checked={answer === value} onChange={() => setAnswer(value)} />{label}</label>)}</fieldset>
      {answer === "home" ? <fieldset className="b4-pick" data-testid="new-repair-slots"><legend>{copy.slotsLabel}</legend><div>
        {/* At least one: the browser asks for it while none is ticked. */}
        {SLOT_KINDS.map(kind => <label key={kind}><input type="checkbox" name="slots" value={kind} required={!slots.length} checked={slots.includes(kind)}
          onChange={e => setSlots(e.target.checked ? [...slots, kind] : slots.filter(s => s !== kind))} /><span>{slotName[kind]}</span></label>)}</div></fieldset> : null}
      <p className="b4-m">{copy.nobodyHome}</p></>}
    <button className="b4-btn pri wide" type="submit" disabled={pending} data-testid="ticket-create">{t("i_repair_file_for_tenant")}</button>
  </>;
}
