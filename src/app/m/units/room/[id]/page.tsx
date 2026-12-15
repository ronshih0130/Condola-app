import { mgt178RoomPage } from "@/components/v3/m/properties/room-host";
import { roomInviteEnabledForOrg } from "@/server/room-invite";
import { brandProperty } from "@/server/b3-property";
import { propertyDetail } from "@/server/queries";
import { readMgt172RoomRows } from "@/server/mgt172-room-rows";
import { Mgt172RoomRows } from "@/components/v3/m/properties/room-rows";
import {brandV3EnabledForOrg} from '@/server/brand-v3';
import {ArchiveEntryV3} from '@/components/v3/m/archive/controls';
import {archiveScope} from '@/server/record-archive';
import { requireCurrentConsent } from "@/server/consent-gate";
import { notFound, redirect } from "next/navigation";
import { ArchiveEntry } from "@/components/record-archive-entry";
import { archiveView } from "@/server/record-archive";
import { makeT } from "@/i18n";
import { SpaceForm } from "@/components/space-form";
import { SpaceRepairs } from "@/components/space-repairs";
import { ErrorBanner, PageHeader } from "@/components/ui";
import { actionUpdateSpace } from "@/server/actions";
import { majorField } from "@/server/portfolio";
import { listOwners, listProperties, spaceEditor, spaceRepairs } from "@/server/queries";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";

export default async function EditRoomPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  await requireCurrentConsent(undefined, "page");
  const { id } = await params;
  const query = await searchParams;
  const session = await getSession();
  const v3=await brandV3EnabledForOrg(session.orgId);
  const t = makeT(session.locale);
  const archivedView = await archiveView(session,{kind:"room",id});
  if (archivedView.state !== "ready") notFound();
  if (archivedView.observed.archivedAtUtc || archivedView.observed.inherited.length) redirect(`/m/archive/room/${id}`);
  if (v3) { const room = await mgt178RoomPage(session, "room", id, query); if (room) return room; }
  const [space, properties, repairs] = await Promise.all([
    spaceEditor(session, "room", id),
    listProperties(session),
    spaceRepairs(session, { roomId: id }, v3),
  ]);
  if (!space) notFound();
  const owners = await listOwners(session, space.propertyId);
  const propertyName = properties.find((property) => property.id === space.propertyId)?.name ?? "";
  let roomRows;
  if (v3 && await roomInviteEnabledForOrg(session.orgId)) {
    const data = await brandProperty(session,space.propertyId);
    const detail = data.state === "ready" ? await propertyDetail(session,space.propertyId) : null;
    if (data.state === "ready" && detail) roomRows = await readMgt172RoomRows(session,{...data,rows:data.rows.filter(row=>row.id===id)},detail);
  }
  return (
    <>
      {/* eslint-disable-next-line @next/next/no-css-tags */}
      {v3&&<link rel="stylesheet" href="/brand/v3/archive.css"/>}
      <PageHeader title={t("i_space_edit")} crumb={t("i_units_title")} actions={v3 ? <ArchiveEntryV3 refValue={{kind:"room",id}} scope={archiveScope(session)} locale={session.locale} role={session.role}/> : <ArchiveEntry refValue={{kind:"room",id}} locale={session.locale} />} />
      <ErrorBanner t={t} error={query.error} />
      {roomRows && <>
        {/* eslint-disable-next-line @next/next/no-css-tags */}
        <link rel="stylesheet" href="/brand/v3/property.css"/>
        {/* eslint-disable-next-line @next/next/no-css-tags */}
        <link rel="stylesheet" href="/brand/v3/invite-card.css"/>
        <Mgt172RoomRows data={roomRows} locale={session.locale}/>
      </>}
      <SpaceForm
        action={actionUpdateSpace}
        spaceId={space.id}
        lockProperty
        lockKind
        propertyName={propertyName}
        properties={properties.map((property) => ({ id: property.id, name: property.name }))}
        owners={owners}
        defaults={{
          propertyId: space.propertyId,
          ownerContactId: space.ownerContactId ?? "",
          kind: "room",
          floor: space.floor,
          roomLabel: space.roomLabel,
          roomType: space.roomType,
          area: space.area,
          rent: majorField(space.rentMinor, space.currency),
          electricityMethod: space.electricityMethod,
          ratePerKwh: space.ratePerKwh,
          rateCapReason: space.rateCapReason,
          taipowerKwh: space.taipowerKwh,
          taipowerAmount: majorField(space.taipowerAmountMinor, space.currency),
          notes: space.notes,
        }}
      />
      <SpaceRepairs
        brandV3={v3}
        t={t}
        locale={session.locale}
        repairs={repairs}
        href={`/m/tickets?property=${space.propertyId}&room=${space.id}`}
      />
    </>
  );
}
