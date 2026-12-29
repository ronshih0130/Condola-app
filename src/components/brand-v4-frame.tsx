"use client";

import React, { createContext, useContext, type ReactNode } from "react";
import { makeT, type Locale } from "../i18n";
import { brandV3Copy } from "../i18n/lanes/brand-v3";
import { BrandImage } from "./brand";

/** The root layout's own answer, so the frame's markup and the 4.0 sheets switch together. Without it: 3.0. */
const Frame = createContext(false);
export function BrandV4FrameProvider({ children }: { children: ReactNode }) { return <Frame.Provider value>{children}</Frame.Provider>; }
export const useBrandV4Frame = () => useContext(Frame);

/** The logo in the menu and the phone's header. Its name is the brand; the role stays text beside or below it. */
export function BrandMarkV4({ locale, party }: { locale: Locale; party: "m" | "o" | "v" | "t" }) {
  return <div className="wm b4-mark"><BrandImage v2 variant="horizontal" locale={locale} alt={makeT(locale)("i_brand")} /><span>{brandV3Copy(locale)[party]}</span></div>;
}

/** The same line, with the company's name in it marked to stand out. Staff's line begins with it, everybody else's ends with it. */
export function withCompanyV4(line: string, company: string, party: "m" | "o" | "v"): ReactNode {
  const at = !company.trim() ? -1 : party === "m" ? line.indexOf(company) : line.lastIndexOf(company);
  return at < 0 ? line : <>{line.slice(0, at)}<b>{company}</b>{line.slice(at + company.length)}</>;
}
