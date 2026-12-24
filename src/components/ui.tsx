import { errorText } from "@/i18n/errors";
import type { T } from "@/i18n";

export function Stepper({ steps, current, errorStep }: { steps: string[]; current: number; errorStep?: number }) {
  return (
    <div className="steps">
      {steps.map((label, index) => {
        const number = index + 1;
        const done = number < current;
        const on = number === current;
        const err = errorStep === number;
        return (
          <span key={label} className={`s${on ? " on" : ""}${done ? " done" : ""}${err ? " err" : ""}`}>
            {err ? <i className="dot" aria-hidden="true" /> : null}
            {done ? `✓ ${label}` : `${number}. ${label}`}
          </span>
        );
      })}
    </div>
  );
}

export function PageHeader({
  title,
  crumb,
  actions,
}: {
  title: React.ReactNode;
  crumb?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="ph">
      <div>
        {crumb ? <div className="crumb">{crumb}</div> : null}
        <h1>{title}</h1>
      </div>
      <span className="sp" />
      {actions}
    </div>
  );
}

export function ErrorBanner({ t, error, vars }: { t: T; error?: string; vars?: Record<string, string> }) {
  if (!error) return null;
  return (
    <div className="alert bad" data-testid="error-banner" style={{ marginBottom: 12 }}>
      {errorText(t, error, vars)}
    </div>
  );
}

export function Empty({ children }: { children: React.ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function chargeKey(type: string) {
  const keys: Record<string, string> = {
    rent: "i_charge_rent",
    deposit: "i_charge_deposit",
    utility: "i_charge_utility",
    add_on: "i_charge_add_on",
    late_fee: "i_charge_late_fee",
    one_off: "i_charge_one_off",
    maintenance: "i_charge_maintenance",
    adjustment: "i_charge_adjustment",
    credit: "i_charge_credit",
    deposit_refund: "i_charge_deposit_refund",
  };
  return keys[type] ?? "i_charge_other";
}

export function statusKey(status: string) {
  const map: Record<string, string> = {
    draft: "i_st_draft",
    pending_signature: "i_st_pending",
    active: "i_st_active",
    ended: "i_st_ended",
    terminated: "i_st_terminated",
    cancelled: "i_st_cancelled",
    open: "i_st_open",
    triaged: "i_st_triaged",
    assigned: "i_st_assigned",
    in_progress: "i_st_progress",
    on_hold: "i_st_hold",
    resolved: "i_st_resolved",
    closed: "i_st_closed",
    sent: "i_esign_sent",
    partially_signed: "i_esign_partial",
    fully_signed: "i_esign_full",
    imported: "i_esign_imported",
    submitted: "i_pay_submitted",
    confirmed: "i_pay_confirmed",
    rejected: "i_pay_rejected",
    withdrawn: "i_pay_withdrawn",
    replaced: "i_pay_replaced",
    reversed: "i_pay_reversed",
    issued: "i_issued",
  };
  return map[status] ?? "i_status";
}

export function statusClass(status: string) {
  if (["active", "confirmed", "fully_signed", "resolved", "closed", "issued"].includes(status)) return "ok";
  if (["rejected", "terminated", "cancelled", "open"].includes(status) && status !== "open") return "bad";
  if (["pending_signature", "submitted", "partially_signed", "in_progress", "on_hold"].includes(status)) return "warn";
  if (status === "open") return "warn";
  return "";
}

const EXPENSE_CATEGORY_KEYS: Record<string, string> = {
  repair: "i_exp_cat_repair",
  cleaning: "i_exp_cat_cleaning",
  utility: "i_exp_cat_utility",
  tax: "i_exp_cat_tax",
  insurance: "i_exp_cat_insurance",
  other: "i_exp_cat_other",
};

export function expenseCategoryKey(category: string) {
  return EXPENSE_CATEGORY_KEYS[category] ?? "";
}

export function expenseStatusKey(status: string) {
  const map: Record<string, string> = {
    draft: "i_exp_st_draft",
    submitted: "i_exp_st_submitted",
    approved: "i_exp_st_approved",
    rejected: "i_exp_st_rejected",
    posted: "i_exp_st_posted",
    void: "i_exp_st_void",
  };
  return map[status] ?? "i_status";
}

export function expenseStatusClass(status: string) {
  if (status === "approved" || status === "posted") return "ok";
  if (status === "void" || status === "rejected") return "bad";
  return "warn";
}
