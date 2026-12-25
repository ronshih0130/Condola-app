import React from "react";
import { makeT } from "@/i18n";
import { resolveEmptyCta } from "@/lib/empty-cta";
import { paymentMark } from "@/lib/payment-list-href";
import { actionReversePayment } from "@/server/auth-actions";
import { FlowError, logServerError } from "@/server/errors";
import { readSetupStep } from "@/server/onboarding-progress";
import { companyToday } from "@/server/paid-date";
import { paymentPanelLinks } from "@/server/payment-panel-links";
import { can, rolesFor } from "@/server/perms";
import { paymentListPage } from "@/server/payment-list-page";
import { isUuid } from "@/server/repair-rules";
import type { Session } from "@/server/types";
import { recordedReportIds } from "@/server/waiting-report-rows";
import { PaymentListV4, type PaymentListData } from "./payment-list";

const ROLE = { admin: "i_role_admin", manager: "i_role_manager", accountant: "i_role_accountant", maintenance: "i_role_maintenance" } as const;

/** The same offer as 3.0's empty list (ManagementEmptyState), read only when there is nothing to list. */
async function emptyCta(session: Session) {
  const setup = await readSetupStep(session);
  return resolveEmptyCta({ page: "PAY", setup, can: key => setup.permissions.includes(key) });
}

/** /m/payments/list in 4.0, only where the confirmation panel can also reject a report (otherwise the 3.0 list keeps both on the row). */
export async function PaymentListRouteV4({ session, params }: { session: Session; params: { after?: string; before?: string; reverse?: string; error?: string; done?: string } }) {
  const mark = paymentMark(params), canReverse = can(session, "pay.reverse"), t = makeT(session.locale);
  const data = await (async (): Promise<PaymentListData> => {
    const list = await paymentListPage(session, mark, canReverse && isUuid(String(params.reverse)) ? params.reverse : undefined), ids = (status: string) => list.rows.filter(row => row.status === status).map(row => row.id);
    return { state: "ready", ...list, today: await companyToday(session), links: await paymentPanelLinks(session, ids("submitted")), recorded: await recordedReportIds(session, ids("rejected")),
      canConfirm: can(session, "pay.record"), canReverse, reverseRoles: rolesFor("pay.reverse").map(role => t(ROLE[role])).join(session.locale === "en" ? ", " : t("i_list_sep")), ...(list.rows.length ? {} : { empty: await emptyCta(session) }) };
  })().catch((error): PaymentListData => {
    if (error instanceof FlowError && error.key === "errors.forbidden") return { state: "forbidden" };
    logServerError("payment_list_v4", error);
    return { state: "failed", here: mark };
  });
  return <PaymentListV4 data={data} locale={session.locale} error={params.error} sameSaved={params.done === "same"} reverseAction={actionReversePayment} />;
}
