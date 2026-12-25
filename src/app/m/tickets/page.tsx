import { ManagementEmptyState } from "@/components/management-empty-state";
import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "@/components/link";
import { makeT } from "@/i18n";
import { ErrorBanner, PageHeader, statusClass, statusKey } from "@/components/ui";
import { REPAIR_CATS, REPAIR_CAT_KEY } from "@/lib/repair-labels";
import { actionTicket, actionUpdateTicket } from "@/server/actions";
import { moneyLabel } from "@/server/format";
import { can } from "@/server/perms";
import { isUuid } from "@/server/repair-rules";
import { listLeases, listTicketFilters, listTicketProperties, listTickets } from "@/server/queries";
import { displaySampleName } from "@/server/sandbox-data";
import { getSession } from "@/server/session";
import { Suspense } from "react";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { dailyOpsPanelEnabledForOrg } from "@/server/b057-daily-ops-flags";
import { RepairsV3Page } from "@/components/v3/m/tickets/ops-page";
import { RepairsLoading } from "@/components/v3/m/tickets/ops";
import { StaffRepairForm } from "@/components/v3/m/tickets/new-repair-form";
import { actionStaffRepair } from "@/server/staff-visit-actions";
import { leaseTenants, staffAnswerFormOn } from "@/server/staff-visit-answer";
import { pageBrandV4 } from "@/server/brand-v4";
import { StaffRepairNewFrame, StaffRepairNewV4 } from "@/components/v4/staff-repair-new";

export const dynamic = "force-dynamic";

export default async function TicketsPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; property?: string; unit?: string; room?: string; filter?: string; panel?: string; ticket?: string; failed?: string; note?: string; new?: string }>;
}) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  const brandV3 = await brandV3EnabledForOrg(session.orgId);
  // B-057 S2: ?new=1 (幫租客新增報修) keeps the full page with its #new-ticket create form.
  if (brandV3 && await dailyOpsPanelEnabledForOrg(session.orgId, { v3: async () => brandV3 }) && (await searchParams).new !== "1") {
    const raw = await searchParams;
    const params = { filter: raw.filter, panel: raw.panel, ticket: raw.ticket, failed: raw.failed, note: raw.note };
    // eslint-disable-next-line @next/next/no-css-tags
    return <><link rel="stylesheet" href="/brand/v3/ops-list.css" /><link rel="stylesheet" href="/brand/v3/ops-drawer.css" /><Suspense key={raw.filter ?? ""} fallback={<RepairsLoading locale={session.locale} />}><RepairsV3Page session={session} params={params} /></Suspense></>;
  }
  const t = makeT(session.locale);
  const params = await searchParams;
  // Brand 4.0: 新增報修 is a page of its own, without the old list. While tenant_visit is OFF the page below stays.
  if (params.new === "1" && await pageBrandV4(session.orgId)) {
    if (!can(session, "tickets.update")) return <StaffRepairNewFrame locale={session.locale}><p>{t("i_repair_readonly_role")}</p></StaffRepairNewFrame>;
    if (await staffAnswerFormOn(session)) {
      const [leases, tenants] = await Promise.all([listLeases(session), leaseTenants(session)]);
      return <StaffRepairNewFrame locale={session.locale}><StaffRepairNewV4 requestId={globalThis.crypto.randomUUID()} locale={session.locale} action={actionStaffRepair}
        leases={leases.map((lease) => ({ id: lease.id, label: `${displaySampleName(lease.tenant)} · ${displaySampleName(lease.place)}`, tenants: tenants[lease.id] ?? [] }))} /></StaffRepairNewFrame>;
    }
  }
  const propertyId = params.property && isUuid(params.property) ? params.property : "";
  const requestedUnit = params.unit && isUuid(params.unit) ? params.unit : "";
  const requestedRoom = params.room && isUuid(params.room) ? params.room : "";
  const [leases, properties, filters] = await Promise.all([
    listLeases(session),
    listTicketProperties(session),
    listTicketFilters(session),
  ]);
  const units = propertyId ? filters.units.filter((unit) => unit.property_id === propertyId) : filters.units;
  const unitId = units.some((unit) => unit.id === requestedUnit) ? requestedUnit : "";
  const rooms = filters.rooms.filter((room) => {
    if (unitId) return room.unit_id === unitId;
    if (propertyId) return room.property_id === propertyId;
    return true;
  });
  const roomId = rooms.some((room) => room.id === requestedRoom) ? requestedRoom : "";
  const tickets = await listTickets(session, {
    propertyId: propertyId || null,
    unitId: unitId || null,
    roomId: roomId || null,
  }, brandV3);
  const canWrite = can(session, "tickets.update");
  const readonly = t("i_repair_readonly_role");
  // MGT-205: with tenant_visit ON too, the form asks whose repair it is and whether the tenant will be home.
  const tenants = brandV3 && canWrite && await staffAnswerFormOn(session) ? await leaseTenants(session) : null;
  return (
    <>
      <PageHeader title={t("i_repair_page")} />
      <ErrorBanner t={t} error={params.error} />
      <form method="get" className="row" style={{ marginBottom: 12 }} data-testid="repair-property-filter">
        <select
          className="inp"
          name="property"
          defaultValue={propertyId}
          aria-label={t("i_repair_filter")}
          data-testid="repair-filter-property"
        >
          <option value="">{t("i_repair_all")}</option>
          {properties.map((property) => (
            <option key={property.id} value={property.id}>
              {property.name}
            </option>
          ))}
        </select>
        <select className="inp" name="unit" defaultValue={unitId} aria-label={t("i_expense_unit")} data-testid="repair-filter-unit">
          <option value="">{t("i_expense_all")}</option>
          {units.map((unit) => (
            <option key={unit.id} value={unit.id}>
              {unit.label}
            </option>
          ))}
        </select>
        <select className="inp" name="room" defaultValue={roomId} aria-label={t("i_room_no")} data-testid="repair-filter-room">
          <option value="">{t("i_expense_all")}</option>
          {rooms.map((room) => (
            <option key={room.id} value={room.id}>
              {displaySampleName(room.unit_label)} · {displaySampleName(room.label)}
            </option>
          ))}
        </select>
        <button className="btn sm" type="submit" data-testid="repair-filter-apply">
          {t("i_repair_filter")}
        </button>
      </form>
      <div className="grid2">
        <div className="card">
          <table className="t rf">
            <tbody>
              {tickets.map((ticket) => (
                <tr key={ticket.id} data-testid={`ticket-row-${ticket.number}`}>
                  <td>
                    <b>
                      <Link href={`/m/tickets/${ticket.id}`} data-testid={`ticket-open-${ticket.number}`}>
                        #{ticket.number} {ticket.title}
                      </Link>
                    </b>
                    <div className="small muted">
                      {displaySampleName(ticket.place)} · {t(REPAIR_CAT_KEY[ticket.category] ?? "i_cat_other")}
                      {brandV3 ? ` · ${displaySampleName(ticket.vendor_name ?? "") || "—"}` : ticket.vendor_name ? ` · ${ticket.vendor_name}` : ""}
                      {ticket.scheduled_on ? ` · ${ticket.scheduled_on}` : ""}
                    </div>
                    {ticket.final_cost ? (
                      <div className="small">{moneyLabel(ticket.final_cost, ticket.currency || "TWD", session.locale)}</div>
                    ) : null}
                    <form action={canWrite ? actionUpdateTicket : undefined} className="row" style={{ marginTop: 6 }}>
                      <input type="hidden" name="ticketId" value={ticket.id} />
                      <select className="inp" name="status" defaultValue={ticket.status} disabled={!canWrite}>
                        {["open", "triaged", "in_progress", "on_hold", "resolved", "closed"].map((status) => (
                          <option key={status} value={status}>
                            {t(statusKey(status))}
                          </option>
                        ))}
                      </select>
                      <input className="inp" name="note" placeholder={t("i_note")} disabled={!canWrite} />
                      <button
                        className="btn sm"
                        type="submit"
                        disabled={!canWrite}
                        aria-disabled={!canWrite}
                        title={canWrite ? undefined : readonly}
                        data-testid={canWrite ? "ticket-update" : "ticket-update-disabled"}
                      >
                        {t("i_update")}
                      </button>
                    </form>
                  </td>
                  <td data-label={t("i_status")}>
                    <span className={`chip ${statusClass(ticket.status)}`}>{t(statusKey(ticket.status))}</span>
                  </td>
                </tr>
              ))}
              {tickets.length === 0 ? (
                <tr>
                  <td data-testid="repair-empty">
                    <ManagementEmptyState session={session} page="TIX" />
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        {tenants ? <>
          {/* eslint-disable-next-line @next/next/no-css-tags */}
          <link rel="stylesheet" href="/brand/v3/ticket-visit.css" />
          <StaffRepairForm requestId={globalThis.crypto.randomUUID()} locale={session.locale} action={actionStaffRepair} outline={tickets.length === 0}
            leases={leases.map((lease) => ({ id: lease.id, label: `${displaySampleName(lease.tenant)} · ${displaySampleName(lease.place)}`, tenants: tenants[lease.id] ?? [] }))} />
        </> : <form id="new-ticket" className="card pad" action={canWrite ? actionTicket : undefined}>
          <input type="hidden" name="returnTo" value="staff" />
          <div className="fg">
            <label className="f">{t("i_select_lease")}</label>
            <select className="inp" name="leaseId" defaultValue="" disabled={!canWrite}>
              <option value="">{t("i_choose")}</option>
              {leases.map((lease) => (
                <option key={lease.id} value={lease.id}>
                  {displaySampleName(lease.tenant)} · {displaySampleName(lease.place)}
                </option>
              ))}
            </select>
          </div>
          <div className="fg">
            <label className="f">{t("i_category")}</label>
            <select className="inp" name="category" defaultValue="" disabled={!canWrite}>
              <option value="">{t("i_choose")}</option>
              {REPAIR_CATS.map((cat) => (
                <option key={cat} value={cat}>
                  {t(REPAIR_CAT_KEY[cat])}
                </option>
              ))}
            </select>
          </div>
          <div className="fg">
            <label className="f">{t("i_title")}</label>
            <input className="inp" name="title" placeholder={t("i_ph_title")} defaultValue="" disabled={!canWrite} />
          </div>
          <div className="fg">
            <label className="f">{t("i_description")}</label>
            <textarea className="inp" name="description" defaultValue="" disabled={!canWrite} />
          </div>
          <button
            className={tickets.length === 0 ? "btn" : "btn pri"}
            type="submit"
            disabled={!canWrite}
            aria-disabled={!canWrite}
            title={canWrite ? undefined : readonly}
            data-testid={canWrite ? "ticket-create" : "ticket-create-disabled"}
          >
            {t("i_repair_file_for_tenant")}
          </button>
          {canWrite ? null : <p className="tiny muted">{readonly}</p>}
        </form>}
      </div>
    </>
  );
}
