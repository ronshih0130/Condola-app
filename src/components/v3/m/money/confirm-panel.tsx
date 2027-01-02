import { ERRORS, errorText } from "../../../../i18n/errors";
import React from "react";
import Link from "@/components/link";
import { dictionary, makeT, type Locale } from "../../../../i18n";
import { ownStatusCopy } from "../../../../i18n/lanes/brand-v3-own-status";
import { mgt169Copy } from "../../../../i18n/lanes/brand-v3-mgt169";
import { mgt195Copy } from "../../../../i18n/lanes/brand-v3-mgt195";
import { lateMoneyText } from "../../../../i18n/lanes/brand-v3-late-payment";
import { payConfirmCopy } from "../../../../i18n/lanes/brand-v3-pay-confirm";
import type { ConfirmPlan } from "../../../../server/mgt195-confirm-plan";
import type { PayConfirmPanel } from "../../../../server/b057-pay-confirm";
import { formatDate, moneyLabel } from "../../../../server/format";
import { statementSignedMoney } from "../../../../server/statement-format";
import { displaySampleName } from "../../../../server/sandbox-data";
import { can } from "../../../../server/perms";
import type { Session } from "../../../../server/types";
import { confirmPlanValue } from "../../../../lib/confirm-plan";
import { depositShownValue } from "../../../../lib/owner-deposit-part";
import { chargeKey } from "../../../ui";
import { OpsDrawer } from "../ops-drawer";
import { PayConfirmChoice } from "./reject-panel";
import { recordedTexts } from "./recorded";
import { PlanChangedAlert } from "./rejected-toast";

/** AC11: panel-only keys must not escape to the page banner if the drawer cannot render them. */
export function moneyConfirmBannerError(session: Session, panel: PayConfirmPanel | undefined, error: string | undefined): string | undefined {
  if (!error) return;
  if (panel && (error === "errors.firstBillCustodianMissing" || error === "errors.paymentPlanChanged")) return;
  if (can(session, "pay.record") && panel?.state === "ready") {
    if (error === "errors.paymentChangedByTenant") return;
    if (error === "errors.proxyAlreadyConfirmed" && panel.status === "confirmed") return;
    if (error === "errors.proxySaveFailed" && panel.status === "submitted" && panel.proxyOwner !== undefined) return;
  }
  if (error === "errors.proxySaveFailed" || error === "errors.proxyAlreadyConfirmed") return "errors.paymentState";
  return Object.hasOwn(ERRORS, error) ? error : "errors.generic";
}

/** MGT-195-AC1: which bills this payment pays and what they contain, from the plan the payment itself uses. */
function PlanRows({ plan, amountMinor, currency, locale }: { plan: ConfirmPlan; amountMinor: string; currency: string; locale: Locale }) {
  const c = mgt195Copy(locale), t = makeT(locale), money = (minor: number | string) => statementSignedMoney(minor, currency, locale);
  // Rent, deposit and electricity have one name each. Any other line keeps its own, unless only its type is stored.
  const name = (type: string, description: string) => ["rent", "deposit", "utility"].includes(type) || !description.trim() || description === type ? t(chargeKey(type)) : description;
  // A no-break space keeps a name and its amount on one line.
  return <>{plan.bills.map(bill => {
    const month = bill.month ? c.month(Number(bill.month.slice(5))) : "—";
    return <React.Fragment key={bill.invoiceId}>
      <dt>{c.bill}</dt><dd>{plan.bills.length > 1 ? `${month}${c.comma}${money(bill.amountMinor)}` : month}</dd>
      <dt>{c.includes}</dt><dd>{bill.items.map(item => `${name(item.chargeType, item.description)}\u00a0${money(item.amountMinor)}`).join(c.list) || "—"}</dd>
    </React.Fragment>;
  })}{BigInt(plan.dueMinor) > BigInt(amountMinor) && <><dt>{c.due}</dt><dd>{money(plan.dueMinor)}</dd></>}</>;
}

// B-057 S4 確認已繳款 panel (MGT-114-AC1/AC2/AC4/AC5; R10-PAY-SHOT-PANEL, thumbnail supplied only behind B-086;
// Round 10 Q14 繳款日期, batch 4 Q54 「確認已繳款」). Read-only rows (D2 = A). 「取消」 and Escape only change the URL;
// 「確認已繳款」 posts to the unchanged actionConfirmPayment, whose returnTo is the month page, so success closes the
// panel and the row turns 已繳 with the tick. MGT-120-AC9 adds the owner mode.
export function PayConfirmDrawer({ session, panel, closeHref, retryHref, returnTo, action, screenshot, reject, sameHref, error, lineNote }: {
  /** PLT-55-AC16: the tenant didn't get this payment's result by LINE. */
  lineNote?: string;
  error?: string; screenshot?: React.ReactNode; session: Session; panel: PayConfirmPanel; closeHref: string; retryHref: string; returnTo: string; action: (formData: FormData) => void | Promise<void>;
  /** MGT-169-AC1 (with daily_ops_pay_confirm): 「不通過」 on a submitted report; success returns to doneHref (the toast). */
  reject?: { doneHref: string };
  /** MGT-226-AC5: where 「確認是同一筆」 leads. */
  sameHref?: string;
}) {
  if (!can(session, "pay.record")) panel = { state: "forbidden" };
  const locale: Locale = session.locale, c = payConfirmCopy(locale);
  const refusal = error === "errors.paymentPlanChanged" ? <PlanChangedAlert message={errorText(makeT(locale), error)} />
    : error === "errors.firstBillCustodianMissing" ? <p role="alert">{errorText(makeT(locale), error)}</p> : null;
  const proxy = panel.state === "ready" && panel.proxyOwner !== undefined;
  const proxyCopy = ownStatusCopy(locale);
  // For whom the confirmation will record this payment, so only while the report is waiting. A lease without an account of its own is
  // recorded for the company, also when the company has no account yet. No row when the record isn't certain (companyPayee).
  // A closed report names the owner as 「屋主」, as before: with nothing recorded then, the name is the lease's collector of today.
  const owner = panel.state === "ready" && panel.proxyOwner !== undefined ? displaySampleName(panel.proxyOwner) : undefined;
  const payee: [string, string] | undefined = panel.state !== "ready" ? undefined
    : owner !== undefined ? panel.status === "submitted" ? [c.payee, c.payeeOwner.replace("{owner}", () => owner)] : [makeT(locale)("i_owner"), owner]
      : panel.companyPayee ? [c.payee, c.payeeCompany] : undefined;
  const failed = proxy && error === "errors.proxySaveFailed";
  const label = proxy ? failed ? c.retry : c.proxyConfirm : c.confirm;
  const deposit = panel.state === "ready" && panel.status === "submitted" && proxy ? panel.proxyDeposit : undefined;
  const depositText = deposit && (deposit.byHand ? c.depositByHand : deposit.paysBill ? deposit.custodian === "owner" ? c.ownerDeposit : c.companyDeposit
    : deposit.custodian === "owner" ? c.ownerDepositLater : c.companyDepositLater);
  const depositNote = deposit && depositText && panel.state === "ready" ? <div className="v3-ops-note v3-deposit-note" data-testid="proxy-deposit">
    <p>{depositText.replace("{amount}", moneyLabel(deposit.amountMinor, panel.currency, locale))}</p>
    {deposit.custodian === "company" && <p>{c.depositBack}</p>}
  </div> : null;
  // MGT-200-AC1: under the date. Before confirming it is a note; on a confirmed payment, the month it really counts in.
  const late = panel.state === "ready" && panel.reportMonth && (panel.status === "submitted" || panel.status === "confirmed")
    ? <p className="v3-ops-note" data-testid="payment-month-note">{lateMoneyText(locale, panel.status === "submitted" ? "note" : "saved", { day: panel.paidOn, month: panel.reportMonth, start: panel.reportStart })}</p> : null;
  const heading = proxy ? proxyCopy.proxyTitle : c.title;
  const title = panel.state === "ready" && panel.tenant ? `${heading}．${displaySampleName(panel.tenant)}` : heading;
  // eslint-disable-next-line @next/next/no-css-tags
  if (panel.state === "ready" && panel.status === "submitted" && (reject || panel.recorded)) return <><link rel="stylesheet" href="/brand/v3/mgt169.css" />
    <PayConfirmChoice key={panel.recorded?.shown} locale={locale} title={title} paymentId={panel.id} returnTo={returnTo} closeHref={closeHref} doneHref={reject?.doneHref}
      recorded={panel.recorded && { texts: recordedTexts(panel.recorded, panel, session), doneHref: sameHref ?? closeHref,
        alerts: <>{refusal}{error === "errors.paymentChangedByTenant" && <p role="alert">{makeT(locale)("i_pay_changed_by_tenant")}</p>}{failed && <p className="v3-ops-fail" role="alert">{mgt169Copy(locale).saveFailed}</p>}</> }}
      raceLine={makeT(locale)("i_pay_changed_by_tenant")} proxy={proxy} proxyOwnerContactId={panel.proxyOwnerContactId} depositShown={depositShownValue(deposit)} confirmLabel={label} cancelLabel={c.cancel} confirmAction={action} confirmPlan={confirmPlanValue(panel.plan)} confirmNote={depositNote}
      details={<>{refusal}{error === "errors.paymentChangedByTenant" && <p role="alert">{makeT(locale)("i_pay_changed_by_tenant")}</p>}{proxy && <p className="v3-ops-note v3-proxy-note">{proxyCopy.proxyNote}</p>}<p className="v3-ops-note">{[displaySampleName(panel.place), panel.tenant ? displaySampleName(panel.tenant) : ""].filter(Boolean).join("・")}</p>
        {screenshot}
        <dl className="v3-ops-kv" data-testid="pay-confirm-rows">
          {payee && <><dt>{payee[0]}</dt><dd>{payee[1]}</dd></>}
          {panel.plan && <PlanRows plan={panel.plan} amountMinor={panel.amountMinor} currency={panel.currency} locale={locale} />}
          <dt>{c.amount}</dt><dd>{moneyLabel(panel.amountMinor, panel.currency, locale)}</dd>
          <dt>{c.date}</dt><dd>{formatDate(panel.paidOn, locale, session.calendar, dictionary(locale))}{late}</dd>
          <dt>{c.payerLast5}</dt><dd>{panel.last5 ?? "—"}</dd>
          <dt>{c.note}</dt><dd>{panel.note ?? "—"}</dd>
        </dl>{failed && <p className="v3-ops-fail" role="alert">{mgt169Copy(locale).saveFailed}</p>}</>} />
  </>;
  return <OpsDrawer titleId="ops-drawer-title" testId="ops-pay-confirm">
    <div className="v3-ops-drawer-head"><h2 id="ops-drawer-title">{title}</h2>
      {panel.state !== "ready" && <Link className="btn txt" href={closeHref} scroll={false} data-ops-close="">{c.cancel}</Link>}</div>
    {refusal}
    {panel.state !== "ready" ? <div className="v3-ops-empty" role="alert"><p>{panel.state === "forbidden" ? c.forbidden : c.failed}</p>
      {panel.state === "unavailable" && <Link className="btn pri" href={retryHref} scroll={false}>{c.retry}</Link>}</div> : <>
      {proxy && <p className="v3-ops-note v3-proxy-note">{proxyCopy.proxyNote}</p>}
      <p className="v3-ops-note">{[displaySampleName(panel.place), panel.tenant ? displaySampleName(panel.tenant) : ""].filter(Boolean).join("・")}</p>
      {screenshot}
      <dl className="v3-ops-kv" data-testid="pay-confirm-rows">
        {payee && <><dt>{payee[0]}</dt><dd>{payee[1]}</dd></>}
        {panel.plan && <PlanRows plan={panel.plan} amountMinor={panel.amountMinor} currency={panel.currency} locale={locale} />}
        <dt>{c.amount}</dt><dd>{moneyLabel(panel.amountMinor, panel.currency, locale)}</dd>
        <dt>{c.date}</dt><dd>{formatDate(panel.paidOn, locale, session.calendar, dictionary(locale))}{late}</dd>
        <dt>{c.payerLast5}</dt><dd>{panel.last5 ?? "—"}</dd>
        <dt>{c.note}</dt><dd>{panel.note ?? "—"}</dd>
      </dl>
      {depositNote}
      {failed && panel.status === "submitted" && <p className="v3-ops-fail" role="alert">{mgt169Copy(locale).saveFailed}</p>}
      {panel.status === "confirmed" && <p className={proxy ? "v3-proxy-confirmed" : undefined} role="status" data-testid="pay-confirmed">{proxy || error === "errors.proxyAlreadyConfirmed" ? c.proxyAlready : c.confirmed}</p>}
      {lineNote && (panel.status === "confirmed" || panel.status === "rejected") && <p data-testid="pay-line-note">{lineNote}</p>}
      {error === "errors.paymentChangedByTenant" && <p role="alert">{makeT(locale)("i_pay_changed_by_tenant")}</p>}
      {panel.status !== "submitted" ? null :
      <form action={action} className="v3-ops-drawer-foot">
        <input type="hidden" name="paymentId" value={panel.id} />
        <input type="hidden" name="confirmPanel" value="1" />
        <input type="hidden" name="returnTo" value={returnTo} />
        <input type="hidden" name="confirmPlan" value={confirmPlanValue(panel.plan)} />
        {proxy && <><input type="hidden" name="proxyOwnerConfirmed" value="true" />
          <input type="hidden" name="proxyOwnerContactId" value={panel.proxyOwnerContactId} />
          <input type="hidden" name="depositShown" value={depositShownValue(deposit)} /></>}
        <button type="submit" className="btn pri" data-testid="confirm-payment">{label}</button>
        <Link className="btn txt" href={closeHref} scroll={false} data-ops-close="">{c.cancel}</Link>
      </form>}
      {panel.status !== "submitted" && <Link className="btn txt" href={closeHref} scroll={false} data-ops-close="">{c.cancel}</Link>}
    </>}
  </OpsDrawer>;
}

/** MGT-112-AC7 / MGT-114-AC7: the money month page skeleton in the loaded positions; no count and no amount (no NT$0). */
export function MoneyLoading({ label }: { label: string }) {
  return <section className="v3-ops" aria-busy="true" aria-label={label}>
    {[0, 1, 2, 3, 4].map(n => <div className="v3-ops-skeleton" key={n} aria-hidden="true" />)}
  </section>;
}
