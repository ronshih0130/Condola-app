import React from "react";
import type { EsignCardProps } from "../m/leases/esign-card";
import type { Session } from "../../../server/types";
import { paperContractAvailableFor, paperContractView3 } from "../../../server/paper-contract-v3";
import { importedLeaseDay, paperDateContext } from "../../../server/paper-contract-ui";
import { PaperCard, type PaperCardProps } from "./card";
import { PaperStyles, SigningReadError } from "./views";

/** MGT-158-AC7: hosted on the existing lease page's brand_v3 path, never the v2 signing controls. */
export async function PaperContractEntry({ session, leaseId, esign, status, archived, place, tenant, electronic }: {
  electronic?: EsignCardProps; session: Session; leaseId: string; esign: string; status: string; archived: boolean; place: string; tenant: string;
}) {
  if (session.kind !== "staff" || (session.role !== "admin" && session.role !== "manager")) return null;
  if (status === "cancelled" || !(await paperContractAvailableFor(session))) return null;
  // MGT-191-AC5: an unreadable signing state must never fall back to the send or upload form.
  const failed = () => <SigningReadError leaseId={leaseId} locale={session.locale} />;
  const view = await paperContractView3(session, leaseId).catch(() => null);
  if (!view?.upload) return failed(); // No fallback writes after a denied/failed read.
  if (view.upload === "cancelled") return null;
  const context = await paperDateContext(session, "leases.edit").catch(() => null);
  if (!context) return failed();
  const dates = { timezone: context.timezone, calendar: session.calendar, locale: session.locale };
  // The admitted panel supplies the void action. Paper eligibility also covers
  // earlier versions and remains available when the online panel is off.
  const read = electronic?.view;
  const online: PaperCardProps["online"] = read?.mode === "online" && (read.state === "open" || read.state === "halted")
    ? { caseId: read.caseId, versionId: read.versionId, halted: read.state === "halted", canVoid: read.canVoid && read.v3 }
    : null;
  const live = !!view.contract || view.legacy.length > 0;
  // MGT-158-AC26 匯入日, read only while no paper is recorded (after upload the card is 已簽約（紙本）).
  let imported: string | null = null;
  if (esign === "imported" && !live) {
    try { imported = await importedLeaseDay(session, leaseId, "leases.edit"); } catch { return failed(); }
    // The lease says imported, so a missing day is an unavailable read (GS-02), never the send form.
    if (imported === null) return failed();
  }
  const eligible = !live && !archived && esign !== "fully_signed";
  const canUpload = eligible && view.upload === "allowed" && !online;
  // A voided or expired latest version must not offer a new send over an earlier open or completed signing.
  const showPanel = view.upload === "allowed" || online || (read?.mode === "online" && read.state === "completed");
  return <><PaperStyles /><PaperCard electronic={showPanel ? electronic : undefined} key={leaseId} leaseId={leaseId} view={view} role={session.role} today={context.today} dates={dates} subtitle={[place, tenant].filter(Boolean).join("・")}
    online={eligible && view.upload === "open" ? online : null} imported={imported} canUpload={canUpload} canVoid={session.role === "admin" && !!view.contract && status === "active" && !archived && esign !== "imported"} /></>;
}
