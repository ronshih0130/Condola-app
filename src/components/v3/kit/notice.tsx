import React from "react";
import { KitIcon, type KitIconName } from "./icons";

/** §6.2 提示條 (lab .bnr): in the page, --r-md, 12/16 padding, --fs-small, the §5 soft fill for its tone. It can be
 * dismissed only when its AC says so: pass `dismiss` (with the AC's approved label) only then. `live` announces a
 * notice that appears after load (e.g. the whole-form save failure). */
export type NoticeTone = "info" | "warn" | "danger" | "ok";
const icons: Record<NoticeTone, KitIconName> = { info: "i-prog", warn: "i-wait", danger: "i-alert", ok: "i-ok" };

export function Notice({ tone, children, actions, live, dismiss, ...rest }: {
  tone: NoticeTone; children: React.ReactNode; actions?: React.ReactNode; live?: "polite" | "assertive";
  dismiss?: { label: string; onDismiss: () => void }; "data-testid"?: string;
}) {
  const role = live === "assertive" ? "alert" : live === "polite" ? "status" : undefined;
  return <div className={`v3k v3k-notice v3k-notice-${tone}`} role={role} data-testid={rest["data-testid"]}>
    <KitIcon name={icons[tone]} className="v3k-notice-icon" />
    <p className="v3k-notice-body">{children}</p>
    {actions || dismiss ? <div className="v3k-notice-actions">{actions}
      {dismiss ? <button type="button" className="v3k v3k-btn v3k-btn-text" onClick={dismiss.onDismiss}>{dismiss.label}</button> : null}</div> : null}
  </div>;
}
