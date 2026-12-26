import React, { type ReactNode } from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "@/i18n";
import { mgt175Copy } from "@/i18n/lanes/brand-v3-mgt175";
import { brandV3NavigationCopy } from "@/i18n/lanes/brand-v3";
import { brandV3OwnViewCopy } from "@/i18n/lanes/brand-v3-r5-ownview";
import { brandV4SettingsCopy } from "@/i18n/lanes/brand-v4-settings";
import { partnerConsentCopy } from "@/i18n/lanes/partner-consent";
import { payeeStrings } from "@/i18n/payee";
import type { OwnerViewRead } from "@/server/b073-owner-view";
import type { PartnerHistoryRow } from "@/server/partner-consent";
import { payeeAccount, type PayeeAccount } from "@/server/payee-rules";
import { formatTaipei } from "@/server/time";
import { NOTIFY_HREF } from "../v3/m/settings/owner-view";
import { ContactFormV4, LeaseAccountFormV4, OwnerViewV4, PayeeFormV4 } from "./settings-forms";
import { statusKey } from "../ui";
import { SheetV4 } from "./sheet";

export type PayeeV4 = { country: string; accounts: PayeeAccount[]; owners: { id: string; display_name: string }[]; leases: { id: string; payee_bank_account_id: string | null; label?: string; status?: string }[];
  /** Owners' accounts that stand on a page of their own (MGT-176): some tenants do see where to pay. */ elsewhere?: boolean };
export type SettingsQueryV4 = { saved?: string; error?: string; open?: string; leases?: string; lease?: string; q?: string; p?: string };
/** null: there is nothing for this company; "failed": it could not be read, and only that part says so. */
export type SettingsDataV4 = { payee: PayeeV4 | null | "failed"; mail: { contactEmail: string; contactPhone: string } | null; view: OwnerViewRead; consents: readonly PartnerHistoryRow[] | "failed" };

const HOME = "/m/settings", PAGE = 20;
const at = (query: Record<string, string>) => `${HOME}?${new URLSearchParams(query)}`;
const Icon = ({ d, className }: { d: string; className?: string }) => <svg className={className} viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
const go = <Icon className="go" d="M9 6l6 6-6 6" />;
const Frame = ({ children, busy, ...rest }: { children: ReactNode; busy?: boolean; "data-testid": string }) =>
  <div className="b4"><div className="b4-region"><section className="b4-set" aria-busy={busy || undefined} {...rest}>{children}</section></div></div>;
const Back = ({ href, children, phone }: { href: string; children: ReactNode; phone?: boolean }) => <Link className={phone ? "b4-back b4-phone" : "b4-back"} href={href}><Icon d="M15 6l-6 6 6 6" />{children}</Link>;
const Failed = ({ locale }: { locale: Locale }) => { const v = brandV3OwnViewCopy(locale); return <div role="alert"><p>{v.readFailed}</p><a className="b4-btn" href={HOME}>{v.retry}</a></div>; };
const Head = ({ id, title, children }: { id: string; title: string; children?: ReactNode }) => <div className="b4-lease-h"><h2 className="b4-h2" id={id}>{title}</h2>{children}</div>;
const Row = ({ href, title, sub, testid }: { href: string; title: string; sub?: ReactNode; testid: string }) =>
  <li><Link className="b4-lease" href={href} scroll={false} data-testid={testid}><span><b>{title}</b>{sub ? <span className="b4-m b4-line">{sub}</span> : null}</span>{go}</Link></li>;

const ownerOf = (payee: PayeeV4, account: PayeeAccount) => payee.owners.find(owner => owner.id === account.owner_contact_id)?.display_name ?? account.holder_name ?? "";
const when = (time: Date | string) => formatTaipei(time).replaceAll("-", "/");
const isActive = (lease: PayeeV4["leases"][number]) => lease.status === "active";
const companyDefault = (payee: PayeeV4) => payee.accounts.some(account => account.is_default_payee && !account.owner_contact_id);

/** Whether a lease has an account the tenant can see: its own, else the company's default. The same rule as the tenant's page.
 * Only active leases are counted, and they come first; the read gives every lease the company ever had. */
export function leaseAccountsV4(payee: PayeeV4, search = "") {
  const byDefault = companyDefault(payee), wanted = search.trim().toLowerCase();
  const missing = (lease: PayeeV4["leases"][number]) => !lease.payee_bank_account_id && !byDefault;
  const active = payee.leases.filter(isActive), own = active.filter(lease => lease.payee_bank_account_id).length, rest = active.length - own;
  const found = payee.leases.filter(lease => !wanted || (lease.label ?? "").toLowerCase().includes(wanted));
  return { own, missing: byDefault ? 0 : rest, following: byDefault ? rest : 0, rows: [...found.filter(lease => isActive(lease) && missing(lease)), ...found.filter(lease => isActive(lease) && !missing(lease)), ...found.filter(lease => !isActive(lease))] };
}
/** 「物件 · 房間 · 2026-01-01」, as the read gives it: the home, and the day the lease starts. */
function leaseName(label: string | undefined, locale: Locale) {
  const parts = (label ?? "").split(" · "), day = /^\d{4}-\d{2}-\d{2}$/.test(parts.at(-1) ?? "") ? parts.pop()! : null;
  return { home: parts.join(" ") || payeeStrings(locale).lease, from: day ? brandV4SettingsCopy(locale).from.replace("{d}", day.split("-").map(Number).join("/")) : "" };
}

export function SettingsLoadingV4({ locale }: { locale: Locale }) {
  return <Frame busy data-testid="settings-v4-loading"><h1 className="b4-h1">{makeT(locale)("i_nav_settings")}</h1><div className="b4-sk" aria-hidden="true"><i /><i /><i /></div></Frame>;
}

/** Brand 4.0 規則與資料 (hub wave6 `s-set*`): where the rent goes comes first. A form opens in a panel with its own address. */
export function SettingsV4({ locale, data, query, more, plan, notice, trial }: {
  locale: Locale; data: SettingsDataV4; query: SettingsQueryV4; /** The administrator's own line about identity photos. */ more: { retention: boolean; platform: boolean };
  /** Today's plan card of a company that signed up itself; a partner sees no plan and no price (MGT-159-AC7). */ plan: ReactNode; notice: ReactNode; trial: ReactNode;
}) {
  const t = makeT(locale), c = brandV4SettingsCopy(locale), s = payeeStrings(locale), v = brandV3OwnViewCopy(locale), p = partnerConsentCopy(locale), { payee, mail, view, consents } = data;
  const known = payee && payee !== "failed" ? payee : null;
  if (known && query.leases === "1") return <LeasesV4 locale={locale} payee={known} query={query} />;
  const accounts = known?.accounts ?? [], leases = known?.leases.length ? leaseAccountsV4(known) : null, reached = !!(mail?.contactEmail || mail?.contactPhone);
  // The server refuses an Email it can't use and comes back with the reason: that opens the form again.
  const named = view.state === "ready" && Boolean(view.company.name || view.company.taxId), badEmail = query.error === "errors.email", open = badEmail ? "contact" : query.open;
  const editing = open?.startsWith("bank-") ? accounts.find(account => `bank-${account.id}` === open) : undefined;
  const bankName = (account: PayeeAccount) => account.bank_code ? c.bank.replace("{bank}", () => account.bank_name ?? "").replace("{code}", () => account.bank_code!) : account.bank_name;
  const docName = (row: PartnerHistoryRow) => row.doc_type === "partner_agreement" ? (locale === "zh-TW" ? "合作夥伴合約" : "Partner Agreement") : p.privacy;
  const panel = (title: string, children: ReactNode) => <SheetV4 title={title} close={t("i_close")} back={HOME}>{children}</SheetV4>;
  const add = <Link className={accounts.length ? "b4-lk" : "b4-btn pri wide"} href={at({ open: "bank" })} scroll={false} data-testid="bank-new">{s.create}</Link>;
  return <Frame data-testid="settings-v4">
    <Back href="/m/more" phone>{brandV3NavigationCopy(locale).more}</Back>
    <h1 className="b4-h1">{t("i_nav_settings")}</h1>
    {query.saved === "1" ? <p className="b4-note" role="status">{t("i_saved")}</p> : null}{notice}
    <div className="b4-set-cols"><div>
      {payee ? <section aria-labelledby="set-bank"><Head id="set-bank" title={s.title}>{accounts.length ? add : null}</Head>
        {!known ? <Failed locale={locale} /> : <>
          {accounts.length ? null : <div className="b4-set-first"><p className="b4-st warn">{c.notSet}</p>{known.elsewhere ? null : <p className="b4-m">{c.notSetWhy}</p>}{add}</div>}
          {accounts.length || leases ? <ul className="b4-list" data-testid="bank-list">{accounts.map(account => <li key={account.id}><div><b>{account.owner_contact_id ? `${s.owner}${c.separator}${ownerOf(known, account)}` : s.company}</b>
            {account.holder_name ? <span className="b4-line">{account.holder_name}</span> : null}{bankName(account) ? <span className="b4-m b4-line">{bankName(account)}</span> : null}
            <span className="b4-m b4-line num">{payeeAccount(account.account_number, account.account_last5) || "—"}</span>{account.is_default_payee ? <span className="b4-st ok b4-line">{c.isDefault}</span> : null}</div>
            <Link className="b4-lk" href={at({ open: `bank-${account.id}` })} scroll={false} aria-label={`${c.edit}${c.separator}${account.holder_name || s.company}`}>{c.edit}</Link></li>)}
          {leases ? <Row href={at({ leases: "1" })} title={c.leases} testid="bank-leases" sub={leases.missing ? <span className="b4-st warn">{c.none.replace("{n}", String(leases.missing))}</span>
            : leases.following || leases.own ? c.counts.replace("{n}", String(leases.following)).replace("{m}", String(leases.own)) : undefined} /> : null}</ul> : null}</>}
      </section> : null}
      {mail ? <section aria-labelledby="set-contact"><Head id="set-contact" title={t("i_mail_org")}><Link className="b4-lk" href={at({ open: "contact" })} scroll={false} data-testid="contact-edit">{reached ? c.edit : c.fill}</Link></Head>
        {reached ? null : <p className="b4-st warn">{c.noContact}</p>}
        <dl className="b4-facts">{reached ? <><div><dt>{t("i_mail_contact_email")}</dt><dd>{mail.contactEmail || "—"}</dd></div><div><dt>{t("i_mail_contact_phone")}</dt><dd className="num">{mail.contactPhone || "—"}</dd></div></> : null}
          <div><dt>{v.notify}</dt><dd><Link className="b4-lk" href={NOTIFY_HREF}>{c.notify}</Link></dd></div></dl>
        <p className="b4-m">{reached ? c.contactWhy : t("i_mail_contact_hint")}</p>
      </section> : null}
    </div><div>
      {view.state === "forbidden" ? null : <section aria-labelledby="set-view"><Head id="set-view" title={v.title} />
        {view.state === "ready" ? <><p className="b4-m">{v.description}</p><OwnerViewV4 locale={locale} privacy={view.privacy} /></> : <Failed locale={locale} />}</section>}
      {named || plan || more.platform ? <section aria-labelledby="set-company"><Head id="set-company" title={c.company} />
        {named ? <dl className="b4-facts">{view.state === "ready" && view.company.name ? <div><dt>{c.name}</dt><dd>{view.company.name}</dd></div> : null}
          {view.state === "ready" && view.company.taxId ? <div><dt>{c.taxId}</dt><dd className="num">{view.company.taxId}</dd></div> : null}</dl> : null}
        {plan}{more.platform ? <p><Link className="b4-lk" href="/m/admin">{t("i_admin_title")}</Link></p> : null}
      </section> : null}
      <ul className="b4-list b4-set-more">
        {consents === "failed" ? <li><div><b>{p.history}</b><Failed locale={locale} /></div></li> : consents.length ? <Row href={at({ open: "consent" })} title={p.history} testid="settings-consent"
          sub={[docName(consents[0]), when(consents[0].consented_at), consents[0].consenter].join(c.comma)} /> : null}
        {more.retention ? <Row href={at({ open: "keep" })} title={t("idv_ret_h")} testid="settings-keep" /> : null}
        <Row href={at({ open: "law" })} title={c.law} testid="settings-law" />
      </ul>
    </div></div>
    {known && (open === "bank" || editing) ? panel(editing ? c.editTitle : s.create, <PayeeFormV4 key={editing?.id ?? "new"} country={known.country} account={editing ?? null} owners={known.owners} first={known.accounts.every(account => account.owner_contact_id)} />)
      : open === "contact" && mail ? panel(t("i_mail_org"), <ContactFormV4 email={mail.contactEmail} phone={mail.contactPhone} refused={badEmail} />)
      : open === "keep" && more.retention ? panel(t("idv_ret_h"), <p id="idvRetainDays" data-testid="idv-retain-days">{t("i_id_retain")}</p>)
      : open === "law" ? panel(c.law, <><p>{c.lawText}</p><p>{t("s_c6a6031")}</p><p className="b4-m">{t("s_ff6ff46")}</p></>)
      : open === "consent" && consents !== "failed" && consents.length ? panel(p.history, consents.map(row => <section key={row.doc_type} data-testid="partner-consent-history"><h3 className="b4-h2">{docName(row)}</h3><dl className="b4-facts">
        <div><dt>{p.version}</dt><dd>{row.version}</dd></div><div><dt>{p.time}</dt><dd className="num">{when(row.consented_at)}</dd></div><div><dt>{p.consenter}</dt><dd>{row.consenter}</dd></div></dl></section>)) : null}
    {trial}
  </Frame>;
}

/** MGT-212: find one lease, then change its account. At most 20 leases are on the page, those without an account first. */
function LeasesV4({ locale, payee, query }: { locale: Locale; payee: PayeeV4; query: SettingsQueryV4 }) {
  const t = makeT(locale), c = brandV4SettingsCopy(locale), s = payeeStrings(locale), search = (query.q ?? "").trim().slice(0, 80), { missing, rows } = leaseAccountsV4(payee, search);
  const byDefault = companyDefault(payee), pages = Math.max(1, Math.ceil(rows.length / PAGE)), page = Math.min(pages, Math.max(1, Math.trunc(Number(query.p)) || 1));
  const here = (more: Record<string, string> = {}) => at({ leases: "1", ...(search ? { q: search } : {}), ...(page > 1 ? { p: String(page) } : {}), ...more });
  const nameOf = (account: PayeeAccount) => `${account.owner_contact_id ? s.owner : s.company}${c.colon}${account.holder_name || account.bank_name || ""}`;
  const accountOf = (lease: PayeeV4["leases"][number]) => {
    const own = payee.accounts.find(account => account.id === lease.payee_bank_account_id);
    return own ? nameOf(own) : !isActive(lease) ? null : lease.payee_bank_account_id ? "—" : byDefault ? s.inherit : <span className="b4-st warn">{c.noAccount}</span>;
  };
  const chosen = query.lease ? payee.leases.find(lease => lease.id === query.lease) : undefined, name = chosen ? leaseName(chosen.label, locale) : null;
  return <Frame data-testid="settings-leases-v4">
    <Back href={HOME}>{t("i_nav_settings")}</Back>
    <h1 className="b4-h1">{c.leases}</h1>
    {missing ? <p className="b4-st warn">{c.none.replace("{n}", String(missing))}</p> : null}
    <form className="b4-set-find" action={HOME} role="search"><input type="hidden" name="leases" value="1" />
      <label className="b4-f">{mgt175Copy(locale).unitSearch}<input className="b4-inp" type="search" name="q" defaultValue={search} /></label><button className="b4-btn" type="submit">{c.search}</button></form>
    {rows.length ? <ul className="b4-list" data-testid="lease-accounts">{rows.slice((page - 1) * PAGE, page * PAGE).map(lease => { const one = leaseName(lease.label, locale); return <li key={lease.id}>
      <Link className="b4-lease" href={here({ lease: lease.id })} scroll={false}><span><b>{one.home}</b>{one.from ? <span className="b4-m b4-line num">{one.from}</span> : null}{isActive(lease) || !lease.status ? null : <span className="b4-m b4-line">{t(statusKey(lease.status))}</span>}<span className="b4-line">{accountOf(lease)}</span></span>{go}</Link></li>; })}</ul>
      : <p>{c.noMatch}</p>}
    {page < pages ? <p><Link className="b4-lk" href={here({ p: String(page + 1) })}>{c.next}</Link></p> : null}
    {chosen && name ? <SheetV4 title={name.home} close={t("i_close")} back={here()}>{name.from ? <p className="b4-m num">{name.from}</p> : null}
      <LeaseAccountFormV4 key={chosen.id} leaseId={chosen.id} chosen={chosen.payee_bank_account_id} accounts={payee.accounts.map(account => ({ id: account.id, label: nameOf(account) }))} byDefault={byDefault} /></SheetV4> : null}
  </Frame>;
}
