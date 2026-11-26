import React from "react";
import { managerStatusTone, statusIcons, type StatusViewerRole } from "../status-tone";

/** Existing WideStatus tag, shared across manager screens. Unknowns retain their surveyed rendering.
 * D2 paths: brand-3.0-1113/mockup/round1-options.html symbols i-alert/i-wait/i-prog/i-ok. */
export function ManagerStatusTag({ status, children, fallback, viewerRole = "manager", ...attributes }: {
  viewerRole?: StatusViewerRole; status: string; children: React.ReactNode; fallback?: React.ReactNode; "data-testid"?: string;
}) {
  const tone = managerStatusTone(status, viewerRole);
  if (!tone) return <>{fallback ?? children}</>;
  const icon = statusIcons[tone];
  return <span className={`v3-wide-status v3-wide-${tone}`} data-manager-status={status} {...attributes}>
    {icon && <svg className="v3-status-tone-icon" data-status-icon={icon} viewBox="0 0 16 16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="8" cy="8" r="6.2" />
      {icon === "i-ok" ? <path d="M5.2 8.3l1.9 1.9 3.7-3.9" />
        : icon === "i-alert" ? <path d="M8 4.6v4M8 11.1v.2" strokeWidth="1.8" />
        : icon === "i-wait" ? <path d="M8 4.7V8l2.3 1.5" />
        : <path d="M8 1.8a6.2 6.2 0 0 1 0 12.4z" fill="currentColor" stroke="none" />}
    </svg>}{children}
  </span>;
}
