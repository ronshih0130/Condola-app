import { mgt173Copy } from "../../../../i18n/lanes/brand-v3-mgt173";
import { mgt174Copy } from "../../../../i18n/lanes/brand-v3-mgt174";
import { mgt180Copy } from "../../../../i18n/lanes/brand-v3-mgt180";
import { tenantOneCopy } from "../../../../i18n/lanes/brand-v3-tenant-one";
import { inviteCardCopy } from "../../../../i18n/lanes/brand-v3-invite-card";
import type { Mgt180Bill, Mgt180Lease, Mgt180Role, Mgt180Tenant } from "../../../../server/mgt180-lease-page";

/**
 * MGT-180 pure rules (no I/O): tabs (AC2), header lines (AC1) and the 繳款 order (AC4). The page module reads and
 * admits; these decide what shows. Kept free of server imports so every rule is unit-tested directly.
 */

/** AC2: the fixed order. 續約 is appended last only when it applies. */
export const MGT180_TABS = ["summary", "pay", "fees", "deposit", "handover", "settlement", "renewal"] as const;
export type Mgt180Tab = (typeof MGT180_TABS)[number];
export type Mgt180TabGates = Partial<Record<Exclude<Mgt180Tab, "summary">, boolean>>;

/** The tabs this viewer sees, in the AC2 order. A tab whose flag, back end or permission is off is hidden. */
export function mgt180Tabs(gates: Mgt180TabGates): Mgt180Tab[] {
  return MGT180_TABS.filter(tab => tab === "summary" || gates[tab] === true);
}

/** Old `?tab=` values land per the story ("What it replaces"): ledger → 繳款, sign → 概要 at the 簽約 card, msg → 訊息. */
export function mgt180Route(raw: string | undefined, visible: readonly Mgt180Tab[]): { tab: Mgt180Tab; hash?: string; thread?: true } {
  if (raw === "ledger") return visible.includes("pay") ? { tab: "pay" } : { tab: "summary" };
  if (raw === "sign") return { tab: "summary", hash: "lease-signing" };
  if (raw === "msg") return { tab: "summary", thread: true };
  const tab = MGT180_TABS.find(key => key === raw);
  return tab && visible.includes(tab) ? { tab } : { tab: "summary" };
}

/** MGT-178-AC1 naming: a room's 房號; a whole unit's 單位號碼, or 「整戶」 when blank. */
export function mgt180Room(lease: Pick<Mgt180Lease, "roomLabel" | "unitLabel">): string {
  return lease.roomLabel?.trim() || lease.unitLabel?.trim() || mgt180Copy.wholeUnit;
}
/** AC1 title: {物件} {房間}; with two or more 戶, a room reads 「{物件}・{戶} {房間}」; a blank whole unit 「{物件} 整戶」. */
export function mgt180Title(lease: Pick<Mgt180Lease, "propertyName" | "roomLabel" | "unitLabel" | "unitCount">): string {
  const room = mgt180Room(lease);
  if (lease.roomLabel?.trim() && lease.unitCount >= 2 && lease.unitLabel?.trim()) {
    return mgt180Copy.titleUnit.replace("{物件}", lease.propertyName).replace("{戶}", lease.unitLabel.trim()).replace("{房間}", room);
  }
  return `${lease.propertyName} ${room}`;
}
export function mgt180Crumb(lease: Pick<Mgt180Lease, "propertyName">, primary: string | undefined): string {
  // No tenant yet: the approved crumb without its 「・{名字}」 part. Split the template before filling it, so a property
  // name that itself contains 「・」 is never cut.
  const template = primary ? mgt180Copy.crumb : mgt180Copy.crumb.split("・")[0];
  return template.replace("{物件}", lease.propertyName).replace("{名字}", primary ?? "");
}

/** A line-1 sentence: a template whose {姓名} and {房間} become links in the view, or the 簽約 card's own lead. */
export type Mgt180LineOne = { kind: "cancelled" | "terminated" | "ended" | "signing" | "notJoined" | "noTenant" | "notSent" | "activePast" | "active" | "future"; text: string;
  /** Step 5 with one name: {姓名} is that tenant (linked to their page), not the primary. */
  who?: { contactId: string; name: string } };

/**
 * AC1 step 4 (stories.md MGT-180 AC1 line 1, item 4): "A signing exists and is not complete (open, waiting to join,
 * halted, expired, or the company signer's turn)". A halted or expired signing can leave the lease in draft, so the
 * 簽約 card's lead is read for draft and pending_signature alike; imported leases have no signing (steps 1–3, 8–10).
 */
export function mgt180SigningLeadApplies(lease: Pick<Mgt180Lease, "status" | "esign">): boolean {
  return lease.esign !== "imported" && (lease.status === "draft" || lease.status === "pending_signature");
}

/**
 * AC1 line 1, first match wins. `signingLead` is the MGT-158 card's lead when a signing exists and is not complete
 * (null when there is none or the viewer cannot see the card); `notJoined` lists the tenants without an account, in
 * co-tenant order (empty when the viewer may not know). An imported lease follows steps 1–3 and 8–10 only.
 */
export function mgt180LineOne(input: { lease: Pick<Mgt180Lease, "status" | "esign" | "startDate" | "endDate" | "terminatedOn" | "movedOutOn" | "propertyToday">;
  tenants: Pick<Mgt180Tenant, "name">[]; signingLead: string | null; notJoined: { contactId: string; name: string }[] }): Mgt180LineOne | null {
  const { lease, tenants, signingLead, notJoined } = input;
  const imported = lease.esign === "imported";
  const name = tenants[0]?.name;
  if (lease.status === "cancelled") return { kind: "cancelled", text: mgt180Copy.cancelled };
  if (lease.status === "terminated" && lease.terminatedOn) return { kind: "terminated", text: mgt180Copy.terminated.replace("{date}", lease.terminatedOn) };
  if (lease.status === "ended" || lease.status === "terminated") {
    const date = lease.movedOutOn ?? lease.endDate;
    return name && date ? { kind: "ended", text: mgt174Copy.former.replace("{單位}", "{房間}").replace("{date}", date) } : null;
  }
  // A recorded move-out says more than the lease's end date. The day itself is still to come, as for the bills.
  const movedOut = lease.status === "active" ? lease.movedOutOn : null;
  if (name && movedOut && movedOut < lease.propertyToday) return { kind: "ended", text: mgt174Copy.former.replace("{單位}", "{房間}").replace("{date}", movedOut) };
  if (!imported) {
    if (signingLead) return { kind: "signing", text: signingLead };
    if (notJoined.length === 1) return { kind: "notJoined", text: inviteCardCopy("zh-TW").notJoined.replace("{name}", "{姓名}"), who: notJoined[0] };
    if (notJoined.length > 1) return { kind: "notJoined", text: mgt180Copy.notJoinedMany.replace("{n}", String(notJoined.length)) };
    if (lease.status === "draft") return { kind: tenants.length ? "notSent" : "noTenant", text: tenants.length ? mgt180Copy.notSent : mgt180Copy.noTenant };
  }
  if (name && movedOut) return { kind: "active", text: mgt180Copy.movesOut.replace("{date}", movedOut) };
  if (lease.status !== "active" || !name || !lease.endDate) return null;
  if (lease.startDate && lease.startDate > lease.propertyToday) return { kind: "future", text: mgt174Copy.future.replace("{單位}", "{房間}").replace("{date}", lease.startDate) };
  if (lease.endDate < lease.propertyToday) return { kind: "activePast", text: mgt180Copy.activePast.replace("{date}", lease.endDate) };
  return { kind: "active", text: tenantOneCopy("zh-TW").lead.replace("{name}", "{姓名}").replace("{unit}", "{房間}").replace("{date}", lease.endDate) };
}

export type Mgt180Urgent = { kind: "overdue" | "reported" | "inviteFailed" | "renewal"; tone: "danger" | "warn"; text: string; href: string };

/**
 * AC1 line 2: the single most urgent item, or nothing. Items 1–3 only on an active lease (signed, started or not);
 * item 4 only once it has started. Ties: the earliest month, then the co-tenant order. P-ACC never gets item 3.
 * The whole sentence is the link; on the target tab the fragment scrolls to the row.
 */
export function mgt180LineTwo(input: { leaseId: string; role: Mgt180Role; room: string;
  lease: Pick<Mgt180Lease, "status" | "startDate" | "propertyToday"> & Partial<Pick<Mgt180Lease, "terminatedOn" | "movedOutOn">>; bills: Pick<Mgt180Bill, "month" | "status">[];
  failedInvites: string[]; renewal: { date: string } | null }): Mgt180Urgent | null {
  const { lease, room } = input;
  if (lease.status !== "active") return null;
  const c = mgt173Copy("zh-TW");
  const base = `/m/leases/${encodeURIComponent(input.leaseId)}`;
  const month = (value: string) => String(Number(value.slice(5, 7)));
  const oldest = (status: string) => input.bills.filter(bill => bill.status === status).sort((a, b) => a.month.localeCompare(b.month))[0];
  for (const status of ["overdue", "reported"] as const) {
    const bill = oldest(status);
    if (bill) return { kind: status, tone: status === "overdue" ? "danger" : "warn",
      text: c[status].replace("{房間}", room).replace("{月}", month(bill.month)), href: `${base}?tab=pay#bill-${bill.month}` };
  }
  if (input.role !== "accountant" && input.failedInvites.length) {
    return { kind: "inviteFailed", tone: "danger", text: c.inviteFailed.replace("{房間}", room), href: `${base}?tab=summary#tenant-invite-${input.failedInvites[0]}` };
  }
  const started = !lease.startDate || lease.startDate <= lease.propertyToday;
  // Nobody is asked to renew with a tenant who has left (app.b124_lease_ended).
  const ended = !!lease.terminatedOn || (!!lease.movedOutOn && lease.movedOutOn < lease.propertyToday);
  if (started && !ended && input.renewal) return { kind: "renewal", tone: "warn", text: c.renewal.replace("{房間}", room).replace("{date}", input.renewal.date), href: `${base}?tab=renewal` };
  return null;
}

/** AC4: every month of this lease, newest month first (the reader orders too; the page never relies on it). */
export function mgt180BillOrder<T extends Pick<Mgt180Bill, "month">>(bills: readonly T[]): T[] {
  return [...bills].sort((a, b) => b.month.localeCompare(a.month));
}

/** AC4 row link: 已回報・待確認 opens the confirm panel with pay.record; every other row opens that month's money-page row. */
export function mgt180BillHref(bill: Pick<Mgt180Bill, "month" | "status" | "leaseId" | "reportId">, payRecord: boolean): string {
  const month = encodeURIComponent(bill.month);
  if (bill.status === "reported" && payRecord && bill.reportId) return `/m/payments?month=${month}&tab=yours&confirm=${encodeURIComponent(bill.reportId)}`;
  return `/m/payments?month=${month}&tab=all#bill-${encodeURIComponent(bill.leaseId)}`;
}

/** AC1 「更多 › 傳訊息」: a joined tenant or an existing conversation, not cancelled, and messages.send. */
export function mgt180CanMessage(input: { status: string; threadId: string | null; anyJoined: boolean; messagesSend: boolean }): boolean {
  return input.messagesSend && input.status !== "cancelled" && (input.anyJoined || !!input.threadId);
}

/** MGT-202: where the 搬離日 form opens, from the row, line 1 and the bill list. */
export const mgt180MoveOutHref = (leaseId: string) => `/m/leases/${encodeURIComponent(leaseId)}?edit=moveout#lease-terms`;

/** Summary placement only. The reader supplies an editor only after the MGT-188 checks, a correction after the MGT-201 ones. */
export function mgt180TermsEdit(lease: Pick<Mgt180Lease, "status" | "signed" | "esign" | "editor" | "correction">): { edit: boolean; locked: boolean } {
  if (lease.status === "draft" || lease.editor || lease.correction) return { edit: true, locked: false };
  if (lease.status === "cancelled" || lease.status === "pending_signature") return { edit: false, locked: false };
  return { edit: false, locked: true };
}

/** AC3: the 簽約 card sits at the top while unsent, open, halted or expired; once complete (or imported) at the bottom. */
export function mgt180SigningAtTop(lease: Pick<Mgt180Lease, "status" | "esign">): boolean {
  return lease.esign !== "imported" && (lease.status === "draft" || lease.status === "pending_signature");
}

/** AC4 empty 繳款: 「雙方簽署後才會產生帳單。」 only while the lease is unsent or signing; otherwise (signed, imported,
 * cancelled, ended) 「尚無帳單。」. A cancelled lease never prompts for signing. */
export function mgt180EmptyBills(lease: Pick<Mgt180Lease, "status" | "esign">): "beforeSigning" | "none" {
  return mgt180SigningAtTop(lease) ? "beforeSigning" : "none";
}

/** Next's own navigation throws (redirect, notFound) must pass through a tab's error mapping untouched. */
export function mgt180IsNavigation(error: unknown): boolean {
  const digest = typeof error === "object" && error !== null && "digest" in error ? String((error as { digest?: unknown }).digest) : "";
  return /^(NEXT_REDIRECT|NEXT_NOT_FOUND|NEXT_HTTP_ERROR_FALLBACK)/.test(digest);
}

/** AC4 entry point: the tenant page's 「查看繳款紀錄」 opens the tenant's current lease at 繳款, or their latest one
 * (newest start; undated last). With no lease it keeps the money page. `current` is the tenant page's own rule. */
export function mgt180PaymentHistoryHref(leases: readonly { id: string; startDate: string | null }[], current?: { id: string }) {
  const latest = [...leases].sort((a, b) => (b.startDate ?? "").localeCompare(a.startDate ?? ""))[0];
  const target = current ?? latest;
  return target ? `/m/leases/${encodeURIComponent(target.id)}?tab=pay` : "/m/payments";
}
