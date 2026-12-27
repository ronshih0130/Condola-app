import React from "react";
import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "@/components/link";
import { notFound, redirect } from "next/navigation";
import { makeT } from "@/i18n";
import { PropertyEditForm } from "@/components/property-edit-form";
import { PageHeader } from "@/components/ui";
import { actionUpdateProperty } from "@/server/actions";
import { listOwners, propertyEditor } from "@/server/queries";
import { displaySampleName } from "@/server/sandbox-data";
import { archiveView } from "@/server/record-archive";
import { brandV3ReadForOrg } from "@/server/brand-v3";
import { pageBrandV4 } from "@/server/brand-v4";
import { shownElectricity, shownRates } from "@/server/property-electricity";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";

export default async function EditPropertyPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  await requireCurrentConsent(undefined, "page");
  const { id } = await params;
  const session = await getSession();
  const t = makeT(session.locale);
  const archivedView = await archiveView(session,{kind:"property",id});
  if (archivedView.state !== "ready") notFound();
  if (archivedView.observed.archivedAtUtc || archivedView.observed.inherited.length) redirect(`/m/archive/property/${id}`);
  const [property, owners] = await Promise.all([propertyEditor(session, id), listOwners(session, id)]);
  if (!property) notFound();
  const look = await pageBrandV4(session.orgId) ? "v4" : undefined;
  // MGT-241-AC8. Outside 3.0 the page shows the meter's price, as before.
  const rates = look || await brandV3ReadForOrg(session.orgId) ? shownRates(property) : undefined;
  const address = property.address ?? {};
  const street = address.street || address.line || "";
  const major = (minor: string | null) => {
    if (!minor) return "";
    const value = Number(minor) / 100;
    return Number.isFinite(value) ? String(value) : "";
  };
  const form = (
    <PropertyEditForm
      look={look}
      propertyId={property.id}
      owners={owners.map((owner) => ({ id: owner.id, name: owner.name }))}
      save={actionUpdateProperty}
      rates={rates && { mixed: rates.mixed }}
      stored={{
        name: property.name, city: address.city ?? "", district: address.district ?? "", street,
        ownerContactId: property.owner_contact_id ?? "", meterSerial: property.meter_serial ?? "", ...(rates ? { split: rates.split, rate: rates.rate } : shownElectricity(property)),
        bill: major(property.bill_minor), usage: property.usage ?? "",
      }}
    />
  );
  if (look) return (
    <div className="b4"><div className="b4-region"><section className="b4-property-edit">
      <div><Link className="b4-lk b4-back" href={`/m/properties/${id}`}><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>{displaySampleName(property.name)}</Link>
        <h1 className="b4-h1">{t("i_property_edit")}</h1></div>
      {form}
    </section></div></div>
  );
  return (
    <>
      <PageHeader title={t("i_property_edit")} crumb={<Link href={`/m/properties/${id}`}>{displaySampleName(property.name)}</Link>} />
      {form}
    </>
  );
}
