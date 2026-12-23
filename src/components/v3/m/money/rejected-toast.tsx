"use client";

import React, { useEffect, useState } from "react";

/** MGT-226-AC5 adds "same": the report was closed because staff had already recorded that payment. */
const ONCE = { done: ["rejected", "same"], error: ["errors.paymentPlanChanged"] };

export function consumeToastFlag(param: "done" | "proxyDone" | "error") {
  try {
    const url = new URL(window.location.href);
    if (param === "proxyDone" ? url.searchParams.has(param) : ONCE[param].includes(url.searchParams.get(param) ?? "")) {
      url.searchParams.delete(param);
      window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
    }
  } catch { /* the address stays as it is */ }
}

/**
 * R35-REJ-DONE (MGT-169-AC3; components spec §6.2): 「此筆回報未通過，租客會在 App 看到原因。」 once, below the top bar,
 * role="status" and polite; it leaves after 4 seconds, paused while hovered or focused. The one-shot ?done=rejected
 * flag is dropped from the address on mount, so a reload does not repeat the toast.
 */
export function RejectedToast({ message, ms = 4000, param = "done", testId = "reject-toast", consumeFlag = true }: {
  message: string; ms?: number; param?: "done" | "proxyDone"; testId?: string; consumeFlag?: boolean;
}) {
  const [shown, setShown] = useState(true);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (consumeFlag) consumeToastFlag(param);
  }, [param, consumeFlag]);
  useEffect(() => {
    if (!shown || paused) return;
    const timer = window.setTimeout(() => setShown(false), ms);
    return () => window.clearTimeout(timer);
  }, [shown, paused, ms]);
  return <div className="v3-r169-toast" role="status" aria-live="polite" data-testid={testId}
    onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)} onFocus={() => setPaused(true)} onBlur={() => setPaused(false)}>
    {shown ? message : null}
  </div>;
}

/** MGT-195-AC1: 「此筆已有變動，請重新整理後查看。」 once. The panel around it already shows the new bills; without the error in the
 * address, a reload shows the panel alone. Every render: a second refusal leads to this same address again. */
export function PlanChangedAlert({ message }: { message: string }) {
  useEffect(() => { consumeToastFlag("error"); });
  return <p role="alert">{message}</p>;
}
