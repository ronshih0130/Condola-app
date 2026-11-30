"use client";

import React from "react";

/** components-basic-spec §2.1. One solid button per page (PLT-47-AC3); inside a table or list row the solid
 * style becomes outline in CSS. Disabled is aria-disabled (still focusable, opacity .55) with the AC's approved
 * reason next to it (pass its id as describedBy). Busy keeps the width, swaps to the AC's approved busy text, sets
 * aria-busy and swallows further clicks; there is no spinner, arrow, press scale or shadow. */
export type ButtonVariant = "solid" | "outline" | "text" | "danger";
type Shared = {
  variant?: ButtonVariant;
  /** "sm" is for dense desktop table rows only; it returns to the normal size on a phone-width region. */
  size?: "md" | "sm";
  /** Full-width; 48px high on a phone-width region. */
  block?: boolean;
  disabled?: boolean;
  busy?: boolean;
  /** The AC's approved busy wording, e.g. 「儲存中…」. Required for busy to change the text. */
  busyLabel?: string;
  /** Id of the approved reason shown next to a disabled button. */
  describedBy?: string;
  children: React.ReactNode;
  className?: string;
  "data-testid"?: string;
};
type AsButton = Shared & { href?: undefined; type?: "button" | "submit"; onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  form?: string; name?: string; value?: string };
type AsLink = Shared & { href: string; type?: never; onClick?: (event: React.MouseEvent<HTMLAnchorElement>) => void;
  form?: never; name?: never; value?: never };
export type ButtonProps = AsButton | AsLink;

export function buttonClass({ variant = "solid", size = "md", block = false, className }: Pick<Shared, "variant" | "size" | "block" | "className">) {
  return ["v3k", "v3k-btn", `v3k-btn-${variant}`, size === "sm" ? "v3k-btn-sm" : "", block ? "v3k-btn-block" : "", className ?? ""].filter(Boolean).join(" ");
}

export function Button(props: ButtonProps) {
  const { variant, size, block, disabled = false, busy = false, busyLabel, describedBy, children, className } = props;
  const inert = disabled || busy;
  const label = busyLabel !== undefined
    ? <span className="v3k-btn-labels"><span className="v3k-btn-idle">{children}</span><span className="v3k-btn-busy">{busyLabel}</span></span>
    : children;
  const common = {
    className: buttonClass({ variant, size, block, className }),
    "aria-disabled": disabled ? true : undefined,
    "aria-busy": busy ? true : undefined,
    "aria-describedby": describedBy,
    "data-testid": props["data-testid"],
  } as const;
  if (props.href !== undefined) {
    const { href, onClick } = props;
    return <a {...common} href={href} onClick={event => {
      if (inert) { event.preventDefault(); return; }
      onClick?.(event);
    }}>{label}</a>;
  }
  const { type = "button", onClick, form, name, value } = props;
  return <button {...common} type={type} form={form} name={name} value={value} onClick={event => {
    // aria-disabled keeps the button in the tab order, so the click (and a form submit) is refused here.
    if (inert) { event.preventDefault(); event.stopPropagation(); return; }
    onClick?.(event);
  }}>{label}</button>;
}
