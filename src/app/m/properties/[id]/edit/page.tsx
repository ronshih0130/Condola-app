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
  const address = property.address ?? {};
  const street = address.street || address.line || "";
  const split =
    property.split_method === "days_occupied"
      ? "days"
      : property.split_method === "sub_meter"
        ? "sub"
        : property.split_method === "even"
          ? "even"
          : "";
  const major = (minor: string | null) => {
    if (!minor) return "";
    const value = Number(minor) / 100;
    return Number.isFinite(value) ? String(value) : "";
  };
  return (
    <>
      <PageHeader title={t("i_property_edit")} crumb={<Link href={`/m/properties/${id}`}>{displaySampleName(property.name)}</Link>} />
      <PropertyEditForm
        propertyId={property.id}
        owners={owners.map((owner) => ({ id: owner.id, name: owner.name }))}
        save={actionUpdateProperty}
        stored={{
          name: property.name, city: address.city ?? "", district: address.district ?? "", street,
          ownerContactId: property.owner_contact_id ?? "", meterSerial: property.meter_serial ?? "", split,
          bill: major(property.bill_minor), usage: property.usage ?? "", rate: major(property.rate_minor),
        }}
      />
    </>
  );
}
