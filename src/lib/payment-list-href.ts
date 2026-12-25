import type { PaymentMark } from "@/server/payment-list-page";

const MARK = /^(\d{16})\.([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/;
/** The page a link of 繳款紀錄 names; anything else is the first page. */
export function paymentMark(params: { after?: unknown; before?: unknown }): PaymentMark | null {
  const way = params.after !== undefined ? "after" : "before", value = params[way], found = typeof value === "string" ? MARK.exec(value) : null;
  return found ? { way, at: found[1], id: found[2] } : null;
}
/** `reverse`: the payment whose 沖銷 panel is open. */
export function paymentListHref(mark: PaymentMark | null, reverse?: string) {
  const query = [mark ? `${mark.way}=${mark.at}.${mark.id}` : "", reverse ? `reverse=${reverse}` : ""].filter(Boolean).join("&");
  return `/m/payments/list${query ? `?${query}` : ""}`;
}
