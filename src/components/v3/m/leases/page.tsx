import { readMgt175List } from "../../../../server/mgt175-lists";
import { mgt175Href } from "../lists/list";
import React from "react";
import { brandLeases, type LeasesInput } from "../../../../server/b3-leases";
import { FlowError, logServerError } from "../../../../server/errors";
import { readSetupStep } from "../../../../server/onboarding-progress";
import type { Session } from "../../../../server/types";
import { emptyActionAllowed, emptyPageAction } from "../../../../lib/empty-cta";
import { LeasesView } from "./leases";
import { LeasePanelDrawer } from "./lease-panel";
import { brandLeasePanel, type LeasePanel } from "../../../../server/b3-lease-panel";
import { isUuid } from "../../../../server/repair-rules";
import { dailyOpsPanelEnabledForOrg } from "../../../../server/b057-daily-ops-flags";
import { pageBrandV4 } from "../../../../server/brand-v4";
import { leaseRows, LeasesListV4 } from "../../../v4/leases-list";
import { readLeaseTurns } from "../../../v4/lease-turns";

/** A 403 from the drawer reader becomes its no-permission state; anything else the drawer's read error (MGT-113-AC7). */
function settle(read: Promise<LeasePanel>): Promise<LeasePanel> {
  return read.catch(error => error instanceof FlowError && error.key === "errors.forbidden" ? { state: "forbidden" as const } : { state: "unavailable" as const });
}

export async function LeasesV3Page({ session, params }: { session: Session; params: LeasesInput & { lease?: string } }) {
  // B-057 (fail closed): daily_ops_panel adds the Round 10 Q16/Q17 behaviour; OFF keeps R3-LIST as approved before.
  const ops = await dailyOpsPanelEnabledForOrg(session.orgId);
  try {
    if (ops) {
      const [data, v4] = await Promise.all([readMgt175List(session,"leases"), pageBrandV4(session.orgId)]);
      const reading = readLeaseTurns(session, data); // beside the drawer's own reads
      let canCreate = false;
      let panel:React.ReactNode = null;
      if(data.state==="ready") {
        const setup = await readSetupStep(session);
        canCreate = emptyActionAllowed(emptyPageAction("LEASE"), setup, key => setup.permissions.includes(key));
        if(params.lease && isUuid(params.lease)) {
          const list={q:params.q,tab:params.tab??"all",page:params.page};
          panel=<><link rel="stylesheet" href="/brand/v3/ops-drawer.css"/><LeasePanelDrawer panel={await settle(brandLeasePanel(session,params.lease))} locale={session.locale} v4={v4}
          closeHref={mgt175Href("leases",list)} retryHref={mgt175Href("leases",{...list,lease:params.lease})}/></>;
        }
      }
      const turns = await reading;
      if (v4 && data.state !== "off") return <LeasesListV4 data={data} turns={turns} locale={session.locale} params={params} canCreate={canCreate} panel={panel}/>;
      // MGT-175-AC1: an unsigned lease stands under whoever has to act, by the rule of 今天 and of the 4.0 list.
      const list = data.state === "ready" ? {...data,rows:leaseRows(data.rows,turns,session.locale)} : data;
      return <LeasesView data={{state:"mgt175",list}} locale={session.locale} params={params} canCreate={canCreate} ops panel={panel}/>;
    }
    // daily_ops_panel OFF: preserve the original R3-LIST reader and UI.
    const data = await brandLeases(session, params);
    let canCreate = false;
    if (data.state === "ready" && (data.rows.length > 0 || (data.total === 0 && !data.q))) {
      // The existing create flow's own admission (leases.edit + its loaders), as on R2-TEN-ONE.
      const setup = await readSetupStep(session);
      canCreate = emptyActionAllowed(emptyPageAction("LEASE"), setup, key => setup.permissions.includes(key));
    }
    return <LeasesView data={data} locale={session.locale} params={params} canCreate={canCreate} ops={false} gaps={null} panel={null} />;
  } catch (error) {
    const forbidden = error instanceof FlowError && error.key === "errors.forbidden";
    if (!forbidden) logServerError("b3_leases_page", error);
    return <LeasesView data={{ state: forbidden ? "forbidden" : "unavailable" }} locale={session.locale} params={params} ops={ops} />;
  }
}

