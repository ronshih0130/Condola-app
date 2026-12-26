import React from "react";
import Link from "../../../link";
import { fill, readingCopy, readingMonth } from "../../../../i18n/lanes/brand-v3-reading";
import type { Locale } from "../../../../i18n";
import type { BilledHelp, OrderHelp } from "../../../../server/utility-last-reading";

/** The refusals this notice explains in full, in place of the general sentence. */
export const readingRefusal = (error: string | undefined) => error === "errors.utilityBilled" || error === "errors.utilityLower" || error === "errors.utilityOrder";

/** MGT-219-AC5: the reviewed readings have kWh of these months too. A warning only: after a replaced sub-meter both can be right. */
export function ReadingOverlap({ locale, label, months }: { locale: Locale; label: string; months: string[] }) {
  const c = readingCopy(locale);
  return <div className="alert warn v3-reading-refusal" data-testid="reading-overlaps">{months.map(month => <p key={month}>{label}：{fill(c.overlaps, { other: readingMonth(month, locale) })}</p>)}
    <p>{c.overlapsCheck} <a href="mailto:service@condola.app">{c.contact}</a></p></div>;
}

/** Why a reading was refused on 電費登記, and the way on that ends at the right amount. */
export function ReadingRefusal({ locale, error, billed, order = null, rooms = [], unit, deposits = null, opensSettlements = false }: { locale: Locale; error: string | undefined; billed: BilledHelp | null; order?: OrderHelp | null;
  /** The labels of the rooms `order` is about; none for a whole unit. */ rooms?: string[]; unit: { id: string; label: string } | null;
  /** 更正 is refused only because of these parts, which were taken from a deposit. None any more: that is put right. */ deposits?: { leaseId: string; room: string }[] | null; opensSettlements?: boolean }) {
  const c = readingCopy(locale);
  const contact = <a href="mailto:service@condola.app">{c.contact}</a>;
  if (error === "errors.capReason") return <div className="alert warn" data-testid="reading-price">{c.price}</div>;
  const name = unit ? <p><b>{unit.label}</b></p> : null;
  if (error === "errors.utilityLower") return <div className="alert bad v3-reading-refusal" role="alert" data-testid="reading-lower">{name}<p>{c.lower}</p><p>{c.lowerContact} {contact}</p></div>;
  if (error === "errors.utilityOrder") {
    if (!order || !unit) return null;
    // MGT-219: the reason and each way out are paragraphs of their own, under the room names.
    const months = { this: readingMonth(order.month, locale), other: readingMonth(order.other, locale) }, say = (key: "order" | "orderDo" | "orderNext" | "orderBilled" | "orderSame" | "orderOther" | "orderEarlier" | "orderEarlierDo" | "restart" | "restartContact" | "restartBilled" | "restartEarlier" | "restartAgain" | "restartCheck") => fill(c[key], months);
    const query = new URLSearchParams({ unit: unit.id, month: order.other.slice(0, 7), run: order.runId });
    return <div className="alert bad v3-reading-refusal" role="alert" data-testid="reading-order"><p><b>{[unit.label, ...rooms].join(" · ")}</b></p>
      {order.kind === "since" ? <><p>{say("orderEarlier")}</p><p>{say("restartAgain")}</p><p>{say("restartCheck")}</p></>
        : order.kind !== "billed" && order.restart ? order.kind === "earlier" ? <><p>{say("restartEarlier")}</p><p>{say("restartAgain")}</p><p>{say("restartCheck")}</p></>
        : <><p>{say("restart")}</p><p>{say(order.billed ? "restartBilled" : "restartContact")} {contact}</p>{!order.billed && <p>{say("restartCheck")}</p>}</>
        : order.kind === "earlier" ? <><p>{say("orderEarlier")}</p><p>{say("orderEarlierDo")}</p></>
        : order.kind === "billed" ? <><p>{say("orderBilled")}</p>
          {order.tenant !== "other" && <p>{say("orderSame")}</p>}
          {order.tenant !== "same" && <p>{say("orderOther")} {contact}</p>}</>
        : <><p>{say("order")}</p><p>{say("orderDo")}</p><p><Link href={`/m/rent/utilities?${query}`}>{say("orderNext")}</Link></p></>}</div>;
  }
  if (error !== "errors.utilityBilled") return null;
  if (deposits) return !deposits.length ? null : <div className="alert bad v3-reading-refusal" role="alert" data-testid="reading-deducted">{name}<p>{c.deducted}</p>
    {opensSettlements && deposits.map(({ leaseId, room }) => <p key={leaseId}><Link href={`/m/settlement-r3mo/${leaseId}`}>{fill(c.toSettlement, { room })}</Link></p>)}</div>;
  if (billed?.kind !== "next" || !unit) return <div className="alert bad v3-reading-refusal" role="alert" data-testid="reading-billed-contact">{name}<p>{c.billedContact}</p><p>{contact}</p></div>;
  const query = new URLSearchParams({ unit: unit.id, month: billed.month.slice(0, 7), ...(billed.runId ? { run: billed.runId } : {}) });
  return <div className="alert bad v3-reading-refusal" role="alert" data-testid="reading-billed">{name}<p>{c.billed}</p><p><Link href={`/m/rent/utilities?${query}`}>{c.next}</Link></p></div>;
}
