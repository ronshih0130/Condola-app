import React from "react";
import Link from "@/components/link";
import type { Locale } from "@/i18n";
import { staffLineCopy } from "@/i18n/lanes/staff-line";
import type { StaffLine } from "@/server/line/staff-connect";
import { PendingSubmit } from "../pending-submit";
import { SheetV4 } from "./sheet";

const ACCOUNT = "/m/account", panelHref = (panel: "line" | "line-end") => `${ACCOUNT}?panel=${panel}`;
/** `said` = how it went, from the address. The state itself always comes from the database, so an address alone claims nothing. */
export type StaffLineProps = { locale: Locale; line: StaffLine; panel?: string; said?: string; connect: () => Promise<void>; disconnect: () => Promise<void> };

/** 我的帳號 › LINE: the row in the list. */
export function StaffLineRowV4({ locale, line }: Pick<StaffLineProps, "locale" | "line">) {
  const c = staffLineCopy[locale];
  return <li data-testid="account-staff-line"><Link className="b4-lk" href={panelHref("line")} scroll={false}><b>{c.row}</b><span>{line.connected ? c.on : c.none}</span></Link></li>;
}

/** Its panel: what connecting is good for, or the way to end it. Null = another panel, or none, is open. */
export function StaffLinePanelV4({ locale, line, panel, said, connect, disconnect }: StaffLineProps) {
  if (panel !== "line" && panel !== "line-end") return null;
  const c = staffLineCopy[locale], close = locale === "en" ? "Close" : "關閉";
  if (panel === "line-end" && line.connected) return <SheetV4 key="line-end" title={c.ask} close={close} back={ACCOUNT}>
    <p>{c.askWhy}</p>{said === "failed" ? <p className="b4-err" role="alert">{c.endFailed}</p> : null}
    <form action={disconnect} className="b4-form"><PendingSubmit className="b4-btn del wide" idle={c.yes} pending={c.working} testId="staff-line-end-yes" /></form>
    <Link className="b4-lk" href={panelHref("line")} scroll={false}>{c.cancel}</Link></SheetV4>;
  if (line.connected) return <SheetV4 key="line" title={c.row} close={close} back={ACCOUNT}>
    <p className="b4-st ok" role={said === "ok" ? "status" : undefined}>{c.connected}</p>
    {/* Another LINE account was chosen and refused; the one that was connected stays. */}
    {said === "taken" ? <p className="b4-err" role="alert">{c.taken.replace("{company}", line.company)}</p> : null}
    <p>{c.about}</p><p className="b4-m">{c.limits}</p>
    <Link className="b4-btn wide" href={panelHref("line-end")} scroll={false} data-testid="staff-line-end">{c.end}</Link></SheetV4>;
  const trouble = said === "taken" ? c.taken.replace("{company}", line.company) : said === "failed" ? c.failed : said === "off" || !line.open ? c.off : null;
  return <SheetV4 key="line" title={c.title} close={close} back={ACCOUNT}>
    {said === "ended" ? <p className="b4-st ok" role="status">{c.ended}</p> : null}
    <p>{c.about}</p><p className="b4-m">{c.limits}</p>
    {trouble ? <p className="b4-err" role="alert">{trouble}</p> : null}
    {line.open ? <form action={connect} className="b4-form"><PendingSubmit className="b4-btn pri wide" idle={c.connect} pending={c.working} testId="staff-line-connect" /></form> : null}</SheetV4>;
}
