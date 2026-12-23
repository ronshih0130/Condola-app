import { contactNotificationCopy } from "../../../../i18n/lanes/notification-center";
import React from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "../../../../i18n";
import { tenantsCopy } from "../../../../i18n/lanes/brand-v3-tenants";
import { tenantOneCopy } from "../../../../i18n/lanes/brand-v3-tenant-one";
import type { TenantOneResult, TenantOneReady } from "../../../../server/b3-tenant-one";
import { displaySampleName } from "../../../../server/sandbox-data";
import { statusKey } from "../../../ui";
import { EmptyIllustration } from "../../../empty-illustration";
import { RoleAvatar } from "../../role-avatar";
import { TenantsLoading } from "./tenants";
import type { JoinCard } from "../../../../server/join-card";
import { JoinCardV3 } from "../join-card";
import { phoneHistoryHref } from "./phone-history";
import { phoneHistoryCopy } from "../../../../i18n/lanes/brand-v3-phone-history";

export const TenantOneLoading = TenantsLoading;
export function tenantOneLead(data: TenantOneReady, locale: Locale) {
  // With multiple active leases, avoid making one unit look like the only home.
  const active = data.leases.filter(l => l.status==="active");
  const lease = active.length===1 ? active[0] : null;
  if (!lease?.endDate || !lease.place) return displaySampleName(data.name);
  const values = { name:displaySampleName(data.name),unit:displaySampleName(lease.place),date:lease.endDate };
  return tenantOneCopy(locale).lead.replace(/\{(name|unit|date)\}/g,(_,key:keyof typeof values) => values[key]);
}

export function TenantOneView({ data,locale,id,editor,canAddLease=false,join }: {
  editor?: { editable: boolean; render: () => React.ReactNode };
  data: TenantOneResult | { state: "forbidden" }; locale: Locale; id: string; canAddLease?: boolean; join?: JoinCard | null;
}) {
  const c = tenantsCopy(locale), d = tenantOneCopy(locale), t = makeT(locale);
  if (data.state!=="ready") return <section className="v3-tenants"><h1>{c.title}</h1>
    {data.state==="forbidden" ? <p role="status">{c.permission}</p> : <div role="alert"><p>{c.failed}</p>
      <Link className="btn" href={`/m/tenants/${encodeURIComponent(id)}`}>{c.retry}</Link></div>}</section>;
  return <section className="v3-tenants v3-tenant-one" data-testid="v3-tenant-one">
    <header className="v3-tenants-lead"><RoleAvatar role="t" locale={locale} decorative /><h1>{tenantOneLead(data,locale)}</h1></header>
    {/* Inviting again starts from the contact card's own correction area or the lease on this plain page. */}
    {join && <JoinCardV3 card={join} kind="tenant" contactId={id} name={data.name} />}
    <section className="v3-tenants-card v3-tenant-one-contact" aria-labelledby="tenant-contact-title">
      <h2 id="tenant-contact-title">{d.contact}</h2>
      <dl>
        {data.canViewContact && <div><dt>{c.phone}</dt><dd>{data.phone ? <>
          <span className="num">{data.phone}</span>
          {data.mobileRequired && data.legacyPhoneNotice && <><span className="v3-tenants-tooltip" tabIndex={0} aria-describedby="tenant-phone-tip">
            <span className="v3-tenants-badge">{c.unverified}</span><span role="tooltip" id="tenant-phone-tip">{c.unverifiedTip}</span>
          </span><p className="v3-tenant-one-source">{c.staff}</p></>}
        </> : c.absent}</dd></div>}
        {data.lineVisible !== false && <div><dt>{c.line}</dt><dd>{data.lineLinked ? c.joined : c.notJoined}</dd></div>}
        {data.canViewContact && <div><dt>{d.email}</dt><dd>{data.email || c.absent}</dd></div>}
      </dl>
      {data.canViewContact && data.notificationOff && contactNotificationCopy[locale].off && <p>{contactNotificationCopy[locale].off}</p>}
      {data.canViewContact && editor?.render()}
      {data.phoneHistory && <Link className="v3-tenant-one-history" href={phoneHistoryHref(id)} data-testid="phone-history-link">{phoneHistoryCopy(locale).entry}</Link>}
    </section>
    {data.canViewContact && !editor?.editable && data.mobileRequired && <aside className="v3-tenant-one-note"><p>{d.note}</p></aside>}
    {/* MGT-177-AC9 edits company contact details only before joining. Joined tenants
        stay with MGT-76 (OTP) and get no edit link. B-076a history is independent. */}
    {!data.leases.length ? <div className="v3-tenants-card v3-tenants-empty">
      <section className="empty-state" data-testid="empty-TENID">
        <EmptyIllustration name="doc" />
        <h2>{d.emptyLease}</h2><p>{t("es_TENID_reason")}</p>
      </section>
      {canAddLease && <Link className="btn" href="/m/leases/new">{t("es_TENID_action")}</Link>}
    </div> : <section className="v3-tenants-card v3-tenant-one-leases" aria-labelledby="tenant-leases-title">
      <h2 id="tenant-leases-title">{t("i_nav_leases")}</h2>
      <ul>{data.leases.map(lease => <li key={lease.id}>
        <Link href={`/m/leases/${lease.id}`}>{displaySampleName(lease.place)}</Link>
        <span>{t(statusKey(lease.status))}</span>
        {lease.endDate && <span>{t("i_end_date")} <span className="num">{lease.endDate}</span></span>}
      </li>)}</ul>
    </section>}
  </section>;
}
