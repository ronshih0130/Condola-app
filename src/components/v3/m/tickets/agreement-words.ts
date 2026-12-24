import type { Locale } from "../../../../i18n";
import { makeT } from "../../../../i18n";
import { staffVisitAnswerCopy } from "../../../../i18n/lanes/brand-v3-staff-visit-answer";
import { brandV3TenantVisitCopy } from "../../../../i18n/lanes/brand-v3-tenant-visit";
import { ticketRelayCopy } from "../../../../i18n/lanes/brand-v3-ticket-relay";
import { vendorVisitCopy } from "../../../../i18n/lanes/brand-v3-vendor-visit";
import type { TicketRelay } from "../../../../server/b3-ticket-relay";
import type { AgreementRefusal } from "../../../../server/b095-vendor-visit";
import type { VendorDispatchView } from "../../../../server/vendor-repair";
import type { PhoneAgreementWords } from "../../vendor/vendor-visit-phone";

/** Why no time can be agreed with the vendor, as far as the staff page has read it: the reasons of app.b088_agreement_refusal, in its
 * order. Not here: a vendor who hasn't answered yet, which the page can't read. */
export function agreementStop(job: Pick<VendorDispatchView, "revoked" | "expiresAt" | "sharing"> | null | undefined, relay: TicketRelay | null, nowIso: string): AgreementRefusal | null {
  if (job && (job.revoked || Date.parse(job.expiresAt) <= Date.parse(nowIso))) return "link";
  if (job?.sharing && !job.sharing.approved) return "unshared";
  return relay?.state === "ready" && relay.view === "estimate" && relay.relay.why === "blocked_declined" ? "declined" : null;
}

/** Those reasons in words, for the page and for the open form. */
export function agreementWords(vendor: string, locale: Locale): PhoneAgreementWords & { refused: Record<AgreementRefusal, string> } {
  const why = ticketRelayCopy(locale).why;
  return { refused: { no_version: vendorVisitCopy.estimateFirst, work_not_allowed: vendorVisitCopy.estimateApproval, link: why.blocked_link, unshared: why.blocked_unshared,
    undecided: staffVisitAnswerCopy(locale).vendorUndecided.replace("{name}", () => vendor), declined: why.blocked_declined },
    changed: makeT(locale)("i_join_changed"), failed: brandV3TenantVisitCopy(locale).saveFailed };
}
