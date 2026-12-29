"use client";

import { Fragment, useCallback, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import Link from "@/components/link";
import { LineSwitchRows, useLineSwitch, type LineSwitchView } from "./line-switch";
import { lineSwitchCopy } from "../../../i18n/lanes/line-switch";
import { makeT, type Locale } from "../../../i18n";
import { brandV3NavigationCopy } from "../../../i18n/lanes/brand-v3";
import { subLinkCurrent } from "../../../server/nav-v3";
import { LocaleLinks, SignOutButton } from "../../chrome";
import { RoleAvatar } from "../role-avatar";
import { BrandMarkV4, useBrandV4Frame, withCompanyV4 } from "../../brand-v4-frame";
import { ShellIcon } from "./icon";

export type ShellEntry = { id: string; href: string; label: string; icon: React.ComponentProps<typeof ShellIcon>["name"]; links?: { href: string; label: string }[] };
export type ShellV3Props = {
  children: ReactNode; areas: ShellEntry[]; tabs: ShellEntry[]; path: string; currentId?: string; moreOn: boolean;
  locale: Locale; name: string; party: "m" | "o" | "v" | "t"; brand: string; context: string; company: string; title: string; menuContext: string;
  initialLineSwitch?: LineSwitchView | null;
  lineSwitchEnabled?: boolean;
  canSwitchCompany?: boolean; orgMenu?: ReactNode; account?: ReactNode; menuExtra?: ReactNode; banner?: ReactNode;
  search?: { active: boolean; mobileTrigger: ReactNode; field: ReactNode; close: ReactNode; results: ReactNode };
  buildSha?: string; notification?: ShellEntry; moreEntries?: ShellEntry[];
  /**
   * OV-SH-DESK-HEAD: the sand lead's heading when it differs from the title row's area name (owner/vendor only).
   * null: the page renders its own single h1 (O-HOME's sentence), so the shell renders no sand heading at all.
   */
  lead?: string | null;
};

/** Shared phone/desktop chrome and the single focus-managed menu used by the manager, owner, (B-063) vendor and (B-090) tenant portals. */
export function ShellV3({ children, areas, tabs, path, currentId, moreOn, locale, name, party, brand, context, company, title, menuContext,
  initialLineSwitch, lineSwitchEnabled = false, canSwitchCompany, orgMenu, account, menuExtra, banner, buildSha, notification, moreEntries, lead, search }: ShellV3Props) {
  const t = makeT(locale);
  const copy = brandV3NavigationCopy(locale);
  const hasName = name.trim() !== "";
  const current = areas.find(area => area.id === currentId);
  const phoneLead = party !== "m" && lead !== null ? <div className="shell-phone-lead"><h1>{lead ?? title}</h1></div> : null;
  const [popup, setPopup] = useState<null | { kind: "avatar" | "org" | "more"; top: number; left: number }>(lineSwitchEnabled && initialLineSwitch?.autoOpen && initialLineSwitch.rows.filter(row => !row.sample).length > 1 ? { kind: "org", top: 64, left: 8 } : null);
  const lineClose = useRef<(() => void) | null>(null);
  const popupState = useRef(popup); popupState.current = popup;
  const autoOpen = useCallback(() => setPopup({ kind: "org", top: 64, left: 8 }), []);
  const lineSwitch = useLineSwitch(lineSwitchEnabled && party !== "m", autoOpen, initialLineSwitch);
  lineClose.current = lineSwitch.close;
  const lineSwitchOn = Boolean(lineSwitch.view && lineSwitch.view.rows.filter(row => !row.sample).length > 1);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const panel = useRef<HTMLDivElement | null>(null);
  const menuId = useId();
  const close = useCallback(() => {
    if (popupState.current?.kind === "org") lineClose.current?.();
    setPopup(null);
    const origin = trigger.current ?? Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="org-switch"]')).find(button => button.getClientRects().length > 0);
    origin?.focus();
  }, []);
  useEffect(() => {
    if (!popup) return;
    const items = () => Array.from(panel.current?.querySelectorAll<HTMLElement>('a[href],button:not([disabled])') ?? []);
    items()[0]?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); close(); }
      if (event.key === "Tab") {
        const controls = items();
        const first = controls[0]; const last = controls[controls.length - 1];
        if (event.shiftKey && (document.activeElement === first || !panel.current?.contains(document.activeElement))) {
          event.preventDefault(); last?.focus();
        } else if (!event.shiftKey && (document.activeElement === last || !panel.current?.contains(document.activeElement))) {
          event.preventDefault(); first?.focus();
        }
      }
      if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        const controls = items();
        const index = controls.indexOf(document.activeElement as HTMLElement);
        const nextIndex = event.key === "Home" ? 0 : event.key === "End" ? controls.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + controls.length) % controls.length;
        controls[nextIndex]?.focus();
      }
    };
    // Lock background scrolling while the phone sheet is open; restore on every exit.
    const overflow = document.body.style.overflow;
    if (window.matchMedia("(max-width: 63.99em)").matches) document.body.style.overflow = "hidden";
    document.addEventListener("keydown", keydown);
    window.addEventListener("resize", close);
    return () => {
      document.body.style.overflow = overflow;
      document.removeEventListener("keydown", keydown);
      window.removeEventListener("resize", close);
    };
  }, [popup, close]);
  const open = (kind: "avatar" | "org" | "more", button: HTMLButtonElement) => {
    trigger.current = button;
    if (popup) { close(); return; }
    const box = button.getBoundingClientRect();
    const left = kind === "avatar" ? box.right - 320 : box.left;
    setPopup({ kind, top: box.bottom + 8, left: Math.max(8, Math.min(left, window.innerWidth - 328)) });
  };
  const avatar = <button type="button" className="shell-avatar" data-testid="avatar-menu-trigger" aria-label={t("i_account")}
    aria-haspopup="menu" aria-expanded={popup?.kind === "avatar"} aria-controls={popup?.kind === "avatar" ? menuId : undefined}
    onClick={event => open("avatar", event.currentTarget)}>{hasName ? <RoleAvatar role={party} locale={locale} name={name} decorative /> : <span className={`party party-${party} party-name shell-avatar-noname`} data-testid="avatar-noname" aria-hidden="true"><ShellIcon name="user" /></span>}</button>;
  const identity = (label: ReactNode) => canSwitchCompany || lineSwitchOn ? <button type="button" className="cap shell-context" data-testid="org-switch"
    aria-haspopup="menu" aria-expanded={popup?.kind === "org"} aria-controls={popup?.kind === "org" ? menuId : undefined}
    onClick={event => open("org", event.currentTarget)}>{label}<span aria-hidden="true"> ▾</span></button> : <div className="cap">{label}</div>;
  // 4.0: the logo and the role in place of the words; the company's name stands out.
  const v4 = useBrandV4Frame();
  const wordmark = v4 ? <BrandMarkV4 locale={locale} party={party} /> : <div className="wm">{brand}</div>;
  const bell = notification ? <Link className="shell-bell" data-testid="shell-bell" href={notification.href} aria-label={notification.label}><ShellIcon name="bell" /></Link> : null;
  return <div data-v3-shell="" className={`v3-shell${party !== "m" ? " v3-owner-shell" : ""}`} data-testid={party === "m" ? "manager-shell-v3" : party === "o" ? "owner-shell-v3" : party === "t" ? "tenant-shell-v3" : "vendor-shell-v3"}>
    <header className="appbar navy">{wordmark}{identity(v4 && party !== "t" ? withCompanyV4(context, company, party) : context)}{search?.mobileTrigger}{bell}{avatar}</header>
    <aside className="sidebar">
      <div className="side-head">{wordmark}
        {identity(v4 ? party === "m" && company.trim() ? <b>{company}</b> : party === "t" ? context : withCompanyV4(context, company, party) : party === "m" ? <span className="shell-org-label" title={context}>{context}</span> : context)}
      </div>
      <nav className="snav" aria-label={copy.navigation} data-testid="v3-sidebar-nav">
        {areas.map(area => <Fragment key={area.id}>
          <Link href={area.href} data-area={area.id} className={current?.id === area.id ? "on" : undefined} aria-current={current?.id === area.id ? "page" : undefined}>
            <ShellIcon name={area.icon} /><span>{area.label}</span>
          </Link>
          {current?.id === area.id ? area.links?.map(item => <Link key={item.href} href={item.href} className={`sub${subLinkCurrent(path, item.href) ? " on" : ""}`} aria-current={subLinkCurrent(path, item.href) ? "page" : undefined}>{item.label}</Link>) : null}
        </Fragment>)}
      </nav>
    </aside>
    <div className={`main shell-content${search?.active ? " shell-search-active" : ""}`}>
      <div className="deskbar"><span className="page-title-desk">{search?.active ? t("i_search") : title}</span>{search?.field}{bell}{avatar}{search?.close}</div>
      {phoneLead && party === "o" && path === "/o/statements" ? <header className="v3-lead">{phoneLead}</header> : phoneLead}
      {!search?.active && banner}
      {!search?.active && current && (current.links?.length ?? 0) > 1 ? <nav className="subchips" aria-label={current.label}>{current.links?.map(item => <Link key={item.href} href={item.href} className={subLinkCurrent(path, item.href) ? "on" : undefined} aria-current={subLinkCurrent(path, item.href) ? "page" : undefined}>{item.label}</Link>)}</nav> : null}
      {search ? <><div className="shell-search-origin" hidden={search.active}>{children}</div>{search.results}</> : children}
      {buildSha !== undefined ? <p className="foot build-sha" data-testid="build-sha">{buildSha}</p> : null}
    </div>
    {popup ? <>
      <div className={`shell-dim shell-dim-${popup.kind}`} data-testid="shell-dim" aria-hidden="true" onClick={close} />
      <div ref={panel} id={menuId} role="menu" aria-label={popup.kind === "avatar" ? t("i_account") : popup.kind === "more" ? copy.more : lineSwitchOn ? lineSwitchCopy.title : company}
        className={`shell-popup shell-popup-${popup.kind}${popup.kind === "org" && lineSwitchOn ? " shell-popup-identity" : ""}`} data-testid={`${popup.kind}-menu`}
        style={{ "--shell-popup-top": `${popup.top}px`, "--shell-popup-left": `${popup.left}px` } as CSSProperties}
        onClick={event => {
          if (!(popup.kind === "org" && lineSwitchOn) && (event.target as HTMLElement).closest("a,button")) {
            // Let native form submission and ResetButton's confirmation run before unmounting.
            window.setTimeout(close, 0);
          }
        }}>
        {popup.kind === "avatar" ? <>
          <div className="shell-menu-heading" role="presentation">{hasName ? <b>{name}</b> : null}<p>{menuContext}</p></div>
          {account}
          <div className="shell-language" role="group" aria-label={t("s_ae41d00")}>
            <span data-testid="avatar-language">{t("s_ae41d00")}</span><LocaleLinks currentLocale={locale} />
          </div>
          <SignOutButton shellMenu />
          {lineSwitchOn && party !== "m" ? null : menuExtra}
        </> : popup.kind === "more" ? <>
          <div className="shell-menu-heading" role="presentation"><b>{copy.more}</b></div>
          {moreEntries?.map(item => {
            const shared = { role: "menuitem", href: item.href, className: "shell-more-entry", "aria-current": currentId === item.id ? "page" as const : undefined };
            const label = <><ShellIcon name={item.icon} /><span>{item.label}</span></>;
            // The LINE entry is a separate document, not an app page, so the browser opens it directly.
            return item.id === "line" ? <a key={item.id} {...shared}>{label}</a> : <Link key={item.id} {...shared}>{label}</Link>;
          })}
        </> : lineSwitchOn && lineSwitch.view ? <LineSwitchRows view={lineSwitch.view} readFailed={lineSwitch.failed} locale={locale} onClose={close} reload={() => { void lineSwitch.load(); }} /> : orgMenu}
      </div>
    </> : null}
    <nav className="tabbar" aria-label={copy.navigation} data-testid="v3-phone-tabs">
      {tabs.map(tab => {
        const active = tab.id === "more" ? moreOn : current?.id === tab.id;
        if (tab.id === "more" && moreEntries) return <button type="button" key={tab.id} data-area="more" className={active || popup?.kind === "more" ? "on" : undefined}
          aria-current={active ? "page" : undefined} aria-haspopup="menu" aria-expanded={popup?.kind === "more"} aria-controls={popup?.kind === "more" ? menuId : undefined}
          onClick={event => open("more", event.currentTarget)}><ShellIcon name={tab.icon} />{tab.label}</button>;
        return <Link key={tab.id} href={tab.href} data-area={tab.id} className={active ? "on" : undefined} aria-current={active ? "page" : undefined}><ShellIcon name={tab.icon} />{tab.label}</Link>;
      })}
    </nav>
  </div>;
}
