import { readMgt175List } from "../../../../server/mgt175-lists";
import React from "react";
import { type TenantsInput } from "../../../../server/b3-tenants";
import { FlowError, logServerError } from "../../../../server/errors";
import type { Session } from "../../../../server/types";
import { readSetupStep } from "../../../../server/onboarding-progress";
import { emptyPageAction, emptyActionAllowed } from "../../../../lib/empty-cta";
import { TenantsView } from "./tenants";

export async function TenantsV3Page({ session,params }: { session: Session; params: TenantsInput }) {
  try {
    const data = await readMgt175List(session,"tenants");
    let canInvite = false;
    if (data.state==="ready" && data.rows.length===0 && !params.q) {
      const setup = await readSetupStep(session);
      canInvite = emptyActionAllowed(emptyPageAction("TEN"),setup,key => setup.permissions.includes(key));
    }
    return <TenantsView data={{state:"mgt175",list:data}} locale={session.locale} params={params} canInvite={canInvite} />;
  } catch (error) {
    const forbidden = error instanceof FlowError && error.key==="errors.forbidden";
    if (!forbidden) logServerError("b3_tenants_page",error);
    return <TenantsView data={{state:forbidden ? "forbidden" : "unavailable"}} locale={session.locale} params={params} />;
  }
}
