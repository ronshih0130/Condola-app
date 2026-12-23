/** TEN-63-AC3: the address in a tenant's signing mail. It names the signing only; the server finds the lease. */
export const SIGNING_MAIL_PATH = "/t/lease/signing";
const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export function signingMailIds(params: URLSearchParams): { caseId: string; versionId: string } | null {
  const caseId = params.get("caseId") ?? "", versionId = params.get("versionId") ?? "";
  return UUID.test(caseId) && UUID.test(versionId) ? { caseId: caseId.toLowerCase(), versionId: versionId.toLowerCase() } : null;
}

export function signingMailHref(ids: { caseId: string; versionId: string }) {
  return `${SIGNING_MAIL_PATH}?${new URLSearchParams(ids)}`;
}

/** The lease page for one signing. `opened` says the route already chose the lease, so the page never sends it back. */
export function signingMailPage(ids: { caseId: string; versionId: string }) {
  return `/t/lease?${new URLSearchParams({ ...ids, opened: "1" })}`;
}

/**
 * Mails sent before TEN-63 point at /t/lease?caseId&versionId. Their address of today, or null when this is not such a
 * link. Malformed ids are not passed on; the route then answers as for a signing that does not exist.
 */
export function oldSigningMailTarget(path: string, params: URLSearchParams): string | null {
  if (path !== "/t/lease" || !params.has("caseId") || !params.has("versionId") || params.has("opened")) return null;
  return signingMailHref(signingMailIds(params) ?? { caseId: "", versionId: "" });
}

/** The middleware's header, or null for anything but the route's own address. */
export function signingMailTarget(value: string | null): string | null {
  return value?.startsWith(`${SIGNING_MAIL_PATH}?`) ? value : null;
}
