import { signerLeaseUI3, ownerLeaseFilesUI3, signerVoidedUI3 } from "@/server/esign/signer-ui";
import { SignerRoute3, SignerPaper3, signerPaperOpen3, OwnerSignedFile3, SignerVoidedNotice3 } from "@/components/esign-signer-v3-route";
import { notFound } from "next/navigation";
import { requireCurrentConsent } from "@/server/consent-gate";
import { getSession } from "@/server/session";
import { EsignDenied, EsignUnavailable, esignAvailableFor, esignEnabled } from "@/server/esign/access";
import { esignFlow } from "@/server/esign/flow";
import { EsignSection } from "@/components/esign-section";
import { SignerPage3 } from "@/components/esign-signer-v3";
import { pageBrandV4 } from "@/server/brand-v4";
import { OwnerLeaseV4, OwnerPaperOnlyV4, SignerPaperFilesV4, SignerRouteV4, SignerVoidedV4 } from "@/components/v4/signer-pages";
import type { Session } from "@/server/types";

export const dynamic = "force-dynamic";

export default async function OwnerEsignPage({ params }: { params: Promise<{ id: string }> }) {
  await requireCurrentConsent(undefined, "page");
  if (!esignEnabled()) notFound();
  const session = await getSession();
  if (session.kind !== "owner") notFound();
  if (!(await esignAvailableFor(session))) notFound();
  const { id } = await params;
  // OWN-39-AC3: 「你已完成簽署。」 stays after the last step, as for the tenant, and only for this person. The name is what
  // the owner's shell already shows; an id would be new on this page.
  return <SignerPage3 key={`${session.name}:${id}`}>{await leasePage(session, id)}</SignerPage3>;
}

async function leasePage(session: Session, id: string) {
  try {
    const v4 = await pageBrandV4(session.orgId);
    const paper = await SignerPaper3({ session, leaseId: id, files: v4 ? SignerPaperFilesV4 : undefined });
    const signing = await signerLeaseUI3(session, id);
    if (v4 && signing && !paper) return <SignerRouteV4 view={signing} party="o" paper={await signerPaperOpen3(session.orgId)} />;
    if (signing && !paper) return <SignerRoute3 view={signing} party="o" paper={await signerPaperOpen3(session.orgId)} />;
    const voided = await signerVoidedUI3(session, id);
    if (voided?.cancelled) return v4 ? <SignerVoidedV4 view={voided} home="/o" /> : <SignerVoidedNotice3 view={voided} />;
    const files = await ownerLeaseFilesUI3(session, { leaseId: id });
    const lease = files && (files.v3 || paper || files.completed) ? v4 ? <OwnerLeaseV4 lease={files} paper={paper} /> : <OwnerSignedFile3 lease={files} paper={paper} />
      : paper && v4 ? <OwnerPaperOnlyV4 paper={paper} />
      : paper ? <section><h1>租約與合約</h1>{paper}</section>
      : <EsignSection view={await esignFlow.list(session, id)} locale={session.locale} />;
    return voided ? <>{v4 ? <SignerVoidedV4 view={voided} /> : <SignerVoidedNotice3 view={voided} />}{lease}</> : lease;
  } catch (error) {
    if (error instanceof EsignDenied || error instanceof EsignUnavailable) notFound();
    throw error;
  }
}
