import React, { type ReactNode } from "react";
import type { Locale } from "@/i18n";
import { mgt226Copy } from "@/i18n/lanes/brand-v3-mgt226";
import { actionSamePayment } from "@/server/actions";
import { brandPayConfirm } from "@/server/b057-pay-confirm";
import type { Session } from "@/server/types";
import { recordedTexts } from "./v3/m/money/recorded";
import { RecordedRows } from "./v3/m/money/recorded-rows";

export type RecordedStep = { id: string; step: "ask" | "same" | "other" };
export const recordedStep = (params: { ask?: string; step?: string }): RecordedStep | undefined => typeof params.ask !== "string" ? undefined
  : { id: params.ask, step: params.step === "same" || params.step === "other" ? params.step : "ask" };

/** MGT-226-AC4, AC5, AC9 where there is no panel: the question stands on the report's own row of the older list. Null: nothing
 * to ask. With step "other" it is only what the confirmation has to carry. */
export async function recordedRow(session: Session, at: RecordedStep): Promise<{ shown: string; asks: ReactNode | null } | null> {
  const report = await brandPayConfirm(session, at.id);
  if (report.state !== "ready" || !report.recorded) return null;
  const c = mgt226Copy(session.locale), texts = recordedTexts(report.recorded, report, session);
  const href = (step: string) => `/m/payments/list?ask=${encodeURIComponent(at.id)}&step=${step}#payment-${encodeURIComponent(at.id)}`;
  if (at.step === "other") return { shown: texts.shown, asks: null };
  return { shown: texts.shown, asks: at.step === "same" ? <div data-testid="recorded-same-step">
    <strong>{c.sameTitle}</strong><RecordedRows texts={texts} locale={session.locale} /><p data-testid="recorded-note">{texts.note}</p>
    <form className="row" action={actionSamePayment}><input type="hidden" name="paymentId" value={at.id} /><input type="hidden" name="recordedShown" value={texts.shown} />
      <button className="btn sm pri" type="submit" data-testid="confirm-same">{c.confirmSame}</button><a className="btn sm" href={href("ask")}>{c.back}</a></form>
  </div> : <div data-testid="recorded-question">
    <p>{texts.ask}</p><RecordedRows texts={texts} locale={session.locale} />
    <div className="row"><a className="btn sm" href={href("same")} data-testid="recorded-same">{c.same}</a><a className="btn sm" href={href("other")} data-testid="recorded-other">{c.different}</a></div>
  </div> };
}

export const SameSaved = ({ locale }: { locale: Locale }) => <p className="alert ok" role="status" data-testid="same-saved">{mgt226Copy(locale).sameDone}</p>;

/** String 9 and 「查看回報」, on the row of a bank line (AC7). */
export const RecordedAlert = ({ locale, href }: { locale: Locale; href: string }) => <div className="alert warn" role="alert" data-testid="recorded-alert">
  <span>{mgt226Copy(locale).row} <a href={href}>{mgt226Copy(locale).view}</a></span></div>;
