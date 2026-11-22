import React from "react";
import Link from "next/link";
import { headers } from "next/headers";
import { makeT } from "../../../../i18n";
import { REPAIR_CATS, REPAIR_CAT_KEY } from "../../../../lib/repair-labels";
import { actionTicket } from "../../../../server/actions";
import { actionOpsDispatch, actionOpsProgress } from "../../../../server/b057-actions";
import { brandRepairList, brandRepairPanel, canManageRepairs, type RepairPanel } from "../../../../server/b057-repairs";
import { FlowError, logServerError } from "../../../../server/errors";
import { listLeases } from "../../../../server/queries";
import { isUuid } from "../../../../server/repair-rules";
import { displaySampleName } from "../../../../server/sandbox-data";
import type { Session } from "../../../../server/types";
import { loadVendorDispatch } from "../../../../server/vendor-repair";
import { OpsDrawer } from "../ops-drawer";
import { DispatchDrawer, DispatchedDrawer, ProgressDrawer, RepairsForbidden, RepairsView, repairsHref, type RepairsParams } from "./ops";
import { repairsOpsCopy } from "../../../../i18n/lanes/brand-v3-repairs-ops";

/** A 403 from the reader becomes the drawer's no-permission state; anything else the drawer's read error. */
function settle(read: Promise<RepairPanel>): Promise<RepairPanel> {
  return read.catch(error => error instanceof FlowError && error.key === "errors.forbidden" ? { state: "forbidden" as const } : { state: "unavailable" as const });
}

async function origin() {
  const h = await headers();
  const host = h.get("x-forwarded-host") || h.get("host") || "";
  const proto = h.get("x-forwarded-proto") || (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  return host ? `${proto}://${host}` : "";
}

/** B-057 S2: the /m/tickets body while brand_v3 and daily_ops_panel are ON. */
export async function RepairsV3Page({ session, params }: { session: Session; params: RepairsParams }) {
  const locale = session.locale;
  let data;
  try {
    data = await brandRepairList(session, { filter: params.filter });
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") return <RepairsForbidden locale={locale} />;
    logServerError("b057_repairs_page", error);
    data = { state: "unavailable" as const };
  }
  const closeHref = repairsHref({ filter: params.filter });
  const ticket = params.ticket && isUuid(params.ticket) ? params.ticket : "";
  let panel: React.ReactNode = null;
  if (data.state === "ready" && params.panel === "dispatch" && ticket) {
    const [p, dispatch] = await Promise.all([settle(brandRepairPanel(session, ticket, "dispatch")),
      canManageRepairs(session) ? loadVendorDispatch(session, ticket, await origin()).catch(() => null) : Promise.resolve(null)]);
    panel = <DispatchDrawer panel={p} locale={locale} params={params} closeHref={closeHref} action={actionOpsDispatch}
      vendors={dispatch ? dispatch.vendors.map(v => ({ id: v.id, name: v.name })) : null} />;
  } else if (data.state === "ready" && params.panel === "dispatched" && ticket && canManageRepairs(session)) {
    const dispatch = await loadVendorDispatch(session, ticket, await origin()).catch(() => null);
    const job = dispatch?.job;
    panel = <DispatchedDrawer locale={locale} closeHref={closeHref}
      dispatched={job && job.linkOpen && job.link ? { vendor: job.vendorName, link: job.link } : null} />;
  } else if (data.state === "ready" && params.panel === "progress" && ticket) {
    panel = <ProgressDrawer panel={await settle(brandRepairPanel(session, ticket, "progress"))} locale={locale} params={params}
      closeHref={closeHref} action={actionOpsProgress} />;
  } else if (data.state === "ready" && params.panel === "new" && data.canCreate) {
    panel = <NewRepairDrawer session={session} closeHref={closeHref} />;
  }
  return <RepairsView data={data} locale={locale} params={params} panel={panel} />;
}

/** The existing 幫租客新增報修 form (legacy /m/tickets fields and strings) in the drawer; it posts to actionTicket. */
async function NewRepairDrawer({ session, closeHref }: { session: Session; closeHref: string }) {
  const t = makeT(session.locale), c = repairsOpsCopy(session.locale);
  const leases = await listLeases(session).catch(() => null);
  return <OpsDrawer titleId="ops-drawer-title" closeHref={closeHref} testId="ops-new-repair">
    <div className="v3-ops-drawer-head"><h2 id="ops-drawer-title">{t("es_TIX_action")}</h2>
      <Link className="btn txt" href={closeHref} scroll={false} data-ops-close="">{c.close}</Link></div>
    {!leases ? <div className="v3-ops-empty" role="alert"><p>{c.failed}</p></div> :
    <form action={actionTicket} className="v3-ops-form">
      <input type="hidden" name="returnTo" value="staff" />
      <label className="v3-ops-field"><span>{t("i_select_lease")}</span>
        <select name="leaseId" defaultValue="" required>{[<option key="" value="">{t("i_choose")}</option>,
          ...leases.map(lease => <option key={lease.id} value={lease.id}>{displaySampleName(lease.tenant)} · {displaySampleName(lease.place)}</option>)]}</select></label>
      <label className="v3-ops-field"><span>{t("i_category")}</span>
        <select name="category" defaultValue="">{[<option key="" value="">{t("i_choose")}</option>,
          ...REPAIR_CATS.map(cat => <option key={cat} value={cat}>{t(REPAIR_CAT_KEY[cat])}</option>)]}</select></label>
      <label className="v3-ops-field"><span>{t("i_title")}</span><input name="title" placeholder={t("i_ph_title")} /></label>
      <label className="v3-ops-field"><span>{t("i_description")}</span><textarea name="description" /></label>
      <div className="v3-ops-drawer-foot"><button type="submit" className="btn pri">{t("i_repair_file_for_tenant")}</button></div>
    </form>}
  </OpsDrawer>;
}
