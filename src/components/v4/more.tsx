import React from "react";
import Link from "@/components/link";
import { ShellIcon } from "@/components/v3/shell/icon";
import type { Locale } from "@/i18n";
import { brandV3NavigationCopy } from "@/i18n/lanes/brand-v3";
import { navLabel, type ManagerAreaV3 } from "@/server/nav-v3";

/** Brand 4.0 更多 on the phone (hub wave2 `more`): the areas without a place in the bottom menu, their pages in two columns. The page decides which ones a role gets. */
export function MoreV4({ areas: all, bank = true, locale }: { areas: readonly ManagerAreaV3[]; /** The company's bank matching is on. */ bank?: boolean; locale: Locale }) {
  // 4.0 shows no plan or price; the side bar hides the same link (shell.css).
  const areas = all.map(area => ({ ...area, links: area.links.filter(item => item.href !== "/m/upgrade" && (bank || item.href !== "/m/bank")) }));
  return <div className="b4"><div className="b4-region"><section className="b4-more" data-testid="more-v4">
    <h1 className="b4-h1">{brandV3NavigationCopy(locale).more}</h1>
    {areas.map(area => {
      const name = <><ShellIcon name={area.icon} /><span>{navLabel(area.key, locale)}</span></>;
      return area.links.length
        ? <nav key={area.id} aria-labelledby={`more-${area.id}`}><h2 className="b4-h2" id={`more-${area.id}`}>{name}</h2>
          <ul>{area.links.map(item => <li key={item.href}><Link href={item.href}>{navLabel(item.key, locale)}</Link></li>)}</ul></nav>
        : <nav key={area.id}><Link className="b4-h2" href={area.href}>{name}
          <svg className="go" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg></Link></nav>;
    })}
  </section></div></div>;
}
