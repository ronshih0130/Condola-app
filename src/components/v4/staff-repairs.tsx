import type { ReactNode } from "react";
import Link from "@/components/link";
import { makeT, translate, type Locale } from "@/i18n";
import { brandV3NavigationCopy } from "@/i18n/lanes/brand-v3";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { repairsOpsCopy } from "@/i18n/lanes/brand-v3-repairs-ops";
import { ticketRelayCopy } from "@/i18n/lanes/brand-v3-ticket-relay";
import { brandV4TodayCopy } from "@/i18n/lanes/brand-v4-today";
import { vendorLinkCopy, vendorUnreachable } from "@/i18n/lanes/vendor-link";
import { VendorLineMessageLines } from "@/components/v3/m/vendor-line-message";
import type { TodayRepairs } from "@/server/b3-today-repairs";
import type { RepairListResult, RepairPanel } from "@/server/b057-repairs";
import { displaySampleName } from "@/server/sandbox-data";
import { DispatchHandlerSwitch, DispatchLink } from "../v3/m/ops-drawer";
import { NEW_REPAIR_HREF, progressLabel, repairsHref, type DispatchedLink, type RepairsParams, type VendorChoice } from "../v3/m/tickets/ops";
import { SheetV4 } from "./sheet";
import { staffRepairGroups, type StaffRepairLine } from "./staff-repairs-rules";

type Action = (formData: FormData) => void | Promise<void>;
const Arrow = ({ back = false }: { back?: boolean }) => <svg viewBox="0 0 24 24" width={back ? 18 : 20} height={back ? 18 : 20} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={back ? "M15 6l-6 6 6 6" : "M9 6l6 6-6 6"} /></svg>;
/** On the phone 維修 is reached from 「更多」. */
function Frame({ locale, children }: { locale: Locale; children: ReactNode }) {
  return <div className="b4"><div className="b4-region"><section className="b4-repairs" data-testid="staff-repairs-v4">
    <Link className="b4-back b4-phone" href="/m/more"><Arrow back />{brandV3NavigationCopy(locale).more}</Link>{children}</section></div></div>;
}

export function StaffRepairsForbiddenV4({ locale }: { locale: Locale }) {
  const c = repairsOpsCopy(locale);
  return <Frame locale={locale}><div className="b4-empty" role="status"><h1 className="b4-h1">{c.noPerm}</h1><p className="b4-m">{c.noPermHint}</p></div></Frame>;
}

function Row({ line }: { line: StaffRepairLine }) {
  const words = <span><b>{line.title}</b><br /><span className="b4-m">{line.place}<br />{line.state}{line.note ? <><br />{line.note}</> : null}</span></span>;
  return line.action
    ? <li data-testid="repair-row"><Link className="b4-today-row" href={line.href}>{words}</Link><Link className="b4-btn" href={line.action.href} scroll={false} aria-label={`${line.action.label} ${line.title}`}>{line.action.label}</Link></li>
    : <li className="b4-open" data-testid="repair-row"><Link href={line.href}>{words}<Arrow /></Link></li>;
}

/** Brand 4.0 維修 (wave3 `m-list`, `m-empty`, `m-fail`): the 3.0 list's rows, filters and panels. `turns` null: whose turn it is is not known here. */
export function StaffRepairsV4({ data, turns, locale, params, panel }: { data: RepairListResult; turns: TodayRepairs | null; locale: Locale; params: RepairsParams; panel?: ReactNode }) {
  const c = repairsOpsCopy(locale), t = makeT(locale);
  if (data.state !== "ready") return <Frame locale={locale}><h1 className="b4-h1">{t("i_repair_page")}</h1><div className="b4-empty" role="alert"><p className="b4-say">{c.failed}</p>
    <Link className="b4-btn" href={repairsHref({ filter: params.filter })}>{c.retry}</Link></div></Frame>;
  const rows = data.wideRows ?? data.rows, counts = data.filterCounts, total = counts ? counts.all + counts.cancelled : data.rows.length + data.cancelled;
  // As in 3.0 (R23, MGT-167-AC4): only 維修人員 without a single assigned repair are told so.
  const nobody = !data.canDispatch && total === 0, filtered = !nobody && data.filter !== "default";
  const headings = { mine: moneyPageCopy(locale).yours, waiting: brandV4TodayCopy(locale).waiting, dispatch: c.dispatch, progress: c.progress, done: c.done, cancelled: c.cancelled };
  const add = data.canCreate ? <Link className="b4-btn" href={NEW_REPAIR_HREF}>{t("es_TIX_action")}</Link> : null;
  return <Frame locale={locale}>
    <header className="b4-ttl"><h1 className="b4-h1" data-testid="repair-lead">{total ? translate(c, "lead", { n: data.open }) : t("i_repair_page")}</h1>{rows.length ? add : null}</header>
    {data.notice ? <p className="b4-m" data-testid="repair-maint-notice">{c.notice}</p> : null}
    {counts && total ? <nav className="b4-flt" aria-label={t("i_status")}>{(["all", "dispatch", "progress", "cancelled"] as const).map(key => <Link key={key} href={repairsHref(key === "all" ? {} : { filter: key })}
      aria-current={(key === "all" ? "default" : key) === data.filter ? "page" : undefined}>{key === "all" ? moneyPageCopy(locale).all : c[key]} <span className="num">{counts[key]}</span></Link>)}</nav> : null}
    {rows.length ? staffRepairGroups(rows, turns, { canDispatch: data.canDispatch, filter: params.filter, locale }).map(group => <section key={group.key} aria-labelledby={`b4-repairs-${group.key}`} data-testid={`b4-repairs-${group.key}`}>
      <h2 className="b4-h2" id={`b4-repairs-${group.key}`}>{headings[group.key]}</h2><ul className="b4-list">{group.lines.map(line => <Row key={line.id} line={line} />)}</ul></section>)
      : <div className="b4-empty" data-testid="repair-empty"><p className="b4-say">{filtered ? c.filteredEmptyTitle : nobody ? c.maintenanceEmptyTitle : t("es_TIX_title")}</p>
        <p className="b4-m">{filtered ? c.filteredEmptyReason : nobody ? c.maintenanceEmptyReason : t("es_TIX_reason")}</p>{filtered || nobody ? null : add}</div>}
    {panel}
  </Frame>;
}

type PanelProps = { panel: RepairPanel; locale: Locale; params: RepairsParams; closeHref: string; /** Where 再試一次 leads, when the panel doesn't stand on the list. */ retryHref?: string };
/** 403, a repair that is gone, a failed read: as in 3.0. */
function PanelState({ panel, locale, params, closeHref, retryHref, title }: PanelProps & { title: string }) {
  const c = repairsOpsCopy(locale);
  return <SheetV4 title={title} close={c.close} back={closeHref}>{panel.state === "forbidden"
    ? <div role="status"><p className="b4-say">{c.noPerm}</p><p className="b4-m">{c.noPermDispatch}</p></div>
    : <div className="b4-empty" role="alert"><p>{c.failed}</p><Link className="b4-btn" href={retryHref ?? repairsHref(params)} scroll={false}>{c.retry}</Link></div>}</SheetV4>;
}
const Hidden = ({ ticket, filter = "" }: { ticket: string; filter?: string }) => <><input type="hidden" name="ticketId" value={ticket} /><input type="hidden" name="filter" value={["cancelled", "dispatch", "progress"].includes(filter) ? filter : ""} /></>;
const Ticket = ({ panel }: { panel: Extract<RepairPanel, { state: "ready" }> }) => <p>{panel.ticket.title}<br /><span className="b4-m">{displaySampleName(panel.ticket.place)}</span></p>;

/** 派工 (`m-dispatch`): the fields and the action of the 3.0 drawer. */
export function DispatchPanelV4({ panel, locale, params, closeHref, vendors, action }: PanelProps & { vendors: VendorChoice[] | null; action: Action }) {
  const c = repairsOpsCopy(locale);
  if (panel.state !== "ready") return <PanelState panel={panel} locale={locale} params={params} closeHref={closeHref} title={c.dispatchTitle} />;
  const available = !!vendors?.length, name = (id: string, text: string) => <option key={id} value={id}>{displaySampleName(text)}</option>;
  const vendor = <div className="b4-form"><label className="b4-f">{c.vendor}<select className="b4-inp" name="vendorId" required defaultValue=""><option value="" disabled>{c.vendor}</option>{vendors?.map(v => name(v.id, v.name))}</select></label>
    <label className="b4-f">{c.window}<input className="b4-inp" name="contactWindow" type="text" required minLength={1} maxLength={160} /></label></div>;
  return <SheetV4 title={c.dispatchTitle} close={c.close} back={closeHref}>
    <Ticket panel={panel} />
    {panel.jobDeclined ? <p>{ticketRelayCopy(locale).why.blocked_declined}</p> : null}
    {panel.jobDeclined && (!panel.dispatchable || !available) ? <Link className="b4-lk" href={`/m/tickets/${panel.ticket.id}`}>{c.view}</Link>
      : !panel.dispatchable ? <p>{progressLabel(panel.value ?? "open", locale)}</p>
      : <form action={action} className="b4-form"><Hidden ticket={panel.ticket.id} filter={params.filter} />
        {panel.jobDeclined ? <><input type="hidden" name="handler" value="vendor" />{vendor}</>
          : <DispatchHandlerSwitch internalLabel={c.internal} vendorLabel={c.vendor} vendorAvailable={available} vendor={vendor}
            internal={<label className="b4-f">{c.assign}<select className="b4-inp" name="memberId" required defaultValue=""><option value="" disabled>{c.assign}</option>{panel.members.map(m => name(m.id, m.name))}</select></label>} />}
        <label className="b4-f">{c.note}<input className="b4-inp" name="note" type="text" maxLength={1000} placeholder={c.optional} /></label>
        {params.failed ? <p className="b4-err" role="alert">{c.saveFailed}</p> : null}
        <button type="submit" className="b4-btn pri wide">{c.confirmDispatch}</button></form>}
  </SheetV4>;
}

/** After 「確認派工」 to a vendor (`m-link`). */
export function DispatchedPanelV4({ locale, closeHref, dispatched, noteRetry = null }: { locale: Locale; closeHref: string; dispatched: DispatchedLink; noteRetry?: { ticketId: string; filter: string; action: Action } | null }) {
  const c = repairsOpsCopy(locale);
  return <SheetV4 title={dispatched ? c.dispatchedTitle.replace("{廠商}", () => displaySampleName(dispatched.vendor)) : c.dispatchTitle} close={c.close} back={closeHref}>
    {dispatched?.review !== undefined ? <div className="b4-share"><p role="status" data-testid="ops-vendor-unshared">{ticketRelayCopy(locale).why.blocked_unshared}</p>
      <Link className="b4-btn pri wide" href={dispatched.review} data-testid="ops-review-sharing">{vendorLinkCopy(locale).review}</Link></div>
      : dispatched?.link === null ? <p data-testid="ops-vendor-unreachable">{vendorUnreachable(locale, displaySampleName(dispatched.vendor))}</p>
      : dispatched ? <div className="b4-share">{dispatched.lineMessage ? <VendorLineMessageLines locale={locale} message={dispatched.lineMessage} vendor={displaySampleName(dispatched.vendor)} /> : <p>{c.linkHint}</p>}<DispatchLink quiet={dispatched.lineMessage === "sent" || dispatched.lineMessage === "sentFirst"} link={dispatched.link} shareLabel={c.shareLink} copyLabel={c.copyLink} copied={c.copied} failed={c.copyFailed} /></div>
      : <p className="b4-err" role="alert">{c.failed}</p>}
    {noteRetry ? <form action={noteRetry.action} className="b4-form" data-testid="ops-note-retry"><Hidden ticket={noteRetry.ticketId} filter={noteRetry.filter} />
      <p className="b4-err" role="alert">{c.saveFailed}</p>
      <label className="b4-f">{c.note}<input className="b4-inp" name="note" type="text" required maxLength={1000} /></label>
      <button type="submit" className="b4-btn">{c.retry}</button></form> : null}
  </SheetV4>;
}

/** 更新進度 (`m-progress`): only the steps the server accepts. */
export function ProgressPanelV4({ panel, locale, params, closeHref, retryHref, action }: PanelProps & { action: Action }) {
  const c = repairsOpsCopy(locale);
  if (panel.state !== "ready") return <PanelState panel={panel} locale={locale} params={params} closeHref={closeHref} retryHref={retryHref} title={c.actProgress} />;
  const editable = panel.options.length > 1 || panel.canReassign;
  return <SheetV4 title={c.actProgress} close={c.close} back={closeHref}>
    <Ticket panel={panel} />
    <dl className="b4-facts"><div><dt>{c.current}</dt><dd data-testid="ops-handler">{panel.handler ? displaySampleName(panel.handler) : "—"}</dd></div>
      {!editable && panel.value ? <div><dt>{c.progressLabel}</dt><dd>{progressLabel(panel.value, locale)}</dd></div> : null}</dl>
    {editable ? <form action={action} className="b4-form"><Hidden ticket={panel.ticket.id} filter={params.filter} />
      {panel.canReassign ? <label className="b4-f">{c.assign}<select className="b4-inp" name="memberId" defaultValue={panel.memberId ?? ""}>{panel.memberId ? null : <option value="">—</option>}{panel.members.map(m => <option key={m.id} value={m.id}>{displaySampleName(m.name)}</option>)}</select>
        <span className="b4-m">{c.reassignHint}</span></label> : null}
      <label className="b4-f">{c.progressLabel}<select className="b4-inp" name="target" defaultValue={panel.value ?? undefined}>{panel.options.map(value => <option key={value} value={value}>{progressLabel(value, locale)}</option>)}</select></label>
      {params.failed ? <p className="b4-err" role="alert">{c.saveFailed}</p> : null}
      <button type="submit" className="b4-btn pri wide">{c.saveProgress}</button></form> : null}
  </SheetV4>;
}
