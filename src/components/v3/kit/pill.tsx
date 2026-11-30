"use client";

import React, { useState } from "react";
import { ManagerStatusTag } from "../m/status-tag";
import type { StatusViewerRole } from "../status-tone";
import { useRovingRadio } from "./roving";

/** §2.2 status tag: the shared data-components §5 tag (tone and icon from the one status → tone map, grey without
 * icon, not clickable). Unlisted statuses keep their caller's fallback, as ManagerStatusTag does. */
export function StatusPill({ status, viewerRole, fallback }: { status: string; viewerRole?: StatusViewerRole; fallback?: React.ReactNode }) {
  return <ManagerStatusTag status={status} viewerRole={viewerRole} fallback={fallback}>{status}</ManagerStatusTag>;
}

/** §2.2 small marker (e.g. 「目前這筆」): the same tag shape as a status, never a second kind; grey, no icon. */
export function Mark({ children }: { children: React.ReactNode }) {
  return <span className="v3k v3-wide-status v3-wide-mute" data-kit-mark="">{children}</span>;
}

export type Option = { value: string; label: string };

/** §2.2 option pills (lab .opt): a single-choice radiogroup with a roving tabindex. For filtering a list use the
 * data-components §6.1 filter buttons instead. A `name` adds a hidden input so the choice posts with its form. */
export function OptionPills({ options, value, defaultValue = null, onChange, name, labelledBy, label, idPrefix }: {
  options: readonly Option[]; value?: string | null; defaultValue?: string | null; onChange?: (value: string) => void;
  name?: string; labelledBy?: string; label?: string; idPrefix?: string;
}) {
  const [own, setOwn] = useState<string | null>(defaultValue);
  const selected = value === undefined ? own : value;
  const select = (next: string) => { if (value === undefined) setOwn(next); if (next !== selected) onChange?.(next); };
  const radio = useRovingRadio(options.map(option => option.value), selected, select);
  return <div className="v3k v3k-opts" role="radiogroup" aria-labelledby={labelledBy} aria-label={labelledBy ? undefined : label}>
    {options.map((option, index) => {
      const { ref, ...rest } = radio(index);
      return <button key={option.value} type="button" className="v3k-opt" ref={ref} {...rest}
        id={idPrefix ? `${idPrefix}-${option.value}` : undefined} data-value={option.value}>{option.label}</button>;
    })}
    {name ? <input type="hidden" name={name} value={selected ?? ""} /> : null}
  </div>;
}
