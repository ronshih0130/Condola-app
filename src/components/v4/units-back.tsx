"use client";

import React, { useSyncExternalStore } from "react";
import Link from "../link";
import { makeT, type Locale } from "../../i18n";

const never = () => () => {};

/** 「‹ 單位與房間」 above an invitation page of a unit or a room, in 4.0 only. The server and 3.0 draw nothing; shell.css keeps its place free. */
export function UnitsBackV4({ locale }: { locale: Locale }) {
  const v4 = useSyncExternalStore(never, () => document.documentElement.hasAttribute("data-brand-v4"), () => false);
  if (!v4) return null;
  return <Link className="si-back" href="/m/units" data-testid="b4-units-back"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>{makeT(locale)("i_units_title")}</Link>;
}
