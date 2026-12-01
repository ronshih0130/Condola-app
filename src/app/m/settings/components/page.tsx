import { notFound } from "next/navigation";
import { KitGallery } from "@/components/v3/kit/gallery";
import { kitGalleryAdmitted } from "@/components/v3/kit/admission";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { withPageFlagGate } from "@/server/page-flag-gate";

export const dynamic = "force-dynamic";

/**
 * Brand 3.0 basic components gallery (hub 07-brand/brand-3.0-1113/components-basic-spec.md §8, PROPOSED until Ron
 * approves it once). Exists only under effective brand_v3: OFF, or a failed lookup, is a 404 before any other read
 * (AGENTS.md §7). Then only a native company administrator is admitted; every other session is a 404 too, so the page
 * does not reveal itself. It reads no request input and no business data: sample data only.
 */
export default withPageFlagGate({
  flagKey: "brand_v3",
  flag: async session => brandV3EnabledForOrg(session.orgId),
}, async (_props: object, session) => {
  if (!kitGalleryAdmitted(session)) notFound();
  return <>
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/components.css" />
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/components-gallery.css" />
    <KitGallery />
  </>;
});
