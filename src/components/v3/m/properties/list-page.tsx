import { readMgt175List } from "../../../../server/mgt175-lists";
import React from "react";
import { type PropertyListInput } from "../../../../server/b3-properties-list";
import { FlowError, logServerError } from "../../../../server/errors";
import { readSetupStep } from "../../../../server/onboarding-progress";
import { can } from "../../../../server/perms";
import type { Session } from "../../../../server/types";
import { emptyActionAllowed, emptyPageAction } from "../../../../lib/empty-cta";
import { PropertiesListView } from "./list";
import { pageBrandV4 } from "../../../../server/brand-v4";
import { PropertiesListV4 } from "../../../v4/properties-list";

/** B-057 S1: the /m/properties body while brand_v3 and daily_ops_panel are ON for the organisation. */
export async function PropertiesListV3Page({ session, params }: { session: Session; params: PropertyListInput }) {
  try {
    const data = await readMgt175List(session, "properties");
    let emptyAction: { href: string } | null = null;
    if (data.state === "ready" && !data.rows.length && !params.q) {
      // The same admission as the legacy PROP empty state's 「建立單位」 (ManagementEmptyState / empty-cta).
      const setup = await readSetupStep(session);
      const action = emptyPageAction("PROP");
      if (emptyActionAllowed(action, setup, key => setup.permissions.includes(key))) emptyAction = { href: action.href };
    }
    const canImport = session.role === "admin" || session.role === "manager";
    if (await pageBrandV4(session.orgId)) return <PropertiesListV4 data={data} locale={session.locale} params={params} canCreate={can(session, "props.edit")} emptyAction={emptyAction?.href ?? null} />;
    return <PropertiesListView data={{state:"mgt175",list:data}} locale={session.locale} params={params}
      actions={{ canCreate: can(session, "props.edit"), canImport, emptyAction }} />;
  } catch (error) {
    if (!(error instanceof FlowError && error.key === "errors.forbidden")) logServerError("b3_properties_list_page", error);
    return <PropertiesListView data={{ state: "unavailable" }} locale={session.locale} params={params}
      actions={{ canCreate: false, canImport: false, emptyAction: null }} />;
  }
}
