import { notFound, redirect } from "next/navigation";
import { SignerNoIdentity3, SignerRoute3, SignerVoidedNotice3, signerPaperOpen3 } from "@/components/esign-signer-v3-route";
import { signerHasFrame3, signerNoIdentity3 } from "@/lib/esign-signer-v3";
import { fromNotification, notificationQuery } from "@/lib/notification-context";
import { companySigningAvailable3, companySigningUI3 } from "@/server/esign/signer-ui";
import { withPageFlagGate } from "@/server/page-flag-gate";
import { pageBrandV4 } from "@/server/brand-v4";
import { SignerNoIdentityV4, SignerRouteV4, SignerVoidedV4 } from "@/components/v4/signer-pages";
import { isUuid } from "@/server/repair-rules";

export const dynamic = "force-dynamic";

/** MGT-158-AC6: the four TEN-60 steps inside the staff app, only for the person named as the company's signer.
 * Admission includes the e-sign switch, the company rollout and brand_v3; anyone else gets a 404. A failed read is an error. */
export default withPageFlagGate({
  flagKey: "brand_v3",
  flag: async session => await companySigningAvailable3(session),
}, async ({ params, searchParams }: {
  params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>>;
}, session) => {
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const query = await searchParams, bell = fromNotification(query);
  const signing = await companySigningUI3(session, id);
  if (signing && "versionId" in signing && signerHasFrame3(signing)) return await pageBrandV4(session.orgId) ? <SignerRouteV4 view={signing} party="m" paper={await signerPaperOpen3(session.orgId)} /> : <SignerRoute3 view={signing} party="m" paper={await signerPaperOpen3(session.orgId)} />;
  if (signing && "versionId" in signing && signerNoIdentity3(signing)) return await pageBrandV4(session.orgId) ? <SignerNoIdentityV4 view={signing} /> : <SignerNoIdentity3 view={signing} />;
  // MGT-158-AC20: an older bell row whose signing is over opens the lease's 簽約 card, which admits its own reader.
  if (bell) redirect(`/m/leases/${id}?${notificationQuery(query)}`);
  if (!signing) notFound();
  if (signing.versionStatus === "voided") return await pageBrandV4(session.orgId) ? <SignerVoidedV4 view={signing} home="/m" /> : <SignerVoidedNotice3 view={signing} home="/m" />;
  // Signed, completed, stopped or past the deadline: the lease's 簽約 card shows it, as the tenant's lease page does.
  redirect(`/m/leases/${id}`);
});
