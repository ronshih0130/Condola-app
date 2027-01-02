import React from "react";
import Link from "@/components/link";
import type { Locale } from "@/i18n";
import { staffLineCopy } from "@/i18n/lanes/staff-line";
import type { StaffLine } from "@/server/line/staff-connect";
import { PendingSubmit } from "../pending-submit";
import { SheetV4 } from "./sheet";

const ACCOUNT = "/m/account", panelHref = (panel: "line" | "line-end") => `${ACCOUNT}?panel=${panel}`;
const dayOf = (time: string) => new Intl.DateTimeFormat("zh-Hant-TW", { year: "numeric", month: "numeric", day: "numeric", timeZone: "Asia/Taipei" }).format(new Date(time));
/** `said` = how it went, from the address. The state itself always comes from the database, so an address alone claims nothing. */
export type StaffLineProps = { locale: Locale; line: StaffLine; panel?: string; said?: string; connect: () => Promise<void>; disconnect: () => Promise<void> };

/** No row for somebody who neither can link nor has a link. What just happened is said all the same: a changed role that ended its link, or a switch that went
 * off on the way. */
const rowOf = (line: StaffLine) => line.open || line.connected !== null;

/** 我的帳號 › LINE 群組. A section of its own: 登入與安全 has a place prepared for the LINE sign-in, and this is none. */
export function StaffLineSectionV4({ locale, line }: Pick<StaffLineProps, "locale" | "line">) {
  const c = staffLineCopy[locale];
  if (!rowOf(line)) return null;
  return <section aria-labelledby="account-line-v4"><h2 className="b4-h2" id="account-line-v4">{c.section}</h2>
    <ul className="b4-list"><li data-testid="account-staff-line"><Link className="b4-lk" href={panelHref("line")} scroll={false}><b>{c.row}</b><span>{line.connected ? c.on : c.none}</span></Link></li></ul></section>;
}

/** What just happened, over the page. Only when the database says the same. */
export function StaffLineNoticeV4({ locale, line, said }: Pick<StaffLineProps, "locale" | "line" | "said">) {
  const c = staffLineCopy[locale], words = said === "ok" && line.connected ? c.linked : said === "ended" && !line.connected ? c.unlinked : null;
  return words ? <p className="b4-st ok" role="status" data-testid="staff-line-said">{words}</p> : null;
}

/** Its panel: what the link is good for, or the way to end it. Null = another panel, or none, is open. */
export function StaffLinePanelV4({ locale, line, panel, said, connect, disconnect }: StaffLineProps) {
  if ((panel !== "line" && panel !== "line-end") || (!rowOf(line) && !said)) return null;
  const c = staffLineCopy[locale];
  if (panel === "line-end" && line.connected) return <SheetV4 key="line-end" title={c.ask} close={c.close} back={ACCOUNT}>
    <p>{c.askWhy}</p>{said === "failed" ? <p className="b4-err" role="alert">{c.endFailed}</p> : null}
    <div className="b4-acts"><form action={disconnect} className="b4-form"><PendingSubmit className="b4-btn del wide" idle={c.end} pending={c.working} testId="staff-line-end-yes" /></form>
      <Link className="b4-lk" href={ACCOUNT} scroll={false}>{c.keep}</Link></div></SheetV4>;
  if (line.connected) return <SheetV4 key="line" title={c.row} close={c.close} back={ACCOUNT}>
    <p>{c.since.replace("{date}", dayOf(line.connected))}</p>
    {/* With a switch off nothing is promised; the link can still be ended. */}
    {!line.may ? <p>{c.role}</p> : line.open ? <p>{line.several ? c.several : c.again}</p> : null}
    <div className="b4-acts"><Link className="b4-lk" href={panelHref("line-end")} scroll={false} data-testid="staff-line-end">{c.end}</Link></div></SheetV4>;
  const trouble = said === "taken" ? c.taken : said === "off" || !line.open ? c.off : said === "failed" ? c.failed : null;
  return <SheetV4 key="line" title={c.title} close={c.close} back={ACCOUNT}>
    {trouble ? <p className="b4-err" role="alert">{trouble}</p> : null}
    <p>{line.several ? c.several : c.direct}</p><p>{c.limits}</p><p>{c.kept}</p>
    <div className="b4-acts">{line.open ? <form action={connect} className="b4-form"><PendingSubmit className="b4-btn pri wide" idle={c.connect} pending={c.working} testId="staff-line-connect" /></form> : null}
      <Link className="b4-lk" href={ACCOUNT} scroll={false}>{c.cancel}</Link></div></SheetV4>;
}
