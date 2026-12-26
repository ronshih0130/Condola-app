import React, { type ReactNode } from "react";
import Link from "@/components/link";
import { LinkedRows } from "@/components/row-links";
import { makeT, type Locale } from "@/i18n";
import { inviteCardCopy } from "@/i18n/lanes/brand-v3-invite-card";
import { brandV3CustodianCopy } from "@/i18n/lanes/brand-v3-custodian";
import { tenantOneCopy } from "@/i18n/lanes/brand-v3-tenant-one";
import { displaySampleName } from "@/sample-name";
import { listPhone } from "../v3/m/lists/rules";
import { ResponsiveList } from "../v3/m/responsive-list";
import { SheetV4 } from "./sheet";

/** A Taiwanese mobile number the way staff write it, as in the lists. */
export const phoneV4 = (phone: string | null) => listPhone(phone) ?? "—";
const Icon = ({ d, className }: { d: string; className?: string }) => <svg className={className} viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
const go = <Icon className="go" d="M9 6l6 6-6 6" />;
const Frame = ({ children, ...rest }: { children: ReactNode; "data-testid": string; "data-owner-page"?: string }) =>
  <div className="b4"><div className="b4-region"><section className="b4-lease-page b4-owner" {...rest}>{children}</section></div></div>;
const Back = ({ locale }: { locale: Locale }) => <Link className="b4-back" href="/m/owners"><Icon d="M15 6l-6 6 6 6" />{makeT(locale)("i_owners_title")}</Link>;
const page = (id: string) => `/m/owners/${encodeURIComponent(id)}`;

export type OwnerRowV4 = { id: string; name: string; email: string | null; phone: string | null; properties: string };

/** Brand 4.0 屋主 (hub wave2 `owners`, `owners-empty`): the rows, order and permissions of today's list. `empty` is today's empty state with its next step. */
export function OwnersListV4({ rows, editable, locale, empty }: { rows: OwnerRowV4[]; editable: boolean; locale: Locale; empty: ReactNode }) {
  const t = makeT(locale), title = <h1 className="b4-h1">{t("i_owners_title")}</h1>;
  if (!rows.length) return <Frame data-testid="owners-v4">{title}{empty}</Frame>;
  const who = (row: OwnerRowV4) => <b>{displaySampleName(row.name)}</b>, homes = (row: OwnerRowV4) => row.properties ? displaySampleName(row.properties) : "—";
  // Without the right to edit, the owner's page refuses; so there is nothing to open.
  const open = (row: OwnerRowV4, inner: ReactNode, wide?: boolean) => editable ? <Link className="b4-lease" href={page(row.id)} {...(wide ? { "data-row-link": "" } : {})}>{inner}</Link> : <div>{inner}</div>;
  const columns = [t("i_owner"), t("i_assign_properties"), t("i_phone_label"), t("i_owner_email"), ...(editable ? [""] : [])];
  return <Frame data-testid="owners-v4">
    <header className="b4-ttl">{title}{editable ? <Link className="b4-btn" href="/m/owners/new" data-testid="new-owner">{t("i_owner_new")}</Link> : null}</header>
    <ResponsiveList className="b4-leases-list" enabled wide={<div className="v3-wide-only"><table className="b4-tb b4-owners-tb" aria-label={t("i_owners_title")} data-testid="owner-list">
      <thead><tr>{columns.map((label, n) => <th key={n} scope="col">{label}</th>)}</tr></thead>
      <LinkedRows>{rows.map(row => <tr key={row.id} data-testid={`owner-row-${row.email ?? row.id}`} {...(editable ? { "data-clickable": "" } : {})}>
        <td>{open(row, who(row), true)}</td><td>{homes(row)}</td><td className="num">{phoneV4(row.phone)}</td><td>{row.email || "—"}</td>{editable ? <td className="r">{go}</td> : null}</tr>)}</LinkedRows>
    </table></div>}>
      <ul className="b4-list b4-owners-list v3-narrow-only">{rows.map(row => <li key={row.id}>{open(row, <><span>{who(row)}{row.properties ? <span className="b4-m b4-line">{homes(row)}</span> : null}{row.phone ? <span className="b4-m b4-line num">{phoneV4(row.phone)}</span> : null}{row.email ? <span className="b4-m b4-line">{row.email}</span> : null}</span>{editable ? go : null}</>)}</li>)}</ul>
    </ResponsiveList>
  </Frame>;
}

/** Brand 4.0, one owner (wave2 `owner`, `owner-joined`, `owner-edit`): whether they joined, how to reach them, what they own. The form opens in a panel with an address. */
export function OwnerV4({ owner, homes, joined, invite, form, editing, billing, openRent, locale }: {
  owner: { id: string; name: string; email: string | null; phone: string | null }; homes: { id: string; name: string; address: string }[];
  /** null: not known here (the invitation could not be read, or this role gets none). */
  joined: boolean | null; invite: ReactNode; form: ReactNode; editing: boolean; billing: boolean; locale: Locale;
  /** MGT-236-AC12: rent that is still to be taken back from this owner. */ openRent?: ReactNode;
}) {
  const t = makeT(locale), c = inviteCardCopy(locale), name = displaySampleName(owner.name);
  return <Frame data-testid="owner-v4" data-owner-page={owner.id}>
    <Back locale={locale} />
    <header><h1 className="b4-h1">{name}</h1>{joined === false ? <p className="b4-say">{c.notJoined.replace("{name}", name)}</p> : null}</header>
    <div className="b4-lease-body">
      {joined ? null : invite}
      <section aria-labelledby="owner-contact">
        <div className="b4-lease-h"><h2 className="b4-h2" id="owner-contact">{tenantOneCopy(locale).contact}</h2><Link className="b4-lk" href={`${page(owner.id)}?edit=1`} scroll={false} data-testid="owner-edit">{t("s_ab26193")}</Link></div>
        <dl className="b4-facts"><div><dt>{t("i_phone_label")}</dt><dd className="num">{phoneV4(owner.phone)}</dd></div>
          <div><dt>{t("i_owner_email")}</dt><dd>{owner.email || "—"}</dd></div></dl>
      </section>
      <section aria-labelledby="owner-homes">
        <h2 className="b4-h2" id="owner-homes">{t("i_assign_properties")}</h2>
        {homes.length ? <ul className="b4-list">{homes.map(home => <li key={home.id}><Link className="b4-lease" href={`/m/properties/${encodeURIComponent(home.id)}`}>
          <span><b>{displaySampleName(home.name)}</b>{home.address ? <span className="b4-m b4-line">{home.address}</span> : null}</span>{go}</Link></li>)}</ul> : <p className="b4-m">{t("i_empty")}</p>}
      </section>
      {joined ? invite : null}
      {openRent}
      {billing ? <p><Link className="b4-lk" href={`${page(owner.id)}/billing`} data-testid="owner-billing-entry">{brandV3CustodianCopy(locale).billingEntry}</Link></p> : null}
    </div>
    {editing ? <SheetV4 title={t("i_owner_edit")} close={c.close} back={page(owner.id)}>{form}</SheetV4> : null}
  </Frame>;
}

/** Brand 4.0 新增屋主 (wave2 `owner-new`): the same form on a page of its own. */
export function OwnerNewV4({ locale, children }: { locale: Locale; children: ReactNode }) {
  return <Frame data-testid="owner-new-v4"><Back locale={locale} /><h1 className="b4-h1">{makeT(locale)("i_owner_new")}</h1><div className="b4-owner-new">{children}</div></Frame>;
}
