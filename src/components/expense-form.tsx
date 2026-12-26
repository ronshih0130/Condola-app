"use client";

import { useEffect, useId, useRef, useState, useTransition, type FormEvent, type ReactNode } from "react";
import { useT } from "./locale";
import { PaymentMonthNote } from "./v3/m/money/payment-month-note";
import type { Locale } from "../i18n";
import { parseAmountCents } from "../server/expense-amount";
import { expenseFigures } from "../server/expense-seen-rules";
import { sameBillCopy } from "../i18n/lanes/brand-v3-same-bill";
import { errorText } from "../i18n/errors";
import { paymentRequestCopy } from "../i18n/lanes/reminders";
import { namedRefusal } from "../lib/named-refusal";
import { OnceSubmit } from "./once-submit";
import { isNextRedirect } from "./submit-once";

type Option = { id: string; name: string };
type VendorOption = Option & { /** Which of several with the same name. */ label?: string };
type UnitOption = { id: string; propertyId: string; label: string };
type CategoryOption = { value: string; label: string };

export type ExpenseFormProps = {
  /** Saves and opens the expense. A new expense that is refused comes back as `{ error }`, so the form keeps what was typed. */
  action: (formData: FormData) => unknown;
  properties: Option[];
  units: UnitOption[];
  vendors: VendorOption[];
  categories: CategoryOption[];
  defaults: {
    id?: string;
    propertyId: string;
    unitId: string;
    category: string;
    amount: string;
    incurredOn: string;
    vendorName: string;
    /** The vendor of a saved expense. */
    vendorId?: string;
    /** Instead of its name: what was typed, when several have that name and nobody said which. */
    vendorTyped?: string;
    note: string;
  };
  lockFinancial: boolean;
  /** 4.0 only: 備註 has several lines. */
  longNote?: boolean;
  submitLabel: string;
  locale: Locale;
  /** "changed": a saved expense keeps its month until its date or property changes. "off": it isn't placed by its date, or the owner doesn't pay it. */
  monthNote?: "always" | "changed" | "off";
  /** MGT-198-AC7: `ask` says what to read before this is saved, or null. Anything else is no answer, and then nothing is saved. `leave` is the way out beside it. */
  check?: { ask: (formData: FormData) => Promise<string | null | { failed: true }>; leave: ReactNode };
};

/** An edited expense: what the page showed. Saving refuses when somebody else has changed it since. */
export const shownFigures = ({ id, amount, incurredOn, ...rest }: ExpenseFormProps["defaults"]) => id ? expenseFigures({ ...rest, amount: parseAmountCents(amount), day: incurredOn }) : null;

/**
 * With these refusals of a retry the first press saved nothing either:
 * - errors.required and errors.expenseAmount are decided by normalizeExpense from what was typed alone (property, category, date, amount), and nothing else in saving gives them. The same values were refused the first time.
 * - errors.notFound (property or unit) and errors.monthClosed are given after createExpense looked for this request's expense and found none. For a unit that isn't an id, normalizeExpense says errors.notFound, again from what was typed alone.
 */
const PROVES_NOT_SAVED = new Set(["errors.required", "errors.expenseAmount", "errors.notFound", "errors.monthClosed"]);

/** What both designs of the form share: the fields that depend on each other, the question before saving, and what an answer to saving means. */
export function useExpenseForm({ action, units, vendors, defaults, lockFinancial, locale, monthNote = "always", check }: ExpenseFormProps) {
  const t = useT();
  const [propertyId, setPropertyId] = useState(defaults.propertyId);
  const [unitId, setUnitId] = useState(defaults.unitId);
  const [incurredOn, setIncurredOn] = useState(defaults.incurredOn);
  const [vendorName, setVendorName] = useState(defaults.vendorTyped ?? defaults.vendorName);
  const visibleUnits = units.filter((unit) => unit.propertyId === propertyId);
  const [warning, setWarning] = useState<string | null>(null);
  /** A new expense as it was sent, with its request id: while it is being saved, and after that as long as it isn't known whether it was. The fields are locked, and the next press sends exactly this again, marked as a retry (`again`). */
  const [sent, setSent] = useState<FormData | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [, start] = useTransition();
  const checked = useRef(false), busy = useRef(false), touched = useRef(false), said = useRef<HTMLParagraphElement>(null);
  // 「新增支出」 is hidden with a warning, so the focus goes to what to read.
  useEffect(() => { if (warning || problem) said.current?.focus(); }, [warning, problem]);
  const save = async (values: FormData, again: boolean) => {
    let answer: unknown;
    // Saved: Next opens the expense.
    try { answer = await action(values); } catch (error) { if (isNextRedirect(error)) throw error; }
    const error = (answer as { error?: unknown } | null | undefined)?.error, refused = namedRefusal(error) ? error : null;
    if (refused && (!again || PROVES_NOT_SAVED.has(refused))) setSent(null);
    setProblem(refused ? errorText(t, refused) : paymentRequestCopy[locale].unknown);
  };
  const submit = defaults.id ? undefined : (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy.current) return;
    busy.current = true;
    const form = event.currentTarget, again = sent !== null, values = sent ?? new FormData(form), ask = again || checked.current ? undefined : check?.ask;
    if (again) values.set("again", "1");
    checked.current = false; touched.current = false;
    setProblem(null);
    if (!ask) { setWarning(null); setSent(values); }
    let changed = false;
    start(async () => {
      try {
        if (ask) {
          const text = await ask(values).catch((error: unknown) => { if (isNextRedirect(error)) throw error; });
          // A browser ignores a second submit while the first one's event still runs.
          await new Promise((done) => setTimeout(done));
          // Something was changed meanwhile: the answer is about the old values, so it is asked again.
          if (touched.current) { changed = true; return; }
          if (typeof text === "string") { setWarning(text); return; }
          // Nobody knows whether this expense was recorded a moment ago, so it isn't saved silently.
          if (text !== null) { setProblem(errorText(t, "errors.generic")); return; }
          setSent(values);
        }
        await save(values, again);
      } finally { busy.current = false; if (changed) form.requestSubmit(); }
    });
  };
  return {
    propertyId, unitId: visibleUnits.some((unit) => unit.id === unitId) ? unitId : "", setUnitId, incurredOn, setIncurredOn, visibleUnits, warning, problem, locked: sent !== null, said, submit,
    /** An edited expense is sent by the browser as it is. */
    direct: defaults.id ? action as (formData: FormData) => Promise<void> : undefined,
    vendorName, setVendorName, vendorNames: [...new Set(vendors.map((vendor) => vendor.name))], sameName: vendors.filter((vendor) => vendor.name === vendorName.trim()),
    chooseProperty(next: string) {
      setPropertyId(next);
      if (!units.some((unit) => unit.propertyId === next && unit.id === unitId)) setUnitId("");
    },
    changed() { checked.current = false; touched.current = true; setWarning(null); },
    keep(form: HTMLFormElement | null) { checked.current = true; form?.requestSubmit(); },
    showMonth: !(lockFinancial || monthNote === "off" || (monthNote === "changed" && propertyId === defaults.propertyId && incurredOn === defaults.incurredOn)),
  };
}

/** Which vendor the page showed, so that saving knows whether somebody touched the field. */
export function VendorShown({ defaults }: Pick<ExpenseFormProps, "defaults">) {
  return <><input type="hidden" name="vendorShown" value={defaults.vendorName} /><input type="hidden" name="vendorShownId" value={defaults.vendorId ?? ""} /></>;
}

/** The vendor with the name in the field. When several have it, staff say which one; nobody is chosen for them, except who is already saved. */
export function WhichVendor({ found, own, v4 }: { found: VendorOption[]; own?: string; v4?: boolean }) {
  const t = useT(), id = useId();
  if (!found.length) return null;
  const named = <input type="hidden" name="vendorFor" value={found[0].name} />;
  if (found.length < 2) return <><input type="hidden" name="vendorId" value={found[0].id} />{named}</>;
  const select = <select key={found[0].name} id={id} className={v4 ? "b4-inp" : "inp"} name="vendorId" data-testid="expense-vendor-which" required defaultValue={found.some((vendor) => vendor.id === own) ? own : ""}>
    <option value="">{t("i_choose")}</option>
    {found.map((vendor) => <option key={vendor.id} value={vendor.id}>{vendor.label ?? vendor.name}</option>)}
  </select>;
  return v4 ? <>{named}<label className="b4-f">{t("i_vendor_choose")}{select}</label></> : <div className="fg">{named}<label className="f" htmlFor={id}>{t("i_vendor_choose")}</label>{select}</div>;
}

/** With other figures or another stored vendor it is another form, so it never mixes what was typed on the old ones with the new ones. */
export function ExpenseForm(props: ExpenseFormProps) {
  const { id, vendorId = "", vendorName, vendorTyped = "" } = props.defaults;
  return <Fields key={id ? [shownFigures(props.defaults), vendorId, vendorName, vendorTyped].join("|") : null} {...props} />;
}
function Fields(props: ExpenseFormProps) {
  const { properties, categories, defaults, lockFinancial, submitLabel, locale, check } = props;
  const t = useT();
  const { propertyId, unitId, setUnitId, incurredOn, setIncurredOn, visibleUnits, warning, problem, locked, said, submit, direct, chooseProperty, changed, keep, showMonth, vendorName, setVendorName, vendorNames, sameName } = useExpenseForm(props);
  return (
    <form className="card pad" action={direct} onSubmit={submit} onChange={changed} data-testid="expense-form" style={{ maxWidth: 640 }}>
      {defaults.id ? <><input type="hidden" name="expenseId" value={defaults.id} /><input type="hidden" name="seen" value={shownFigures(defaults)!} /><VendorShown defaults={defaults} /></> : null}
      <fieldset disabled={locked} style={{ minWidth: 0, margin: 0, padding: 0, border: 0 }}>
      <div className="fg">
        <label className="f">{t("i_col_property")}</label>
        {lockFinancial ? <input type="hidden" name="propertyId" value={propertyId} /> : null}
        <select
          className="inp"
          name={lockFinancial ? undefined : "propertyId"}
          data-testid="expense-property"
          value={propertyId}
          disabled={lockFinancial}
          required
          onChange={(event) => chooseProperty(event.target.value)}
        >
          <option value="">{t("i_choose")}</option>
          {properties.map((property) => (
            <option key={property.id} value={property.id}>
              {property.name}
            </option>
          ))}
        </select>
      </div>
      <div className="fg">
        <label className="f">{t("i_expense_unit")}</label>
        <select
          className="inp"
          name="unitId"
          data-testid="expense-unit"
          value={unitId}
          onChange={(event) => setUnitId(event.target.value)}
        >
          <option value="">{t("i_expense_none")}</option>
          {visibleUnits.map((unit) => (
            <option key={unit.id} value={unit.id}>
              {unit.label}
            </option>
          ))}
        </select>
      </div>
      <div className="fg">
        <label className="f">{t("i_category")}</label>
        <select className="inp" name="category" data-testid="expense-category" defaultValue={defaults.category} required aria-describedby={lockFinancial ? "expense-category-hint" : undefined}>
          {categories.map((category) => (
            <option key={category.value} value={category.value}>
              {category.label}
            </option>
          ))}
        </select>
        {lockFinancial ? <p className="small muted" id="expense-category-hint" data-testid="expense-category-hint">{t("i_expense_category_locked")}</p> : null}
      </div>
      <div className="fg">
        <label className="f">{t("i_amount_label")}</label>
        {lockFinancial ? <input type="hidden" name="amount" value={defaults.amount} /> : null}
        <input
          className="inp"
          name={lockFinancial ? undefined : "amount"}
          data-testid="expense-amount"
          inputMode="decimal"
          defaultValue={defaults.amount}
          required
          disabled={lockFinancial}
        />
      </div>
      <div className="fg">
        <label className="f">{t("i_expense_date")}</label>
        {lockFinancial ? <input type="hidden" name="incurredOn" value={defaults.incurredOn} /> : null}
        <input
          className="inp"
          type="date"
          name={lockFinancial ? undefined : "incurredOn"}
          data-testid="expense-date"
          value={incurredOn}
          onChange={(event) => setIncurredOn(event.target.value)}
          required
          disabled={lockFinancial}
        />
        {showMonth ? <PaymentMonthNote locale={locale} of={{ propertyId }} day={incurredOn} /> : null}
      </div>
      <div className="fg">
        <label className="f">{t("i_expense_vendor")}</label>
        <input
          className="inp"
          name="vendorName"
          data-testid="expense-vendor"
          list="expense-vendors"
          value={vendorName}
          onChange={(event) => setVendorName(event.target.value)}
        />
        <datalist id="expense-vendors">{vendorNames.map((name) => <option key={name} value={name} />)}</datalist>
      </div>
      <WhichVendor found={sameName} own={defaults.vendorId} />
      <div className="fg">
        <label className="f">{t("i_note")}</label>
        {props.longNote ? <textarea className="inp" rows={3} name="note" data-testid="expense-note" defaultValue={defaults.note} />
          : <input className="inp" name="note" data-testid="expense-note" defaultValue={defaults.note} />}
      </div>
      </fieldset>
      {check && warning ? <div data-testid="same-bill">
        <p className="alert warn" role="alert" ref={said} tabIndex={-1}>{warning}</p>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
          {check.leave}
          <button className="btn" type="button" data-testid="same-bill-keep" onClick={(event) => keep(event.currentTarget.form)}>{sameBillCopy(locale).keep}</button>
        </div>
      </div> : null}
      {problem ? <p className="alert bad" role="alert" ref={said} tabIndex={-1} data-testid="expense-problem">{problem}</p> : null}
      <div hidden={!!warning}><OnceSubmit className="btn pri" testId="expense-save" label={submitLabel} /></div>
    </form>
  );
}
