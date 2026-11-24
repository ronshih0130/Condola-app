import { portalPageTarget, sameId } from "../../../../lib/portal-page";

/** MGT-158-AC19: an owner invite may be hosted on this lease, but still targets the owner page's contact.
 * The server action keeps its existing org/contact authorization. A navigation to another lease cannot issue.
 */
export function signingOwnerInviteTarget(pathname: string, contactId: string, hostLeaseId?: string) {
  const page = portalPageTarget(pathname);
  if (!hostLeaseId || !page || page.kind !== "tenant" || !sameId(page.pageId, hostLeaseId)) return null;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(contactId)) return null;
  return { kind: "owner" as const, pageId: contactId };
}
