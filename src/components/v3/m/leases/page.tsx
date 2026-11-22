import React from "react";
import { brandLeases, brandLeasesReadOnly, type LeasesInput } from "../../../../server/b3-leases";
import { FlowError, logServerError } from "../../../../server/errors";
import { readSetupStep } from "../../../../server/onboarding-progress";
import type { Session } from "../../../../server/types";
import { emptyActionAllowed, emptyPageAction } from "../../../../lib/empty-cta";
import { LeasesView } from "./leases";
import { dailyOpsPanelEnabledForOrg } from "../../../../server/b057-daily-ops-flags";

export async function LeasesV3Page({ session, params }: { session: Session; params: LeasesInput }) {
  // B-057 (fail closed): daily_ops_panel adds the Round 10 Q16/Q17 behaviour; OFF keeps R3-LIST as approved before.
  const ops = await dailyOpsPanelEnabledForOrg(session.orgId);
  try {
    // Round 10 Q17: with the flag ON a native accountant gets the read-only reader; everyone else today's reader.
    const read = ops && session.kind === "staff" && !session.customRole && session.role === "accountant" ? brandLeasesReadOnly : brandLeases;
    const data = await read(session, params);
    let canCreate = false;
    if (data.state === "ready" && data.total === 0 && !data.q) {
      // The existing create flow's own admission (leases.edit + its loaders), as on R2-TEN-ONE.
      const setup = await readSetupStep(session);
      canCreate = emptyActionAllowed(emptyPageAction("LEASE"), setup, key => setup.permissions.includes(key));
    }
    return <LeasesView data={data} locale={session.locale} params={params} canCreate={canCreate} ops={ops} />;
  } catch (error) {
    const forbidden = error instanceof FlowError && error.key === "errors.forbidden";
    if (!forbidden) logServerError("b3_leases_page", error);
    return <LeasesView data={{ state: forbidden ? "forbidden" : "unavailable" }} locale={session.locale} params={params} ops={ops} />;
  }
}

