"use client";

import React, { type ReactNode } from "react";
import Link from "@/components/link";
import { ImportDepositLink } from "@/components/import-deposit-link";
import { useLocale, useT } from "@/components/locale";
import { brandV3NavigationCopy, brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { brandV4ImportCopy } from "@/i18n/lanes/brand-v4-import";
import type { ImportResult } from "@/server/owner-import";
import { ResponsiveList } from "../v3/m/responsive-list";

type Encoding = "auto" | "utf-8" | "big5";
export type ImportRowV4 = { line: number; problem: boolean; /** Only the question above is open: no mistake in the file. */ ask: boolean; ok: boolean; status: string; /** It can be imported, but the lease goes to another property than the file says. */ notice: string; reasons: string[]; property: string; space: string; tenant: string; rent: string };
export type ImportQuestionV4 = { id: string; name: string; text: string; note: string; other: boolean; /** Of a question that isn't about an owner. */ labels?: { yes: string; no: string }; yes: () => void; no: () => void };
/** What the wizard knows and does. It keeps every rule; this file only draws it. */
export type ImportViewV4 = {
  step: number; /** A lease past its end date is asked about, not refused. */ asksEnded: boolean; fileName: string; rows: number; encoding: { choice: Encoding; found: string; choose: (choice: Encoding) => void };
  notice: string; missing: string[]; template: (kind: "csv" | "xlsx" | "en") => void; pick: (file: File) => void; go: (step: number) => void;
  checked: boolean; checkFailed: boolean; /** Ask the server again. */ recheck: () => void; busy: boolean; failed: boolean; retry: boolean; canRun: boolean; run: () => void; progress: string;
  ready: number; problems: number; refused: boolean; list: ImportRowV4[]; questions: ImportQuestionV4[]; notes: { id: string; text: string; warn: boolean }[]; download: () => void;
  result: ImportResult; imported: number; already: string; next: string; again: () => void;
};
const Chevron = () => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>;

/** Brand 4.0 匯入 (hub wave6 `s-imp-*`, without `s-imp-dep*`): the same three steps, checks and sentences. How many rows are ready is the heading, rows with a
 * problem stand first with their reason, and one button is solid. */
export function ImportV4({ view: v }: { view: ImportViewV4 }) {
  const t = useT(), locale = useLocale(), c = brandV4ImportCopy(locale), title = t("im_title");
  const back = (label: string, to: number | string, off = false) => typeof to === "string" ? <Link className="b4-back b4-phone" href={to}><Chevron />{label}</Link>
    : <button type="button" className="b4-back" disabled={off} onClick={() => v.go(to)} data-testid={to === 1 ? "import-back" : undefined}><Chevron />{label}</button>;
  const steps = <ol className="b4-imp-steps" aria-label={title}>{[t("im_s1"), t("im_s2"), t("im_s3")].map((name, n) => <li key={name} aria-current={n === Math.min(v.step, 2) ? "step" : undefined}><span className="num">{n + 1}</span> {name}</li>)}</ol>;
  const frame = (children: ReactNode, check = false) => <div className="b4"><div className="b4-region"><section className={`b4-imp${check ? " b4-imp-check" : ""}`} data-testid="import-wizard" data-step={v.step}>{children}</section></div></div>;
  const notes = v.notes.length ? <div className="b4-imp-notes">{v.notes.map(note => <p key={note.text} className={`b4-note${note.warn ? " warn" : ""}`} data-testid={note.id}>{note.text}</p>)}</div> : null;
  const download = (testid = "import-errors-csv") => v.problems ? <button type="button" className="b4-lk" data-testid={testid} onClick={v.download}>{t("im_dl_problems")}</button> : null;

  if (v.step === 0) return frame(<>
    {back(brandV3NavigationCopy(locale).more, "/m/more")}<h1 className="b4-h1">{title}</h1>{steps}
    <p>{t("im_tpl_sub")}</p>
    <div className="b4-imp-get"><button type="button" className="b4-btn wide" data-testid="import-template-xlsx" onClick={() => v.template("xlsx")}>{t("im_tpl_zh")} .xlsx</button>
      <div className="b4-row"><button type="button" className="b4-lk" data-testid="import-template-zh" onClick={() => v.template("csv")}>{t("im_tpl_zh")} .csv</button>
        <button type="button" className="b4-lk" data-testid="import-template-en" onClick={() => v.template("en")}>{t("im_tpl_en")}</button></div>
      {v.notice ? <p className="b4-m" role="status" data-testid="import-notice">{v.notice}</p> : null}</div>
    <section aria-labelledby="b4-imp-take"><h2 id="b4-imp-take" className="b4-h2">{c.take}</h2>
      <ul className="b4-list">{[t("im_tpl_r1"), t("im_tpl_r2"), t(v.asksEnded ? "im_tpl_r3_ask" : "im_tpl_r3"), t("im_tpl_r4", { cap: 2 }), t("im_tpl_r5")].map(rule => <li key={rule}>{rule}</li>)}</ul></section>
    <button type="button" className="b4-btn pri wide" data-testid="import-to-upload" onClick={() => v.go(1)}>{t("im_next_upload")}</button>
  </>);

  if (v.step === 1) {
    const wrong = v.missing.length ? c.missing(v.missing) : v.notice;
    return frame(<>
      {back(t("im_s1"), 0)}<h1 className="b4-h1">{title}</h1>{steps}
      <p>{t("im_up_sub")}</p>
      <div data-testid="import-upload">
        <label className="b4-imp-file"><span className="b4-btn pri">{t("im_up_pick")}</span><span className="b4-m">{t("im_up_types")}</span>
          <input type="file" data-testid="import-file" aria-describedby={wrong ? "b4-imp-wrong" : undefined} accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            onChange={event => { const file = event.target.files?.[0]; if (file) v.pick(file); event.target.value = ""; }} /></label>
        {wrong ? <p id="b4-imp-wrong" className="b4-err" role="alert" data-testid={v.missing.length ? "import-map-missing" : "import-notice"}>{wrong}</p> : null}
        {v.fileName ? <p className="b4-m">{v.fileName}</p> : null}
        <p className="b4-m">{t("im_local")}</p>
      </div>
      <div><label className="b4-f">{t("im_enc")}<select className="b4-inp" aria-describedby="b4-imp-enc" data-testid="import-encoding" value={v.encoding.choice} onChange={event => v.encoding.choose(event.target.value as Encoding)}>
        <option value="auto">{t("im_enc_auto")}</option><option value="utf-8">UTF-8</option><option value="big5">Big5 / CP950</option></select></label>
        <p id="b4-imp-enc" className="b4-m">{t("im_enc_hint")}</p></div>
    </>);
  }

  if (v.step === 2) {
    const heading = v.busy ? c.importing(v.ready) : v.failed ? t("im_none") : v.checkFailed ? t("im_s3") : !v.checked ? t("im_checking")
      : v.questions.length ? c.answer(v.questions.length) : !v.ready ? t("im_nothing") : c.counts(v.ready, v.problems);
    if (v.busy) return frame(<>{steps}<h1 className="b4-h1" aria-live="polite">{heading}</h1><p>{c.whole}</p><p className="b4-m num" role="status" data-testid="import-progress">{v.progress}</p></>);
    const groups = [{ id: "bad", title: t("im_problem"), rows: v.list.filter(row => row.problem) }, { id: "ok", title: v.checked ? t("im_can") : t("im_pre_h"), rows: v.list.filter(row => !row.problem) }].filter(group => group.rows.length);
    const why = (row: ImportRowV4) => row.reasons.length ? row.reasons.map((reason, n) => <span key={n} className={`b4-line b4-st ${row.ask ? "warn" : row.problem ? "danger" : "mute"}`}>{reason}</span>) : null;
    const notice = (row: ImportRowV4) => row.notice ? <span className="b4-line b4-st warn" data-testid="import-row-notice">{row.notice}</span> : null;
    const place = (row: ImportRowV4) => [row.property, row.space].filter(Boolean).join(" ") || t("im_blank");
    return frame(<>
      {back(t("im_s2"), 1)}{steps}
      <header className="b4-imp-head"><h1 className="b4-h1" aria-live="polite" data-testid={!v.checked && !v.checkFailed ? "import-checking" : "import-heading"}>{heading}</h1>
        {v.failed ? <p>{t("i_generic")}</p> : null}
        <p className="b4-m">{v.fileName}{c.comma}{v.encoding.found && !v.fileName.toLowerCase().endsWith(".xlsx") ? <><span data-testid="import-encoding-value">{v.encoding.found}</span>{c.comma}</> : null}<span data-testid="import-row-count">{t("im_rows_n", { n: v.rows })}</span>
          <button type="button" className="b4-lk" data-testid="import-restart" onClick={() => v.go(1)}>{t("im_restart")}</button></p></header>
      {v.checkFailed && v.notice ? <p className="b4-note danger" role="alert" data-testid="import-notice">{v.notice === t("i_generic") ? brandV3OwnerStateCopy(locale).error : v.notice}</p> : null}
      {v.checkFailed ? <div><button type="button" className="b4-btn" data-testid="import-recheck" onClick={v.recheck}>{t("im_retry")}</button></div> : null}
      {v.questions.map(question => <div key={question.id} className="b4-note b4-imp-ask" data-testid={question.labels ? "import-stay-question" : "import-owner-question"} role="group" aria-label={question.name}><p><b>{question.text}</b></p>
        <div className="b4-row"><button type="button" className="b4-btn" data-testid={question.labels ? "import-stay-yes" : "import-owner-same"} disabled={!v.checked && !v.checkFailed} onClick={question.yes}>{question.labels?.yes ?? t("im_owner_q_yes")}</button>
          {question.other ? <button type="button" className="b4-btn" data-testid={question.labels ? "import-stay-no" : "import-owner-other"} disabled={!v.checked && !v.checkFailed} onClick={question.no}>{question.labels?.no ?? t("im_owner_q_other")}</button> : null}</div>
        <p className="b4-m">{question.note}</p></div>)}
      {notes}
      {groups.length ? <ResponsiveList className="b4-leases-list" enabled wide={<div className="v3-wide-only"><table className="b4-tb b4-imp-tb" data-testid="import-preview-table"><thead><tr>
        {[t("im_source_line"), t("im_col_status"), t("im_col_property"), t("im_col_space"), t("im_col_tenant"), t("im_col_rent")].map((name, n) => <th key={name} scope="col" className={n === 5 ? "r" : undefined}>{name}</th>)}</tr></thead>
        <tbody>{groups.flatMap(group => group.rows).map(row => <tr key={row.line} data-testid="import-issue-row" data-line={row.line} data-problem={row.problem || undefined}>
          <td className="num">{row.line}</td><td>{why(row) ?? <span className={`b4-st ${row.ok ? "ok" : "mute"}`}>{row.status}</span>}{notice(row)}</td><td>{row.property || t("im_blank")}</td><td>{row.space || t("im_blank")}</td><td>{row.tenant || t("im_blank")}</td><td className="r num">{row.rent || t("im_blank")}</td></tr>)}</tbody></table>
        {download()}</div>}>
        <div className="v3-narrow-only">{groups.map(group => <section key={group.id} aria-labelledby={`b4-imp-${group.id}`}><div className="b4-lease-h"><h2 id={`b4-imp-${group.id}`} className="b4-h2">{group.title}</h2>{group.id === "bad" ? download() : null}</div>
          <ul className="b4-list">{group.rows.map(row => <li key={row.line} data-testid="import-card-row" data-line={row.line}><div><b>{place(row)}</b><span className="b4-m b4-line">{row.tenant || t("im_blank")}{c.comma}{t("im_col_rent")} {row.rent || t("im_blank")}</span>
            {why(row) ?? (row.ok ? null : <span className="b4-line b4-m">{row.status}</span>)}{notice(row)}</div><span className="b4-m num b4-imp-line">{c.row(row.line)}</span></li>)}</ul></section>)}</div>
      </ResponsiveList> : null}
      {v.refused ? null : <p className="b4-m">{v.problems ? c.preview : c.first}</p>}
      {v.retry ? <div className="b4-imp-run"><button type="button" className="b4-btn pri wide" data-testid="import-retry" onClick={v.run}>{t("im_retry")}</button></div>
        : v.checked && v.ready && !v.questions.length ? <div className="b4-imp-run"><button type="button" className="b4-btn pri wide" data-testid="import-run" disabled={!v.canRun} onClick={v.run}>{t("im_run", { n: v.ready })}</button></div> : null}
    </>, true);
  }

  const made = v.result.created, kept = v.result.reused;
  return frame(<>
    {back(brandV3NavigationCopy(locale).more, "/m/more")}
    <header><h1 className="b4-h1" aria-live="polite">{t("im_res_h")}</h1>{v.imported || v.problems ? <p className="b4-say" data-testid="import-done">{c.imported(v.imported, v.problems)}</p> : null}
      {v.already ? <p data-testid="import-duplicate-notice">{v.already}</p> : null}</header>
    <p>{v.next}</p>
    <div data-testid="import-result-actions"><Link className="b4-btn pri wide" href="/m/owners" data-testid="import-go-owners">{c.owners}</Link>
      <div className="b4-row"><Link className="b4-lk" href="/m/properties" data-testid="import-go-props">{t("im_go_props")}</Link><Link className="b4-lk" href="/m/leases">{t("im_go_leases")}</Link><ImportDepositLink className="b4-lk" />{download()}
        <button type="button" className="b4-lk" data-testid="import-again" onClick={v.again}>{t("im_again")}</button></div></div>
    {notes}
    <section aria-labelledby="b4-imp-made" data-testid="import-summary"><h2 id="b4-imp-made" className="b4-h2">{t("im_done_chip")}</h2><dl className="b4-facts">
      {([["im_c_props", made.properties], ["im_c_owners", made.owners], ["im_c_units", made.units], ["im_c_rooms", made.rooms], ["im_c_tenants", made.tenants], ["im_c_leases", made.leases], ["im_c_vacant", made.vacant]] as const).map(([key, n]) => <div key={key}><dt>{t(key)}</dt><dd className="num" data-testid={`import-count-${key.slice(5)}`}>{n}</dd></div>)}</dl>
      {([["im_reused_units", kept.units], ["im_reused_tenants", kept.tenants], ["im_reused_leases", kept.leases]] as const).map(([key, n]) => n ? <p key={key} className="b4-m" data-testid={key}>{t(key, { n })}</p> : null)}</section>
  </>);
}
