import React, { type ReactNode } from "react";
import type { Locale } from "../../i18n";
import { estimateStateCopy, vendorEstimateCopy } from "../../i18n/lanes/brand-v3-vendor-estimate";
import { vendorCaseCopy } from "../../i18n/lanes/brand-v3-vendor-case";
import { vendorCloseCopy } from "../../i18n/lanes/brand-v3-vendor-close";
import { vendorTokenCopy } from "../../i18n/lanes/brand-v3-vendor-token";
import { vendorVisitCopy as visitCopy } from "../../i18n/lanes/brand-v3-vendor-visit";
import { brandV4VendorCopy } from "../../i18n/lanes/brand-v4-vendor";
import { visitDisplay } from "../../lib/b095-visit-time";
import { CaseShareEntry } from "../v3/vendor/case-share-entry";
import type { VendorCaseDrawing } from "../v3/vendor/vendor-case";
import { CaseDecision, ReloadButton } from "../v3/vendor/vendor-case-decision";
import { CallTenant } from "../v3/vendor/vendor-done";
import { VendorSharedPhoto } from "../v3/vendor/vendor-shared-photo";

const icon = (d: string) => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;

/** Inside the link's own frame (VendorTokenShell): the 4.0 page, and for the steps the way back to the job. */
export function VendorPageV4({ children }: { children: ReactNode }) {
  return <div className="b4"><div className="b4-region"><div className="b4-vendor-page">{children}</div></div></div>;
}
export function VendorBackV4({ locale, token }: { locale: Locale; token: string }) {
  return <a className="b4-back" href={`/v/${encodeURIComponent(token)}`}>{icon("M15 6l-6 6 6 6")}{vendorTokenCopy(locale).back}</a>;
}

/** The first line of what the company wrote for the vendor names the job; without one, or with a long one, the property does.
 * Never the tenant's own title: the vendor doesn't get to see it. */
export function vendorJobTitle(description: string | undefined, property: string): { title: string; rest: string } {
  const text = (description ?? "").replace(/\r\n?/g, "\n").trim(), end = text.indexOf("\n"), first = (end < 0 ? text : text.slice(0, end)).trim();
  return first && [...first].length <= 24 ? { title: first.replace(/[。.]$/, ""), rest: end < 0 ? "" : text.slice(end).trim() } : { title: property, rest: text };
}

/**
 * Brand 4.0, the job on /v/[token] (hub wave5 `v-accept`, `v-go`, `v-agreed`, `v-wait`, `v-again`, `v-reopen`, `v-closed`). VendorCaseView
 * works out what holds (VEN-26, VEN-27, VEN-29, MGT-206); here it is only placed: what is wrong or when to be there, the one thing to do,
 * the address, the work, the rest.
 */
export function VendorJobV4({ view, locale, token, company, property, place: room, phone, line, lineDone }: {
  view: VendorCaseDrawing; locale: Locale; token: string; company: string; property: string; /** The room: shown only while the link has the address. */ place: string;
  /** The tenant's number, only where the link may have it (app.b098_vendor_tenant_phone). */ phone: string | null;
  line?: ReactNode; lineDone?: ReactNode;
}) {
  const copy = vendorCaseCopy(locale), close = vendorCloseCopy(locale), labels = vendorTokenCopy(locale), c = brandV4VendorCopy(locale), est = vendorEstimateCopy(locale);
  if (view.stage === "declined") return <VendorPageV4><h1 className="b4-h1" role="status">{view.lead}</h1></VendorPageV4>;
  // VendorCaseView has the address only on a link that may act, on a job to accept, open or waiting for the owner. After that, and when
  // the job can't be read, the page names the property alone, as in 3.0.
  const place = view.dispatch ? room : "";
  const { title, rest } = vendorJobTitle(view.description, property), where = [property, place].filter(Boolean).join(" ");
  const names = title === property ? where : [title, where].join("，"), closed = view.stage === "closed", accept = view.stage === "accept";
  // The time stands first once it is agreed, and so does the vendor's own report once it has closed the job.
  const own = closed && view.lead === close.closedByReport, first = view.agreedLead || own;
  const failed = <div className="b4-note danger" role="alert"><p>{copy.readError}</p><ReloadButton label={copy.retry} /></div>;
  const head = <header>{first ? <><h1 className="b4-h1">{view.lead}</h1><p className="b4-m">{names}</p></>
    : <><h1 className="b4-h1">{title}</h1>{title === where ? null : <p className="b4-m">{title === property ? place : where}</p>}</>}</header>;
  if (view.stage === "unavailable") return <VendorPageV4>{head}{failed}</VendorPageV4>;

  const primary = (href: string, text: string, test?: string) => <a className="b4-btn pri wide" href={href} data-testid={test}>{text}</a>;
  const outline = (href: string, text: string, test?: string) => <a className="b4-btn wide" href={href} data-testid={test}>{text}</a>;
  const estimate = view.estimate, compose = `${view.path}/estimate?compose=1`, asked = view.visit?.state === "question";
  const phoneTime = view.others.find(item => item.href === `${view.path}/time`), others = view.others.filter(item => item !== phoneTime);
  const toCall = phone && (view.agreedLead || asked) ? <CallTenant locale={locale} phone={phone} /> : null;
  const say = first ? null : view.lead ?? (closed ? copy.closedInfo.replace("{company}", company)
    : view.pick && !view.waitLead && !estimate ? c.accepted : null);
  const shown = view.agreedLead ? [] : [
    view.dispatch?.address ? [labels.address, view.dispatch.address] : null,
    view.arrival ? [labels.appointment, `${view.arrival.day} ${view.arrival.time}`] : null,
    // After a reopen the earlier times no longer count (MGT-205-AC8).
    view.dispatch?.contactWindow && !view.waitLead ? [labels.contactWindow, view.dispatch.contactWindow] : null,
  ].filter((fact): fact is string[] => fact !== null);
  const facts = shown.length ? <dl className="b4-facts">{shown.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl> : null;
  // A closed job still says what it was about; its photos are gone by then (VendorCaseView).
  const work = rest || view.photos.length ? <section className="b4-vendor-work" aria-labelledby="b4-vendor-work">
    <h2 id="b4-vendor-work" className={accept ? "b4-h2 b4-wide-only" : "b4-h2"}>{copy.workDescription}</h2>
    {rest ? <p className="b4-pre">{rest}</p> : null}
    {view.photos.length ? <ul className="b4-vendor-pics" aria-label={copy.sharedPhotos} data-testid="vendor-case-shared">{view.photos.map(photo => <li key={photo.id}><VendorSharedPhoto src={photo.src} label={photo.label} /></li>)}</ul> : null}
  </section> : null;
  const decision = (lead?: ReactNode) => <CaseDecision locale={locale} token={token} stage={view.stage} presetDate={accept ? view.presetDate : null} scheduledOn={accept ? view.scheduledOn : null} lead={lead} />;
  const acts = [
    estimate?.kind === "fill" ? <React.Fragment key="fill">{view.pick ? outline(compose, est.fill) : primary(compose, est.fill)}{outline(`${view.path}/photos?phase=before`, copy.beforePhoto)}</React.Fragment> : null,
    estimate?.kind === "returned" && view.revision === "solid" ? <React.Fragment key="again">{primary(compose, est.sendAgain)}</React.Fragment> : null,
    view.revision === "outline" ? <React.Fragment key="again">{outline(compose, est.sendAgain, "vendor-case-send-again")}</React.Fragment> : null,
    view.pick ? <React.Fragment key="time">{primary(`${view.path}/time`, visitCopy.title, "b095-case-visit")}</React.Fragment> : null,
    view.before ? <React.Fragment key="before">{primary(`${view.path}/photos?phase=before`, visitCopy.beforePhoto, "b095-case-before")}</React.Fragment> : null,
    view.report ? <React.Fragment key="report">{primary(`${view.path}/done`, close.report, "vendor-case-report")}</React.Fragment> : null,
    toCall ? <React.Fragment key="call">{toCall}</React.Fragment> : null,
    phoneTime ? <a key="phone" className="b4-lk" href={phoneTime.href}>{phoneTime.label}</a> : null,
  ].filter(Boolean);
  const next = <>
    {view.sent ? <p className="b4-note" role="status">{visitCopy.sent}</p> : null}
    {say ? <p className={say === c.accepted ? undefined : "b4-say"}>{say}</p> : null}
    {own ? <p>{c.reopenIn.replace("{company}", company)}</p> : null}
    {view.costLine ? <p role="status">{view.costLine}</p> : null}
    {view.waitLead ? <p className="b4-note" role="status">{view.waitLead}</p> : null}
    {view.proxyLead ? <p role="status">{view.proxyLead}</p> : null}
    {view.agreedLead ? <div className="b4-vendor-here">{view.dispatch?.address ? <p className="b4-say">{view.dispatch.address}</p> : null}
      {view.visit?.choice === "home" ? <p>{c.home}</p> : null}</div> : null}
    {asked && view.visit?.proposalReason ? <dl className="b4-facts"><div><dt>{visitCopy.reason.replace(/[（(].*$/, "").trim()}</dt><dd>{view.visit.proposalReason}</dd></div></dl> : null}
    {view.visit?.state === "waiting" && view.visit.priorStart ? <dl className="b4-facts"><div><dt>{visitCopy.sentTime}</dt><dd><s>{visitDisplay(view.visit.priorStart, view.visit.timezone)}</s></dd></div></dl> : null}
    {estimate?.kind === "fill" ? <p>{copy.leadFill}</p> : null}
    {estimate?.kind === "returned" ? <div data-testid="vendor-case-returned"><p className="b4-say">{estimateStateCopy(locale)[estimate.state]}</p>
      {estimate.reason ? <p>{est.reason.replace("{reason}", estimate.reason)}</p> : null}
      <p className="b4-m">{est.versionLine.replace("{n}", String(estimate.jobVersionNo)).replace("{day}", estimate.day).replace("{amount}", estimate.amount)}</p></div> : null}
    {view.failed ? failed : null}
    {acts.length ? <div className="b4-acts">{acts}</div> : null}
    {view.decision && !accept ? decision() : null}
    {line}
  </>;
  const more = others.length || view.completion || closed ? <section className="b4-vendor-more" aria-labelledby="b4-vendor-more">
    <h2 id="b4-vendor-more" className="b4-h2">{copy.other}</h2>
    <ul className="b4-list">
      {view.completion ? <li data-testid="vendor-case-completion">{view.completion.href
        ? <a className="b4-lease" href={view.completion.href}><div><b>{close.report}</b>{view.completion.missing ? <span className="b4-m">{view.completion.missing}</span> : null}</div>{icon("M9 6l6 6-6 6")}</a>
        : <div><b>{close.report}</b><span className="b4-m">{view.completion.missing}</span></div>}</li> : null}
      {others.map(item => <li key={item.href}><a className="b4-lease" href={item.href}><div><b>{item.label}</b></div>{icon("M9 6l6 6-6 6")}</a></li>)}
      {closed ? <li className="b4-vendor-share"><CaseShareEntry locale={locale} token={token} /></li> : null}
    </ul>
  </section> : null;
  return <VendorPageV4><div className="b4-vendor-job" data-stage={view.stage}>
    {accept ? <><div className="b4-vendor-first">{lineDone}{head}{view.acceptLead ? <p className="b4-say">{view.lead}</p> : null}</div>{work}
      <div className="b4-vendor-next">{facts}{view.waitLead ? <p className="b4-note" role="status">{view.waitLead}</p> : null}{view.failed ? failed : null}{decision(<p>{view.acceptLead ?? view.lead}</p>)}{line}</div></>
      : <><div className="b4-vendor-first">{lineDone}{head}{next}{facts}</div>{work}{more}</>}
  </div></VendorPageV4>;
}
