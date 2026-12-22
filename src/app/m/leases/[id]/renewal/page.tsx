import Link from "@/components/link";
import { notFound } from "next/navigation";
import { RenewalComparison } from "@/components/renewal-comparison";
import { renewalCopy } from "@/i18n/renewal";
import { requireCurrentConsent } from "@/server/consent-gate";
import { renewalComparisonView } from "@/server/renewal-comparison";
import { getSession } from "@/server/session";
import { renewalLane } from "@/server/b071-renewal-lane";
import { RenewalPageV3 } from "@/components/v3/m/renewal/page";
import { mgt180RenewalOldRoute } from "@/server/mgt180-old-routes";
export const dynamic="force-dynamic";
export default async function Page({params}:{params:Promise<{id:string}>}) {
 await requireCurrentConsent(undefined,"page");const session=await getSession();
 // B-071 S2 (design r2 §6, OQ-2): one lane decision per request, before params. off → 404; v3 supersedes legacy.
 const lane=await renewalLane(session.orgId);if(lane==="off")notFound();if(lane==="v3"){await mgt180RenewalOldRoute(session,params);return <RenewalPageV3 session={session} params={params}/>;} // MGT-180-AC2 (OQ-8 keeps the read-only page when no tab)
 const {id}=await params,view=await renewalComparisonView(session,id);if(!view)notFound();
 return <><p><Link href={`/m/leases/${id}`}>{renewalCopy(session.locale).back}</Link></p><RenewalComparison key={`${id.toLowerCase()}:${view.fingerprint}`} leaseId={id} current={view.terms} fingerprint={view.fingerprint} locale={session.locale} calendar={session.calendar}/></>;
}
