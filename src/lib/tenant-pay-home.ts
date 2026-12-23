import { isUuid } from "../server/repair-rules";

/** TEN-59-AC1: the payment page of a lease that has ended. */
export const endedLeaseHome = (leaseId: string) => `/t/history/${leaseId.toLowerCase()}`;

/** Where a tenant's report form leads back: the ended lease it was opened from (hidden field `endedLease`), else 繳款. */
export function tenantPayHome(formData: FormData): string {
  const ended = formData.get("endedLease");
  return typeof ended === "string" && isUuid(ended) ? endedLeaseHome(ended) : "/t/pay";
}
