import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { readMgt175List } from "@/server/mgt175-lists";
import { Suspense } from "react";
import { Mgt175List, Mgt175ListLoading } from "@/components/v3/m/lists/list";
import { ManagementEmptyState } from "@/components/management-empty-state";
import { staffInviteVisible, staffInviteEntries, staffInvitePath, staffRoomInviteEntries, staffRoomInvitePath } from "@/server/b040-staff-ui";
import { staffInviteCopy } from "@/i18n/staff-invite";
import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "@/components/link";
import { archiveCopy } from "@/i18n/record-archive";
import { makeT } from "@/i18n";
import { ListPager, ListSearch, listSummary } from "@/components/list-search";
import { PageHeader } from "@/components/ui";
import { moneyLabel } from "@/server/format";
import { can } from "@/server/perms";
import { searchSpaces } from "@/server/queries";
import { displaySampleName } from "@/server/sandbox-data";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";

export default async function UnitsPage({ searchParams }: { searchParams: Promise<{ q?: string; page?: string }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  const raw = await searchParams;
  if (await brandV3EnabledForOrg(session.orgId)) {
    const v4 = await (await import("@/server/brand-v4")).pageBrandV4(session.orgId);
    // Brand 4.0 makes a unit on its property's page, not on /m/units/new (hub wave2/NOTES.md, 3).
    async function UnitsV4Body() {
      const [{ UnitsListV4 }, { EMPTY_ACTIONS, resolveEmptyCta }, { readSetupStep }] = await Promise.all([import("@/components/v4/units-list"), import("@/lib/empty-cta"), import("@/server/onboarding-progress")]);
      const data = await readMgt175List(session, "units"), setup = data.state === "ready" && !data.rows.length && !raw.q ? await readSetupStep(session) : null;
      return <UnitsListV4 data={data} locale={session.locale} params={raw} empty={setup ? resolveEmptyCta({ page: "UNIT", setup, can: key => setup.permissions.includes(key), pageAction: { ...EMPTY_ACTIONS.unit, href: "/m/properties" } }) : undefined} />;
    }
    async function UnitsV3Body() {
      return <Mgt175List kind="units" data={await readMgt175List(session,"units")} locale={session.locale} params={raw} canCreate={can(session,"props.edit")} emptyContent={<ManagementEmptyState session={session} page="UNIT"/>}/>;
    }
    return <><link rel="stylesheet" href="/brand/v3/mgt175.css" /><Suspense key={`${(raw as {tab?:string}).tab ?? "all"}:${raw.q ?? ""}:${raw.page ?? ""}`} fallback={<Mgt175ListLoading locale={session.locale}/>}>{v4 ? <UnitsV4Body/> : <UnitsV3Body/>}</Suspense></>;
  }
  const t = makeT(session.locale);
  const result = await searchSpaces(session, raw);
  const { rows, q, page, hasNext, total, from, to } = result;
  const summary = listSummary(t, result);
  const inviteVisible = await staffInviteVisible(session);
  const inviteEntries = inviteVisible ? await staffInviteEntries(session, rows) : [];
  // B-102 room admission is brand-v3 gated; preserve the older unit fallback when that flag is OFF.
  const roomRows = rows.filter(row => row.kind === "room");
  const roomInvites = inviteVisible && roomRows.length ? await staffRoomInviteEntries(session, roomRows) : [];
  const roomInvitePaths = new Map(roomInvites.map(entry => [entry.rowId, staffRoomInvitePath(entry.roomId)]));
  const inviteCopy = staffInviteCopy(session.locale);
  const editable = can(session, "props.edit");
  const roomTypeKey: Record<string, string> = {
    whole_home: "i_whole_home",
    suite: "i_room_split",
    shared_bath: "i_shared",
    studio: "i_studio",
    other: "i_other_room",
  };
  return (
    <>
      <PageHeader
        title={t("i_units_title")}
        actions={rows.length > 0 ?
          <><Link className="btn" href="/m/archive">{archiveCopy(session.locale).entry}</Link>{editable ? (
            <Link className="btn pri" href="/m/units/new" data-testid="new-space">
              + {t("i_space_new")}
            </Link>
          ) : null}</> : null
        }
      />
      <div className="card">
        <ListSearch action="/m/units" q={q} label={t("i_search")} placeholder={t("i_search_ph_units")} clearLabel={t("i_search_clear")} />
        {rows.length === 0 ? <ManagementEmptyState session={session} page={q || page > 1 ? "SRCH" : "UNIT"} actionHref={q || page > 1 ? "/m/units" : undefined} /> : (
        <table className="t rf" data-testid="space-list">
          <thead>
            <tr>
              <th>{t("i_property_name")}</th>
              <th>{t("i_space_kind")}</th>
              <th>{t("i_floor_unit")}</th>
              <th>{t("i_room_no")}</th>
              <th>{t("i_room_type")}</th>
              <th>{t("i_area_ping")}</th>
              <th>{t("i_base_rent")}</th>
              <th>{t("i_owner")}</th>
              <th>{t("i_elec_method")}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={`${row.kind}-${row.id}`} data-testid={`space-row-${row.floor}-${row.room_label ?? "unit"}`}>
                <td>
                  <Link href={`/m/properties/${row.property_id}`}>{displaySampleName(row.property_name)}</Link>
                </td>
                <td data-label={t("i_space_kind")}>{row.kind === "room" ? t("i_space_room") : t("i_space_whole")}</td>
                <td data-label={t("i_floor_unit")}>{displaySampleName(row.floor)}</td>
                <td data-label={t("i_room_no")}>{row.room_label ? displaySampleName(row.room_label) : "—"}</td>
                <td data-label={t("i_room_type")}>{row.room_type ? t(roomTypeKey[row.room_type] ?? "i_other_room") : "—"}</td>
                <td data-label={t("i_area_ping")}>{row.area_value || "—"}</td>
                <td className="num" data-label={t("i_base_rent")}>
                  {row.base_rent_minor ? moneyLabel(Number(row.base_rent_minor), row.currency, session.locale) : "—"}
                </td>
                <td data-label={t("i_owner")}>{row.owner_name ? displaySampleName(row.owner_name) : "—"}</td>
                <td data-label={t("i_elec_method")}>
                  {row.electricity_method === "submeter"
                    ? t("i_elec_submeter")
                    : row.electricity_method === "by_reading"
                      ? t("i_elec_reading")
                      : row.electricity_method === "shared"
                        ? t("i_elec_shared")
                        : row.electricity_method === "tenant_direct"
                          ? t("i_elec_direct")
                          : "—"}
                </td>
                <td className="r">
                  {inviteEntries.filter(entry => entry.rowId === row.id).map(entry => (
                    <span key={entry.unitId} data-testid="staff-invite-entry">
                      <a className="btn sm" href={roomInvitePaths.get(entry.rowId) ?? staffInvitePath(entry.unitId)}>{inviteCopy.text("invite")}</a>{" "}
                    </span>
                  ))}
                  {editable ? (
                    <Link className="btn sm" href={row.kind === "room" ? `/m/units/room/${row.id}` : `/m/units/whole/${row.id}`}>
                      {t("i_edit")}
                    </Link>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        )}
      </div>
      <ListPager
        path="/m/units"
        q={q}
        page={page}
        hasNext={hasNext}
        prevLabel={t("i_search_prev")}
        nextLabel={t("i_search_next")}
        summary={summary}
        total={total}
        from={from}
        to={to}
      />
    </>
  );
}
