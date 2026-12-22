import { notFound, redirect } from "next/navigation";
import { SignerRoute3, SignerVoidedNotice3 } from "@/components/esign-signer-v3-route";
import { signerHasFrame3 } from "@/lib/esign-signer-v3";
import { fromNotification, notificationQuery } from "@/lib/notification-context";
import { companySigningUI3, signerAvailableFor3 } from "@/server/esign/signer-ui";
import { withPageFlagGate } from "@/server/page-flag-gate";
import { isUuid } from "@/server/repair-rules";

export const dynamic = "force-dynamic";

/** MGT-158-AC6: the four TEN-60 steps inside the staff app, only for the person named as the company's signer.
 * Admission includes the e-sign switch, the company rollout and brand_v3; anyone else gets a 404. */
export default withPageFlagGate({
  flagKey: "brand_v3",
  flag: async session => session.kind === "staff" && await signerAvailableFor3(session),
}, async ({ params, searchParams }: {
  params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>>;
}, session) => {
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const query = await searchParams, bell = fromNotification(query);
  const signing = await companySigningUI3(session, id);
  if (signing && "versionId" in signing && signerHasFrame3(signing)) return <SignerRoute3 view={signing} party="m" />;
  // MGT-158-AC20: an older bell row whose signing is over opens the lease's 簽約 card, which admits its own reader.
  if (bell) redirect(`/m/leases/${id}?${notificationQuery(query)}`);
  if (!signing) notFound();
  if (signing.versionStatus === "voided") return <SignerVoidedNotice3 view={signing} />;
  // Signed, completed, stopped or past the deadline: the lease's 簽約 card shows it, as the tenant's lease page does.
  redirect(`/m/leases/${id}`);
});
