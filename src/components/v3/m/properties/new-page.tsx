import React from "react";
import Link from "@/components/link";
import { redirect } from "next/navigation";
import { makeT } from "../../../../i18n";
import { propertyNewCopy } from "../../../../i18n/lanes/brand-v3-property-new";
import { actionCreatePropertyV3 } from "../../../../server/b042b-actions";
import { listB042bOwners, listB042bPropertyChoices } from "../../../../server/b042b-property-new";
import { pageBrandV4 } from "../../../../server/brand-v4";
import type { Session } from "../../../../server/types";
import { PropertyNewV4 } from "../../../v4/property-new";
import { PropertyNewFlow } from "./new-flow";

/** B-042b 新增物件 (brand_v3 ON). P-ADM and P-MGR only; anyone else gets the shared no-permission page (package §2).
 * listB042bOwners returns only this org's non-archived owners; the server re-checks every pick. */
export async function PropertyNewV3Page({ session }: { session: Session }) {
  if (session.role !== "admin" && session.role !== "manager") redirect("/m/noperm?need=props.edit");
  const t = makeT(session.locale);
  const [owners, properties, v4] = await Promise.all([listB042bOwners(session), listB042bPropertyChoices(session), pageBrandV4(session.orgId)]);
  // The form's own styles, in both looks.
  const sheets = <>
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/components.css" />
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/property-new.css" />
  </>;
  if (v4) return <PropertyNewV4 locale={session.locale}>{sheets}<PropertyNewFlow v4 owners={owners} properties={properties} submit={actionCreatePropertyV3} /></PropertyNewV4>;
  return <section className="v3-property-new-page" data-testid="b042b-page">
    {sheets}
    <Link className="v3-property-new-back" href="/m/properties">{t("s_e03a6ec")}</Link>
    <h1>{t("s_aed91da")}</h1>
    <p className="v3-property-new-lead">{propertyNewCopy.stepLead}</p>
    <PropertyNewFlow owners={owners} properties={properties} submit={actionCreatePropertyV3} />
  </section>;
}
