"use client";

import React, { useState } from "react";
import type { Locale } from "../../../../i18n";
import type { OwnerCustodianView } from "../../../../server/b135b-custodian";
import { brandV3CustodianCopy } from "../../../../i18n/lanes/brand-v3-custodian";
import { CustodianChoices, postCustodian, SaveError, useCustodianSave, type Custodian, type CustodianSave } from "./shared";
import { CustodianStyles } from "./loading";
export { OwnerCustodianLoading, CustodianLoadError } from "./loading";

type Props = { locale: Locale; ownerId: string; view: OwnerCustodianView; save?: CustodianSave };
export function OwnerCustodianCard(props: Props) {
  return <OwnerCard key={JSON.stringify([props.ownerId, props.view.custodian, props.view.effectiveAt, props.view.canEdit])} {...props} />;
}
/** The choice behind the card, for both looks. */
export function useOwnerCustodian({ ownerId, view, save = postCustodian }: Omit<Props, "locale">) {
  const [saved, setSaved] = useState(view.custodian);
  const [choice, setChoice] = useState(saved);
  const state = useCustodianSave("owner", ownerId, save, setSaved);
  return { saved, choice, changed: choice !== saved, state, choose: (value: Custodian) => { state.reset(); setChoice(value); } };
}
function OwnerCard({ locale, ownerId, view, save }: Props) {
  const c = brandV3CustodianCopy(locale);
  const { saved, choice, changed, state, choose } = useOwnerCustodian({ ownerId, view, save });
  return <><CustodianStyles /><section className="card v3-custodian"><h2>{c.ownerTitle}</h2>
    {view.canEdit ? <>
      <CustodianChoices locale={locale} label={c.ownerTitle} value={choice} disabled={state.busy || state.error === "conflict"}
        onChange={choose} />
      {changed && <p className="v3-custodian-note">{c.ownerNote}</p>}
      <SaveError locale={locale} state={state} />
      <div className="v3-custodian-actions"><button type="button" className="btn pri" disabled={!changed || !choice || state.busy || !!state.error}
        aria-busy={state.busy} onClick={() => void state.submit(choice)}>{c.saveOwner}</button></div>
    </> : <p>{saved ? c[saved] : c.missing}</p>}
  </section></>;
}
