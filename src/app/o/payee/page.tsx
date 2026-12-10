import { notFound } from "next/navigation";
import { withPageFlagGate } from "@/server/page-flag-gate";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { m176Call, m176Enabled, type M176PortalView } from "@/server/mgt176-payee";
import { OwnerPayeePage } from "@/components/v3/payee/settings";
import { CustodianLoadError } from "@/components/v3/m/custodian/loading";
export const dynamic="force-dynamic";
export default withPageFlagGate({flagKey:"mgt176_payee_s1",flag: async s=>s.kind==="owner" && await brandV3EnabledForOrg(s.orgId) && await m176Enabled(s)},async (_props,s)=>{
  const result=await m176Call(s,"portal","",null);
  if(result.status==="ok")return <OwnerPayeePage locale={s.locale} view={result as unknown as M176PortalView}/>;
  if(result.status==="unavailable")return <CustodianLoadError locale={s.locale} retryHref="/o/payee"/>;
  notFound();
});
