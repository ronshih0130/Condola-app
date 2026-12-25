"use client";

import { useEffect, useId, useRef, useState } from "react";
import { PendingSubmit } from "@/components/pending-submit";
import { makeT, type Locale } from "@/i18n";
import { COST_BEARER_KEY } from "@/lib/repair-labels";
import { moneyLabel } from "@/server/format";
import { ownerPartOf } from "@/server/repair-cost-rules";

/** Brand 3.0's classes. A page with another look passes its own. */
const LOOK = { field: "fg", label: "f", input: "inp", button: "btn pri", note: "small", wrong: "errmsg" };
/** `form` also takes the place of the heading: that page says 「核對費用」 itself. */
export type CostLook = typeof LOOK & { form?: string };

type Check = {
  /** `actionConfirmVendor`. */
  action: (formData: FormData) => void | Promise<void>;
  ticketId: string;
  jobId: string;
  /** What is saved on the repair, and what the vendor reported, in minor units. */
  savedPayer: string;
  savedCost: string | null;
  reportedCost: string;
  currency: string;
  locale: Locale;
  look?: CostLook;
};

/**
 * MGT-218-AC1: 「核對費用」, for every page of a repair. The amount and the payer saved on the repair, and the button that books them;
 * the payer can be changed here. The server compares both with the repair again. Another saved payer or amount starts this over.
 */
export function RepairCostCheck(props: Check) {
  return <CostForm key={`${props.savedPayer}:${props.savedCost}`} {...props} />;
}

function CostForm({ action, ticketId, jobId, savedPayer, savedCost, reportedCost, currency, locale, look = LOOK as CostLook }: Check) {
  const t = makeT(locale), id = useId(), select = useRef<HTMLSelectElement>(null);
  const [payer, setPayer] = useState(savedPayer);
  const cost = savedCost ?? reportedCost, none = payer === "undecided";
  useEffect(() => select.current?.setCustomValidity(none ? t("i_expense_payer") : ""));
  // Staff saved 0: nothing can be booked.
  if (Number(cost) === 0) return <p className={look.note} data-testid="vendor-confirm-why">{t("i_vendor_confirm_amount", {
    saved: moneyLabel(cost, currency, locale), reported: moneyLabel(reportedCost, currency, locale) })}</p>;
  const note = none ? "i_expense_payer" : payer === "manager" ? "i_cost_manager_note" : payer === "tenant" ? "i_cost_tenant_note" : null;
  return (
    <form className={look.form} action={action} data-testid="repair-cost-check">
      {look.form ? null : <h4>{t("i_cost_check")}</h4>}
      <input type="hidden" name="ticketId" value={ticketId} />
      <input type="hidden" name="jobId" value={jobId} />
      <input type="hidden" name="seenPayer" value={savedPayer} />
      <input type="hidden" name="seenCost" value={cost} />
      {cost === reportedCost ? null : <p data-testid="repair-cost-saved">{t("i_repair_final")} {moneyLabel(cost, currency, locale)}</p>}
      <div className={look.field}>
        <label className={look.label} htmlFor={`${id}payer`}>{t("i_repair_bearer")}</label>
        <select ref={select} id={`${id}payer`} className={look.input} name="payer" value={payer} onChange={event => setPayer(event.target.value)}
          aria-describedby={`${id}note`} data-testid="repair-cost-payer">
          {Object.entries(COST_BEARER_KEY).map(([value, key]) => <option key={value} value={value}>{t(key)}</option>)}
        </select>
        <p id={`${id}note`} className={none ? look.wrong : look.note} role="status" data-testid="repair-cost-note">{note ? t(note) : null}</p>
      </div>
      {payer === "split" ? <OwnerPartField cost={Number(cost)} currency={currency} locale={locale} look={look} /> : null}
      <PendingSubmit className={look.button} testId="vendor-confirm" idle={t(payer === "owner" ? "i_vendor_confirm" : "i_cost_confirm")}
        pending={t(payer === "owner" ? "i_vendor_confirm" : "i_cost_confirm")} />
    </form>
  );
}

/** MGT-218-AC3: 「屋主負擔的金額」 of a split cost, with the rest under it while typing. Also at 「核准並記帳」 of a draft. */
export function OwnerPartField({ cost, currency, locale, look = LOOK }: { cost: number; currency: string; locale: Locale; look?: CostLook }) {
  const t = makeT(locale), id = useId(), input = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState("");
  const part = ownerPartOf(cost, typed), wrong = t("i_cost_part_wrong", { cost: moneyLabel(cost, currency, locale) });
  useEffect(() => input.current?.setCustomValidity(part ? "" : wrong));
  return (
    <div className={look.field}>
      <label className={look.label} htmlFor={`${id}part`}>{t("i_cost_owner_part")}</label>
      <input ref={input} id={`${id}part`} className={look.input} name="ownerPart" inputMode="decimal" autoComplete="off" value={typed}
        onChange={event => setTyped(event.target.value)} aria-describedby={`${id}rest`} data-testid="repair-owner-part" />
      <p id={`${id}rest`} className={typed && !part ? look.wrong : look.note} role="status" data-testid="repair-cost-rest">
        {part ? t("i_cost_rest", { amount: moneyLabel(cost - part, currency, locale) }) : typed ? wrong : null}
      </p>
    </div>
  );
}
