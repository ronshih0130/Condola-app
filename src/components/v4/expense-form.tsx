"use client";

import React, { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { sameBillCopy } from "../../i18n/lanes/brand-v3-same-bill";
import { parseAmountCents } from "../../server/expense-amount";
import { shownFigures, useExpenseForm, VendorShown, WhichVendor, type ExpenseFormProps } from "../expense-form";
import { useT } from "../locale";
import { OnceSubmit } from "../once-submit";
import { PaymentMonthNote } from "../v3/m/money/payment-month-note";

/**
 * The expense form in 4.0 (hub wave6 `po-new*`): today's fields, names, rules and question before saving (useExpenseForm); only the markup is new.
 * `says` stands above the button: what saving does. An amount the server would refuse is said at its field, so nothing typed is lost.
 */
export function ExpenseFormV4({ says, ...props }: ExpenseFormProps & { says?: ReactNode }) {
  const { properties, categories, defaults, lockFinancial, submitLabel, locale, check } = props;
  const t = useT(), id = useId(), amount = useRef<HTMLInputElement>(null), [wrong, setWrong] = useState(false);
  const f = useExpenseForm(props);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    if (!lockFinancial && !Number.isInteger(parseAmountCents(amount.current?.value ?? ""))) { event.preventDefault(); setWrong(true); amount.current?.focus(); return; }
    f.submit?.(event);
  };
  return <form className="b4-form" action={f.direct} onSubmit={submit} onChange={f.changed} data-testid="expense-form">
    {defaults.id ? <><input type="hidden" name="expenseId" value={defaults.id} /><input type="hidden" name="seen" value={shownFigures(defaults)!} /><VendorShown defaults={defaults} /></> : null}
    {lockFinancial ? <><input type="hidden" name="propertyId" value={f.propertyId} /><input type="hidden" name="amount" value={defaults.amount} /><input type="hidden" name="incurredOn" value={defaults.incurredOn} /></> : null}
    <fieldset className="b4-lock" disabled={f.locked}>
    <label className="b4-f">{t("i_col_property")}<select className="b4-inp" name={lockFinancial ? undefined : "propertyId"} data-testid="expense-property" value={f.propertyId} disabled={lockFinancial} required onChange={event => f.chooseProperty(event.target.value)}>
      <option value="">{t("i_choose")}</option>{properties.map(property => <option key={property.id} value={property.id}>{property.name}</option>)}</select></label>
    <label className="b4-f">{t("i_expense_unit")}<select className="b4-inp" name="unitId" data-testid="expense-unit" value={f.unitId} onChange={event => f.setUnitId(event.target.value)}>
      <option value="">{t("i_expense_none")}</option>{f.visibleUnits.map(unit => <option key={unit.id} value={unit.id}>{unit.label}</option>)}</select></label>
    <div className="b4-record-field"><label className="b4-f">{t("i_category")}<select className="b4-inp" name="category" data-testid="expense-category" defaultValue={defaults.category} required aria-describedby={lockFinancial ? `${id}-category` : undefined}>
      {categories.map(category => <option key={category.value} value={category.value}>{category.label}</option>)}</select></label>
      {lockFinancial ? <p className="b4-help" id={`${id}-category`} data-testid="expense-category-hint">{t("i_expense_category_locked")}</p> : null}</div>
    <div className="b4-record-field"><label className="b4-f">{t("i_amount_label")}<input ref={amount} className="b4-inp" name={lockFinancial ? undefined : "amount"} data-testid="expense-amount" inputMode="decimal" autoComplete="off" defaultValue={defaults.amount} required disabled={lockFinancial}
      aria-invalid={wrong || undefined} aria-describedby={wrong ? `${id}-amount` : undefined} onChange={() => setWrong(false)} /></label>
      {wrong ? <p className="b4-err" role="alert" id={`${id}-amount`} data-testid="expense-amount-error">{t("i_expense_amount")}</p> : null}</div>
    <div className="b4-record-field"><label className="b4-f">{t("i_expense_date")}<input className="b4-inp" type="date" name={lockFinancial ? undefined : "incurredOn"} data-testid="expense-date" value={f.incurredOn} onChange={event => f.setIncurredOn(event.target.value)} required disabled={lockFinancial} /></label>
      {f.showMonth ? <PaymentMonthNote locale={locale} of={{ propertyId: f.propertyId }} day={f.incurredOn} /> : null}</div>
    <label className="b4-f">{t("i_expense_vendor")}<input className="b4-inp" name="vendorName" data-testid="expense-vendor" list={`${id}-vendors`} value={f.vendorName} onChange={event => f.setVendorName(event.target.value)} /></label>
    <WhichVendor v4 found={f.sameName} own={defaults.vendorId} />
    <datalist id={`${id}-vendors`}>{f.vendorNames.map(name => <option key={name} value={name} />)}</datalist>
    <label className="b4-f">{t("i_note")}<textarea className="b4-inp" rows={3} name="note" data-testid="expense-note" defaultValue={defaults.note} /></label>
    </fieldset>
    {check && f.warning ? <div className="b4-form" data-testid="same-bill"><p className="b4-note warn" role="alert" ref={f.said} tabIndex={-1}>{f.warning}</p>
      <div className="b4-record-end">{check.leave}<button className="b4-lk" type="button" data-testid="same-bill-keep" onClick={event => f.keep(event.currentTarget.form)}>{sameBillCopy(locale).keep}</button></div></div> : null}
    {f.problem ? <p className="b4-note danger" role="alert" ref={f.said} tabIndex={-1} data-testid="expense-problem">{f.problem}</p> : null}
    {/* Hidden, not gone: the form is still sent with this button's request id. */}
    <div className={f.warning ? undefined : "b4-form"} hidden={Boolean(f.warning)}>{says ? <p className="b4-m">{says}</p> : null}<div className="b4-record-end"><OnceSubmit className="b4-btn pri" testId="expense-save" label={submitLabel} /></div></div>
  </form>;
}
