"use client";

import React, { useActionState } from "react";
import { actionHelperConsent, type HelperConsentState } from "@/server/helper-report-actions";
import type { HelperChoice } from "@/server/helper-report";

type Labels = { useAi: string; manual: string; saved: string; error: string };

/** PLT-69: two choices, changeable at any time. The current one is marked for a screen reader and by its solid button. */
export function HelperConsentForm({ choice, labels }: { choice: HelperChoice | null; labels: Labels }) {
  const [state, action, pending] = useActionState<HelperConsentState, FormData>(actionHelperConsent, { result: "idle" });
  const now = state.result === "saved" ? "ai" : choice;
  return <form action={action} className="t-rp-form">
    {state.result === "saved" && <p role="status">{labels.saved}</p>}
    {state.result === "failed" && <p role="alert">{labels.error}</p>}
    <button className="btn pri block" type="submit" name="choice" value="ai" disabled={pending} aria-pressed={now === "ai"} data-testid="helper-use-ai">{labels.useAi}</button>{" "}
    <button className="btn block" type="submit" name="choice" value="manual" disabled={pending} aria-pressed={now === "manual"} data-testid="helper-manual">{labels.manual}</button>
  </form>;
}
