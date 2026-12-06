"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import type { Locale } from "../../../../i18n";
import type { PropertyCustodianView } from "../../../../server/b135b-custodian";
import { brandV3CustodianCopy } from "../../../../i18n/lanes/brand-v3-custodian";
import { CustodianChoices, postCustodian, SaveError, useCustodianSave, type CustodianSave } from "./shared";
import { CustodianStyles } from "./loading";
export { PropertyCustodianLoading, CustodianLoadError } from "./loading";

type Props = { locale: Locale; propertyId: string; view: PropertyCustodianView; save?: CustodianSave };
export function PropertyCustodianPanel(props: Props) {
  return <PropertyPanel key={JSON.stringify([props.propertyId, props.view])} {...props} />;
}
function PropertyPanel({ locale, propertyId, view, save = postCustodian }: Props) {
  const c = brandV3CustodianCopy(locale);
  const [saved, setSaved] = useState(view.override);
  const [editing, setEditing] = useState(false);
  const [overriding, setOverriding] = useState(saved !== null);
  const [choice, setChoice] = useState(saved);
  const [toast, setToast] = useState<string | null>(null);
  useEffect(() => { if (toast) { const timer = setTimeout(() => setToast(null), 4000); return () => clearTimeout(timer); } }, [toast]);
  const dialog = useRef<HTMLDialogElement>(null);
  const [confirming, setConfirming] = useState(false);
  const titleId = useId();
  const state = useCustodianSave("property", propertyId, save, value => {
    dialog.current?.close(); setConfirming(false);
    setSaved(value); setEditing(false); setToast(c.updated);
  });
  const locked = state.busy || state.error === "conflict";
  const startEdit = () => { state.reset(); setOverriding(saved !== null); setChoice(saved); setEditing(true); setToast(null); };
  const change = overriding ? choice : null;
  const restoring = saved !== null && !overriding;
  const close = () => { if (!state.busy) { dialog.current?.close(); setConfirming(false); if (state.error !== "conflict") state.reset(); } };
  const open = () => { state.reset(); setConfirming(true); dialog.current?.showModal(); };
  const value = saved ?? view.ownerCustodian;
  return <><CustodianStyles /><section className="card v3-custodian"><h2>{c.propertyTitle}</h2>
    {editing && view.canEdit ? <>
      <div className="v3-custodian-row">
        <div><b>{c.row}</b><p>{c.ownerSetting}{view.ownerCustodian ? c[view.ownerCustodian] : c.missing}</p></div>
        <button type="button" className="btn v3-custodian-switch" role="switch" aria-label={c.row} aria-checked={overriding}
          disabled={locked} onClick={() => { state.reset(); setOverriding(!overriding); }}>{overriding ? c.override : c.follow}</button>
      </div>
      {overriding && <CustodianChoices locale={locale} label={c.row} value={choice} disabled={locked} onChange={value => { state.reset(); setChoice(value); }} />}
      <p className="v3-custodian-note">{c.preview}</p>
      {!confirming && <SaveError locale={locale} state={state} />}
      <div className="v3-custodian-actions">
        <button type="button" className="btn txt" disabled={locked} onClick={() => { state.reset(); setEditing(false); }}>{c.cancel}</button>
        <button type="button" className="btn pri" disabled={locked || !!state.error || change === saved || (overriding && !choice)}
          aria-busy={state.busy} onClick={() => restoring ? open() : void state.submit(change)}>{c.saveProperty}</button>
      </div>
    </> : <>
      <div className="v3-custodian-row"><div><b>{c.row}</b><p>{value ? c[value] : c.missing}</p></div>
        <span className="v3-wide-status v3-wide-mute">{saved ? c.property : c.inherit}</span></div>
      {/* The "add an owner" hint only fits when there is no single primary owner (Gemini PR 4 minor 1). */}
      {!value && !view.ownerContactId && <p>{c.missingHint}</p>}
      {view.canEdit && !confirming && <SaveError locale={locale} state={state} />}
      {view.canEdit && <div className="v3-custodian-actions">
        <button type="button" className="btn" disabled={locked} onClick={startEdit}>{saved ? c.edit : c.editStart}</button>
        {saved && <button type="button" className="btn txt" disabled={locked} onClick={open}>{c.restoreAll}</button>}
      </div>}
    </>}
    {view.canEdit && saved && <dialog ref={dialog} className="v3-custodian-dialog" aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); close(); }}>
      <h2 id={titleId}>{c.restoreTitle}</h2><p>{c.restoreBody}</p>
      {confirming && <SaveError locale={locale} state={state} />}
      <div className="v3-custodian-actions">
        <button type="button" className="btn" disabled={state.busy} onClick={close}>{c.cancel}</button>
        <button type="button" className="btn pri" disabled={locked || !!state.error} onClick={() => void state.submit(null)}>{c.restore}</button>
      </div>
    </dialog>}
    <div role="status" aria-live="polite">{toast && <p className="v3-custodian-toast">{toast}</p>}</div>
  </section></>;
}
