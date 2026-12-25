import { Fragment, Suspense, type ComponentProps, type ReactNode } from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "@/i18n";
import { brandV3NotificationsCopy } from "@/i18n/lanes/brand-v3-notifications";
import { monthCloseCopy } from "@/i18n/lanes/brand-v3-close";
import { renewalV3Copy } from "@/i18n/lanes/brand-v3-renewal";
import { leasesCopy } from "@/i18n/lanes/brand-v3-leases";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { centerCopy } from "@/i18n/lanes/notification-center";
import { mgt169Copy } from "@/i18n/lanes/brand-v3-mgt169";
import { mgt172Copy } from "@/i18n/lanes/brand-v3-mgt172";
import { mgt173Copy } from "@/i18n/lanes/brand-v3-mgt173";
import { mgt175Copy } from "@/i18n/lanes/brand-v3-mgt175";
import { propertyCopy } from "@/i18n/lanes/brand-v3-property";
import { sharedMeterCopy } from "@/i18n/lanes/brand-v3-shared-meter";
import { brandV4PropertyCopy } from "@/i18n/lanes/brand-v4-property";
import { taipeiDate } from "@/lib/b071-renewal-ui";
import { coownedMissing } from "@/server/mgt176-copy";
import { mgt179OpenUnits } from "@/server/mgt179-room-new-rules";
import { can, noPermHref } from "@/server/perms";
import { displaySampleName } from "@/server/sandbox-data";
import type { Session } from "@/server/types";
import { ErrorBanner } from "../ui";
import { PropertyCreatedToast } from "../v3/m/properties/created-toast";
import { PropertyLegacyForms } from "../v3/m/properties/legacy-controls";
import { missingPropertyItems, propertySummary, propertyUrgency } from "../v3/m/properties/overview-rules";
import { PropertyV3Page, type PropertyQuery } from "../v3/m/properties/page";
import type { PropertyView } from "../v3/m/properties/property";
import type { RoomUrgency } from "../v3/m/properties/overview-rules";
import { mgt178RoomHrefs } from "../v3/m/properties/room-page-rules";
import { MoneyUnreadLine, UrgentLine } from "../v3/m/properties/urgent-line";
import { MenuV4 } from "./menu";
import { PropertyAddRoomV4 } from "./property-add-room";
import { PropertyRoomsV4 } from "./property-rooms";
import { floorPlan, roomCells, roomPanels, todoRows } from "./property-rules";
import { readPropertyTodos } from "./property-todo";
import { PropertyTodosV4 } from "./property-todos";

type View = ComponentProps<typeof PropertyView>;
const Frame = ({ children, after }: { children: ReactNode; after?: ReactNode }) => <><div className="b4"><div className="b4-region"><section className="b4-property" data-testid="property-v4">{children}</section></div></div>{after}</>;

export function PropertyLoadingV4({ locale }: { locale: Locale }) {
  const c = propertyCopy(locale);
  return <Frame><div aria-busy="true" aria-label={c.loading}><p className="sr-only" role="status">{c.loading}</p><div className="b4-sk" aria-hidden="true"><i /><i /><i /><i /></div></div></Frame>;
}

/** The kept dialogs still use their 3.0 sheets; the 3.0 fallback of PropertyV4Page needs them too. */
export function PropertyRouteV4(props: { session: Session; id: string; query: PropertyQuery }) {
  // eslint-disable-next-line @next/next/no-css-tags
  return <><link rel="stylesheet" href="/brand/v3/property.css" /><link rel="stylesheet" href="/brand/v3/archive.css" /><link rel="stylesheet" href="/brand/v3/invite-card.css" />
    <Suspense key={props.id} fallback={<PropertyLoadingV4 locale={props.session.locale} />}><PropertyV4Page {...props} /></Suspense></>;
}

/** The reads, permission checks and flags stay in the 3.0 page; 4.0 only draws what that page would have drawn. An
 * archived property, or a company without the room rows (MGT-172), keeps the 3.0 page. */
export async function PropertyV4Page(props: { session: Session; id: string; query: PropertyQuery }) {
  const view = await PropertyV3Page(props), data = view.props as View;
  if (!propertyFitsV4(data)) return view;
  const todos = data.data.state === "ready" && data.roomRows ? await readPropertyTodos(props.session, data.data, data.roomRows, data.urgencyFacts ?? []) : [];
  return <PropertyV4 {...data} todos={todos} />;
}
export function propertyFitsV4({ data, roomRows, legacy }: View) {
  if (data.state !== "ready") return true;
  // Rooms open the room page here. Someone who may edit leases but not open that page keeps the 3.0 rows and their links.
  return !data.archived && !!roomRows && !!legacy && (!roomRows.manage || can(legacy.session, "props.edit"));
}

/** Brand 4.0 物件頁 (hub first-wave.md 「物件頁」; kit.html 「樓層圖」). */
export function PropertyV4({ data, locale, id, legacy, query = {}, auditHistory, settingsLinks = [], roomRows, urgencyFacts = [], moneyMissing = false, payeeMissing = false, repairHistoryAllowed, advancedMeter = false, electricity, todos = [], now = new Date() }: View & { todos?: RoomUrgency[]; now?: Date }) {
  const c = propertyCopy(locale), t = makeT(locale), c4 = brandV4PropertyCopy(locale), m = moneyPageCopy(locale);
  const base = `/m/properties/${encodeURIComponent(id)}`;
  if (data.state !== "ready" || !roomRows || !legacy) return <Frame><h1 className="b4-h1">{c.title}</h1>
    {data.state === "forbidden" ? <p role="status">{brandV3NotificationsCopy(locale).staffDenied}</p>
      : <div className="b4-empty" role="alert"><p>{c.failed}</p><Link className="b4-btn" href={base}>{c.retry}</Link></div>}</Frame>;

  const { session, detail } = legacy, zh = locale === "zh-TW", name = displaySampleName(data.name), month = roomRows.month ?? "";
  // The same conditions as the 3.0 overview (overview.tsx).
  const editable = session.role !== "accountant" && can(session, "props.edit");
  const canSeeRepairs = (repairHistoryAllowed ?? !noPermHref("/m/tickets", session)) && detail.repairs.length > 0;
  const canSeeAudit = session.role === "admin" && !!auditHistory;
  const canArchive = editable && !!legacy.archiveEntry;
  const owner = data.ownerContactId && data.ownerName ? { contact_id: data.ownerContactId, name: data.ownerName } : null;
  const address = data.addressDisplay ?? detail.property.address_display;
  const missing = missingPropertyItems(data.rows, id, moneyMissing, !owner, !!address), missingCount = missing.length + Number(payeeMissing);
  const urgency = propertyUrgency(data.rows, roomRows, urgencyFacts, missingCount);
  const add = roomRows.addRoom && mgt179OpenUnits(roomRows.addRoom.units).length > 0 ? <PropertyAddRoomV4 data={roomRows.addRoom} locale={locale} /> : null;

  const cells = roomCells(data.rows, roomRows, { locale, today: taipeiDate(now), hrefs: can(session, "props.edit") ? mgt178RoomHrefs(data.rows) : undefined });
  const waiting = todoRows(todos, cells, roomRows, { confirm: monthCloseCopy(locale).confirm, record: renewalV3Copy(locale).record, create: t("s_f426ede"), room: c4.room, lease: t("i_nav_leases") }, locale);
  const panels = roomPanels(name, data.rows, cells, roomRows, waiting, { tenant: t("s_74f19b0"), rent: t("i_rent_label"), due: t("s_876b366"), empty: c4.empty, create: t("s_f426ede"), lease: t("im_go_leases"), room: c4.full, leases: t("i_nav_leases") }, locale);
  const unitCount = new Set([...data.rows.map(row => row.unitId), ...detail.byRoomUnits.map(unit => unit.id)]).size;
  const emptyUnits = detail.byRoomUnits.filter(unit => !data.rows.some(row => row.unitId === unit.id));

  const { occupied, total, counts } = propertySummary(data.rows, roomRows), end = zh ? "。" : ".";
  const [before, pattern] = mgt173Copy(locale).rentSummary.replace("{月}", month).split("{狀態}"), after = pattern.replace(/[,，] …$|，…$/, "");
  const summary = <p key="summary" className="b4-m num" data-testid="b4-property-summary">{c.occupancy.replace("{occupied}", String(occupied)).replace("{rooms}", String(total))}{end}
    {counts.length > 0 && month ? `${zh ? "" : " "}${before}${counts.map(({ status, count }) => `${m[status]}${after.replace("{k}", String(count))}`).join(zh ? "，" : ", ")}${end}` : null}
    {roomRows.moneyUnread ? <span className="b4-st warn" data-testid="money-unread">{zh ? "" : " "}{centerCopy(locale).unknown}</span> : null}</p>;

  const links: ReactNode[][] = [
    [cells.length ? add : null, editable ? <Link href={`${base}/edit`} data-testid="edit-property">{c4.edit}</Link> : null,
      ...settingsLinks.map(link => <Link key={link.href} href={link.href}>{link.label}</Link>),
      advancedMeter ? <Link href={`${base}/shared-meter`} data-testid="property-advanced">{sharedMeterCopy(locale).title}</Link> : null],
    [canSeeRepairs ? <Link href={`/m/tickets?property=${encodeURIComponent(id)}`}>{t("i_repair_history")}</Link> : null,
      canSeeAudit ? <a href="#property-history">{mgt169Copy(locale).history}</a> : null],
    [canArchive ? legacy.archiveEntry : null],
  ].map(group => group.filter(Boolean)).filter(group => group.length);
  const forms = !advancedMeter || (detail.owner && (session.role === "admin" || session.role === "manager"));

  return <Frame after={query.created === "v3" ? <PropertyCreatedToast name={name} /> : null}>
    <header className="b4-ttl">
      <div><Link className="b4-back" href="/m/properties"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>{t("s_e03a6ec")}</Link>
        <h1 className="b4-h1">{name}</h1>{address ? <p className="b4-m">{address}</p> : null}</div>
      {links.length ? <MenuV4 label={c4.manage}>{links.map((group, index) => <Fragment key={index}>{index ? <hr /> : null}{group.map((item, at) => <Fragment key={at}>{item}</Fragment>)}</Fragment>)}</MenuV4> : null}
    </header>
    {query.created === "1" ? <p className="b4-note" role="status" data-testid="property-created">{t("i_created_prop")}</p> : null}
    <ErrorBanner t={t} error={query.error} />
    {roomRows.moneyUnread ? <div className="b4-urgent"><MoneyUnreadLine locale={locale} /></div> : null}
    {waiting.length ? <PropertyTodosV4 rows={waiting} title={m.yours} more={t("i_repair_open")} /> : urgency ? <div className="b4-urgent"><UrgentLine item={urgency} month={month} locale={locale} /></div> : null}
    {cells.length ? <PropertyRoomsV4 cells={cells} floors={floorPlan(cells)} money={roomRows.money} units={unitCount > 1} summary={summary} panels={panels} locale={locale} words={{
      close: t("i_close"), title: t("i_room"), floor: t("i_floor"), list: c4.list, view: c4.view, filter: c4.filter, tenant: t("s_74f19b0"), due: mgt175Copy(locale).due, rent: t("i_rent_label"),
      status: roomRows.money ? mgt172Copy(locale).rentMonth.replace("{month}", month || "—") : c.status,
      all: m.all, overdue: m.overdue, reported: m.reported, ending: c.list.endingSoon, vacant: c.vacant }} />
      : <section className="b4-rooms"><h2 className="b4-h2">{t("i_room")}</h2><div className="b4-empty" role="status" data-testid="empty-UNIT"><p className="b4-say">{t("es_UNIT_title")}</p><p className="b4-m">{t("es_UNIT_reason")}</p>
        {add ? <div className="b4-first">{add}</div> : null}</div></section>}
    {cells.length && emptyUnits.length ? <ul className="b4-m">{emptyUnits.map(unit => <li key={unit.id} data-testid="by-room-unit">{displaySampleName(unit.label)}</li>)}</ul> : null}
    {missingCount ? <section id="property-missing"><h2 className="b4-h2">{leasesCopy(locale).gap} <span className="num">{missingCount}</span></h2>
      <ul className="b4-list b4-gaps">{payeeMissing ? <li><Link className="b4-lk" href={`${base}/financial`}>{coownedMissing}</Link></li> : null}
        {missing.map(item => <li key={item.key}>{editable || item.key === "money" ? <Link className="b4-lk" href={item.href}>{c.tasks[item.key]}</Link> : c.tasks[item.key]}</li>)}</ul></section> : null}
    <section><h2 className="b4-h2">{t("i_sec_property")}</h2><dl className="b4-facts">
      <div><dt>{t("i_owner")}</dt><dd>{owner ? editable ? <Link className="b4-lk" href={`/m/owners/${owner.contact_id}`}>{displaySampleName(owner.name)}</Link> : displaySampleName(owner.name) : c4.empty}</dd></div>
      {address ? null : <div><dt>{t("i_address")}</dt><dd>{c4.empty}</dd></div>}
      <div><dt>{t("s_d2c40b1")}</dt><dd>{t(detail.property.rental_mode === "whole_unit" ? "i_whole_unit" : "i_by_room")}</dd></div>
    </dl></section>
    {electricity ? <div className="b4-keep">{electricity}</div> : null}
    {forms ? <details className="b4-fold" data-testid="property-settings-forms"><summary>{c.settings}</summary><div className="b4-keep">{PropertyLegacyForms(legacy, advancedMeter)}</div></details> : null}
    {canSeeAudit ? <details className="b4-fold" id="property-history" open={query.audit ? true : undefined}><summary>{mgt169Copy(locale).history}</summary><div className="b4-keep">{auditHistory}</div></details> : null}
  </Frame>;
}
