import { RepairCategoryField } from "./repair-category";
import React, { Suspense } from "react";
import Link from "@/components/link";
import { TenantLandingNotice, tenantLanding, type TenantLandingParams } from "../notifications/tenant-landing";
import { makeT, type T } from "../../../i18n";
import { brandV3TenantVisitCopy } from "../../../i18n/lanes/brand-v3-tenant-visit";
import { SLOT_KINDS, canonicalSlots, type RepairDraft, type SlotKind } from "../../../server/b088-visit-rules";
import { actionChangeAnswer, actionChooseVisitAgain, actionRespondTime, actionTenantRepairV3, actionWithdrawEntry } from "../../../server/b088-visit-actions";
import type { TenantRepairProgress } from "../../../server/b090-tenant-lease-repair";
import { NewRepairVisitForm, type NewRepairLabels } from "./repair-new-visit";
import { REPAIR_CAT_KEY } from "../../../lib/repair-labels";
import { tenantRepairView } from "../../../server/b090-tenant-lease-repair";
import { tenantLeases, tenantRepairs } from "../../../server/queries";
import { helperTenantAudience, readHelperForm, type HelperForm } from "../../../server/helper-report";
import { logServerError } from "../../../server/errors";
import { isUuid } from "../../../server/repair-rules";
import { openVisits } from "../../../server/tenant-open-visits";
import type { Session } from "../../../server/types";
import { RepairThread } from "../../repair-thread";
import { ErrorBanner } from "../../ui";
import { pageBrandV4 } from "../../../server/brand-v4";
import { TenantRepairErrorV4, TenantRepairOpenV4, TenantRepairStartV4 } from "../../v4/tenant-repair-route";
import { TenantRepairError, TenantRepairListV3, TenantRepairLoading, TenantRepairProgressV3 } from "./repair";

type FormAction = (formData: FormData) => void | Promise<void>;
export type RepairParams = { error?: string; done?: string; id?: string; cancel?: string; cancelled?: string; change?: string; withdraw?: string; failed?: string; slots?: string; new?: string; view?: string };
type Props = { session: Session; leaseId: string; company: string; params: RepairParams; helper?: HelperLink | null; actions: { ticket: FormAction; cancel: FormAction } };

/** Brand 3.0 form with TEN-56-AC11 optional category; legacy action remains shared. */
function NewRepairForm({ t, leaseId, action, prefill, helperDraft, fromHelper }: { t: T; leaseId: string; action: FormAction; prefill?: RepairDraft; helperDraft?: string; fromHelper?: boolean }) {
  return <form action={action}>
    <input type="hidden" name="leaseId" value={leaseId} />
    {fromHelper ? <input type="hidden" name="from" value="helper" /> : null}
    {helperDraft ? <input type="hidden" name="helperDraft" value={helperDraft} /> : null}
    <h3>{t("i_repair_new")}</h3>
    <RepairCategoryField initial={prefill?.repairCategory} />
    <div className="fg">
      <label className="f">{t("i_repair_short")}</label>
      <input className="inp" name="title" data-testid="repair-title" placeholder={t("i_ph_title")} defaultValue={prefill?.title ?? ""} />
    </div>
    <div className="fg">
      <label className="f">{t("i_repair_detail_optional")}</label>
      <textarea className="inp" name="description" defaultValue={prefill?.description ?? ""} />
    </div>
    <button className="btn pri block" type="submit" data-testid="submit-repair">{t("i_submit_repair")}</button>
  </form>;
}

/** createTicket's two refusals that name the company: somebody who has moved out, and somebody who never lived there. */
function repairRefused(locale: Session["locale"], company: string): Record<string, string> {
  const v = brandV3TenantVisitCopy(locale), named = (text: string) => text.replaceAll("{company}", () => company);
  return { "errors.repairMovedOut": named(v.movedOut), "errors.repairNotLiving": named(v.notLiving) };
}

/**
 * B-088 (tenant_visit ON): the words for the 3.0 新增報修 with the visit section (TEN-56-AC1), built on the server. Today's
 * field words are the same keys as the form above; the visit words are the B-088 lane's (P52); the GS-02 pair is the
 * lane's save-error line and 「再試一次」. The approved 發生什麼事／照片 arrangement is B-090's (named AC1 dependency).
 */
export function newRepairLabels(t: T, locale: Session["locale"], company: string): NewRepairLabels {
  const v = brandV3TenantVisitCopy(locale);
  return {
    heading: t("i_repair_new"),
    short: t("i_repair_short"), titlePlaceholder: t("i_ph_title"), detail: t("i_repair_detail_optional"), submit: t("i_submit_repair"),
    required: t("i_required"), visitLabel: v.visitLabel, home: v.home, nobodyHome: v.nobodyHome.replace("{company}", () => company), slotsLabel: v.slotsLabel,
    slots: SLOT_KINDS.map(value => ({ value, label: v.slots[value] })), saveFailed: v.saveFailed, retry: v.retry, refused: repairRefused(locale, company),
  };
}

/**
 * GS-02 after a failed 「換個時間」 / 取消授權進入 save: the slots the tenant had ticked ride in `slots` (slot kinds only), are
 * pre-selected in the sheet, and are carried by every link that reopens a sheet (`keep`), so a newer proposal or a 「先不要」
 * in between never drops them (Codex code r1 SHOULD).
 */
export function keptVisit(repair: TenantRepairProgress, params: RepairParams): { repair: TenantRepairProgress; keep: string } {
  const kept = params.slots ? canonicalSlots(params.slots.split(",")) : null;
  if (!kept?.length || !repair.visit) return { repair, keep: "" };
  return { repair: { ...repair, visit: { ...repair.visit, currentSlots: kept as SlotKind[] } }, keep: `&slots=${kept.join(",")}` };
}

/** What a link from the LINE group opens. ok = the form, for the group's lease; none = not a tenant of that lease: no form at all. */
export type HelperLink = { state: "ok"; form: HelperForm; lease: Awaited<ReturnType<typeof tenantLeases>>[number] } | { state: "none" | "failed"; lease?: undefined };
/**
 * 「建立報修」 and 「修改或加照片」 (PLT-78-AC4). null = an ordinary visit. Never the form of another lease, also when the read fails.
 * 「查看報修」, and any link to a repair of the group's lease, also open that lease; otherwise the page is the ordinary one.
 */
export async function helperLink(session: Session, params: RepairParams): Promise<HelperLink | null> {
  const form = params.new === "helper" && !params.id;
  const found = await groupLease(session, form, params.id);
  return found.state === "none" && !form ? null : found;
}
async function groupLease(session: Session, prefilled: boolean, repair?: string): Promise<HelperLink> {
  if (!helperTenantAudience(session)) return { state: "none" };
  try {
    const form = await readHelperForm(session), lease = form && (await tenantLeases(session)).find(item => item.lease_id === form.leaseId);
    if (lease && repair && !(await tenantRepairs(session, lease.lease_id)).some(item => item.id === repair)) return { state: "none" };
    return form && lease ? { state: "ok", form: prefilled ? form : { leaseId: form.leaseId, draft: null }, lease } : { state: "none" };
  } catch (error) { logServerError("helper_form", error); return { state: "failed" }; }
}

/** The error of the forms that come back with `?error=`: these two name the company. */
export function NewRepairError({ t, error, locale, company }: { t: T; error?: string; locale: Session["locale"]; company: string }) {
  const refused = error && repairRefused(locale, company)[error];
  return refused ? <div className="alert bad" data-testid="error-banner" style={{ marginBottom: 12 }}>{refused}</div> : <ErrorBanner t={t} error={error} />;
}

/** Today's cancel confirmation (only while the repair is open), posting to the existing cancel action. */
function CancelDialog({ t, ticketId, action }: { t: T; ticketId: string; action: FormAction }) {
  return <div className="t-rp-card" data-testid="repair-cancel-dialog">
    <h2>{t("i_repair_cancel")}</h2>
    <p data-testid="repair-cancel-confirm">{t("i_repair_cancel_confirm")}</p>
    <form action={action}>
      <input type="hidden" name="ticketId" value={ticketId} />
      <button className="btn pri" type="submit" data-testid="repair-cancel-submit">{t("i_repair_cancel")}</button>{" "}
      <Link className="btn sm" href={`/t/repair?id=${ticketId}`} data-testid="repair-cancel-back">{t("i_repair_cancel_back")}</Link>
    </form>
  </div>;
}

/**
 * RT-REPAIR body in its own boundary so the skeleton shows while the readers run (G-LOAD); a failed read is G-ERR.
 * The notices (error banner, sent, cancelled, cancel confirmation), the cancel control and the thread are today's.
 */
async function TenantRepairBody({ session, leaseId: pageLease, company, params, helper: link = null, actions }: Props) {
  const t = makeT(session.locale);
  const v4 = await pageBrandV4(session.orgId), ReadError = v4 ? TenantRepairErrorV4 : TenantRepairError;
  if (link?.state === "failed") return <ReadError locale={session.locale} retryHref={params.id && isUuid(params.id) ? `/t/repair?id=${params.id}` : params.view === "list" ? "/t/repair?view=list" : "/t/repair?new=helper"} />;
  // B-064 (via=n only): the lease the notification is about, or N-DEEP when it is no longer held (r5 §5.2).
  const query = params as RepairParams & TenantLandingParams;
  // The page resolved the notification's lease before its picker fallback; re-check it is still held.
  const landed = query.via === "n" ? await tenantLanding(session, { ...query, lease: pageLease }, pageLease) : null;
  if (landed?.state === "denied") return <>{landed.page}</>;
  const leaseId = pageLease;
  const notice = (own: boolean) => landed?.state === "ok" ? <TenantLandingNotice session={session} landing={landed} line={!own} /> : null;
  const view = await tenantRepairView(session, leaseId, params.id);
  if (view.state === "error") {
    return <ReadError locale={session.locale} retryHref={params.id && isUuid(params.id) ? `/t/repair?id=${params.id}` : "/t/repair"} />;
  }
  if (view.state === "list") {
    const helper = link?.state === "ok" ? link.form : null, prefill = helper?.draft ?? undefined;
    if (v4) return <>{notice(false)}<TenantRepairStartV4 view={view} session={session} leaseId={leaseId} company={company} params={params} helper={helper} closed={link?.state === "none"}
      labels={newRepairLabels(t, session.locale, company)} ticket={actions.ticket} /></>;
    // B-064: a notification whose repair is no longer in this lease's list lands on the list WITH the line, never silently.
    return <>{notice(false)}<TenantRepairListV3 repairs={view.repairs} visits={await openVisits(session, leaseId, view)} locale={session.locale} calendar={session.calendar}
      shared={view.shared ? { items: view.shared, categoryLabel: r => r.repairCategory ?? t(REPAIR_CAT_KEY[r.category] ?? "i_cat_other") } : undefined}
      notices={<>
        <NewRepairError t={t} error={link?.state === "none" ? "errors.notFound" : params.error} locale={session.locale} company={company} />
        {params.done ? <div className="alert ok" data-testid="repair-sent"><p>{t("i_repair_success_alone")}</p></div> : null}
      </>}
      empty={{ title: t("i_repair_tenant_empty"), hint: t("i_repair_tenant_empty_hint") }}
      newForm={link?.state === "none" ? null : view.visitsOn
        ? <NewRepairVisitForm leaseId={leaseId} prefill={prefill} helperDraft={helper?.draftId} fromHelper={helper !== null} requestId={globalThis.crypto.randomUUID()} action={actionTenantRepairV3} labels={newRepairLabels(t, session.locale, company)} />
        : <NewRepairForm t={t} leaseId={leaseId} prefill={prefill} helperDraft={helper?.draftId} fromHelper={helper !== null} action={actions.ticket} />} /></>;
  }
  if (v4) return <>{notice(true)}<TenantRepairOpenV4 view={view} session={session} company={company} params={params} group={link?.state === "ok"} refused={repairRefused(session.locale, company)}
    kept={keptVisit(view.repair, params)} cancel={actions.cancel} /></>;
  const { repair } = view;
  const confirming = params.cancel === "1" && repair.status === "open";
  // GS-02 save error: the sheet reopens with the slots the tenant had ticked (`slots`), and 「再試一次」 keeps them.
  const { repair: shown, keep } = keptVisit(repair, params);
  const sheet = confirming ? null : params.change === "1" ? "change" as const : params.withdraw === "1" ? "withdraw" as const : null;
  const visitCopy = brandV3TenantVisitCopy(session.locale);
  return <>{notice(true)}<TenantRepairProgressV3 repair={shown} locale={session.locale} calendar={session.calendar} company={company}
    controls={repair.visit ? { sheet, keep, requestId: globalThis.crypto.randomUUID(), respond: actionRespondTime, withdraw: actionWithdrawEntry, chooseAgain: actionChooseVisitAgain, changeAnswer: actionChangeAnswer } : undefined}
    category={{ label: t("i_repair_type"), value: t(REPAIR_CAT_KEY[repair.category] ?? "i_cat_other") }}
    notices={<>
      <ErrorBanner t={t} error={params.error} />
      {params.failed === "1" && repair.visit ? <div className="alert bad" role="alert" data-testid="tenant-visit-failed">
        <p>{visitCopy.saveFailed}</p>
        <Link className="t-rp-outline" href={`/t/repair?id=${repair.id}${sheet ? `&${sheet}=1` : ""}${keep}`}>{visitCopy.retry}</Link>
      </div> : null}
      {params.done ? <div className="alert ok" data-testid="repair-sent">
        <p>{t("i_repair_success_title", { number: repair.number })}</p>
        <p>{t("i_repair_success_hint")}</p>
      </div> : null}
      {params.cancelled === "1" && repair.status === "cancelled" ? <div className="alert ok" data-testid="repair-cancelled-toast">
        {t("i_repair_cancelled_toast", { number: repair.number })}
      </div> : null}
      {confirming ? <CancelDialog t={t} ticketId={repair.id} action={actions.cancel} /> : null}
    </>}
    cancel={repair.status === "open" && !confirming
      ? <p><Link className="t-rp-text" href={`/t/repair?id=${repair.id}&cancel=1`} data-testid="repair-cancel">{t("i_repair_cancel")}</Link></p>
      : repair.status === "cancelled" || confirming ? null
        : <p className="t-rp-muted" data-testid="repair-cancel-locked">{t("i_repair_cancel_locked")}</p>}
    thread={<RepairThread ticketId={repair.id} comments={view.comments} photos={view.photos} t={t} locale={session.locale} calendar={session.calendar}
      canComment canUpload canViewPhotos={true} allowInternal={false} returnTo="tenant" uploadRecovery={view.uploadRecovery} />} /></>;
}

export function TenantRepairV3Route(props: Props) {
  return <Suspense fallback={<TenantRepairLoading />}><TenantRepairBody {...props} /></Suspense>;
}
