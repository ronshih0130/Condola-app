import React from "react";
import Link from "@/components/link";
import type { Locale } from "../../../../i18n";
import { mgt195Copy } from "../../../../i18n/lanes/brand-v3-mgt195";
import { mgt224Copy } from "../../../../i18n/lanes/brand-v3-mgt224";
import { moneyLabel } from "../../../../server/format";
import type { ConfirmedPayment } from "../../../../server/mgt195-after-confirm";
import { displaySampleName } from "../../../../server/sandbox-data";

/** MGT-195-AC2/AC3: what was just confirmed, and a deposit in it that is still to be recorded. Confirmed for the owner,
 * the approved MGT-120-AC10 sentence takes the first line's place and only the deposit line stands here. */
export function ConfirmedLine({ payment, locale, proxied = false, lineNote }: { payment: ConfirmedPayment; locale: Locale; proxied?: boolean;
  /** PLT-55-AC16: the tenant didn't get the result by LINE. */ lineNote?: string }) {
  const c = mgt195Copy(locale), money = (minor: string) => moneyLabel(minor, payment.currency, locale);
  const tenant = displaySampleName(payment.tenant ?? ""), { deposit } = payment;
  if (proxied && !deposit && !lineNote) return null;
  return <div className="v3-money-notice" role="status" data-testid="money-confirmed">
    {!proxied && <p>{payment.month ? c.confirmedOne(tenant, Number(payment.month.slice(5)), money(payment.amountMinor)) : c.confirmed(tenant, money(payment.amountMinor))}</p>}
    {lineNote && <p data-testid="money-line-note">{lineNote}</p>}
    {deposit && <p data-testid="money-confirmed-deposit">{BigInt(deposit.recordedMinor) > BigInt(0)
      ? c.depositPart(money(deposit.amountMinor), money(deposit.recordedMinor))
      : deposit.rest ? mgt224Copy(locale).unrecorded(money(deposit.amountMinor)) : c.deposit(money(deposit.amountMinor))}</p>}
    {deposit?.canRecord && <p><Link className="btn sec" href={`/m/leases/${encodeURIComponent(payment.leaseId)}/deposit`}>{c.record}</Link></p>}
  </div>;
}
