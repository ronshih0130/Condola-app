import React from "react";
import { makeT } from "@/i18n";
import { actionReversePayment } from "@/server/auth-actions";
import { FlowError, logServerError } from "@/server/errors";
import { parseListQuery } from "@/server/list-search";
import { companyToday } from "@/server/paid-date";
import { paymentPanelLinks } from "@/server/payment-panel-links";
import { can, rolesFor } from "@/server/perms";
import { paymentListPage } from "@/server/queries";
import { isUuid } from "@/server/repair-rules";
import type { Session } from "@/server/types";
import { recordedReportIds } from "@/server/waiting-report-rows";
import { PaymentListV4, type PaymentListData } from "./payment-list";

const ROLE = { admin: "i_role_admin", manager: "i_role_manager", accountant: "i_role_accountant", maintenance: "i_role_maintenance" } as const;

/** /m/payments/list in 4.0, only where the confirmation panel can also reject a report (otherwise the 3.0 list keeps both on the row). */
export async function PaymentListRouteV4({ session, params }: { session: Session; params: { page?: string; reverse?: string; error?: string; done?: string } }) {
  const { page } = parseListQuery({ page: params.page }), canReverse = can(session, "pay.reverse"), t = makeT(session.locale);
  const data = await (async (): Promise<PaymentListData> => {
    const list = await paymentListPage(session, page, canReverse && isUuid(String(params.reverse)) ? params.reverse : undefined), ids = (status: string) => list.rows.filter(row => row.status === status).map(row => row.id);
    return { state: "ready", ...list, today: await companyToday(session), links: await paymentPanelLinks(session, ids("submitted")), recorded: await recordedReportIds(session, ids("rejected")),
      canConfirm: can(session, "pay.record"), canReverse, reverseRoles: rolesFor("pay.reverse").map(role => t(ROLE[role])).join(t("i_list_sep")), rentPage: can(session, "stmt.view") && (!session.customRole || can(session, "tenants.contact")) };
  })().catch((error): PaymentListData => {
    if (error instanceof FlowError && error.key === "errors.forbidden") return { state: "forbidden" };
    logServerError("payment_list_v4", error);
    return { state: "failed", page };
  });
  return <PaymentListV4 data={data} locale={session.locale} error={params.error} sameSaved={params.done === "same"} reverseAction={actionReversePayment} />;
}
