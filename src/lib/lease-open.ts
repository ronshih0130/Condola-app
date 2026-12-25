import { redirect } from "next/navigation";

/** TEN-64-AC7: the route that makes one of the tenant's own leases, and so its company, the open one, then goes to `to`. */
export const LEASE_OPEN_PATH = "/t/lease/open";
const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
/** The tenant pages it may lead to; anything else is 首頁. */
const PAGES = ["/t", "/t/pay", "/t/repair", "/t/lease", "/t/messages", "/t/settlement", "/t/id"];

/** `to` is a tenant page, with its query when the page was opened by a link that names the lease. */
export function leaseOpenHref(leaseId: string, to: string): string {
  return `${LEASE_OPEN_PATH}?${new URLSearchParams({ lease: leaseId, to })}`;
}

/**
 * What the route's address asks for, or null without a lease. The page is always one of ours, rebuilt from its parts. A page
 * that names the lease gets `opened`: the route already chose, so the page never sends it here again.
 */
export function leaseOpenTarget(params: URLSearchParams): { leaseId: string; page: string; query: URLSearchParams } | null {
  const leaseId = params.get("lease") ?? "";
  if (!UUID.test(leaseId)) return null;
  const [path, ...rest] = (params.get("to") ?? "").split("?");
  if (!PAGES.includes(path)) return { leaseId: leaseId.toLowerCase(), page: "/t", query: new URLSearchParams() };
  const query = new URLSearchParams(rest.join("?"));
  if (query.has("lease")) { query.set("lease", leaseId.toLowerCase()); query.set("opened", "1"); }
  return { leaseId: leaseId.toLowerCase(), page: path, query };
}

/**
 * The picker lists the running leases of every company; a page reads the open company. When the lease a Brand 3.0 page would
 * show is another company's, that company opens first. A lease that is chosen already decides the company, so never twice.
 */
export function openLeaseCompany(session: { orgId: string; leaseId: string | null }, lease: { lease_id: string; org_id: string }, page: string): void {
  if (lease.org_id !== session.orgId && lease.lease_id !== session.leaseId) redirect(leaseOpenHref(lease.lease_id, page));
}
