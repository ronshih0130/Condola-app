import React from "react";
import { brandLeases, brandLeasesReadOnly, nativeStaffRole, type LeasesInput } from "../../../../server/b3-leases";
import { FlowError, logServerError } from "../../../../server/errors";
import { readSetupStep } from "../../../../server/onboarding-progress";
import type { Session } from "../../../../server/types";
import { emptyActionAllowed, emptyPageAction } from "../../../../lib/empty-cta";
import { LeasesView } from "./leases";
import { LeasePanelDrawer } from "./lease-panel";
import { brandLeaseGaps, brandLeasePanel, type LeasePanel } from "../../../../server/b3-lease-panel";
import { isUuid } from "../../../../server/repair-rules";
import { leasesHref, leasePanelHref } from "./leases";
import { dailyOpsPanelEnabledForOrg } from "../../../../server/b057-daily-ops-flags";

/** A 403 from the drawer reader becomes its no-permission state; anything else the drawer's read error (MGT-113-AC7). */
function settle(read: Promise<LeasePanel>): Promise<LeasePanel> {
  return read.catch(error => error instanceof FlowError && error.key === "errors.forbidden" ? { state: "forbidden" as const } : { state: "unavailable" as const });
}

export async function LeasesV3Page({ session, params }: { session: Session; params: LeasesInput & { lease?: string } }) {
  // B-057 (fail closed): daily_ops_panel adds the Round 10 Q16/Q17 behaviour; OFF keeps R3-LIST as approved before.
  const ops = await dailyOpsPanelEnabledForOrg(session.orgId);
  try {
    // Round 10 Q17: with the flag ON a native accountant gets the read-only reader; everyone else today's reader.
    const read = ops && nativeStaffRole(session) === "accountant" ? brandLeasesReadOnly : brandLeases;
    const data = await read(session, params);
    let canCreate = false;
    if (data.state === "ready" && (data.rows.length > 0 || (data.total === 0 && !data.q))) {
      // The existing create flow's own admission (leases.edit + its loaders), as on R2-TEN-ONE.
      const setup = await readSetupStep(session);
      canCreate = emptyActionAllowed(emptyPageAction("LEASE"), setup, key => setup.permissions.includes(key));
    }
    let gaps: { k: number; ids: string[] } | null = null, panel: React.ReactNode = null;
    if (ops && data.state === "ready") {
      // B-057 S3: 待補資料 and the R3-PANEL drawer (URL state ?lease=…, list position kept).
      gaps = await brandLeaseGaps(session, data.rows.map(row => row.id)).catch(() => null);
      const lease = params.lease && isUuid(params.lease) ? params.lease : "";
      if (lease) {
        const list = { q: data.q, page: String(data.page) };
        // eslint-disable-next-line @next/next/no-css-tags
        panel = <><link rel="stylesheet" href="/brand/v3/ops-drawer.css" /><LeasePanelDrawer panel={await settle(brandLeasePanel(session, lease))} locale={session.locale}
          closeHref={leasesHref(list)} retryHref={leasePanelHref(list, lease)} /></>;
      }
    }
    return <LeasesView data={data} locale={session.locale} params={params} canCreate={canCreate} ops={ops} gaps={gaps} panel={panel} />;
  } catch (error) {
    const forbidden = error instanceof FlowError && error.key === "errors.forbidden";
    if (!forbidden) logServerError("b3_leases_page", error);
    return <LeasesView data={{ state: forbidden ? "forbidden" : "unavailable" }} locale={session.locale} params={params} ops={ops} />;
  }
}

