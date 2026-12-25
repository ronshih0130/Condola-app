import { readMgt175List } from "../../../../server/mgt175-lists";
import React from "react";
import { type TenantsInput } from "../../../../server/b3-tenants";
import { pageBrandV4 } from "../../../../server/brand-v4";
import { FlowError, logServerError } from "../../../../server/errors";
import type { Session } from "../../../../server/types";
import { readSetupStep } from "../../../../server/onboarding-progress";
import { emptyPageAction, emptyActionAllowed } from "../../../../lib/empty-cta";
import { TenantsView } from "./tenants";
import { TenantsListV4 } from "../../../v4/tenants-list";

export async function TenantsV3Page({ session,params }: { session: Session; params: TenantsInput }) {
  const v4 = await pageBrandV4(session.orgId);
  try {
    const data = await readMgt175List(session,"tenants");
    let canInvite = false;
    if (data.state==="ready" && data.rows.length===0 && !params.q) {
      const setup = await readSetupStep(session);
      canInvite = emptyActionAllowed(emptyPageAction("TEN"),setup,key => setup.permissions.includes(key));
    }
    if (v4) return <TenantsListV4 data={data} locale={session.locale} params={params} canInvite={canInvite} />;
    return <TenantsView data={{state:"mgt175",list:data}} locale={session.locale} params={params} canInvite={canInvite} />;
  } catch (error) {
    const forbidden = error instanceof FlowError && error.key==="errors.forbidden";
    if (!forbidden) logServerError("b3_tenants_page",error);
    if (v4) return <TenantsListV4 data={{state:forbidden ? "forbidden" : "unavailable"}} locale={session.locale} params={params} />;
    return <TenantsView data={{state:forbidden ? "forbidden" : "unavailable"}} locale={session.locale} params={params} />;
  }
}
