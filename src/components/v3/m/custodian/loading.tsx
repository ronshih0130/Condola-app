import React from "react";
import Link from "@/components/link";
import type { Locale } from "../../../../i18n";
import { brandV3CustodianCopy } from "../../../../i18n/lanes/brand-v3-custodian";

export function CustodianStyles() {
  return <><link rel="stylesheet" href="/brand/v3/custodian.css" precedence="brand-v3" /></>;
}

function Loading({ owner }: { owner: boolean }) {
  return <><CustodianStyles /><div aria-busy="true" className="card v3-custodian"><span className="v3-custodian-skeleton" aria-hidden="true" />
    {Array.from({ length: owner ? 3 : 2 }, (_, i) => <span key={i} className="v3-custodian-skeleton" aria-hidden="true" />)}</div></>;
}

export function PropertyCustodianLoading(_props: { locale?: Locale } = {}) { return <Loading owner={false} />; }
export function OwnerCustodianLoading(_props: { locale?: Locale } = {}) { return <Loading owner />; }
export function CustodianLoadError({ locale, retryHref }: { locale: Locale; retryHref: string }) {
  const c = brandV3CustodianCopy(locale);
  return <><CustodianStyles /><section className="card v3-custodian"><p role="alert">{c.loadError}</p><a className="btn pri" href={retryHref}>{c.retry}</a></section></>;
}

/** CoS 12/05: the 3.0 head crumb (as on /m/owners/[id]); the name links back to the property or owner page. */
export function CustodianHead({ template, name, href }: { template: string; name: string; href: string }) {
  const at = template.indexOf("{name}");
  const before = at < 0 ? template : template.slice(0, at);
  const after = at < 0 ? "" : template.slice(at + "{name}".length);
  return <><link rel="stylesheet" href="/brand/v3/invite-card.css" precedence="brand-v3" />
    <header className="v3-invite-head" data-testid="custodian-head"><p className="v3-invite-crumb">{before}<Link href={href}>{name}</Link>{after}</p></header></>;
}
