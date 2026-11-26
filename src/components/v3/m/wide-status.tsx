import React from "react";

/** PLT-58-AC4: one manager-side tone map for the two MGT-166 lists. */
export const wideStatusTones = {
  overdue: "danger", reported: "warn", due_today: "info", partial: "info", paid: "ok", future: "mute", stopped: "mute",
  dispatch: "warn", progress: "info", done: "ok", cancelled: "mute",
} as const;
export function WideStatus({ status, children }: { status: keyof typeof wideStatusTones; children: React.ReactNode }) {
  const tone = wideStatusTones[status];
  return <span className={`v3-wide-status v3-wide-${tone}`}>
    {tone !== "mute" && <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2">
      {tone === "ok" ? <path d="m5 12 4 4L19 6" /> : tone === "danger" ? <><circle cx="12" cy="12" r="9" /><path d="M12 6v8m0 3v1" /></>
        : tone === "warn" ? <><circle cx="12" cy="12" r="9" /><path d="M12 6v6l4 2" /></> : <path d="M12 3a9 9 0 1 1-9 9" />}
    </svg>}{children}
  </span>;
}
