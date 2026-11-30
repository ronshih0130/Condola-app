import React, { Suspense } from "react";
import { redirect } from "next/navigation";
import { mgt169Copy } from "../../../../i18n/lanes/brand-v3-mgt169";
import { generateBillsAction } from "../../../../server/b169-actions";
import { billPostingEnabledForOrg, billsView, readBillPreview } from "../../../../server/b169-bills";
import { BILLS_PATH, billsHref, validBillMonth } from "../../../../server/b169-paths";
import { can } from "../../../../server/perms";
import type { Session } from "../../../../server/types";
import { BillsFailed, BillsLoading, BillsPage } from "./bills";

/**
 * 帳單預覽 (R1-BILL rent only; MGT-169-AC6…AC8) once the page gate (brand_v3 + billing_previews) is open.
 * P-ADM and P-ACC only (stmt.generate): every other staff role gets the 3.0 no-permission page (MGT-169-AC8; the
 * maintenance role is already refused by the /m/payments route permission). The skeleton shows while the preview is read.
 */
export function BillsRoute({ session, month, tried }: { session: Session; month?: string; tried: boolean }) {
  if (session.kind !== "staff" || !can(session, "stmt.generate")) redirect("/m/noperm?need=stmt.generate");
  const selected = validBillMonth(month) ? month : undefined;
  // eslint-disable-next-line @next/next/no-css-tags
  return <><link rel="stylesheet" href="/brand/v3/mgt169.css" />
    <Suspense key={`${selected ?? ""}:${tried}`} fallback={<BillsLoading label={mgt169Copy(session.locale).billsTitle} />}>
      <BillsBody session={session} month={selected} tried={tried} /></Suspense></>;
}

export async function BillsBody({ session, month, tried }: { session: Session; month?: string; tried: boolean }) {
  const preview = await readBillPreview(session, month);
  if (preview.state === "forbidden") redirect("/m/noperm?need=stmt.generate");
  if (preview.state !== "ready") return <BillsFailed locale={session.locale} retryHref={month ? billsHref(month, tried) : BILLS_PATH} />;
  const posting = await billPostingEnabledForOrg(session.orgId);
  return <BillsPage view={billsView(preview, tried)} locale={session.locale} posting={posting} action={generateBillsAction} />;
}
