import React, { type ReactNode } from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "@/i18n";
import type { EmptyCta } from "@/lib/empty-cta";
import { paymentListHref } from "@/lib/payment-list-href";
import { errorText } from "@/i18n/errors";
import { brandV3NavigationCopy } from "@/i18n/lanes/brand-v3";
import { mgt226Copy } from "@/i18n/lanes/brand-v3-mgt226";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { propertyCopy } from "@/i18n/lanes/brand-v3-property";
import { brandV4PaymentListCopy } from "@/i18n/lanes/brand-v4-payment-list";
import { brandV4TenantCopy } from "@/i18n/lanes/brand-v4-tenant";
import { moneyLabel } from "@/server/format";
import type { PaymentListPage, PaymentMark } from "@/server/payment-list-page";
import { displaySampleName } from "@/server/sandbox-data";
import { statusKey } from "../ui";
import { ResponsiveList } from "../v3/m/responsive-list";
import { listDate } from "../v3/m/wide-list-format";
import { SheetV4 } from "./sheet";

type Row = PaymentListPage["rows"][number];
export type PaymentListData = { state: "forbidden" } | { state: "failed"; here: PaymentMark | null } | PaymentListPage & {
  state: "ready"; today: string;
  /** Where each waiting report opens its 確認已繳款 panel, and the reports closed as money already recorded. */
  links: ReadonlyMap<string, string>; recorded: ReadonlySet<string>;
  canConfirm: boolean; canReverse: boolean; reverseRoles: string;
  /** What an empty list offers, as in 3.0: the company's next set-up step, or the rent page. */
  empty?: EmptyCta;
};

/** Brand 4.0 繳款紀錄 (hub wave6 `mo-list*`): today's rows, rights and actions, the reports that wait for you first. Rejecting is in the
 * confirmation panel and reversing in one of its own, so nothing on a row takes effect at once. */
export function PaymentListV4({ data, locale, error, sameSaved, reverseAction }: { data: PaymentListData; locale: Locale; error?: string; sameSaved?: boolean; reverseAction: (form: FormData) => void | Promise<void> }) {
  const t = makeT(locale), m = moneyPageCopy(locale), c = brandV4PaymentListCopy(locale), p = propertyCopy(locale), words = brandV4TenantCopy(locale), name = t("s_81c4aab");
  const frame = (children: ReactNode, top: ReactNode = null) => <div className="b4"><div className="b4-region"><section className="b4-pays" data-testid="payment-list-v4" data-state={data.state}>
    <Link className="b4-back" href="/m/payments"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>{brandV3NavigationCopy(locale).money}</Link>
    {top}{children}</section></div></div>;
  if (data.state === "forbidden") return frame(<><h1 className="b4-h1">{name}</h1><div className="b4-empty" role="alert"><p className="b4-say">{t("i_forbidden")}</p></div></>);
  if (data.state === "failed") return frame(<><h1 className="b4-h1">{name}</h1><div className="b4-empty" role="alert"><p className="b4-say">{p.failed}</p><a className="b4-btn" href={paymentListHref(data.here)}>{p.retry}</a></div></>);

  const { rows, here, previous, next, picked } = data, money = (row: Row) => moneyLabel(Number(row.amount), row.currency, locale);
  // Only a payment that still counts can be reversed: after the reversal the same address shows the list alone.
  const open = data.canReverse && picked?.status === "confirmed" ? picked : null, missing = open && error === "errors.required";
  const top = <>{sameSaved ? <p className="b4-note" role="status" data-testid="same-saved">{mgt226Copy(locale).sameDone}</p> : null}
    {error && !open ? <p className="b4-note danger" role="alert" data-testid="error-banner">{errorText(t, error)}</p> : null}</>;
  if (!rows.length) return frame(<div className="b4-empty" role="status"><h1 className="b4-h1">{t("es_PAY_title")}</h1><p className="b4-m">{c.emptyReason || t("es_PAY_reason")}</p>{data.empty?.showAdminHint ? <p>{t("es_common_admin_hint")}</p> : null}
    {data.empty?.primary ? <Link className="b4-btn" href={data.empty.primary.href}>{t(data.empty.primary.key)}</Link> : null}{data.empty?.links.map(link => <Link key={link.key} className="b4-lk" href={link.href}>{t(link.key)}</Link>)}</div>, top);

  const state = (row: Row) => row.status === "submitted" ? <span className="b4-st warn">{m.reported}</span> : row.status === "confirmed" ? <span className="b4-st ok">{t("i_pay_confirmed")}</span>
    : <span className="b4-st mute">{t(data.recorded.has(row.id) ? "i_pay_recorded" : statusKey(row.status))}</span>;
  const who = (row: Row) => displaySampleName(row.tenant ?? ""), act = (row: Row) => {
    const what = `${who(row)} ${money(row)}`;
    if (row.status === "submitted" && data.canConfirm) return <Link className="b4-btn" href={data.links.get(row.id)!} aria-label={`${m.confirm} ${what}`} data-testid="confirm-payment">{m.confirm}</Link>;
    return row.status === "confirmed" && data.canReverse ? <Link className="b4-lk" href={paymentListHref(here, row.id)} scroll={false} aria-label={`${t("i_reverse")} ${what}`} data-testid="reverse-payment">{t("i_reverse")}</Link> : null;
  };
  const paid = (row: Row) => listDate(row.paid_on, data.today);
  // Without the last five digits it may have been cash: the list doesn't know, so only the day is said.
  const sent = (row: Row) => row.last5 ? words.last5.replace("{date}", paid(row)).replace("{last5}", row.last5) : paid(row);
  const table = <div className="v3-wide-only"><table className="b4-tb b4-pays-tb" aria-label={name}>
    <thead><tr>{[m.property, t("i_paid_on"), t("i_last5"), t("i_amount_label"), t("i_status"), ""].map((label, n) => <th key={n} scope="col" className={n === 3 || n === 5 ? "r" : undefined}>{label}</th>)}</tr></thead>
    <tbody>{rows.map(row => <tr key={row.id} data-testid="payment-row" data-status={row.status}><td><b>{displaySampleName(row.place)}</b><span className="b4-m b4-line">{who(row)}</span></td><td className="num">{paid(row)}</td><td className="num">{row.last5 ?? "—"}</td>
      <td className="r num"><b>{money(row)}</b></td><td>{state(row)}</td><td className="r">{act(row)}</td></tr>)}</tbody></table></div>;
  const close = paymentListHref(here);
  return frame(<>
    <header><h1 className="b4-h1" data-testid="payment-list-title">{data.waiting ? m.pending.replace("{count}", String(data.waiting)) : name}</h1>{data.waiting ? <p className="b4-m">{c.waitingFirst}</p> : null}</header>
    <ResponsiveList className="b4-pays-list" enabled wide={table}><ul className="b4-list v3-narrow-only">{rows.map(row => <li key={row.id} data-testid="payment-card" data-status={row.status}>
      <div><b>{displaySampleName(row.place)}</b><span className="b4-m b4-line">{who(row)}</span><span className="b4-m b4-line num">{sent(row)}</span><span className="b4-line">{state(row)}</span></div>
      <div className="b4-due"><b className="num">{money(row)}</b>{act(row)}</div></li>)}</ul></ResponsiveList>
    {data.canConfirm && !data.canReverse && rows.some(row => row.status === "confirmed") ? <p className="b4-m" data-testid="reverse-needs">{c.reverseNeeds.replace("{roles}", data.reverseRoles)}</p> : null}
    {previous || next ? <nav className="b4-row" aria-label={name}>
      {previous ? <Link className="b4-btn" href={paymentListHref(previous)}>{t("i_search_prev")}</Link> : null}
      {next ? <Link className="b4-btn" href={paymentListHref(next)}>{t("i_search_next")}</Link> : null}</nav> : null}
    {open ? <SheetV4 title={c.reverse} close={t("i_close")} back={close}>
      {/* The panel covers the page, so what went wrong is said inside it. */}
      {error && !missing ? <p className="b4-note danger" role="alert" data-testid="error-banner">{errorText(t, error)}</p> : null}
      <dl className="b4-facts">{[[t("s_74f19b0"), `${who(open)}${locale === "zh-TW" ? "，" : ", "}${displaySampleName(open.place)}`], [t("i_amount_label"), money(open)], [t("i_paid_on"), listDate(open.paid_on, open.paid_on, true)], ...(open.last5 ? [[t("i_last5"), open.last5]] : [])].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      <form className="b4-form" action={reverseAction} data-testid="reverse-form"><input type="hidden" name="paymentId" value={open.id} /><input type="hidden" name="returnTo" value={paymentListHref(here, open.id)} />
        <div className="b4-pays-why"><label className="b4-f" htmlFor="b4-reverse-reason">{t("i_reverse_reason")}</label><textarea className="b4-inp" id="b4-reverse-reason" name="reason" required data-testid="reverse-reason" {...(missing ? { "aria-invalid": true, "aria-describedby": "b4-reverse-error" } : {})} />
          {missing ? <span className="b4-err" id="b4-reverse-error" role="alert">{errorText(t, error)}</span> : null}</div>
        <div className="b4-acts"><button className="b4-btn del wide" type="submit">{t("i_reverse")}</button><Link className="b4-lk" href={close} scroll={false}>{t("i_cancel")}</Link></div></form></SheetV4> : null}
  </>, top);
}
