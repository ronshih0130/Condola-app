"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import { roomRateCopy, withRate } from "../../../../i18n/lanes/brand-v3-room-rate";
import type { Locale } from "../../../../i18n";
import Link from "../../../link";

/** href: the room's details. unset: nothing is saved there. last: the price in its newest confirmed registration. missing: 試算 was refused without it. */
export type RoomRateOf = { href: string; unset: boolean; last: string | null; missing: boolean };
const LOOK = {
  v3: { edit: "btn txt", label: "f", input: "inp", help: "small", bad: "v3-taipower-missing" },
  v4: { edit: "b4-lk", label: "b4-f", input: "b4-inp", help: "b4-help", bad: "b4-err" },
};

/** A sentence with one link in it. */
export function LinkedText({ text, href, className }: { text: string; href: string; className?: string }) {
  const [before, link, after] = text.split(/<\/?a>/);
  return <>{before}<Link className={className} href={href}>{link}</Link>{after}</>;
}

/** MGT-241-AC2: a room's own price for this registration, one line in its row until somebody changes it. The field is always sent. */
export function RoomRate({ name, rate, given, value, onChange, locale, look, focus }: { name: string; rate: RoomRateOf; /** The price that was filled in. */ given: string; value: string; onChange: (value: string) => void;
  locale: Locale; look: keyof typeof LOOK; /** The first thing to do after a refusal. */ focus: boolean }) {
  const c = roomRateCopy(locale), id = useId(), css = LOOK[look], field = useRef<HTMLInputElement>(null), set = Number(value) > 0;
  const [open, setOpen] = useState(!set || value !== given || rate.missing), [asked, setAsked] = useState(focus);
  useEffect(() => { if (asked) field.current?.focus(); }, [asked]);
  const missing = rate.missing && !set, differs = set && rate.last !== null && Number(value) !== Number(rate.last);
  return <div className="room-rate" data-testid={`room-rate-${name}`}>
    {open ? <>
      <label className={css.label}><span>{c.field}</span><input ref={field} className={css.input} name="roomRate" data-testid={`rate-${name}`} inputMode="decimal" autoComplete="off" aria-label={`${name} ${c.field}`} value={value}
        onChange={event => onChange(event.target.value)} aria-invalid={missing || undefined} aria-describedby={`${missing ? `${id}-missing ` : ""}${id}-help ${id}-last`} /></label>
      {missing ? <p id={`${id}-missing`} role="alert" className={css.bad} data-testid="rate-missing">{c.missing}</p> : null}
      <p id={`${id}-help`} className={css.help} data-testid="rate-help"><LinkedText text={rate.unset ? c.unset : c.once} href={rate.href} /></p>
    </> : <p className="room-rate-line"><input type="hidden" name="roomRate" value={value} /><span>{withRate(c.rate, value)}</span>
      <button type="button" className={css.edit} aria-label={`${name} ${c.edit}`} aria-describedby={differs ? `${id}-last` : undefined} data-testid={`rate-edit-${name}`} onClick={() => { setOpen(true); setAsked(true); }}>{c.edit}</button></p>}
    <p id={`${id}-last`} role="status" className="room-rate-last" data-testid="rate-last">{differs ? withRate(c.last, rate.last!) : ""}</p>
  </div>;
}
