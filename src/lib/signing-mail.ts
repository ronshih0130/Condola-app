/** TEN-63-AC3: the address in a tenant's signing mail. It names the signing only; the server finds the lease. */
export const SIGNING_MAIL_PATH = "/t/lease/signing";
/** OWN-37-AC1: the same for an owner's signing mail. */
export const OWNER_SIGNING_MAIL_PATH = "/o/leases/signing";
const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export function signingMailIds(params: URLSearchParams): { caseId: string; versionId: string } | null {
  const caseId = params.get("caseId") ?? "", versionId = params.get("versionId") ?? "";
  return UUID.test(caseId) && UUID.test(versionId) ? { caseId: caseId.toLowerCase(), versionId: versionId.toLowerCase() } : null;
}

export function signingMailHref(ids: { caseId: string; versionId: string }, path = SIGNING_MAIL_PATH) {
  return `${path}?${new URLSearchParams(ids)}`;
}

/** The lease page for one signing. `opened` says the route already chose the lease, so the page never sends it back. */
export function signingMailPage(ids: { caseId: string; versionId: string }) {
  return `/t/lease?${new URLSearchParams({ ...ids, opened: "1" })}`;
}

/** The owner's page for one signing. `opened` says the route already chose the company. */
export function ownerSigningMailPage(leaseId: string, ids: { caseId: string; versionId: string }) {
  return `/o/leases/${leaseId}/esign?${new URLSearchParams({ ...ids, opened: "1" })}`;
}

/**
 * Mails sent earlier point at the page itself: /t/lease or /o/leases/<lease>/esign, with ?caseId&versionId. Their address of
 * today, or null when this is not such a link. Malformed ids are not passed on; the route then answers as for a signing that
 * does not exist.
 */
export function oldSigningMailTarget(path: string, params: URLSearchParams): string | null {
  const route = path === "/t/lease" ? SIGNING_MAIL_PATH : /^\/o\/leases\/[^/]+\/esign$/.test(path) ? OWNER_SIGNING_MAIL_PATH : null;
  if (!route || !params.has("caseId") || !params.has("versionId") || params.has("opened")) return null;
  return signingMailHref(signingMailIds(params) ?? { caseId: "", versionId: "" }, route);
}

/** The middleware's header, or null for anything but that route's own address. */
export function signingMailTarget(value: string | null, path = SIGNING_MAIL_PATH): string | null {
  return value?.startsWith(`${path}?`) ? value : null;
}
