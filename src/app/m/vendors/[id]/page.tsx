import { notFound } from "next/navigation";
import { VendorPageV3 } from "@/components/v3/m/vendors/vendor-page";
import { requireCurrentConsent } from "@/server/consent-gate";
import { vendorPage } from "@/server/line/vendor-staff";
import { isUuid } from "@/server/repair-rules";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";

/** VEN-33-AC7. Opened from a repair (`ticket`: the way back) or from the bell. vendorPage decides who may see which vendor. */
export default async function VendorPageRoute({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ ticket?: string }> }) {
  await requireCurrentConsent(undefined, "page");
  const { id } = await params, { ticket } = await searchParams;
  if (!isUuid(id)) notFound();
  const session = await getSession(), page = await vendorPage(session, id);
  if (!page) notFound();
  return <>
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/invite-card.css" />
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/ticket-relay.css" />
    <VendorPageV3 locale={session.locale} contactId={id} page={page} ticketId={typeof ticket === "string" && isUuid(ticket) ? ticket : null} />
  </>;
}
