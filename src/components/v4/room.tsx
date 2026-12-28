import React, { Fragment, type ComponentProps, type ReactNode } from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "@/i18n";
import { brandV3NavigationCopy } from "@/i18n/lanes/brand-v3";
import { monthCloseCopy } from "@/i18n/lanes/brand-v3-close";
import { mgt169Copy } from "@/i18n/lanes/brand-v3-mgt169";
import { mgt172Copy } from "@/i18n/lanes/brand-v3-mgt172";
import { mgt173Copy } from "@/i18n/lanes/brand-v3-mgt173";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { propertyCopy } from "@/i18n/lanes/brand-v3-property";
import { renewalV3Copy } from "@/i18n/lanes/brand-v3-renewal";
import { moneyLabel } from "@/server/format";
import { displaySampleName } from "@/server/sandbox-data";
import type { Urgency } from "../v3/m/properties/overview-rules";
import { Mgt178RoomFacts } from "../v3/m/properties/room-facts";
import { mgt178Parts, mgt178Row, type Mgt178Model, type Mgt178RoomView } from "../v3/m/properties/room-page";
import { NextTenantCard, RoomLeaseLines } from "../v3/m/properties/next-tenant";
import { mgt172RentTone, mgt172RoomPlace, mgt172RoomStatus, owedWords, roomDayWord } from "../v3/m/properties/room-row-rules";
import { MoneyUnreadLine, UrgentLine } from "../v3/m/properties/urgent-line";
import { listDate } from "../v3/m/wide-list-format";
import { MenuV4 } from "./menu";
import { RoomInviteButtonV4 } from "./room-invite-button";

type Space = Mgt178Model["space"];
type Go = { label: string; href: string };
/** `solid`: something waits for this person. An outline button is only the way to the page that has the rest. */
export type RoomAct = Go & { solid: boolean } | { invite: true };

const Frame = ({ children, after }: { children: ReactNode; after?: ReactNode }) => <><div className="b4"><div className="b4-region"><section className="b4-property b4-room-page" data-testid="room-v4">{children}</section></div></div>{after}</>;
const Back = ({ space }: { space: Pick<Space, "propertyId" | "propertyName"> }) => <Link className="b4-back" href={`/m/properties/${encodeURIComponent(space.propertyId)}`} data-testid="b4-room-back"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>{displaySampleName(space.propertyName)}</Link>;

export function RoomLoadingV4({ locale, space }: { locale: Locale; space: Space }) {
  const c = propertyCopy(locale);
  return <Frame><div><Back space={space} /></div><div aria-busy="true" aria-label={c.loading}><p className="sr-only" role="status">{c.loading}</p><div className="b4-sk" aria-hidden="true"><i /><i /><i /><i /></div></div></Frame>;
}
export function RoomErrorV4({ locale, space, href }: { locale: Locale; space?: Space; href: string }) {
  const c = propertyCopy(locale);
  return <Frame>{space ? <div><Back space={space} /></div> : null}<div className="b4-empty" role="alert" data-testid="mgt178-error"><p className="b4-say">{c.failed}</p>
    {/* A plain navigation forces a fresh read. */}
    <a className="b4-btn" href={href}>{c.retry}</a></div></Frame>;
}

/** wave5 「房間頁」 2: at most one button, the same first thing to do as the room's panel on the property page, and the
 * other ways out as links. Every address is one the 3.0 row or its urgent line already links to. */
export function roomActs(model: Mgt178Model, line2: Urgency | undefined, words: Record<"confirm" | "record" | "create" | "lease" | "tenant", string>): { act?: RoomAct; links: Go[] } {
  const { row, offered } = mgt178Row(model);
  if (!row || !model.rows?.manage) return { links: [] };
  const lease = row.leaseId ? { label: words.lease, href: `/m/leases/${row.leaseId}` } : undefined;
  const create = !offered && !row.leaseId && !row.leaseStatus ? { label: words.create, href: `/m/leases/new?roomId=${encodeURIComponent(row.id)}${row.invite ? `&tenantId=${encodeURIComponent(row.invite.contactId)}` : ""}` } : undefined;
  const tenant = row.tenantHref ? { label: words.tenant, href: row.tenantHref } : undefined;
  const kind = line2?.kind, to = line2?.href;
  const act: RoomAct | undefined = kind === "reported" && to ? { label: words.confirm, href: to, solid: true }
    : kind === "renewal" && to ? { label: words.record, href: to, solid: true }
    : create && row.invite?.state === "joined" ? { ...create, solid: true }
    : kind === "inviteFailed" && to ? { label: lease ? words.lease : words.tenant, href: to, solid: false }
    : !tenant && row.inviteAvailable && !row.leaseStatus && row.invite?.state !== "pending" ? { invite: true }
    : lease && (kind === "overdue" || row.leaseStatus !== "active" || !model.lease?.tenant) ? { ...lease, solid: false }
    : create && row.invite ? { ...create, solid: false } : undefined;
  const shown = act && "href" in act ? act : undefined;
  // 「去確認」 goes to the lease too, but says what waits there: 「查看租約」 stays beside it.
  return { act, links: [lease, create, tenant].filter(link => !!link).filter(link => link.label !== shown?.label) };
}

/** Brand 4.0 房間頁 (hub wave5 `rm-*`): who lives here, this month, one thing to do, then 房間資料. The reads, the
 * permissions and the sentences are those of the 3.0 page (MGT-178). */
export function RoomV4({ model, locale, query = {}, archiveEntry, auditHistory, canAudit = false }: ComponentProps<typeof Mgt178RoomView>) {
  const { space, rows, editable } = model, t = makeT(locale), c = propertyCopy(locale), m = moneyPageCopy(locale), history = mgt169Copy(locale).history;
  const { title, property, unit, row, line1, line2, twoUnits, facts, values, showRent, roomTypes, electricity } = mgt178Parts(model, locale);
  const { act, links } = roomActs(model, line2, { confirm: monthCloseCopy(locale).confirm, record: renewalV3Copy(locale).record, create: t("s_f426ede"), lease: t("im_go_leases"), tenant: t("s_74f19b0") });
  const day = (text: string) => text.replace(/\b\d{4}-\d{2}-\d{2}\b/g, date => listDate(date, date, true));
  const month = rows?.month ?? "", late = line2 && line2.kind !== "missing" ? line2 : undefined;
  const [before, after] = late ? late.owed ? ["", ` ${owedWords(late.owed, locale)}`] : mgt173Copy(locale)[late.kind].replace("{月}", month).replace("{date}", day(late.date ?? "")).split("{房間}") : [];

  const active = row?.leaseStatus === "active", left = !!row?.tenantLeft, bill = row?.rent?.status, tone = mgt172RentTone(bill);
  const state = row && !active && (row.leaseStatus || (row.invite?.state === "pending" && late?.kind !== "inviteFailed")) ? mgt172RoomStatus(row, locale).status : "";
  const now: { name: string; value: string; tone?: string }[] = [
    ...(state ? [{ name: c.status, value: state, tone: row?.leaseStatus === "pending_signature" ? "warn" : undefined }] : []),
    // Without a lease 月租 is the list price, and that stands under 房間資料, or here while the former lease still keeps it from standing there.
    ...(rows?.money && (row?.leaseStatus || (left && !showRent)) && row ? [{ name: t("i_rent_label"), value: row.rent ? moneyLabel(row.rent.amount, row.rent.currency, locale) : "—" }] : []),
    ...(rows?.money && active ? [{ name: mgt172Copy(locale).rentMonth.replace("{month}", rows.month ?? "—"), value: bill && bill !== "stopped" ? m[bill] : "—", tone: tone === "danger" || tone === "warn" ? tone : undefined }] : []),
  ];

  const menu: ReactNode[][] = [
    [model.repairsHref ? <Link href={model.repairsHref} data-testid="mgt178-repairs">{t("i_repair_history")}</Link> : null, canAudit && auditHistory ? <a href="#room-history">{history}</a> : null],
    [editable && archiveEntry ? archiveEntry : null],
  ].map(group => group.filter(Boolean)).filter(group => group.length);

  return <Frame>
    <header className="b4-ttl">
      <div><Back space={space} /><h1 className="b4-h1" data-testid="mgt178-title">{title}</h1>
        {twoUnits ? <p className="b4-m" data-testid="mgt178-property">{property}・{unit}</p> : null}</div>
      {menu.length ? <MenuV4 label={brandV3NavigationCopy(locale).more}>{menu.map((group, index) => <Fragment key={index}>{index ? <hr /> : null}{group.map((item, at) => <Fragment key={at}>{item}</Fragment>)}</Fragment>)}</MenuV4> : null}
    </header>
    <div className="b4-room-two">
      <div className="b4-room-now">
        {line1 ? <p className="b4-say" data-testid="mgt178-line1">{day(line1)}</p> : null}
        {/* MGT-202-AC5b: the contract's last day above isn't the day the tenant leaves. */}
        {row?.leavesOn && !row.startsOn ? <p className="b4-m" data-testid="b4-room-leaves">{roomDayWord(row, locale)}</p> : null}
        {rows?.moneyUnread ? <div className="b4-urgent"><MoneyUnreadLine locale={locale} /></div> : null}
        {/* Whoever sees no buttons keeps the 3.0 link on the room's name. */}
        {late ? rows?.manage || !late.href ? <p className={`b4-st ${late.tone}`} data-testid="b4-room-late">{before}{displaySampleName(late.label)}{after}</p>
          : <div className="b4-urgent"><UrgentLine item={{ ...late, date: late.date && day(late.date) }} month={month} locale={locale} /></div> : null}
        {now.length ? <dl className="b4-facts" data-testid="b4-room-month">{now.map(fact => <div key={fact.name}><dt>{fact.name}</dt><dd className={fact.tone ? `b4-st ${fact.tone}` : undefined}>{fact.value}</dd></div>)}</dl> : null}
        {act || links.length ? <div className="b4-room-go" data-testid="b4-room-go">
          {!act ? null : "invite" in act ? <RoomInviteButtonV4 targetId={space.id} place={row!.place} callingCode={row!.callingCode} locale={locale} />
            : <Link className={`b4-btn${act.solid ? " pri" : ""}`} href={act.href}>{act.label}</Link>}
          {links.map(link => <Link key={link.label} className="b4-lk" href={link.href}>{link.label}</Link>)}</div> : null}
        <RoomLeaseLines v4 next={model.nextLease} former={model.former} earlier={model.earlier} currency={space.currency} money={model.money} locale={locale} />
        {model.next ? <NextTenantCard v4 filled={!(act && "solid" in act && act.solid)} next={model.next} targetId={space.id} place={mgt172RoomPlace(space.propertyName, space.unitLabel, space.label)} locale={locale} /> : null}
      </div>
      <Mgt178RoomFacts v4 locale={locale} kind={space.kind} id={space.id} facts={facts} values={values} showRent={showRent}
        editable={editable} roomTypes={roomTypes} electricity={electricity} unitElectricity={space.unitElectricity} openOn={query.edit === "roomType" ? "roomType" : undefined} />
    </div>
    {canAudit && auditHistory ? <details className="b4-fold" id="room-history" open={query.audit ? true : undefined}><summary>{history}</summary><div className="b4-keep">{auditHistory}</div></details> : null}
  </Frame>;
}
