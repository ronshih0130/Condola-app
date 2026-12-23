"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { VoidEditDialog, type VoidEditOffer } from "./v3/m/leases/mgt188-void-edit";
import { useRouter } from "next/navigation";
import { errorText } from "@/i18n/errors";
import { actionUpdateLease, type ActionState } from "@/server/actions";
import { actionDepositPolicy } from "@/server/deposit-rules-actions";
import { esignCopy } from "@/i18n/lanes/brand-v3-esign";
import { moneyLabel } from "@/server/format";
import { toMinor } from "@/server/money";
import { depositMinorForFrequency, depositPolicyCap, depositPolicyState, settleDepositPolicy, type DepositPolicy } from "@/server/deposit-rules";
import { useLocale, useT } from "./locale";
import { renewalV3Copy } from "@/i18n/lanes/brand-v3-renewal";
import { leasesCopy } from "@/i18n/lanes/brand-v3-leases";
import { firstPeriodCopy } from "@/i18n/first-period";
import { calculateFirstPeriod } from "@/server/first-period-calculation";
import { formatMajor } from "@/lease-confirm";
import { callSubmitAction, claimFormSubmit, releaseFormSubmit, revealFormAlert } from "./submit-once";

function monthsInput(value: string) {
  if (!value.trim()) return "";
  const parsed = Number(value);
  return Number.isFinite(parsed) ? String(parsed) : value;
}

export function LeaseTermsSaved({ text }: { text?: string }) {
  const t = useT();
  const saved = useRef<HTMLDivElement>(null);
  useEffect(() => { if (saved.current) revealFormAlert(saved.current); }, []);
  return <div className="alert ok" data-testid="rent-updated" role="status" tabIndex={-1} ref={saved}>{text ?? t("i_rent_updated")}</div>;
}

export function LeaseTermsForm({
  v3 = false,
  voidOffer,
  leaseId,
  rent,
  depositMonths,
  depositReason,
  updatedAt,
  billingEnabled = false,
  startDate,
  endDate,
  currency,
}: {
  v3?: boolean;
  voidOffer?: VoidEditOffer;
  leaseId: string;
  rent: string;
  depositMonths: string;
  depositReason: string;
  updatedAt: string;
  billingEnabled?: boolean;
  startDate: string;
  endDate: string | null;
  currency: string;
}) {
  const t = useT();
  const locale = useLocale();
  const firstCopy = firstPeriodCopy(locale);
  const router = useRouter();
  const guard = useRef(false);
  const [revision] = useState(updatedAt);
  const [offer] = useState(v3 ? voidOffer : undefined);
  const [confirming, setConfirming] = useState(false);
  const save = useRef<HTMLButtonElement>(null);
  const [state, formAction, pending] = useActionState(
    (prev: ActionState, formData: FormData) =>
      callSubmitAction(
        guard,
        () => actionUpdateLease(prev, formData),
        (): ActionState => ({ error: "errors.leaseFailed" }),
      ),
    { error: "" },
  );
  const [rentValue, setRentValue] = useState(rent);
  const [firstChoice, setFirstChoice] = useState<"" | "true" | "false">("");
  let firstPeriod: ReturnType<typeof calculateFirstPeriod> | null = null;
  if (billingEnabled && firstChoice && rentValue.trim()) {
    try { firstPeriod = calculateFirstPeriod({ startDate, endDate, monthlyRentMinor: Math.round(Number(rentValue)*100), currency, rentFrequency: "monthly", prorateFirstPeriod: firstChoice === "true" }); } catch { /* Invalid inputs are handled by the normal form validation. */ }
  }
  const [months, setMonths] = useState(monthsInput(depositMonths));
  const [reason, setReason] = useState("");
  const [policy, setPolicy] = useState<DepositPolicy | null>(null);
  const [policyLoading, setPolicyLoading] = useState(true);
  const wasPending = useRef(false);
  const refusal = useRef<HTMLDivElement>(null);
  const policyState = policy ? depositPolicyState(policy, Number(months)) : "none";
  const cap = policy ? depositPolicyCap(policy, Number(months)) : null;
  const showReason = policyState === "reason" && (Number(months) !== Number(depositMonths) || Number(rentValue) !== Number(rent) || !depositReason.trim());
  const changeBasis = firstChoice !== "" && (firstChoice === "true") !== offer?.savedProrate;
  const unchanged = offer && !changeBasis && Number(rentValue) === Number(rent) && Number(months) === Number(depositMonths);
  const blocked = !policy || policyState === "block" || (showReason && reason.trim() === "");

  useEffect(() => {
    let cancelled = false;
    setPolicy(null);
    setPolicyLoading(true);
    void settleDepositPolicy(() => actionDepositPolicy({ leaseId })).then((value) => {
      if (!cancelled) { setPolicy(value); setPolicyLoading(false); }
    });
    return () => { cancelled = true; };
  }, [leaseId]);

  useEffect(() => {
    if (!pending && state.error) {
      releaseFormSubmit(guard);
      if (v3 && refusal.current) revealFormAlert(refusal.current);
    }
    if (wasPending.current && !pending && !state.error) router.refresh();
    wasPending.current = pending;
  }, [pending, state, router, v3]);

  const message = v3 && state.error === "errors.staleLease" ? renewalV3Copy(locale).stale
    : state.field && (state.error === "errors.required" || state.error === "errors.amount")
      ? t("i_field_incomplete", { field: t(state.field) })
      : state.error ? errorText(t, state.error) : "";

  const rentUnit = offer?.rentFrequency === "quarterly" ? renewalV3Copy(locale).perQuarter
    : offer?.rentFrequency === "yearly" ? renewalV3Copy(locale).perYear : null;
  const rentLabel = rentUnit ? t("i_charge_rent") : t("i_base_rent");
  const changes = [];
  if (offer && confirming) {
    const rentMinor = toMinor(Number(rentValue));
    const depositMinor = depositMinorForFrequency(currency, rentMinor, Number(months), offer.rentFrequency);
    const money = (minor: number) => moneyLabel(minor, currency, locale);
    const rentAmount = (minor: number) => rentUnit?.replace("{amount}", money(minor)) ?? money(minor);
    const oldRent = toMinor(Number(rent)), oldDeposit = Number(offer.depositMinor);
    if (oldRent !== rentMinor) changes.push({ label: rentLabel, before: rentAmount(oldRent), after: rentAmount(rentMinor) });
    if (oldDeposit !== depositMinor) changes.push({ label: t("i_deposit_label"), before: money(oldDeposit), after: money(depositMinor) });
  }

  return <>
    <form
      className="card pad"
      style={{ marginTop: 16 }}
      data-testid="lease-terms"
      action={offer ? undefined : formAction}
      method={offer ? "post" : undefined}
      onSubmit={(event) => {
        if (offer) {
          event.preventDefault();
          if (!unchanged && !blocked && !pending && !guard.current) setConfirming(true);
        } else if (blocked || pending || !claimFormSubmit(guard)) event.preventDefault();
      }}
    >
      <h3>{t("i_edit")}</h3>
      {offer && <p>{esignCopy(locale).voidEditHint}</p>}
      {message && !confirming && (
        <div className="alert bad" role="alert" ref={refusal} data-testid="lease-error" style={{ marginBottom: 12 }}>
          {message}
        </div>
      )}
      <input type="hidden" name="leaseId" value={leaseId} />
      <input type="hidden" name="updatedAt" value={v3 ? revision : updatedAt} />
      <div className="grid2">
        <div className="fg">
          <label className="f" htmlFor="edit-rent">{rentLabel}</label>
          <input
            className="inp"
            {...(offer && { type: "number", required: true, min: 0, step: currency === "TWD" ? 1 : 0.01 })}
            id="edit-rent"
            name="rent"
            data-testid="edit-rent"
            inputMode="decimal"
            value={rentValue}
            onChange={(event) => setRentValue(event.target.value)}
          />
        </div>
        <div className="fg">
          <label className="f" htmlFor="edit-deposit">{v3 ? <>{t("i_deposit_label")} <span className="hint">{t("s_098607c")}</span></> : t("s_8ed103e")}</label>
          <input
            className="inp"
            {...(offer && { type: "number", required: true, min: 0, step: 0.5 })}
            id="edit-deposit"
            name="depositMonths"
            data-testid="deposit-months"
            inputMode="decimal"
            value={months}
            onChange={(event) => setMonths(event.target.value)}
          />
        </div>
      </div>
      {billingEnabled ? <div className="fg"><label className="f" htmlFor="first-period-choice">{firstCopy.summary}</label>
        <select id="first-period-choice" className="inp" value={firstChoice} onChange={(event) => setFirstChoice(event.currentTarget.value as "" | "true" | "false")}>
          <option value="">{firstCopy.keep}</option><option value="true">{firstCopy.choice}</option><option value="false">{firstCopy.full}</option>
        </select>
        {firstChoice ? <input type="hidden" name="firstPeriodProrate" value={firstChoice} /> : null}
        {firstPeriod ? <p data-testid="edit-first-period-preview">{firstCopy.period}{locale === "zh-TW" ? "：" : ": "}{firstPeriod.periodStart} – {firstPeriod.periodEnd} · {firstPeriod.prorated ? `${firstCopy.formula} (${firstPeriod.days} ${firstCopy.days})` : firstCopy.full}{locale === "zh-TW" ? "：" : ": "}{formatMajor(firstPeriod.rentMinor / 100, firstPeriod.currency, locale)}</p> : null}
      </div> : null}
      {policyLoading ? <p className="hint">{t("deposit_policy_checking")}</p> : !policy ? <p className="alert bad" role="alert">{leasesCopy(locale).failed}</p> : null}
      {policy?.regionalEnabled && policy.maxMonths === null ? <p className="hint">{t("deposit_policy_missing")}</p> : null}
      {policyState === "warn" || policyState === "block" ? <p className="alert warn">{t(policyState === "warn" ? "deposit_policy_warn" : "deposit_policy_block", { cap: cap ?? 0 })}</p> : null}
      {showReason ? (
        <div className="alert warn" data-testid="deposit-alert" style={{ display: "block" }}>
          <div>{t("lease_deposit_over", { months, cap: cap ?? 0 })}</div>
          <label className="f" htmlFor="edit-reason" style={{ marginTop: 8 }}>{t("deposit_policy_reason")}</label>
          <textarea
            className="inp"
            id="edit-reason"
            name="depositReason"
            data-testid="deposit-reason"
            placeholder={t("lease_ph_deposit_reason")}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        </div>
      ) : policyState === "reason" ? (
        <input type="hidden" name="depositReason" value={depositReason} />
      ) : (
        <>
          {depositReason.trim() ? (
            <p className="small muted" data-testid="deposit-reason-kept">
              {t("lease_deposit_reason_kept", { reason: depositReason.trim() })}
            </p>
          ) : null}
          <input type="hidden" name="depositReason" value="" />
        </>
      )}
      {offer ? (
        <button ref={save} className="btn pri" type="submit" aria-haspopup="dialog" data-testid="save-lease-terms"
          disabled={blocked || unchanged} style={{ marginTop: 12, minHeight: 44 }}>{t("i_save")}</button>
      ) : (
        <button className="btn pri" type="submit" data-testid="save-lease-terms" disabled={blocked || pending} aria-busy={pending || undefined} style={{ marginTop: 12 }}>
          {pending ? t("i_portal_working") : t("i_save")}
        </button>
      )}
    </form>
    {offer && confirming && <VoidEditDialog invited={offer.invited} changes={changes}
      onClose={() => { setConfirming(false); save.current?.focus(); }}
      onConfirm={async voidReason => {
        const response = await fetch("/api/flows/updateLease", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            leaseId, updatedAt: revision, rentMajor: rentValue, depositMonths: months,
            depositReason: showReason ? reason : policyState === "reason" ? depositReason : "",
            ...(firstChoice && { firstPeriodProrate: firstChoice === "true" }),
            voidAndSave: { signing: offer.signing, idempotencyKey: offer.idempotencyKey, reason: voidReason },
          }),
        });
        const result = await response.json();
        if (!response.ok || result.ok !== true) {
          return result.error === "errors.staleLease" ? renewalV3Copy(locale).stale : errorText(t, result.error || "errors.leaseFailed");
        }
        window.location.replace("/m/leases/" + encodeURIComponent(leaseId) + "?saved=rent");
        return "";
      }} />}
  </>;
}
