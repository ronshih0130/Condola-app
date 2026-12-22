import React from "react";
import Link from "@/components/link";
import type { Locale } from "../../../i18n";
import { brandV3TenantHandoverCopy } from "../../../i18n/lanes/brand-v3-tenant-handover";

/** /t/handover/{lease}[?phase=…] (TEN-58-AC10: no phase → the list or the only phase; a phase → that phase). */
export const handoverHref = (leaseId: string, phase?: "move_in" | "move_out") => `/t/handover/${encodeURIComponent(leaseId)}${phase ? `?phase=${phase}` : ""}`;

/** TEN-58-AC1 RT-HO-CARD on 首頁: text link only, no solid button. */
export function TenantHandoverCard({ phase, company, locale, leaseId }: { phase: "move_in" | "move_out"; company: string; locale: Locale; leaseId: string }) {
  const copy = brandV3TenantHandoverCopy(locale);
  return <div className="t-home-card" data-testid="tenant-home-handover" data-phase={phase}>
    <h2>{copy.card.replace("{company}", company).replace("{phase}", copy.phase[phase])}</h2>
    <Link className="t-home-text" href={handoverHref(leaseId, phase)}>{copy.go}</Link>
  </div>;
}
