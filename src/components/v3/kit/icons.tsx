import React from "react";

/** D2 status icons (brand-3.0-1113/mockup/round1-options.html i-alert / i-wait / i-prog / i-ok), the same paths as
 * ManagerStatusTag; drawn in currentColor so the component's token colour applies. Decorative: the text carries meaning. */
export type KitIconName = "i-alert" | "i-wait" | "i-prog" | "i-ok";
export function KitIcon({ name, className }: { name: KitIconName; className?: string }) {
  return <svg className={className} data-kit-icon={name} viewBox="0 0 16 16" aria-hidden="true" focusable="false" fill="none"
    stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="8" cy="8" r="6.2" />
    {name === "i-ok" ? <path d="M5.2 8.3l1.9 1.9 3.7-3.9" />
      : name === "i-alert" ? <path d="M8 4.6v4M8 11.1v.2" strokeWidth="1.8" />
      : name === "i-wait" ? <path d="M8 4.7V8l2.3 1.5" />
      : <path d="M8 1.8a6.2 6.2 0 0 1 0 12.4z" fill="currentColor" stroke="none" />}
  </svg>;
}
