import React from "react";
import Link from "@/components/link";
import { redirect } from "next/navigation";
import { makeT } from "../../../../i18n";
import { propertyNewCopy } from "../../../../i18n/lanes/brand-v3-property-new";
import { actionCreatePropertyV3 } from "../../../../server/b042b-actions";
import { listB042bPropertyChoices } from "../../../../server/b042b-property-new";
import { listOwners } from "../../../../server/queries";
import type { Session } from "../../../../server/types";
import { PropertyNewFlow } from "./new-flow";

/** B-042b 新增物件 (brand_v3 ON). P-ADM and P-MGR only; anyone else gets the shared no-permission page (package §2).
 * listOwners returns only this org's non-archived owners; the server re-checks every pick. */
export async function PropertyNewV3Page({ session }: { session: Session }) {
  if (session.role !== "admin" && session.role !== "manager") redirect("/m/noperm?need=props.edit");
  const t = makeT(session.locale);
  const [owners, properties] = await Promise.all([listOwners(session), listB042bPropertyChoices(session)]);
  return <section className="v3-property-new-page" data-testid="b042b-page">
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/components.css" />
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/property-new.css" />
    <Link className="v3-property-new-back" href="/m/properties">{t("s_e03a6ec")}</Link>
    <h1>{t("s_aed91da")}</h1>
    <p className="v3-property-new-lead">{propertyNewCopy.stepLead}</p>
    <PropertyNewFlow owners={owners} properties={properties} submit={actionCreatePropertyV3} />
  </section>;
}
