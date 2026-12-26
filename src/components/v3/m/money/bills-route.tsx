import React, { Suspense } from "react";
import { redirect } from "next/navigation";
import { mgt169Copy } from "../../../../i18n/lanes/brand-v3-mgt169";
import { generateFullBillsAction } from "../../../../server/j32-full-bill-actions";
import { generateBillsAction } from "../../../../server/b169-actions";
import { billPostingEnabledForOrg, billsView, readBillPreview } from "../../../../server/b169-bills";
import { moveOutDateOffered } from "../../../../server/move-out-date";
import { BILLS_PATH, billsHref, validBillMonth } from "../../../../server/b169-paths";
import { taipeiToday } from "../../../../server/money";
import { can } from "../../../../server/perms";
import { logServerError } from "../../../../server/errors";
import { importDepositLinkOffered } from "../../../../server/import-deposit-list";
import { pageBrandV4 } from "../../../../server/brand-v4";
import { BillsFailedV4, BillsLoadingV4, BillsV4 } from "../../../v4/bills";
import type { Session } from "../../../../server/types";
import { fullBillReadForOrg, fullBillView, readFullBillPreview } from "../../../../server/j32-full-bill-preview";
import { BillsFailed, BillsLoading, BillsPage } from "./bills";
import { FullBillsPage } from "./full-bills";

/**
 * 帳單預覽 (R1-BILL rent only; MGT-169-AC6…AC8) once the page gate (brand_v3 + billing_previews) is open.
 * P-ADM and P-ACC only (stmt.generate): every other staff role gets the 3.0 no-permission page (MGT-169-AC8; the
 * maintenance role is already refused by the /m/payments route permission). The skeleton shows while the preview is read.
 */
export async function BillsRoute({ session, month }: { session: Session; month?: string }) {
  if (session.kind !== "staff" || !can(session, "stmt.generate")) redirect("/m/noperm?need=stmt.generate");
  const selected = validBillMonth(month) ? month : undefined;
  if (await pageBrandV4(session.orgId)) return <Suspense key={selected ?? ""} fallback={<BillsLoadingV4 locale={session.locale} />}><BillsBody session={session} month={selected} v4 /></Suspense>;
  // eslint-disable-next-line @next/next/no-css-tags
  return <><link rel="stylesheet" href="/brand/v3/mgt169.css" />
    <Suspense key={selected ?? ""} fallback={<BillsLoading label={mgt169Copy(session.locale).billsTitle} />}>
      <BillsBody session={session} month={selected} /></Suspense></>;
}

export async function BillsBody({ session, month, v4 = false }: { session: Session; month?: string; /** the 4.0 drawing */ v4?: boolean }) {
  const Failed = v4 ? BillsFailedV4 : BillsFailed;
  // J3 step 2 S1 UI: with full_bill_v1 ON the page is the complete bill (R36), with the S2 writer when posting is also ON. OFF
  // keeps the rent-only pilot exactly as before. A failed flag lookup is a read failure: the pilot shows other amounts.
  let full: boolean;
  try { full = await fullBillReadForOrg(session.orgId); }
  catch (error) {
    logServerError("j32_full_bill_flag", error);
    return <Failed locale={session.locale} retryHref={month ? billsHref(month) : BILLS_PATH} />;
  }
  if (full) return <FullBillsBody session={session} month={month} v4={v4} />;
  const preview = await readBillPreview(session, month);
  if (preview.state === "forbidden") redirect("/m/noperm?need=stmt.generate");
  if (preview.state !== "ready") return <Failed locale={session.locale} retryHref={month ? billsHref(month) : BILLS_PATH} />;
  const posting = await billPostingEnabledForOrg(session.orgId);
  // R1-BILL empty frame: 「補上租約」 for admins only (Ron 2026-11-30).
  const addLease = session.kind === "staff" && (session.customRole?.nativeRole ?? session.role) === "admin" && can(session, "leases.edit");
  // #332: a fresh visit starts from the authoritative preview, never a prior redirect query.
  const importDeposits = v4 && !!(preview.held?.length || preview.heldCount) && await importDepositLinkOffered(session);
  const page = <BillsPage key={`${session.orgId}:${preview.month}`} view={billsView(preview, false)} locale={session.locale} importDeposits={importDeposits} posting={posting} action={generateBillsAction} addLease={addLease} current={taipeiToday().slice(0, 7)} />;
  // A company without the full bill keeps the rent-only page's 3.0 drawing.
  // eslint-disable-next-line @next/next/no-css-tags
  return v4 ? <><link rel="stylesheet" href="/brand/v3/mgt169.css" />{page}</> : page;
}

async function FullBillsBody({ session, month, v4 }: { session: Session; month?: string; v4: boolean }) {
  const Failed = v4 ? BillsFailedV4 : BillsFailed, Page = v4 ? BillsV4 : FullBillsPage;
  const preview = await readFullBillPreview(session, month);
  if (preview.state === "forbidden") redirect("/m/noperm?need=stmt.generate");
  if (preview.state !== "ready") return <Failed locale={session.locale} retryHref={month ? billsHref(month, false) : BILLS_PATH} />;
  const addLease = session.kind === "staff" && (session.customRole?.nativeRole ?? session.role) === "admin" && can(session, "leases.edit");
  const moveOut = await moveOutDateOffered(session);
  const posting = await billPostingEnabledForOrg(session.orgId);
  const importDeposits = v4 && !!(preview.held?.length || preview.heldCount) && await importDepositLinkOffered(session);
  return <Page key={`${session.orgId}:${preview.month}`} view={fullBillView(preview)} locale={session.locale} importDeposits={importDeposits} addLease={addLease} mayCorrect={can(session, "leases.edit")} current={taipeiToday().slice(0, 7)} moveOut={moveOut} action={posting ? generateFullBillsAction : undefined} />;
}
