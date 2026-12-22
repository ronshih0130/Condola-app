/* eslint-disable @next/next/no-img-element -- Private evidence must bypass the shared image optimizer (as the legacy page). */
import React from "react";
import Link from "@/components/link";
import type { Locale } from "../../../i18n";
import { brandV3TenantHandoverCopy, handoverShortDate } from "../../../i18n/lanes/brand-v3-tenant-handover";
import type { TenantHandoverDetail, TenantHandoverPhaseRow } from "../../../server/handover";
import { HandoverControls } from "./handover-client";

// eslint-disable-next-line @next/next/no-css-tags -- ON-only stylesheet, scoped to html[data-brand-v3] .v3-tenant-handover
const STYLES = <link rel="stylesheet" href="/brand/v3/tenant-handover.css" />;
const phaseWord = (locale: Locale, phase: "move_in" | "move_out") => brandV3TenantHandoverCopy(locale).phase[phase];
import { handoverHref } from "./handover-card";
export { handoverHref };

/**
 * RT-HO (TEN-58-AC2…AC5): one phase per page. The latest published version's badge, date and company; the latest
 * version's photos and PDFs (tenant photos added since included); then the buttons, or 「你 {date} 回覆：…」 (AC4).
 */
export function TenantHandoverRecord({ detail, company, locale, leaseId }: { detail: TenantHandoverDetail; company: string; locale: Locale; leaseId: string }) {
  const copy = brandV3TenantHandoverCopy(locale), word = phaseWord(locale, detail.phase);
  const file = (id: string) => `/api/handover/${encodeURIComponent(leaseId)}/${encodeURIComponent(id)}`;
  return <section className="v3-tenant-handover" data-testid="tenant-handover-v3" data-phase={detail.phase}>
    {STYLES}
    <h1 className="t-ho-lead">{copy.title.replace("{phase}", word)}</h1>
    <div className="t-ho-card" data-testid="tenant-handover-record">
      <div className="t-ho-row"><h2>{copy.heading.replace("{phase}", word)}</h2><span className="t-ho-badge">{copy.version.replace("{n}", String(detail.ordinal))}</span></div>
      <p className="t-ho-meta">{copy.recorded.replace("{date}", handoverShortDate(detail.recordedOn)).replace("{company}", company)}</p>
      {detail.files.length > 0 ? <ul className="t-ho-tiles" data-testid="tenant-handover-files">{detail.files.map(f => <li key={f.id}>
        {f.mime.startsWith("image/") ? <a href={file(f.id)}><img src={file(f.id)} alt={f.name} loading="lazy" /><span>{f.name}</span></a> : <a href={file(f.id)}>{f.name}</a>}
      </li>)}</ul> : null}
      {detail.note ? <p className="t-ho-note">{detail.note}</p> : null}
      {detail.reply
        ? <p className="t-ho-replied" data-testid="tenant-handover-replied">{copy.replied.replace("{date}", handoverShortDate(detail.reply.on)).replace("{response}", detail.reply.response === "confirm" ? copy.confirm : copy.disagree)}</p>
        : <HandoverControls key={detail.shownVersionId} leaseId={leaseId} phase={detail.phase} shownVersionId={detail.shownVersionId} photoCount={detail.photoCount} copy={copy} />}
    </div>
  </section>;
}

/** R10-HO-PHASES (TEN-58-AC10): both phases, newest first; each row opens that phase. */
export function TenantHandoverList({ phases, locale, leaseId }: { phases: TenantHandoverPhaseRow[]; locale: Locale; leaseId: string }) {
  const copy = brandV3TenantHandoverCopy(locale);
  return <section className="v3-tenant-handover" data-testid="tenant-handover-list">
    {STYLES}
    <h1 className="t-ho-lead">{copy.listTitle}</h1>
    <ul className="t-ho-list">{phases.map(p => <li key={p.phase}><Link className="t-ho-item" href={handoverHref(leaseId, p.phase)} data-phase={p.phase}>
      <span><b>{copy.heading.replace("{phase}", phaseWord(locale, p.phase))}</b>
        <span className="t-ho-sub">{p.replied && p.repliedOn ? copy.listReplied.replace("{date}", p.repliedOn) : copy.listPending}</span></span>
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
    </Link></li>)}</ul>
  </section>;
}

/** TEN-58-AC7: no record. */
export function TenantHandoverEmpty({ locale }: { locale: Locale }) {
  const copy = brandV3TenantHandoverCopy(locale);
  return <section className="v3-tenant-handover" data-testid="tenant-handover-empty">{STYLES}<h1 className="t-ho-lead">{copy.listTitle}</h1><div className="t-ho-card"><p>{copy.empty}</p></div></section>;
}

/** TEN-58-AC7: skeletons, no photos. */
export function TenantHandoverLoading() {
  return <section className="v3-tenant-handover" data-testid="tenant-handover-loading" aria-busy="true">
    {STYLES}<div className="t-ho-skel t-ho-skel-lead" aria-hidden="true" /><div className="t-ho-skel t-ho-skel-card" aria-hidden="true" />
  </section>;
}

/** TEN-58-AC7: a failed read, with 「再試一次」 back to the same page. */
export function TenantHandoverError({ locale, href }: { locale: Locale; href: string }) {
  const copy = brandV3TenantHandoverCopy(locale);
  return <section className="v3-tenant-handover" data-testid="tenant-handover-error">
    {STYLES}<h1 className="t-ho-lead">{copy.listTitle}</h1>
    <div className="t-ho-card" role="alert"><p>{copy.readFailed}</p><Link className="t-ho-outline" href={href}>{copy.retry}</Link></div>
  </section>;
}
