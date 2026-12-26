import type { ReactNode } from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "@/i18n";
import { errorText } from "@/i18n/errors";
import { brandV3NavigationCopy } from "@/i18n/lanes/brand-v3";
import { againCopy } from "@/i18n/lanes/brand-v3-electricity-again";
import { expenseCorrectStaffCopy } from "@/i18n/lanes/brand-v3-expense-correct-staff";
import { fill, taipowerCopy } from "@/i18n/lanes/brand-v3-taipower";
import { brandV4ExpensesCopy, slashDay } from "@/i18n/lanes/brand-v4-expenses";
import type { EmptyCta } from "@/lib/empty-cta";
import { COST_BEARER_KEY } from "@/lib/repair-labels";
import { actionApproveExpense, actionVoidExpense } from "@/server/auth-actions";
import { actionSettleCorrection } from "@/server/expense-correction-action";
import type { CorrectionText } from "@/server/expense-correction-view";
import type { ExpenseDetail, ExpenseListRow } from "@/server/expenses";
import { moneyLabel } from "@/server/format";
import { taipeiToday } from "@/server/money";
import { tabsFor } from "@/server/nav-v3";
import { can } from "@/server/perms";
import type { ExpenseLeft } from "@/server/report-left-over-rules";
import { displaySampleName } from "@/server/sandbox-data";
import type { Session } from "@/server/types";
import { OwnerPartField } from "../repair-cost-check";
import { expenseCategoryKey, expenseStatusKey } from "../ui";
import { SettleCorrection } from "../v3/m/expenses/correct-form";
import { ExpenseIncluded } from "../v3/m/expenses/included";
import { ResponsiveList } from "../v3/m/responsive-list";
import { listDate } from "../v3/m/wide-list-format";
import { dayV4 } from "./day";
import { SheetV4 } from "./sheet";

export type ExpenseFilterV4 = { property?: string; unit?: string; status?: string };
type Left = Map<string, ExpenseLeft[]> | null | "unreadable";
const LIST = "/m/expenses", STATUSES = ["draft", "submitted", "approved", "rejected", "posted", "void"], CHECK = { form: "b4-form", field: "b4-f", label: "", input: "b4-inp", button: "b4-btn pri", note: "b4-help", wrong: "b4-err" };
const tone = (status: string) => status === "approved" || status === "posted" ? "ok" : status === "draft" || status === "submitted" ? "warn" : status === "rejected" ? "danger" : "mute";
const Back = ({ href, label, phone = false }: { href: string; label: string; phone?: boolean }) => <Link className={`b4-back${phone ? " b4-phone" : ""}`} href={href}><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7" /></svg>{label}</Link>;
const categoryOf = (category: string, locale: Locale) => expenseCategoryKey(category) ? makeT(locale)(expenseCategoryKey(category)) : category;
/** What was bought comes first; without a note, its category. */
const nameOf = (row: ExpenseListRow, locale: Locale) => row.description || categoryOf(row.category, locale);
const placeOf = (row: ExpenseListRow, locale: Locale) => [row.property_name, row.unit_label].filter((part): part is string => Boolean(part)).map(displaySampleName).join(locale === "zh-TW" ? "，" : ", ");

/** 支出紀錄 (wave6 `po-exp*`, `po-desktop-exp`): the rows, filters and corrections of the 3.0 list. */
export function ExpensesV4({ session, rows, choices, filter, panel, newHref, left, said, reported, action, today, error, empty }: {
  session: Session; rows: readonly ExpenseListRow[]; choices: { properties: readonly { id: string; name: string }[]; units: readonly { id: string; label: string; property_name: string }[] };
  filter: ExpenseFilterV4; /** The filter panel of the phone is open. */ panel: boolean; newHref: string; left: Left; /** The latest correction, in short. */ said: (row: ExpenseListRow) => string | null | undefined;
  reported: (row: ExpenseListRow) => boolean; action: (row: ExpenseListRow) => string; today: string; error?: string; /** What to do while there is nothing: a company without a property needs one first. */ empty?: EmptyCta | null;
}) {
  const locale = session.locale, t = makeT(locale), c = brandV4ExpensesCopy(locale), comma = locale === "zh-TW" ? "，" : ", ", more = brandV3NavigationCopy(locale).more;
  const query = new URLSearchParams(Object.entries(filter).filter((pair): pair is [string, string] => Boolean(pair[1]))), filtered = query.size > 0, here = filtered ? `${LIST}?${query}` : LIST, open = `${LIST}?${new URLSearchParams([...query, ["filter", "1"]])}`;
  const waiting = rows.filter(row => row.status === "draft" || row.status === "submitted").length;
  const property = choices.properties.find(item => item.id === filter.property), unit = choices.units.find(item => item.id === filter.unit);
  const shown = [property && displaySampleName(property.name), unit && displaySampleName(unit.label), filter.status && STATUSES.includes(filter.status) ? t(expenseStatusKey(filter.status)) : ""].filter(Boolean).join(comma);
  const status = (row: ExpenseListRow) => <span className={`b4-st ${tone(row.status)}`} data-testid="expense-status">{t(expenseStatusKey(row.status))}</span>;
  const included = (row: ExpenseListRow, always: boolean) => <ExpenseIncluded id={row.id} date={row.incurred_on} left={left} reported={reported(row)} locale={locale}>{row.included ? always ? t("i_expense_included") : null : t("i_expense_excluded")}</ExpenseIncluded>;
  const money = (row: ExpenseListRow) => <><b className="num">{moneyLabel(row.amount_minor, row.currency, locale)}</b>{said(row) ? <span className="b4-m b4-line" data-testid="expense-correction">{said(row)}</span> : null}</>;
  const months = [...new Set(rows.map(row => row.incurred_on.slice(0, 7)))];
  const monthTitle = (month: string) => c.month(month.slice(0, 4) === today.slice(0, 4) ? null : Number(month.slice(0, 4)), Number(month.slice(5)));
  const Fields = ({ at }: { at: string }): ReactNode => <>
    <div className="b4-f"><label htmlFor={`${at}-property`}>{t("i_col_property")}</label><select id={`${at}-property`} className="b4-inp" name="property" defaultValue={filter.property ?? ""}><option value="">{t("i_expense_all")}</option>{choices.properties.map(item => <option key={item.id} value={item.id}>{displaySampleName(item.name)}</option>)}</select></div>
    <div className="b4-f"><label htmlFor={`${at}-unit`}>{t("i_expense_unit")}</label><select id={`${at}-unit`} className="b4-inp" name="unit" defaultValue={filter.unit ?? ""}><option value="">{t("i_expense_all")}</option>{choices.units.map(item => <option key={item.id} value={item.id}>{displaySampleName(item.property_name)} · {displaySampleName(item.label)}</option>)}</select></div>
    <div className="b4-f"><label htmlFor={`${at}-status`}>{t("i_status")}</label><select id={`${at}-status`} className="b4-inp" name="status" defaultValue={filter.status ?? ""}><option value="">{t("i_expense_all")}</option>{STATUSES.map(value => <option key={value} value={value}>{t(expenseStatusKey(value))}</option>)}</select></div></>;
  const add = <Link className="b4-btn pri" href={newHref} data-testid="new-expense">{t("i_expense_new")}</Link>;
  return <div className="b4"><div className="b4-region"><section className="b4-exp" data-testid="expenses-v4">
    {tabsFor(session).some(area => area.id === "money") ? null : <Back href="/m/more" label={more} phone />}
    {error ? <div className="b4-note danger" role="alert"><p>{errorText(t, error)}</p></div> : null}
    {rows.length === 0 && !filtered ? <div className="b4-empty" data-testid="expenses-empty"><h1 className="b4-h1">{t("es_EXP_title")}</h1><p>{t("es_EXP_reason")}</p>{!empty ? add : <>
      {empty.showAdminHint ? <p>{t("es_common_admin_hint")}</p> : null}{empty.primary ? <Link className="b4-btn pri" href={empty.primary.href}>{t(empty.primary.key)}</Link> : null}
      {empty.links.length ? <div className="b4-row">{empty.links.map(link => <Link key={link.key} className="b4-lk" href={link.href}>{t(link.key)}</Link>)}</div> : null}</>}</div> : <>
      <header className="b4-exp-top"><h1 className="b4-h1">{waiting ? c.waiting(waiting) : t("i_nav_expenses")}</h1>{add}</header>
      <form className="b4-exp-pick" method="get" data-testid="expense-filters">{Fields({ at: "wide" })}<button className="b4-btn" type="submit">{t("i_filter_apply")}</button></form>
      {filtered ? <p>{shown} <span className="b4-row"><Link className="b4-lk b4-phone" href={open}>{c.changeFilter}</Link><Link className="b4-lk" href={LIST} data-testid="expense-filter-clear">{c.clearFilter}</Link></span></p>
        : <Link className="b4-lk b4-phone" href={open} data-testid="expense-filter-open">{t("i_expense_filter")}</Link>}
      {rows.length === 0 ? <p className="b4-say" role="status" data-testid="expenses-none">{c.noResult}</p> : <ResponsiveList className="b4-money-list" enabled wide={<div className="v3-wide-only"><table className="b4-tb b4-exp-tb" aria-label={t("i_nav_expenses")}>
        <thead><tr><th scope="col">{t("i_expense_date")}</th><th scope="col">{c.expense}</th><th scope="col">{t("i_col_property")}</th><th scope="col" className="r">{t("i_amount_label")}</th><th scope="col">{t("i_status")}</th><th /></tr></thead>
        <tbody>{rows.map(row => <tr key={row.id} data-status={row.status}><td className="num">{slashDay(row.incurred_on)}</td><td><b>{nameOf(row, locale)}</b><span className="b4-m b4-line">{[categoryOf(row.category, locale), row.vendor_name].filter(Boolean).join(comma)}
            {row.ticket_id && row.ticket_number ? <>{comma}<Link className="b4-lk" href={`/m/tickets/${row.ticket_id}`}>{t("i_expense_ticket", { number: row.ticket_number })}</Link></> : null}</span></td>
          <td>{placeOf(row, locale)}</td><td className="r">{money(row)}</td><td>{status(row)}<span className="b4-m b4-line">{included(row, true)}</span></td><td className="r"><Link className="b4-lk" href={`${LIST}/${row.id}`} aria-label={`${action(row)} ${nameOf(row, locale)}`}>{action(row)}</Link></td></tr>)}</tbody></table></div>}>
        <div className="b4-exp-months v3-narrow-only">{months.map(month => <section key={month}><h2 className="b4-h2">{monthTitle(month)}</h2><ul className="b4-list">{rows.filter(row => row.incurred_on.startsWith(month)).map(row => <li key={row.id} data-status={row.status}><Link className="b4-lease b4-exp-row" href={`${LIST}/${row.id}`}>
          <span><b>{nameOf(row, locale)}</b><span className="b4-m b4-line">{placeOf(row, locale)}</span><span className="b4-line num"><span className="b4-m">{listDate(row.incurred_on, today)}{comma}</span>{status(row)}</span><span className="b4-m b4-line">{included(row, false)}</span></span><span className="b4-due">{money(row)}</span></Link></li>)}</ul></section>)}</div></ResponsiveList>}
      <p className="b4-m">{c.hint}</p></>}
  </section></div>
    {panel ? <SheetV4 title={t("i_expense_filter")} close={t("i_close")} back={here}><form className="b4-form" method="get">{Fields({ at: "sheet" })}<div className="b4-acts"><button className="b4-btn pri wide" type="submit">{t("i_filter_apply")}</button><Link className="b4-lk" href={here}>{t("i_cancel")}</Link></div></form></SheetV4> : null}
  </div>;
}

/** One expense (wave6 `po-one*`): what it is, how much, and what may still be done. 修改 is its own page (`?edit=1`), 作廢 a panel (`?void=1`). */
export function ExpenseV4({ session, row, view, left, said, reportedHeld, ownerBears, changes, reported, canApprove, payer, differs, errorSays: own, error, notices, form }: {
  session: Session; row: ExpenseDetail; view: "edit" | "void" | null; left: Left; said: CorrectionText; reportedHeld: boolean; ownerBears: boolean; changes: readonly { amountMinor: string | number; name: string; day: string }[];
  /** An issued report holds it: it is corrected, not edited. */ reported: boolean; canApprove: boolean; payer: string; /** What the repair says it cost, when the draft says something else. */ differs: string | number | null;
  /** An error with its own words on this page. */ errorSays?: ReactNode; error?: string; /** What has just been saved. */ notices: ReactNode[]; /** The edit form, with today's rules for what may be changed. */ form: ReactNode;
}) {
  const locale = session.locale, t = makeT(locale), c = brandV4ExpensesCopy(locale), cc = expenseCorrectStaffCopy(locale), tc = taipowerCopy(locale), comma = locale === "zh-TW" ? "，" : ", ", here = `${LIST}/${row.id}`, name = nameOf(row, locale);
  const errorSays = own ?? (error ? errorText(t, error) : null), money = (minor: string | number) => moneyLabel(minor, row.currency, locale), bill = Boolean(row.period_end), day = (value: string) => slashDay(value.slice(0, 10));
  const editable = row.status !== "void" && !row.month_closed, voids = editable && !row.on_issued;
  const repair = row.ticket_id && row.ticket_number ? t("i_expense_ticket", { number: row.ticket_number }) : null, undecided = canApprove && payer === "undecided";
  if (view === "edit" && editable) return <div className="b4"><div className="b4-region"><section className="b4-exp b4-exp-one" data-testid="expense-edit-v4"><Back href={here} label={name} /><h1 className="b4-h1">{c.editTitle}</h1>
    {errorSays ? <p className="b4-note danger" role="alert" data-testid="error-banner">{errorSays}</p> : null}
    {row.on_issued && !reported ? <p className="b4-m">{t("i_expense_issued_hint")}</p> : null}{form}<Link className="b4-lk" href={here}>{t("i_cancel")}</Link></section></div></div>;
  const facts: [string, ReactNode][] = [[t("i_col_property"), placeOf(row, locale)], [t("i_expense_date"), day(row.incurred_on)], [t("i_category"), categoryOf(row.category, locale)],
    ...row.vendor_name ? [[t("i_expense_vendor"), row.vendor_name] as [string, ReactNode]] : [], ...row.repair_payer ? [[t("i_repair_bearer"), <span key="payer" data-testid="expense-payer">{t(COST_BEARER_KEY[payer])}</span>] as [string, ReactNode]] : [],
    ...bill && row.period_start ? [[tc.question, ownerBears ? tc.company : tc.owner] as [string, ReactNode]] : [],
    ...repair ? [[c.source, <Link key="repair" className="b4-lk" href={`/m/tickets/${row.ticket_id}`} data-testid="expense-ticket">{repair}</Link>] as [string, ReactNode]] : []];
  const split = payer === "split", approve = (look: string) => <form className="b4-form" action={actionApproveExpense} data-testid="expense-approve-form"><input type="hidden" name="expenseId" value={row.id} /><input type="hidden" name="seenPayer" value={payer} />
    {split ? <OwnerPartField cost={Number(row.amount_minor)} currency={row.currency} locale={locale} look={CHECK} /> : null}<button className={look} type="submit" data-testid="expense-approve">{t("i_expense_approve")}</button></form>;
  const change = (look: string) => editable ? <Link className={look} href={`${here}?edit=1`} data-testid="expense-edit">{c.change}</Link> : null;
  /** The draft and the repair say different amounts: correcting it comes first. */ const repairFirst = editable && canApprove && !undecided && differs !== null;
  return <div className="b4"><div className="b4-region"><section className="b4-exp b4-exp-one" data-testid="expense-v4">
    <Back href={LIST} label={t("i_nav_expenses")} />
    {errorSays ? <div className="b4-note danger" role="alert" data-testid="error-banner"><p>{errorSays}</p></div> : null}
    {notices.map((notice, n) => <div key={n} className="b4-note" role="status">{notice}</div>)}
    <header><h1 className="b4-h1">{name}</h1><p className="b4-amt num" data-testid="expense-amount">{money(row.amount_minor)}</p>
      <p><span className={`b4-st ${tone(row.status)}`} data-testid="expense-status">{t(expenseStatusKey(row.status))}</span><span className="b4-m b4-line" data-testid="expense-included"><ExpenseIncluded id={row.id} date={row.incurred_on} left={left} reported={reportedHeld} locale={locale} open>{row.included ? t("i_expense_included") : t("i_expense_excluded")}</ExpenseIncluded></span></p>
      {said.line ? <p data-testid="expense-correction">{said.line}</p> : null}</header>
    {/* Open money stands directly below the amount; what is already settled further down, with the report it belongs to. */}
    {said.settle.length || said.tell.length ? <section className="b4-exp-settle" data-testid="expense-settle"><link rel="stylesheet" href="/brand/v3/taipower.css" /><link rel="stylesheet" href="/brand/v3/esign.css" />
      {said.settle.map(item => <div key={item.ids[0]}><p>{item.text}</p>{can(session, "stmt.generate") ? <SettleCorrection copy={cc} cancel={t("i_cancel")} button={item.button} ask={item.ask} amount={item.amount} ids={item.ids} expenseId={row.id} today={taipeiToday()} action={actionSettleCorrection} /> : null}</div>)}
      {said.tell.map(text => <p key={text}>{text}</p>)}</section> : null}
    <dl className="b4-facts" data-testid="expense-summary">{facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {bill && row.period_start ? <p className="b4-m">{fill(tc.period, { from: day(row.period_start), to: day(row.period_end!) })}</p> : null}
    {changes.map((item, n) => <p className="b4-m" key={n} data-testid="expense-electricity-again">{fill(againCopy(locale).changed, { amount: money(item.amountMinor), name: item.name, day: dayV4(item.day, locale, session.calendar) })}</p>)}
    {reported ? <section data-testid="expense-reported">{said.older ? <p data-testid="expense-older">{said.older}</p> : <><p>{said.reported}</p><Link className="b4-btn" href={`${here}/correct`} data-testid="expense-correct">{cc.correct}</Link></>}</section> : null}
    {said.settled.length ? <section data-testid="expense-settled-list">{said.settled.map(text => <p key={text} data-testid="expense-settled">{text}</p>)}</section> : null}
    {row.status !== "void" && row.month_closed && !reported ? <p className="b4-note" data-testid="expense-closed">{t("i_expense_closed_hint")}</p> : null}
    {undecided ? <div className="b4-note warn"><p>{t("i_expense_payer_approve")}</p></div> : null}
    {undecided && repair && can(session, "tickets.update") ? <Link className="b4-btn" href={`/m/tickets/${row.ticket_id}`}>{repair}</Link> : null}
    {canApprove && differs !== null && !errorSays ? <div className="b4-note warn" data-testid="expense-differs"><p>{t("i_cost_differs", { draft: money(row.amount_minor), saved: money(differs) })}</p></div> : null}
    {canApprove && !undecided && differs === null ? approve("b4-btn pri") : null}
    {editable && row.on_issued && !reported ? <p className="b4-m" data-testid="expense-issued">{t("i_expense_issued_hint")}</p> : null}
    {repairFirst ? change("b4-btn pri wide") : null}
    {editable ? <div className="b4-row">{repairFirst ? approve("b4-lk") : change("b4-lk")}{voids ? <Link className="b4-lk" href={`${here}?void=1`} data-testid="expense-void-open">{t("i_expense_void")}</Link> : null}</div> : null}
    {said.history.length ? <section data-testid="expense-history"><h2 className="b4-h2">{cc.history}</h2><ul className="b4-list">{said.history.map((text, n) => <li key={n}>{text}</li>)}</ul></section> : null}
  </section></div>
    {view === "void" && voids ? <SheetV4 title={t("i_expense_void")} close={t("i_close")} back={here}><p>{[name, money(row.amount_minor)].join(comma)}</p><form className="b4-form" action={actionVoidExpense} data-testid="expense-void-form"><input type="hidden" name="expenseId" value={row.id} />
      <div className="b4-f"><label htmlFor="void-reason">{t("i_expense_void_reason")}</label><input id="void-reason" className="b4-inp" name="reason" required data-testid="expense-void-reason" /></div>
      <div className="b4-acts"><button className="b4-btn del wide" type="submit" data-testid="expense-void">{t("i_expense_void")}</button><Link className="b4-lk" href={here}>{t("i_cancel")}</Link></div></form></SheetV4> : null}
  </div>;
}
