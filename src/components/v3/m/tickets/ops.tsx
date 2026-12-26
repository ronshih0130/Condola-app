import type { StatusViewerRole } from "../../status-tone";
import { ManagerStatusTag } from "../status-tag";
import React from "react";
import { ResponsiveList } from "../responsive-list";
import { WideRepairsTable } from "./wide-repairs";
import Link from "@/components/link";
import { LinkedRows } from "@/components/row-links";
import { makeT, type Locale } from "../../../../i18n";
import { ticketRelayCopy } from "../../../../i18n/lanes/brand-v3-ticket-relay";
import { repairsOpsCopy } from "../../../../i18n/lanes/brand-v3-repairs-ops";
import { vendorLinkCopy, vendorUnreachable } from "../../../../i18n/lanes/vendor-link";
import type { RepairListResult, RepairPanel, RepairRow } from "../../../../server/b057-repairs";
import type { ProgressTarget } from "../../../../server/b057-repair-rules";
import { displaySampleName } from "../../../../server/sandbox-data";
import { EmptyIllustration } from "../../../empty-illustration";
import { DispatchLink, DispatchHandlerSwitch, OpsDrawer } from "../ops-drawer";
import type { VendorLineMessage } from "../../../../server/line/vendor-staff";
import { VendorLineMessageLines } from "../vendor-line-message";

// B-057 S2 (MGT-116-AC1…AC8, MGT-112-AC1…AC8; Round 10 batch 4 Q58–Q60, Q62). Server-rendered list; the drawers are
// URL state (?panel=…&ticket=…) so closing keeps the list place; every write is a form post to b057-actions.

export type RepairsParams = { filter?: string; panel?: string; ticket?: string; failed?: string; note?: string };
/** 幫租客新增報修: the existing full-page create form (today's /m/tickets page and its #new-ticket form), never a drawer. */
export const NEW_REPAIR_HREF = "/m/tickets?new=1#new-ticket";
export type VendorChoice = { id: string; name: string };
/** link: null while the vendor can't open it (vendor_link is not in effect). */
export type DispatchedLink = { vendor: string; link: string | null; lineMessage?: VendorLineMessage; review?: undefined }
  /** The vendor sees nothing of the job until staff have confirmed what is shared: no link yet, only the step that opens it. */
  | { vendor: string; link?: undefined; review: string } | null;

const fill = (text: string, vars: Record<string, string | number>) =>
  Object.entries(vars).reduce((out, [key, value]) => out.replaceAll(`{${key}}`, String(value)), text);

export function repairsHref(params: RepairsParams = {}) {
  const p = new URLSearchParams();
  if (params.filter && ["cancelled", "dispatch", "progress"].includes(params.filter)) p.set("filter", params.filter);
  if (params.panel) p.set("panel", params.panel);
  if (params.ticket) p.set("ticket", params.ticket);
  if (params.failed) p.set("failed", "1");
  return `/m/tickets${p.size ? `?${p}` : ""}`;
}

export function repairChip(row: Pick<RepairRow, "bucket">, locale: Locale) {
  const c = repairsOpsCopy(locale);
  return { dispatch: c.dispatch, progress: c.progress, done: c.done, cancelled: c.cancelled }[row.bucket];
}
/** One outline action per row (fix-list): 派工 (admin / manager on 待派工), 更新進度 (處理中), otherwise 查看. */
export function repairAction(row: Pick<RepairRow, "bucket">, canDispatch: boolean, locale: Locale) {
  const c = repairsOpsCopy(locale);
  if (row.bucket === "dispatch" && canDispatch) return { label: c.actDispatch, panel: "dispatch" };
  if (row.bucket === "progress") return { label: c.actProgress, panel: "progress" };
  return { label: c.view, panel: "progress" };
}
export function progressLabel(value: ProgressTarget, locale: Locale) {
  const c = repairsOpsCopy(locale);
  return { open: c.dispatch, assigned: c.assigned, in_progress: c.progress, done: c.done }[value];
}

export function RepairsLoading({ locale }: { locale: Locale }) {
  return <section className="v3-ops" aria-busy="true" aria-label={repairsOpsCopy(locale).loading}>
    {[0, 1, 2, 3].map(n => <div className="v3-ops-skeleton" key={n} aria-hidden="true" />)}
  </section>;
}

/** Round 10 Q60: P-ACC (and anyone without tickets.update) on 維修. No button. */
export function RepairsForbidden({ locale }: { locale: Locale }) {
  const c = repairsOpsCopy(locale);
  return <section className="v3-ops" data-testid="v3-repair-list"><div className="v3-ops-card v3-ops-empty" role="status">
    <h2>{c.noPerm}</h2><p>{c.noPermHint}</p></div></section>;
}

export function RepairsView({ data, locale, params, panel, viewerRole = "manager" }: {
  viewerRole?: StatusViewerRole; data: RepairListResult; locale: Locale; params: RepairsParams; panel?: React.ReactNode;
}) {
  const c = repairsOpsCopy(locale), t = makeT(locale);
  const base = { filter: params.filter };
  if (data.state !== "ready") return <section className="v3-ops" data-testid="v3-repair-list">
    <div className="v3-ops-card v3-ops-empty" role="alert"><p>{c.failed}</p>
      <Link className="btn pri" href={repairsHref(base)}>{c.retry}</Link></div></section>;
  // R23-REPAIR-MNT-EMPTY: only maintenance cannot dispatch among the reader's admitted roles.
  // An empty filter with other assigned tickets is not the nothing-assigned state.
  // MGT-167-AC4: "nothing assigned" counts every assigned repair, closed (已完成) ones included.
  const assignedTotal = data.filterCounts ? data.filterCounts.all + data.cancelled
    : data.filter === "default" ? data.rows.length + data.cancelled : undefined;
  const maintenanceEmpty = !data.canDispatch && data.open === 0 && data.cancelled === 0 && (assignedTotal ?? 0) === 0;
  const wide = !!data.wideReady && locale === "zh-TW" && !params.panel && !panel;
  const chips = !maintenanceEmpty && (data.cancelled > 0 || data.filter === "cancelled");
  // MGT-167 (hub #144/#146): a filter other than 全部 with no rows. Narrow's only filter is the 已取消 chip, which has
  // no 全部 control, so narrow shows the first line only. A maintenance member with nothing assigned keeps B-125's copy.
  const emptyView = (wideView: boolean) => {
    const filtered = !maintenanceEmpty && (wideView ? data.filter !== "default" : data.filter === "cancelled");
    return <div className="v3-ops-empty" data-testid="repair-empty">
        <EmptyIllustration name="wrench" /><h2>{filtered ? c.filteredEmptyTitle : maintenanceEmpty ? c.maintenanceEmptyTitle : t("es_TIX_title")}</h2>
        {filtered ? (wideView ? <p>{c.filteredEmptyReason}</p> : null) : <p>{maintenanceEmpty ? c.maintenanceEmptyReason : t("es_TIX_reason")}</p>}
        {!filtered && !maintenanceEmpty && data.canCreate && data.filter !== "cancelled" && <Link className="btn pri" href={NEW_REPAIR_HREF}>{t("es_TIX_action")}</Link>}
      </div>;
  };
  return <section className="v3-ops" data-testid="v3-repair-list">
    <h1 className="sr-only">{t("i_repair_page")}</h1>
    <header className="v3-ops-head"><p className="v3-ops-lead" data-testid="repair-lead">{fill(c.lead, { n: data.open })}</p>
      {data.canCreate && data.rows.length > 0 && <Link className="btn txt" href={NEW_REPAIR_HREF}>{t("es_TIX_action")}</Link>}
    </header>
    {data.notice && <p className="v3-ops-note" data-testid="repair-maint-notice">{c.notice}</p>}
    <ResponsiveList className="v3-ops-card" enabled={wide}
      narrowBefore={chips && <nav className={`v3-ops-chips${wide ? " v3-narrow-only" : ""}`} aria-label={c.cancelled}>
        <Link className="btn" href={repairsHref(data.filter === "cancelled" ? {} : { filter: "cancelled" })}
          aria-current={data.filter === "cancelled" ? "page" : undefined} data-testid="repair-cancelled-chip">{c.cancelled}</Link></nav>}
      wide={wide && <WideRepairsTable viewerRole={viewerRole} data={data} params={params} empty={emptyView(true)} />}>
      {!data.rows.length ? emptyView(false) : <table className={`v3-ops-table${wide ? " v3-narrow-only" : ""}`}><thead><tr>
        <th scope="col">{t("i_repair_page")}</th><th scope="col">{t("i_status")}</th><th scope="col"><span className="sr-only">{c.view}</span></th>
      </tr></thead><LinkedRows>{data.rows.map(row => {
        const action = repairAction(row, data.canDispatch, locale);
        const href = repairsHref({ ...base, panel: action.panel, ticket: row.id });
        return <tr key={row.id} data-testid="repair-row" data-bucket={row.bucket}>
          <td><span className="v3-ops-row-link">
            <strong>#{row.number} {row.title}</strong><span>{[displaySampleName(row.place), row.jobDeclined ? ticketRelayCopy(locale).why.blocked_declined : displaySampleName(row.handler ?? "") || "—"].filter(Boolean).join("・")}</span></span></td>
          <td data-label={t("i_status")}><span className="v3-ops-badges"><ManagerStatusTag viewerRole={viewerRole} status={repairChip(row, "zh-TW")}>{repairChip(row, locale)}</ManagerStatusTag></span></td>
          <td><Link data-row-link="" aria-label={`${action.label} #${row.number} ${row.title}`} data-focus-key={`${row.id}:${action.panel}`} className="btn v3-ops-action" href={href} scroll={false}>{action.label}</Link></td>
        </tr>;
      })}</LinkedRows></table>}
    </ResponsiveList>
    {panel}
  </section>;
}

type PanelProps = { panel: RepairPanel; locale: Locale; params: RepairsParams; closeHref: string };

function DrawerHead({ id, title, closeHref, label }: { id: string; title: string; closeHref: string; label: string }) {
  return <div className="v3-ops-drawer-head"><h2 id={id}>{title}</h2>
    <Link className="btn txt" href={closeHref} scroll={false} data-ops-close="">{label}</Link></div>;
}
function DrawerState({ panel, locale, params, closeHref, title }: PanelProps & { title: string }) {
  const c = repairsOpsCopy(locale);
  return <OpsDrawer titleId="ops-drawer-title" closeHref={closeHref} testId="ops-drawer">
    <DrawerHead id="ops-drawer-title" title={title} closeHref={closeHref} label={c.close} />
    {panel.state === "forbidden" ? <div className="v3-ops-empty" role="status"><h3>{c.noPerm}</h3><p>{c.noPermDispatch}</p></div>
      : <div className="v3-ops-empty" role="alert"><p>{c.failed}</p>
        <Link className="btn pri" href={repairsHref(params)} scroll={false}>{c.retry}</Link></div>}
  </OpsDrawer>;
}

/** fix-dispatch (GS-23 delta without 約定完工日, D1 = A) + R10-DISPATCH-VEN. */
export function DispatchDrawer({ panel, locale, params, closeHref, vendors, action }: PanelProps & {
  vendors: VendorChoice[] | null; action: (formData: FormData) => void | Promise<void>;
}) {
  const c = repairsOpsCopy(locale);
  if (panel.state !== "ready") return <DrawerState panel={panel} locale={locale} params={params} closeHref={closeHref} title={c.dispatchTitle} />;
  const vendorAvailable = !!vendors && vendors.length > 0;
  const vendorFields = <>
    <label className="v3-ops-field"><span>{c.vendor}</span>
      <select name="vendorId" required defaultValue="">{[<option key="" value="" disabled>{c.vendor}</option>,
        ...(vendors ?? []).map(v => <option key={v.id} value={v.id}>{displaySampleName(v.name)}</option>)]}</select></label>
    <label className="v3-ops-field"><span>{c.window}</span>
      <input name="contactWindow" type="text" required minLength={1} maxLength={160} /></label>
  </>;
  return <OpsDrawer titleId="ops-drawer-title" closeHref={closeHref} testId="ops-dispatch">
    <DrawerHead id="ops-drawer-title" title={c.dispatchTitle} closeHref={closeHref} label={c.close} />
    <dl className="v3-ops-kv"><dt>{c.ticket}</dt><dd>#{panel.ticket.number} {panel.ticket.title}・{displaySampleName(panel.ticket.place)}</dd></dl>
    {panel.jobDeclined && <p className="v3-ops-note">{ticketRelayCopy(locale).why.blocked_declined}</p>}
    {panel.jobDeclined && (!panel.dispatchable || !vendorAvailable) ? <Link href={`/m/tickets/${panel.ticket.id}`}>{c.view}</Link> :
    !panel.dispatchable ? <p className="v3-ops-note">{progressLabel(panel.value ?? "open", locale)}</p> :
    <form action={action} className="v3-ops-form">
      <input type="hidden" name="ticketId" value={panel.ticket.id} />
      <input type="hidden" name="filter" value={params.filter && ["cancelled", "dispatch", "progress"].includes(params.filter) ? params.filter : ""} />
      {panel.jobDeclined ? <><input type="hidden" name="handler" value="vendor" />{vendorFields}</> :
      <DispatchHandlerSwitch internalLabel={c.internal} vendorLabel={c.vendor} vendorAvailable={vendorAvailable}
        internal={<label className="v3-ops-field"><span>{c.assign}</span>
          <select name="memberId" required defaultValue="">{[<option key="" value="" disabled>{c.assign}</option>,
            ...panel.members.map(m => <option key={m.id} value={m.id}>{displaySampleName(m.name)}</option>)]}</select></label>}
        vendor={vendorFields} />}
      <label className="v3-ops-field"><span>{c.note}</span><input name="note" type="text" maxLength={1000} placeholder={c.optional} /></label>
      <p className="v3-ops-fail" role="alert">{params.failed ? c.saveFailed : null}</p>
      <div className="v3-ops-drawer-foot"><button type="submit" className="btn pri">{c.confirmDispatch}</button></div>
    </form>}
  </OpsDrawer>;
}

/** R10-DISPATCH-LINK after 「確認派工」 to a vendor. */
export function DispatchedDrawer({ locale, closeHref, dispatched, noteRetry = null }: {
  locale: Locale; closeHref: string; dispatched: DispatchedLink;
  /** The 備註 did not save after a committed dispatch: GS-02 line + the field again, saved by its own action. */
  noteRetry?: { ticketId: string; filter: string; action: (formData: FormData) => void | Promise<void> } | null;
}) {
  const c = repairsOpsCopy(locale);
  return <OpsDrawer titleId="ops-drawer-title" closeHref={closeHref} testId="ops-dispatched">
    <DrawerHead id="ops-drawer-title" title={dispatched ? fill(c.dispatchedTitle, { 廠商: displaySampleName(dispatched.vendor) }) : c.dispatchTitle}
      closeHref={closeHref} label={c.close} />
    {dispatched?.review !== undefined ? <><p role="status" data-testid="ops-vendor-unshared">{ticketRelayCopy(locale).why.blocked_unshared}</p>
      <div className="v3-ops-drawer-foot"><Link className="btn pri" href={dispatched.review} data-testid="ops-review-sharing">{vendorLinkCopy(locale).review}</Link></div></>
      : dispatched?.link === null ? <p data-testid="ops-vendor-unreachable">{vendorUnreachable(locale, displaySampleName(dispatched.vendor))}</p> : dispatched ? <>
      {dispatched.lineMessage ? <VendorLineMessageLines locale={locale} message={dispatched.lineMessage} vendor={displaySampleName(dispatched.vendor)} /> : <p>{c.linkHint}</p>}
      <DispatchLink quiet={dispatched.lineMessage === "sent" || dispatched.lineMessage === "sentFirst"} link={dispatched.link} shareLabel={c.shareLink} copyLabel={c.copyLink} copied={c.copied} failed={c.copyFailed} />
    </> : <div className="v3-ops-empty" role="alert"><p>{c.failed}</p></div>}
    {noteRetry && <form action={noteRetry.action} className="v3-ops-form" data-testid="ops-note-retry">
      <input type="hidden" name="ticketId" value={noteRetry.ticketId} />
      <input type="hidden" name="filter" value={noteRetry.filter} />
      <p className="v3-ops-fail" role="alert">{c.saveFailed}</p>
      <label className="v3-ops-field"><span>{c.note}</span><input name="note" type="text" required maxLength={1000} /></label>
      <button type="submit" className="btn">{c.retry}</button>
    </form>}
  </OpsDrawer>;
}

/** fix-progress + R10-PROGRESS-REASSIGN. Options are exactly what the server guard accepts (D4 = A). */
export function ProgressDrawer({ panel, locale, params, closeHref, action }: PanelProps & { action: (formData: FormData) => void | Promise<void> }) {
  const c = repairsOpsCopy(locale);
  if (panel.state !== "ready") return <DrawerState panel={panel} locale={locale} params={params} closeHref={closeHref} title={c.progressTitle} />;
  const editable = panel.options.length > 1 || panel.canReassign;
  return <OpsDrawer titleId="ops-drawer-title" closeHref={closeHref} testId="ops-progress">
    <DrawerHead id="ops-drawer-title" title={c.progressTitle} closeHref={closeHref} label={c.close} />
    <dl className="v3-ops-kv">
      <dt>{c.ticket}</dt><dd>#{panel.ticket.number} {panel.ticket.title}・{displaySampleName(panel.ticket.place)}</dd>
      <dt>{c.current}</dt><dd data-testid="ops-handler">{panel.handler ? displaySampleName(panel.handler) : "—"}</dd>
      {!editable && panel.value && <><dt>{c.progressLabel}</dt><dd>{progressLabel(panel.value, locale)}</dd></>}
    </dl>
    {editable && <form action={action} className="v3-ops-form">
      <input type="hidden" name="ticketId" value={panel.ticket.id} />
      <input type="hidden" name="filter" value={params.filter && ["cancelled", "dispatch", "progress"].includes(params.filter) ? params.filter : ""} />
      {panel.canReassign && <label className="v3-ops-field"><span>{c.assign}</span>
        <select name="memberId" defaultValue={panel.memberId ?? ""}>{[...(panel.memberId ? [] : [<option key="" value="">—</option>]),
          ...panel.members.map(m => <option key={m.id} value={m.id}>{displaySampleName(m.name)}</option>)]}</select>
        <small>{c.reassignHint}</small></label>}
      <label className="v3-ops-field"><span>{c.progressLabel}</span>
        <select name="target" defaultValue={panel.value ?? undefined}>{panel.options.map(value =>
          <option key={value} value={value}>{progressLabel(value, locale)}</option>)}</select></label>
      <p className="v3-ops-fail" role="alert">{params.failed ? c.saveFailed : null}</p>
      <div className="v3-ops-drawer-foot"><button type="submit" className="btn pri">{c.saveProgress}</button></div>
    </form>}
  </OpsDrawer>;
}
