"use client";

import React, { useState } from "react";
import { kitCopy, kitGalleryCopy as g } from "../../../i18n/lanes/brand-v3-kit";
import { payConfirmCopy } from "../../../i18n/lanes/brand-v3-pay-confirm";
import { renewalV3Copy } from "../../../i18n/lanes/brand-v3-renewal";
import { R3MO_COPY } from "../../../i18n/lanes/brand-v3-r3mo";
import { esignCopy } from "../../../i18n/lanes/brand-v3-esign";
import { brandV3TenantVisitCopy } from "../../../i18n/lanes/brand-v3-tenant-visit";
import { wideListCopy } from "../../../i18n/lanes/brand-v3-wide-lists";
import { moneyPageCopy } from "../../../i18n/lanes/brand-v3-money";
import { leasesCopy } from "../../../i18n/lanes/brand-v3-leases";
import { tenantsCopy } from "../../../i18n/lanes/brand-v3-tenants";
import { propertyCopy } from "../../../i18n/lanes/brand-v3-property";
import { messagesEmptyCopy } from "../../../i18n/lanes/brand-v3-messages";
import { brandV3TenantHandoverCopy } from "../../../i18n/lanes/brand-v3-tenant-handover";
import { brandV3NotifyCopy } from "../../../i18n/lanes/brand-v3-r5-notify";
import catalog from "../../../i18n/zh-TW.json";
import { RoleAvatar } from "../role-avatar";
import { Button } from "./button";
import { Card, Divider } from "./card";
import { DataTable, ListRow, ListRows, type Column } from "./data-table";
import { EmptyState } from "./empty-state";
import { Field, FieldRow, KitForm, OptionCards, ReadOnlyField } from "./field";
import { Notice } from "./notice";
import { Mark, OptionPills, StatusPill } from "./pill";
import { Skeleton, SkeletonRegion } from "./skeleton";
import { ToastView } from "./toast";

/** components-basic-spec §8: every state of §2–§7 at 390 and 1280, next to the lab frame it comes from.
 * Sample data only (names, addresses, amounts and dates below are samples, not copy); every label is either a
 * spec term (brand-v3-kit lane) or an existing approved string imported from its lane. Hover and focus are also
 * drawn statically (components-gallery.css mirrors the component rules; a test keeps them equal). */
const pay = payConfirmCopy("zh-TW"), renewal = renewalV3Copy("zh-TW"), esign = esignCopy("zh-TW");
const visit = brandV3TenantVisitCopy("zh-TW"), money = moneyPageCopy("zh-TW"), leases = leasesCopy("zh-TW");
const tenants = tenantsCopy("zh-TW"), property = propertyCopy("zh-TW"), handover = brandV3TenantHandoverCopy("zh-TW");
const notify = brandV3NotifyCopy("zh-TW"), messages = messagesEmptyCopy("zh-TW", true);
const s = g.states;
// Approved field messages from the shared zh-TW catalog: s_e827c57 (help), s_da160ee (error), s_05cdca7 (required amount).
const fieldText = { last5Help: catalog.s_e827c57, last5Error: catalog.s_da160ee, amountMissing: catalog.s_05cdca7 };

export const GALLERY_WIDTHS = [390, 1280] as const;
// brand-3.0.html sections that hold the approved lab frames for each component.
export const LAB_REFS = {
  button: ["shell-sec", "r1-sec", "r9-sec", "rt-sec"], pill: ["r1-sec", "r30-sec", "r33-sec"], card: ["shell-sec", "r30-sec"],
  field: ["r1-sec", "rt-sec"], table: ["r30-sec", "r31-sec"], empty: ["r7-sec", "r9-sec"], toast: ["r10-sec"],
  notice: ["shell-sec", "r9-sec"], skeleton: ["r26-sec"],
} as const;
type SectionId = keyof typeof LAB_REFS;

/** One state: its Chinese spec label, and (for developers) the prop value in a separate code element, never in the label. */
function State({ label, code, children, stack = false, className }: { label: string; code?: string; children: React.ReactNode; stack?: boolean; className?: string }) {
  return <div className="v3k-gal-state" data-gallery-state={label}>
    <p className="v3k-gal-label">{label}</p>
    {code ? <code className="v3k-gal-code">{code}</code> : null}
    <div className={["v3k-gal-demo", stack ? "v3k-gal-stack" : "", className ?? ""].filter(Boolean).join(" ")}>{children}</div>
  </div>;
}

function Buttons({ id }: { id: string }) {
  return <>
    <State label={s.solid} code="solid"><Button>{pay.confirm}</Button></State>
    <State label={s.outline} code="outline"><Button variant="outline">{renewal.ask}</Button></State>
    <State label={s.text} code="text"><Button variant="text">{renewal.modify}</Button><Button variant="text">{pay.cancel}</Button></State>
    <State label={s.danger} code="danger"><Button variant="danger">{R3MO_COPY.removeFile}</Button></State>
    <State label={s.regular}><Button>{pay.confirm}</Button><Button variant="outline">{renewal.ask}</Button></State>
    <State label={s.block} code="block" stack><Button block>{pay.confirm}</Button></State>
    <State label={s.sm} code="sm"><Button size="sm" variant="outline">{renewal.modify}</Button></State>
    <State label={s.hover} className="v3k-gal-hover"><Button>{pay.confirm}</Button><Button variant="outline">{renewal.ask}</Button></State>
    <State label={s.disabled}><Button disabled describedBy={`${id}-reason`}>{pay.confirm}</Button><p className="v3k-gal-note" id={`${id}-reason`}>{esign.incomplete}</p></State>
    <State label={s.busy}><Button variant="outline" busy busyLabel={R3MO_COPY.saving}>{R3MO_COPY.draft}</Button><Button variant="outline" busyLabel={R3MO_COPY.saving}>{R3MO_COPY.draft}</Button></State>
    <State label={s.focus} className="v3k-gal-focus"><Button>{pay.confirm}</Button><Button variant="outline">{renewal.ask}</Button><Button variant="text">{renewal.modify}</Button></State>
    <State label={s.inRow} stack><Card flush><ListRows><ListRow title="陳怡君" sub="信義路四段 120 號 2 樓"><Button>{pay.confirm}</Button></ListRow></ListRows></Card></State>
  </>;
}

function Pills({ id }: { id: string }) {
  const options = [{ value: "renew", label: renewal.renew }, { value: "decline", label: renewal.decline }, { value: "undecided", label: renewal.undecided }];
  return <>
    <State label={s.status}>{["逾期未繳", "待派工", "處理中", "已完成", "草稿"].map(status => <StatusPill key={status} status={status} />)}</State>
    <State label={s.options} stack><span className="v3k-gal-note" id={`${id}-intent`}>{renewal.intent}</span>
      <OptionPills labelledBy={`${id}-intent`} options={options} defaultValue="renew" idPrefix={`${id}-intent`} /></State>
    <State label={s.focus} stack className="v3k-gal-focus"><span className="v3k-gal-note" id={`${id}-intent-f`}>{renewal.intent}</span>
      <OptionPills labelledBy={`${id}-intent-f`} options={options} defaultValue="decline" /></State>
    <State label={s.mark}><Mark>{kitCopy.currentMark}</Mark></State>
  </>;
}

function Cards({ id }: { id: string }) {
  return <>
    <State label={s.card} stack><Card title={esign.tenantData} titleId={`${id}-card`}>
      <ReadOnlyField id={`${id}-place`} label={pay.amount}>NT$32,000</ReadOnlyField>
      <Divider />
      <ReadOnlyField id={`${id}-date`} label={pay.date}>2026-11-05</ReadOnlyField>
    </Card></State>
    <State label={s.flush} code="flush" stack><Card flush label={esign.tenantData}><ListRows>
      <ListRow title="陳怡君" />
      <ListRow title="信義路四段 120 號 2 樓" sub="陳怡君" />
    </ListRows></Card></State>
  </>;
}

function FocusErrorDemo({ id }: { id: string }) {
  const [errors, setErrors] = useState<{ amount?: string; last5?: string }>({});
  const [errorKey, setErrorKey] = useState(0);
  return <KitForm errorKey={errorKey} aria-labelledby={`${id}-title`} data-testid={`${id}-form`} onSubmit={event => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const next = {
      amount: String(data.get("amount") ?? "").trim() ? undefined : fieldText.amountMissing,
      last5: /^\d{5}$/.test(String(data.get("last5") ?? "")) ? undefined : fieldText.last5Error,
    };
    setErrors(next);
    if (next.amount || next.last5) setErrorKey(key => key + 1);
  }}>
    <span className="v3k-sr" id={`${id}-title`}>{pay.title}</span>
    <FieldRow>
      <Field id={`${id}-amount`} label={pay.amount} mark={kitCopy.required} error={errors.amount} input={{ name: "amount", inputMode: "numeric" }} />
      <Field id={`${id}-last5`} label={pay.last5} mark={kitCopy.required} error={errors.last5} input={{ name: "last5", inputMode: "numeric" }} />
    </FieldRow>
    <div><Button type="submit">{pay.confirm}</Button></div>
  </KitForm>;
}

function Fields({ id }: { id: string }) {
  return <>
    <State label={s.input} stack><Field id={`${id}-amount`} label={pay.amount} mark={kitCopy.required} input={{ inputMode: "numeric" }} /></State>
    <State label={s.help} stack><Field id={`${id}-last5h`} label={pay.last5} help={fieldText.last5Help} input={{ inputMode: "numeric" }} /></State>
    <State label={s.error} stack><Field id={`${id}-last5e`} label={pay.last5} error={fieldText.last5Error} input={{ inputMode: "numeric", defaultValue: "123" }} /></State>
    <State label={s.focus} stack className="v3k-gal-focus"><Field id={`${id}-notef`} label={pay.note} mark={kitCopy.optional} input={{}} /></State>
    <State label={s.readOnly} stack><ReadOnlyField id={`${id}-ro`} label={pay.date}>2026-11-05</ReadOnlyField></State>
    <State label={s.choice} stack><OptionCards id={`${id}-visit`} label={visit.visitLabel} defaultValue="home"
      options={[{ value: "home", label: visit.home }, { value: "entry", label: visit.entry, description: visit.entryNote }]} /></State>
    <State label={s.formError} stack><KitForm aria-label={pay.title} formError={{ message: esign.saveFailure, retryLabel: pay.retry, onRetry: () => undefined }}>
      <Field id={`${id}-note`} label={pay.note} mark={kitCopy.optional} multiline area={{ defaultValue: "" }} />
    </KitForm></State>
    <State label={s.focusError} stack><FocusErrorDemo id={`${id}-fe`} /></State>
  </>;
}

const moneyColumns: Column[] = wideListCopy.money.map((label, index) => ({ key: `c${index}`, label, numeric: [1, 2, 3, 5].includes(index) }));

function Tables() {
  const rows = [
    { key: "a", sub: "陳怡君", cells: { c0: "信義路四段 120 號 2 樓", c1: "NT$18,000", c2: "NT$0", c3: "NT$18,000", c4: "11/5",
      c5: <span className="v3-wide-overdue-days">{wideListCopy.days.replace("{n}", "4")}</span>, c6: <StatusPill status="逾期未繳" />, c7: money.tenantReport,
      c8: <><RoleAvatar role="t" locale="zh-TW" decorative /> {money.waiting}</> } },
    { key: "b", sub: "林志明", cells: { c0: "民生東路三段 8 號 5 樓", c1: "NT$18,500", c2: "NT$18,500", c3: "NT$0", c4: "11/10",
      c5: "—", c6: <StatusPill status="已繳" />, c7: money.bank, c8: "—" } },
  ];
  return <>
    <State label={s.table} stack><DataTable label={money.status} columns={moneyColumns} rows={rows}
      total={{ label: wideListCopy.total.replace("{n}", "2"), cells: { c1: "NT$36,500", c2: "NT$18,500", c3: "NT$18,000" } }} /></State>
    <State label={s.listRows} stack><Card flush label={esign.tenantData}><ListRows>
      <ListRow title="陳怡君"><StatusPill status="已加入" /></ListRow>
      <ListRow title="信義路四段 120 號 2 樓" sub="陳怡君"><Button variant="text">{renewal.modify}</Button></ListRow>
    </ListRows></Card></State>
  </>;
}

function Empties() {
  return <>
    <State label={s.page} stack><EmptyState illustration="06" reason={messages?.reason} /></State>
    <State label={s.inCard} stack><Card><EmptyState size="card" illustration="22" reason={handover.empty} /></Card></State>
    <State label={s.noSearch} stack><EmptyState illustration="24" reason={leases.noResult} action={<Button>{leases.clearSearch}</Button>} /></State>
    <State label={s.noFilter} stack><EmptyState illustration="19" reason={tenants.emptyFilter} action={<Button>{tenants.clearFilter}</Button>} /></State>
    <State label={s.noPermission} stack><EmptyState illustration="26" reason={property.permission} /></State>
  </>;
}

function Toasts() {
  return <>
    <State label={s.toastPlain}><div className="v3k v3k-toast-region" role="status" aria-live="polite"><ToastView toast={{ id: "draft", text: R3MO_COPY.draftSaved }} /></div></State>
    <State label={s.toastUndo}><div className="v3k v3k-toast-region" role="status" aria-live="polite">
      <ToastView toast={{ id: "removed", text: R3MO_COPY.removedFile, action: { label: R3MO_COPY.undo, onAction: () => undefined } }} /></div></State>
  </>;
}

function Notices() {
  return <>
    <State label={s.info} code="info" stack><Notice tone="info">{notify.footer}</Notice></State>
    <State label={s.warn} code="warn" stack><Notice tone="warn">{g.warnSample}</Notice></State>
    <State label={s.dangerTone} code="danger" stack><Notice tone="danger" actions={<Button variant="text">{pay.retry}</Button>}>{esign.saveFailure}</Notice></State>
    <State label={s.ok} code="ok" stack><Notice tone="ok">{pay.confirmed}</Notice></State>
  </>;
}

function Skeletons() {
  return <>
    <State label={s.line} stack><SkeletonRegion><Card><Skeleton kind="line" width={60} delay={false} /><Skeleton kind="line" width={100} delay={false} /><Skeleton kind="line" width={80} delay={false} /></Card></SkeletonRegion></State>
    <State label={s.blockShape} stack><SkeletonRegion><Skeleton kind="block" height={120} delay={false} /></SkeletonRegion></State>
    <State label={s.rows} stack><SkeletonRegion><Card flush><div className="v3k-gal-pad"><Skeleton kind="rows" rows={3} columns={4} delay={false} /></div></Card></SkeletonRegion></State>
  </>;
}

const SECTIONS: { id: SectionId; render: (id: string) => React.ReactNode }[] = [
  { id: "button", render: id => <Buttons id={id} /> },
  { id: "pill", render: id => <Pills id={id} /> },
  { id: "card", render: id => <Cards id={id} /> },
  { id: "field", render: id => <Fields id={id} /> },
  { id: "table", render: () => <Tables /> },
  { id: "empty", render: () => <Empties /> },
  { id: "toast", render: () => <Toasts /> },
  { id: "notice", render: () => <Notices /> },
  { id: "skeleton", render: () => <Skeletons /> },
];

export function KitGallery() {
  return <div className="v3k v3k-gallery" data-testid="kit-gallery">
    <h1 className="v3k-gal-title">{g.title}</h1>
    {SECTIONS.map(section => {
      const title = g.sections[section.id];
      return <section key={section.id} className="v3k-gal-section" aria-labelledby={`gal-${section.id}`} data-gallery-section={section.id}>
        <h2 id={`gal-${section.id}`}>{title}</h2>
        <p className="v3k-gal-ref">{LAB_REFS[section.id].map(ref => <code key={ref}>brand-3.0.html#{ref}</code>)}</p>
        <div className="v3k-gal-frames">
          {GALLERY_WIDTHS.map(width => <figure key={width} className="v3k-gal-figure">
            <figcaption>{width}</figcaption>
            <div className="v3k-gal-scroll" role="region" aria-label={`${title} ${width}`} tabIndex={0}>
              {/* The frame is the .v3k-region container, so its own width drives the phone rules. */}
              <div className="v3k v3k-region v3k-gal-frame" style={{ inlineSize: width }} data-testid={`gal-${section.id}-${width}`}>
                {section.render(`gal-${section.id}-${width}`)}
              </div>
            </div>
          </figure>)}
        </div>
      </section>;
    })}
  </div>;
}
