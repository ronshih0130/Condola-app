import React from "react";
import Link from "@/components/link";
import type { Locale } from "@/i18n";
import { j32Copy } from "@/i18n/lanes/brand-v3-j32";
import { fill } from "@/i18n/lanes/brand-v3-mgt169";
import { displaySampleName } from "@/sample-name";
import type { HeldLease } from "@/server/held-leases";

export function HeldLeases({ held, count, locale }: { held?: HeldLease[]; count?: number; locale: Locale }) {
  if (!held?.length && !count) return null;
  const c = j32Copy(locale);
  return <section className="card v3-j32-excluded" style={{ background: "var(--c-warning-soft)" }}>
    <p><strong>{fill(c.heldTitle, { n: count ?? held?.length ?? 0 })}</strong></p>
    <p>{c.heldEarlier}</p>
    <p>{c.checkRent}</p>
    <ul>{held?.map(h => <li key={h.leaseId}>
      {fill(c.heldRow, { lease: [displaySampleName(h.place), h.tenant && displaySampleName(h.tenant)].filter(Boolean).join(" "), date: h.start })}
      {h.pending && c.heldDeposit} <Link className="btn txt" href={`/m/leases/${h.leaseId}?tab=deposit`}>{c.toLease}</Link>
    </li>)}</ul>
  </section>;
}
