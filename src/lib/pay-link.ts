const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

/**
 * TEN-68-AC1: the address in a rent reminder, the same in the mail and in LINE. `invoice` opens the bill the reminder is about
 * where several are open. It is a request, never a right: the page asks the database who may see the lease and the bill.
 * Null without a lease; without a bill the lease alone, as in the mails sent before.
 */
export function rentReminderPath(leaseId: string | null | undefined, invoiceId?: string | null): string | null {
  if (!leaseId || !UUID.test(leaseId)) return null;
  return `/t/pay?lease=${leaseId.toLowerCase()}&via=n${invoiceId && UUID.test(invoiceId) ? `&invoice=${invoiceId.toLowerCase()}` : ""}`;
}

/**
 * A rent reminder's link names the lease whose bill it is about (/t/pay?lease=…), and the bill. A layout can't read the query, so the
 * middleware passes this address on, and signing in or accepting the terms leads back to that bill. It is built here from the
 * two ids and one fixed word: nothing else of the request's address is kept. Null for any other address.
 */
export function payLinkTarget(path: string, params: URLSearchParams): string | null {
  const lease = params.get("lease") ?? "", invoice = params.get("invoice") ?? "";
  if (path !== "/t/pay" || !UUID.test(lease)) return null;
  return `/t/pay?${new URLSearchParams({ lease: lease.toLowerCase(), ...(params.get("via") === "n" ? { via: "n", ...(UUID.test(invoice) ? { invoice: invoice.toLowerCase() } : {}) } : {}) })}`;
}

/** The page that opens one payment an owner is asked to confirm. */
export const ownerPaymentPath = (id: string) => `/o?payment=${encodeURIComponent(id)}`;
/** The same for that page: exactly /o with one payment id. With anything more, or another key, it is no such link. */
export function ownerPaymentTarget(path: string, params: URLSearchParams): string | null {
  const keys = [...params.keys()], payment = params.get("payment") ?? "";
  return path === "/o" && keys.length === 1 && UUID.test(payment) ? ownerPaymentPath(payment.toLowerCase()) : null;
}
/** The middleware's header, or null for anything but that page's own address. */
export function ownerPaymentLink(value: string | null): string | null {
  const [path, query = ""] = (value ?? "").split("?");
  return ownerPaymentTarget(path, new URLSearchParams(query)) === value ? value : null;
}
