import React from "react";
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
