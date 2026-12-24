import React from "react";
import Link from "@/components/link";
import type { Locale } from "../../../../i18n";
import { leasesCopy } from "../../../../i18n/lanes/brand-v3-leases";
import type { LeasePanel } from "../../../../server/b3-lease-panel";
import { displaySampleName } from "../../../../server/sandbox-data";
import { OpsDrawer } from "../ops-drawer";
import { listDate } from "../wide-list-format";
import { LeaseGapForm } from "./lease-gap-form";

// B-057 S3 R3-PANEL / R10-LEASE-GAP (MGT-113-AC1…AC7). URL state (?lease=…), so 「關閉」 and Escape return to the
// same list place with the search and page kept (AC6); a read failure stays inside the drawer (AC7).
const fill = (text: string, vars: Record<string, string>) => Object.entries(vars).reduce((o, [k, v]) => o.replaceAll(`{${k}}`, v), text);

export function LeasePanelDrawer({ panel, locale, closeHref, retryHref, v4 = false }: { panel: LeasePanel; locale: Locale; closeHref: string; retryHref: string; /** 4.0 writes dates as 2027/3/14. */ v4?: boolean }) {
  const c = leasesCopy(locale).panel;
  const head = (title: string) => <div className="v3-ops-drawer-head"><h2 id="ops-drawer-title">{title}</h2>
    <Link className="btn txt" href={closeHref} scroll={false} data-ops-close="">{c.close}</Link></div>;
  if (panel.state !== "ready") return <OpsDrawer titleId="ops-drawer-title" testId="ops-lease">
    {head(fill(c.title, { 租客: "" }).replace(/．$/, ""))}
    {panel.state === "forbidden" ? <div className="v3-ops-empty" role="status"><h3>{leasesCopy(locale).permission}</h3><p>{leasesCopy(locale).permissionHint}</p></div>
      : <div className="v3-ops-empty" role="alert"><p>{c.failed}</p><Link className="btn pri" href={retryHref} scroll={false}>{c.retry}</Link></div>}
  </OpsDrawer>;
  const term = v4 ? [panel.startDate, panel.endDate].filter(Boolean).map(day => listDate(day, day, true)).join(" – ") : `${panel.startDate}～${panel.endDate ?? ""}`;
  return <OpsDrawer titleId="ops-drawer-title" testId="ops-lease">
    {head(fill(c.title, { 租客: displaySampleName(panel.tenant) }))}
    <dl className="v3-ops-kv">
      <dt>{c.tenant}</dt><dd>{panel.parties.map(p => displaySampleName(p.name)).join("、")}</dd>
      <dt>{c.term}</dt><dd>{term}</dd>
      <dt>{c.unit}</dt><dd>{displaySampleName(panel.place)}</dd>
    </dl>
    <section className="v3-ops-gaps" aria-labelledby="ops-gaps-title">
      <h3 id="ops-gaps-title">{c.gapsHead}</h3>
      {panel.gaps.length === 0 ? <p data-testid="lease-no-gap">{c.noGap}</p> : <>
        <p className="v3-ops-note">{c.gapsHint}</p>
        {panel.canFill ? <LeaseGapForm leaseId={panel.id} gaps={panel.gaps.map(g => ({ contactId: g.contactId, name: displaySampleName(g.name) }))}
          labels={{ email: c.email, placeholder: c.emailPh, save: c.fillOne, failed: c.saveFailed }} showNames={panel.parties.length > 1} />
          : <ul className="v3-ops-gap-list">{panel.gaps.map(g => <li key={g.contactId}>{c.email}{panel.parties.length > 1 ? `・${displaySampleName(g.name)}` : ""}</li>)}</ul>}
      </>}
    </section>
    <div className="v3-ops-drawer-foot">
      <Link className="btn" href={`/m/leases/${panel.id}`}>{c.terms}</Link>
    </div>
  </OpsDrawer>;
}
