"use client";

import React, { useState } from "react";
import type { Locale } from "../../../i18n";
import { vendorActivationCopy } from "../../../i18n/lanes/brand-v3-vendor-activation";
import { VENDOR_WORKBENCH } from "../../../lib/vendor-workbench-paths";
import type { AccountStampPresentation } from "../../../server/b065-account-stamp";
import { IssuerSaveError } from "./vendor-activation";

// Only the approved direction-1 zh-TW labels (PR-040). No new English or consent/legal words.
const copy = { generate: "產生印章", regenerate: "重新產生", caption: "系統產生的印章",
  explanation: "依目前的名稱與稅號重新產生這枚印章。", history: "同意紀錄",
  recorded: "已同意使用系統產生的印章開立收據", noHistory: "尚無同意紀錄；取得同意前，無法使用此印章開立收據。", back: "回到我的帳號" } as const;
type SaveOutcome = "saved" | "retryable" | "terminal" | "busy";
type Fetch = (input: string, init: RequestInit) => Promise<Response>;

/** Transport retries retain the request ID. Terminal refusals clear it; recovery is a GET, not a second write. */
export function createAccountStampSaver(deps: { fetch: Fetch; refresh: () => void; newId?: () => string }) {
  const newId = deps.newId ?? (() => globalThis.crypto.randomUUID());
  let pendingId: string | null = null, busy = false;
  return {
    async save(): Promise<SaveOutcome> {
      if (busy) return "busy";
      pendingId ??= newId();
      busy = true;
      try {
        const response = await deps.fetch("/api/vendor-account/stamp", { method: "POST", credentials: "same-origin",
          headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: pendingId }) });
        const body = await response.json().catch(() => null) as { status?: string } | null;
        if (response.ok && (body?.status === "recorded" || body?.status === "unchanged")) {
          pendingId = null;
          deps.refresh();
          return "saved";
        }
        if (response.status >= 500 || response.ok) return "retryable";
        pendingId = null;
        return "terminal";
      } catch { return "retryable"; } finally { busy = false; }
    },
    recover() { deps.refresh(); },
  };
}

export function AccountStampControls({ locale, regenerate }: { locale: Locale; regenerate: boolean }) {
  const [state, setState] = useState<"idle" | "pending" | "retryable" | "terminal" | "saved">("idle");
  const [saver] = useState(() => createAccountStampSaver({ fetch: (input, init) => fetch(input, init), refresh: () => window.location.reload() }));
  async function save() {
    if (state === "pending" || state === "terminal" || state === "saved") return;
    setState("pending");
    const result = await saver.save();
    if (result !== "busy") setState(result);
  }
  if (locale !== "zh-TW") return null;
  return <>
    {state === "retryable" || state === "terminal" ? <IssuerSaveError locale={locale}
      onRetry={() => state === "terminal" ? saver.recover() : void save()} /> : null}
    <button type="button" className="v-act-primary" disabled={state !== "idle"} aria-busy={state === "pending" || state === "saved"}
      onClick={() => void save()}>{regenerate ? copy.regenerate : copy.generate}</button>
  </>;
}

export function AccountStamp({ locale, view }: { locale: Locale; view: Extract<AccountStampPresentation, { state: "generated" }> }) {
  const currentCopy = vendorActivationCopy(locale);
  if (locale !== "zh-TW") return null;
  return <>
    <section className="v-act-card" aria-labelledby="v-act-stamp">
      <h2 id="v-act-stamp">{currentCopy.stampCard}</h2>
      {/* eslint-disable-next-line @next/next/no-img-element -- prevalidated inert generated art, not a remote image */}
      <img className="v-act-stamp-preview" src={view.image} alt={currentCopy.stampCard} data-testid="account-stamp-preview" />
      <p className="v-act-help">{copy.caption}</p>
      <p className="v-act-help">{copy.explanation}</p>
      <AccountStampControls locale={locale} regenerate />
    </section>
    {view.history.length > 0 || view.emptyHistory ? <section className="v-act-card" aria-labelledby="v-act-consent-history">
      <h2 id="v-act-consent-history">{copy.history}</h2>
      {view.emptyHistory ? <p className="v-act-blank">{copy.noHistory}</p> : <ul className="v-act-stamp-history">
        {view.history.map((at, i) => <li key={i}><span>{copy.recorded}</span><small>{at}</small></li>)}
      </ul>}
    </section> : null}
    <a className="v-act-back" href={VENDOR_WORKBENCH.account}>{copy.back}</a>
  </>;
}
