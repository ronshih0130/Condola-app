import type { Locale } from "../../../../i18n";
import { makeT } from "../../../../i18n";
import { staffVisitAnswerCopy } from "../../../../i18n/lanes/brand-v3-staff-visit-answer";
import { brandV3TenantVisitCopy } from "../../../../i18n/lanes/brand-v3-tenant-visit";
import { ticketRelayCopy } from "../../../../i18n/lanes/brand-v3-ticket-relay";
import { vendorVisitCopy } from "../../../../i18n/lanes/brand-v3-vendor-visit";
import type { TicketRelay } from "../../../../server/b3-ticket-relay";
import type { AgreementRefusal, StaffVisit } from "../../../../server/b095-vendor-visit";
import type { VendorDispatchView } from "../../../../server/vendor-repair";
import type { PhoneAgreementWords } from "../../vendor/vendor-visit-phone";

/** `no_job`: a vendor is only noted on the repair, nothing was sent. `said`: the page's line about whose turn it is gives this reason already. */
export type AgreementStop = { reason: AgreementRefusal | "no_job"; said: boolean };
const BLOCKED = { blocked_declined: "declined", blocked_link: "link", blocked_unshared: "unshared" } as const;

/** Why no time can be agreed with the vendor, as far as the staff page has read it: the reasons of app.b088_agreement_refusal. A
 * vendor who hasn't answered yet is only in the visit's own read (visitStop). */
export function agreementStop(dispatch: { job: Pick<VendorDispatchView, "revoked" | "expiresAt" | "sharing"> | null } | null | undefined, relay: TicketRelay | null, nowIso: string): AgreementStop | null {
  const why = relay?.state === "ready" && relay.view === "estimate" ? relay.relay.why : null, job = dispatch?.job;
  if (why && why in BLOCKED) return { reason: BLOCKED[why as keyof typeof BLOCKED], said: true };
  const reason = dispatch && !job ? "no_job" : !job ? null : job.revoked || Date.parse(job.expiresAt) <= Date.parse(nowIso) ? "link" : job.sharing && !job.sharing.approved ? "unshared" : null;
  return reason && { reason, said: false };
}

/** The same with what the visit read says about the save (StaffVisit.refusal). */
export const visitStop = (stop: AgreementStop | null, visit: Pick<StaffVisit, "refusal"> | null): AgreementStop | null =>
  stop ?? (visit?.refusal ? { reason: visit.refusal, said: false } : null);

/** Those reasons in words, for the page and for the open form. */
export function agreementWords(vendor: string, locale: Locale): PhoneAgreementWords & { refused: Record<AgreementRefusal, string> } {
  const why = ticketRelayCopy(locale).why;
  return { refused: { no_version: vendorVisitCopy.estimateFirst, work_not_allowed: vendorVisitCopy.estimateApproval, link: why.blocked_link, unshared: why.blocked_unshared,
    undecided: staffVisitAnswerCopy(locale).vendorUndecided.replace("{name}", () => vendor), declined: why.blocked_declined },
    changed: makeT(locale)("i_join_changed"), failed: brandV3TenantVisitCopy(locale).saveFailed };
}

/** The sentence in place of the form; null when the page has it already. */
export const stopLine = (stop: AgreementStop, vendor: string, locale: Locale): string | null => stop.said ? null
  : stop.reason === "no_job" ? ticketRelayCopy(locale).mntStatus.awaiting_dispatch : agreementWords(vendor, locale).refused[stop.reason];
