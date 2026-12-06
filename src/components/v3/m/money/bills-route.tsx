import React, { Suspense } from "react";
import { redirect } from "next/navigation";
import { mgt169Copy } from "../../../../i18n/lanes/brand-v3-mgt169";
import { generateFullBillsAction } from "../../../../server/j32-full-bill-actions";
import { generateBillsAction } from "../../../../server/b169-actions";
import { billPostingEnabledForOrg, billsView, readBillPreview } from "../../../../server/b169-bills";
import { BILLS_PATH, billsHref, parseBillConflicts, validBillMonth } from "../../../../server/b169-paths";
import { can } from "../../../../server/perms";
import type { Session } from "../../../../server/types";
import { fullBillEnabledForOrg, fullBillView, readFullBillPreview } from "../../../../server/j32-full-bill-preview";
import { BillsFailed, BillsLoading, BillsPage } from "./bills";
import { FullBillsPage } from "./full-bills";

/**
 * 帳單預覽 (R1-BILL rent only; MGT-169-AC6…AC8) once the page gate (brand_v3 + billing_previews) is open.
 * P-ADM and P-ACC only (stmt.generate): every other staff role gets the 3.0 no-permission page (MGT-169-AC8; the
 * maintenance role is already refused by the /m/payments route permission). The skeleton shows while the preview is read.
 */
export function BillsRoute({ session, month, tried, conflict }: { session: Session; month?: string; tried: boolean; conflict?: string }) {
  if (session.kind !== "staff" || !can(session, "stmt.generate")) redirect("/m/noperm?need=stmt.generate");
  const selected = validBillMonth(month) ? month : undefined;
  // eslint-disable-next-line @next/next/no-css-tags
  return <><link rel="stylesheet" href="/brand/v3/mgt169.css" />
    <Suspense key={`${selected ?? ""}:${tried}`} fallback={<BillsLoading label={mgt169Copy(session.locale).billsTitle} />}>
      <BillsBody session={session} month={selected} tried={tried} conflicts={parseBillConflicts(conflict)} /></Suspense></>;
}

export async function BillsBody({ session, month, tried, conflicts = [] }: { session: Session; month?: string; tried: boolean; conflicts?: string[] }) {
  // J3 step 2 S1 UI: with full_bill_v1 ON the page is the complete bill (R36), with the S2 writer when posting is also ON. OFF, or a
  // failed flag lookup, keeps the rent-only pilot exactly as before.
  if (await fullBillEnabledForOrg(session.orgId)) return <FullBillsBody session={session} month={month} />;
  const preview = await readBillPreview(session, month);
  if (preview.state === "forbidden") redirect("/m/noperm?need=stmt.generate");
  if (preview.state !== "ready") return <BillsFailed locale={session.locale} retryHref={month ? billsHref(month, tried) : BILLS_PATH} />;
  const posting = await billPostingEnabledForOrg(session.orgId);
  // R1-BILL empty frame: 「補上租約」 for admins only (Ron 2026-11-30).
  const addLease = session.kind === "staff" && (session.customRole?.nativeRole ?? session.role) === "admin" && can(session, "leases.edit");
  return <BillsPage view={billsView(preview, tried, conflicts)} locale={session.locale} posting={posting} action={generateBillsAction} addLease={addLease} />;
}

async function FullBillsBody({ session, month }: { session: Session; month?: string }) {
  const preview = await readFullBillPreview(session, month);
  if (preview.state === "forbidden") redirect("/m/noperm?need=stmt.generate");
  if (preview.state !== "ready") return <BillsFailed locale={session.locale} retryHref={month ? billsHref(month, false) : BILLS_PATH} />;
  const addLease = session.kind === "staff" && (session.customRole?.nativeRole ?? session.role) === "admin" && can(session, "leases.edit");
  const posting = await billPostingEnabledForOrg(session.orgId);
  return <FullBillsPage key={`${session.orgId}:${preview.month}`} view={fullBillView(preview)} locale={session.locale} addLease={addLease} action={posting ? generateFullBillsAction : undefined} />;
}
