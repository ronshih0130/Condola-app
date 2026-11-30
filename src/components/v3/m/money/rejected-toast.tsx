"use client";

import React, { useEffect, useState } from "react";

/**
 * R35-REJ-DONE (MGT-169-AC3; components spec §6.2): 「此筆回報未通過，租客會在 App 看到原因。」 once, below the top bar,
 * role="status" and polite; it leaves after 4 seconds, paused while hovered or focused. The one-shot ?done=rejected
 * flag is dropped from the address on mount, so a reload does not repeat the toast.
 */
export function RejectedToast({ message, ms = 4000 }: { message: string; ms?: number }) {
  const [shown, setShown] = useState(true);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.get("done") === "rejected") {
        url.searchParams.delete("done");
        window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
      }
    } catch { /* the address stays as it is */ }
  }, []);
  useEffect(() => {
    if (!shown || paused) return;
    const timer = window.setTimeout(() => setShown(false), ms);
    return () => window.clearTimeout(timer);
  }, [shown, paused, ms]);
  return <div className="v3-r169-toast" role="status" aria-live="polite" data-testid="reject-toast"
    onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)} onFocus={() => setPaused(true)} onBlur={() => setPaused(false)}>
    {shown ? message : null}
  </div>;
}
