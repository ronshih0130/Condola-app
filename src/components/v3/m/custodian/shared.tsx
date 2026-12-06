"use client";

import React, { useRef, useState } from "react";
import type { Locale } from "../../../../i18n";
import { brandV3CustodianCopy } from "../../../../i18n/lanes/brand-v3-custodian";

export type Custodian = "owner" | "company";
export type CustodianRequest = { requestId: string; kind: "owner" | "property"; target: string; custodian: Custodian | null };
export type CustodianSave = (request: CustodianRequest) => Promise<{ status: string; version_id?: string; effective_at?: string }>;

export const postCustodian: CustodianSave = async request => {
  const response = await fetch("/api/custodian-settings", {
    method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });
  const body = await response.json();
  return response.ok || body?.status === "conflict" ? body : { status: "unavailable" };
};

/** One in-flight request; retry the exact payload, never reuse a request ID for an edited choice. */
export function useCustodianSave(kind: CustodianRequest["kind"], target: string, save: CustodianSave, onSaved: (value: Custodian | null) => void) {
  const pending = useRef<CustodianRequest | null>(null);
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"failed" | "conflict" | null>(null);
  function reset() { pending.current = null; setError(null); }
  async function submit(value: Custodian | null) {
    if (busyRef.current || error === "conflict") return;
    const request = pending.current ?? { requestId: crypto.randomUUID(), kind, target, custodian: value };
    pending.current = request;
    busyRef.current = true; setBusy(true); setError(null);
    try {
      const result = await save(request);
      if (result.status === "ok") { reset(); onSaved(request.custodian); }
      else setError(result.status === "conflict" ? "conflict" : "failed");
    } catch { setError("failed"); }
    finally { busyRef.current = false; setBusy(false); }
  }
  return { busy, error, reset, submit, retry: () => { if (pending.current) void submit(pending.current.custodian); } };
}

export function SaveError({ locale, state }: { locale: Locale; state: ReturnType<typeof useCustodianSave> }) {
  const c = brandV3CustodianCopy(locale);
  return state.error ? <div className="v3-custodian-error" role="alert"><p>{c[state.error]}</p>{state.error === "failed" &&
    <button type="button" className="btn txt" onClick={state.retry}>{c.retry}</button>}</div> : null;
}

export function CustodianChoices({ locale, value, disabled, onChange, label }: {
  locale: Locale; value: Custodian | null; disabled: boolean; onChange: (value: Custodian) => void; label: string;
}) {
  const c = brandV3CustodianCopy(locale), name = React.useId();
  return <fieldset className="v3-custodian-choices" aria-label={label} disabled={disabled}>
    {(["owner", "company"] as const).map(option => <label key={option} className="v3-custodian-choice" data-selected={value === option}>
      <input type="radio" name={name} value={option} checked={value === option} onChange={() => onChange(option)} />
      <span className="v3-custodian-choice-text"><b>{c[option]}</b><span className="v3-custodian-choice-desc">{c[option === "owner" ? "ownerDescription" : "companyDescription"]}</span></span>
    </label>)}
  </fieldset>;
}
