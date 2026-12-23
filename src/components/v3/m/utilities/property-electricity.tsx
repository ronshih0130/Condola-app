import React from "react";
import { taipowerCopy } from "../../../../i18n/lanes/brand-v3-taipower";
import { logServerError } from "../../../../server/errors";
import { propertyTaipowerPayer } from "../../../../server/taipower-bill";
import { actionChangeTaipowerPayer } from "../../../../server/taipower-action";
import type { Session } from "../../../../server/types";
import { TaipowerChange } from "./taipower-form";

/**
 * MGT-198-AC2, 物件頁 › 電費. Only a property whose electricity the company registers has the question. A failed read hides
 * the section and never the page. 3.0 only: the caller is the 3.0 property page.
 */
export async function propertyElectricity(session: Session, propertyId: string, open: boolean) {
  if (!open || session.kind !== "staff") return undefined;
  const answer = await propertyTaipowerPayer(session, propertyId).catch(error => { logServerError("mgt198_property", error); return null; });
  if (!answer?.asked) return undefined;
  const c = taipowerCopy(session.locale);
  return <section className="v3-property-card v3-property-electricity" data-testid="property-electricity">
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/taipower.css" /><link rel="stylesheet" href="/brand/v3/esign.css" />
    <h3>{c.section}</h3>
    <p>{c.question} <b>{answer.payer ? c[answer.payer] : c.unset}</b></p>
    {session.role === "admin" && <TaipowerChange copy={c} propertyId={propertyId} value={answer.payer} action={actionChangeTaipowerPayer} />}
  </section>;
}
