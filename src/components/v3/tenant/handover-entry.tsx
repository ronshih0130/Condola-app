import React from "react";
import Link from "@/components/link";
import { brandV3TenantHandoverCopy } from "../../../i18n/lanes/brand-v3-tenant-handover";
import { assertTenantHandoverAdmitted } from "../../../server/handover";
import type { Session } from "../../../server/types";
import { handoverHref } from "./handover-card";

/**
 * B-114 TEN-58-AC1 / AC10: 更多 › 我的租約 › 「點交」 (the frame's own wording, fnote 4748). Shown only when the handover
 * gate admits this tenant, the same condition as today's 更多 entry. No phase: the page opens the only phase, or the
 * R10-HO-PHASES list when both exist.
 */
export async function TenantHandoverLeaseEntry({ session, leaseId }: { session: Session; leaseId: string }) {
  try { await assertTenantHandoverAdmitted(session, leaseId); } catch { return null; }
  return <HandoverLink locale={session.locale} href={handoverHref(leaseId)} />;
}

/** DS-2 reader has checked the party and handover gates; the GET rechecks before setting selection. */
export function TenantClosedLeaseHandoverEntry({ locale }: Pick<Session, "locale">) {
  return <HandoverLink locale={locale} href="/t/lease/closed-handover" />;
}

function HandoverLink({ locale, href }: Pick<Session, "locale"> & { href: string }) {
  return <div className="t-ls-card t-ls-ho" data-testid="tenant-lease-handover">
    {/* eslint-disable-next-line @next/next/no-css-tags -- ON-only stylesheet, scoped to html[data-brand-v3] */}
    <link rel="stylesheet" href="/brand/v3/tenant-handover.css" />
    <Link className="t-ls-ho-link" href={href} prefetch={href === "/t/lease/closed-handover" ? false : undefined}>{brandV3TenantHandoverCopy(locale).entry}</Link>
  </div>;
}
