import React from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "../../../../i18n";
import { propertyCopy } from "../../../../i18n/lanes/brand-v3-property";
import { brandV3NavigationCopy } from "../../../../i18n/lanes/brand-v3";
import { mgt178Copy } from "../../../../i18n/lanes/brand-v3-mgt178";
import { mgt169Copy } from "../../../../i18n/lanes/brand-v3-mgt169";
import { moneyLabel } from "../../../../server/format";
import { displaySampleName } from "../../../../server/sandbox-data";
import { taipeiDate } from "../../../../lib/b071-renewal-ui";
import type { Urgency } from "./overview-rules";
import { MoneyUnreadLine, UrgentLine } from "./urgent-line";
import { Mgt172RoomRows, type Mgt172Rooms } from "./room-rows";
import { NextTenantCard, RoomLeaseLines } from "./next-tenant";
import type { NextTenant } from "../../../../server/next-tenant";
import { mgt172RoomPlace } from "./room-row-rules";
import { Mgt178RoomFacts, type Mgt178Fact, type Mgt178Option } from "./room-facts";
import {
  electricityChoices, electricityWay, inheritedWay, markedInRent, MGT178_ROOM_TYPES, roomLine1, roomLine2, showsListPrice,
  type Mgt178Kind, type Mgt178Lease, type Mgt178Neighbour, type Mgt178Values, type Mgt178Way,
} from "./room-page-rules";
import type { Mgt178Space } from "../../../../server/mgt178-room";

export type Mgt178Model = {
  /** The MGT-172 projection of this room only; absent when the row reader returns none (see room-host.tsx). */
  space: Mgt178Space; rows?: Mgt172Rooms;
  /** While the present lease has a recorded move-out day and no other follows. */ next?: NextTenant;
  lease: Mgt178Lease | null;
  /** Who comes next while the present tenant is there, and the last tenant who has left (MGT-202-AC5c). */ nextLease?: Mgt178Neighbour; former?: Mgt178Neighbour;
  /** What a tenant before them still owes, when they owe nothing. */ earlier?: { leaseId: string; owed: string; reported?: true };
  /** MGT-231: the tenant of `lease` has left; also known when there are no rows (room_invite_v1 off). */
  tenantLeft?: true; urgency?: Urgency; units: number; today: string;
  /** The room rows' money gate (rows.money, else mgt178MoneyAllowed with the live role). */
  money: boolean; editable: boolean; repairsHref?: string;
};
export type Mgt178Query = Record<string, string | undefined>;

export function mgt178Title(space: Pick<Mgt178Space, "kind" | "label">, locale: Locale) {
  return displaySampleName(space.label.trim()) || propertyCopy(locale).whole;
}

/** The room's own row. After a move-out the next tenant's part below carries the invited people and both buttons (AC5e), so the row doesn't repeat
 * them (`offered`). What the former tenant owes or has reported stands on their own line, never without its link. */
export function mgt178Row(model: Mgt178Model) {
  const offered = !!model.tenantLeft && !!model.next, found = model.rows?.rows.find(item => item.id === model.space.id);
  return { offered, row: found && { ...found, owed: undefined, ...(offered ? { invite: undefined, inviteAvailable: false, tenantHref: undefined } : {}) } };
}
/** What the page says, once for both looks. Pure. */
export function mgt178Parts(model: Mgt178Model, locale: Locale) {
  const { space, lease } = model;
  const t = makeT(locale), p = propertyCopy(locale);
  const title = mgt178Title(space, locale);
  const property = displaySampleName(space.propertyName);
  const unit = displaySampleName(space.unitLabel.trim()) || p.whole;
  const { row, offered } = mgt178Row(model);
  const line1 = roomLine1({ kind: space.kind, place: title, lease: model.tenantLeft ? null : lease, invite: row?.invite, today: model.today, locale });
  const line2 = roomLine2(model.urgency, row);
  // MGT-178-AC3: 月租 (list price) only without a lease that has not ended, and only with the rows' money gate.
  const showRent = model.money && showsListPrice(lease?.status ?? row?.leaseStatus ?? null);
  const twoUnits = model.units >= 2;
  const propertyHref = `/m/properties/${encodeURIComponent(space.propertyId)}`;
  const ping = t("s_dc646cb");
  const roomType = space.roomType ? (p as unknown as Record<string, string>)[space.roomType] ?? null : null;
  const c178 = mgt178Copy(locale), words = c178.electricity, followed = space.kind === "room" ? inheritedWay(space) : null, wayName = (way: Mgt178Way | null) => way && (way === "meter" && space.kind !== "room" ? words.reading : words[way]);
  const facts: Mgt178Fact[] = [
    ...(twoUnits ? [{ key: "unit", label: t("i_unit_label"), value: unit }] : []),
    ...(space.kind === "room" ? [{ key: "roomType", label: t("i_room_type"), value: roomType }] : []),
    { key: "area", label: t("i_area_ping"), value: space.area ? `${Number(space.area)} ${ping}` : null },
    ...(showRent ? [{ key: "rent", label: t("i_rent_label"), value: space.rentMinor ? moneyLabel(space.rentMinor, space.currency, locale) : null }] : []),
    { key: "electricity", label: t("i_elec_method"), value: wayName(electricityWay(space)) },
    // Only when there is something to say: what the room follows from its home, and what the import marked.
    ...(followed ? [{ key: "electricityHome", label: c178.electricityHome, value: wayName(followed) }] : []),
    ...(markedInRent(space) ? [{ key: "electricityImported", label: c178.electricityImported, value: words.included }] : []),
    { key: "floor", label: t("i_floor"), value: space.floor?.trim() || null },
    { key: "notes", label: t("i_note"), value: space.notes?.trim() || null },
  ];
  const values: Mgt178Values = {
    label: space.label, roomType: space.roomType ?? "", area: space.area ? String(Number(space.area)) : "",
    rent: showRent && space.rentMinor ? String(BigInt(space.rentMinor) / BigInt(100)) : "", electricity: space.electricity ?? "",
    notes: space.notes ?? "", rate: space.rate ? String(Number(space.rate)) : "", rateReason: space.rateReason ?? "",
  };
  const roomTypes: Mgt178Option[] = [...MGT178_ROOM_TYPES, ...(space.roomType && !(MGT178_ROOM_TYPES as readonly string[]).includes(space.roomType) ? [space.roomType] : [])]
    .map(value => ({ value, label: (p as unknown as Record<string, string>)[value] ?? value }));
  const electricity: Mgt178Option[] = electricityChoices(space.kind, space).map(({ value, way }) => ({ value, label: wayName(way) ?? value }));
  return { title, property, unit, row, offered, line1, line2, twoUnits, propertyHref, facts, values, showRent, roomTypes, electricity };
}

/** MGT-178-AC1…AC3, AC5, AC6: the page body. Pure, so the roles and states are unit-tested. */
export function Mgt178RoomView({ model, locale, query = {}, archiveEntry, auditHistory, canAudit = false }: {
  model: Mgt178Model; locale: Locale; query?: Mgt178Query; archiveEntry?: React.ReactNode; auditHistory?: React.ReactNode; canAudit?: boolean;
}) {
  const { space, rows, editable } = model;
  const t = makeT(locale), nav = brandV3NavigationCopy(locale);
  const { title, property, unit, row, offered, line1, line2, twoUnits, propertyHref, facts, values, showRent, roomTypes, electricity } = mgt178Parts(model, locale);
  const more = (editable && archiveEntry) || (canAudit && auditHistory) || model.repairsHref;
  return <section className="v3-property mgt178-room" data-testid="mgt178-room" data-kind={space.kind}>
    <p className="mgt178-crumb" data-testid="mgt178-crumb"><Link href="/m/properties">{nav.properties}</Link> › <Link href={propertyHref}>{property}</Link> › <span>{title}</span></p>
    <header className="v3-property-lead v3-property-overview-head">
      <h1 data-testid="mgt178-title">{title}</h1>
      {more && <details className="v3-property-more" data-testid="mgt178-more" open={query.audit ? true : undefined}>
        <summary className="btn">{nav.more}</summary>
        <div className="v3-property-menu">
          {editable && archiveEntry}
          {canAudit && auditHistory && <details className="v3-property-history" open={query.audit ? true : undefined}>
            <summary>{mgt169Copy(locale).history}</summary><div className="v3-property-audit">{auditHistory}</div>
          </details>}
          {model.repairsHref && <Link href={model.repairsHref} data-testid="mgt178-repairs">{t("i_repair_history")}</Link>}
        </div>
      </details>}
      <p className="muted v3-property-address" data-testid="mgt178-property"><Link href={propertyHref}>{twoUnits ? `${property}・${unit}` : property}</Link></p>
      {line1 && <p className="mgt178-line1" data-testid="mgt178-line1">{line1}</p>}
      {rows?.moneyUnread && <MoneyUnreadLine locale={locale} />}
      {line2 && <UrgentLine item={line2} month={rows?.month ?? ""} locale={locale} />}
    </header>
    {/* MGT-178-AC2: the room's own MGT-172 row, unchanged, with no card heading and no row click. */}
    {rows && row && <Mgt172RoomRows data={{ ...rows, manage: rows.manage && !offered, rows: [row] }} locale={locale} heading={false} />}
    <RoomLeaseLines next={model.nextLease} former={model.former} earlier={model.earlier} currency={space.currency} money={model.money} locale={locale} />
    {model.next && <NextTenantCard next={model.next} targetId={space.id} place={mgt172RoomPlace(space.propertyName, space.unitLabel, space.label)} locale={locale} />}
    <Mgt178RoomFacts locale={locale} kind={space.kind} id={space.id} facts={facts} values={values} showRent={showRent}
      editable={editable} roomTypes={roomTypes} electricity={electricity} unitElectricity={space.unitElectricity} openOn={query.edit === "roomType" ? "roomType" : undefined} />
  </section>;
}

/** G-LOAD and G-ERR, with the property page's approved words. */
export function Mgt178RoomLoading({ locale }: { locale: Locale }) {
  const c = propertyCopy(locale);
  return <section className="v3-property mgt178-room" aria-busy="true" aria-label={c.loading}>
    <p role="status">{c.loading}</p><div className="v3-property-skeleton" aria-hidden="true" />
  </section>;
}
export function Mgt178RoomError({ locale, href }: { locale: Locale; href: string }) {
  const c = propertyCopy(locale);
  return <section className="v3-property mgt178-room" data-testid="mgt178-error"><div role="alert"><p>{c.failed}</p>
    {/* A plain navigation forces a fresh read. */}
    <a className="btn" href={href}>{c.retry}</a></div></section>;
}

export function mgt178Href(kind: Mgt178Kind, id: string) {
  return `/m/units/${kind === "room" ? "room" : "whole"}/${encodeURIComponent(id)}`;
}
export const mgt178Today = () => taipeiDate(new Date());
