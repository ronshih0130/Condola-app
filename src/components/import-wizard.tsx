"use client";

import Link from "@/components/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { claimFormSubmit, releaseFormSubmit } from "./submit-once";
import { useLocale, useT } from "./locale";
import { ImportDepositLink } from "./import-deposit-link";
import { depositNote, firstMonthNote, goneNote, noDepositNote, openingNote, stayNote } from "@/i18n/lanes/import-notes";
import { importPageCopy } from "@/i18n/lanes/import-page";
import { slashDay } from "@/i18n/lanes/brand-v4-expenses";
import { csvDocument, buildXlsx, readSpreadsheet, SpreadsheetError } from "@/lib/spreadsheet";
import {
  IMPORT_FIELDS,
  IMPORT_MAX_ROWS,
  IMPORT_NOTICE,
  IMPORT_PREVIEW_BATCH,
  issuePreviewColumns,
  issueFields,
  fieldLabel,
  mergeImportErrors,
  importProblemRows,
  ignoredHeaders,
  hasFullFirstMonth,
  hasNoDeposit,
  hasOpenDeposit,
  matchColumns,
  openingBalanceRows,
  missingRequired,
  previewBadColumns,
  rowHasError,
  savedAnswer,
  tableToRows,
  templateHeaders,
  validateImportRows,
  type ImportIssue,
  type ImportRequestRow,
  type ImportResult,
  type ParsedImportRow,
  type PreviewColumn,
  type SameOwners,
} from "@/server/owner-import";

import { taipeiToday } from "@/server/money";
import type { ImportRegion } from "@/server/import-region";
import { ImportV4, type ImportQuestionV4, type ImportRowV4 } from "./v4/import";

const PREVIEW_ROWS = 5;

const NO_ANSWERS: SameOwners = { file: [], saved: [], other: [] };
/** A lease past its end date goes on being billed only by the complete bill. Without it such a row is refused, not asked about. */
const noAnswers = (bills: boolean): SameOwners => bills ? { ...NO_ANSWERS, stay: [], gone: [] } : NO_ANSWERS;
/** Answered on this page: a row with nothing else has no mistake in the file. */
const QUESTIONS = new Set(["im_e_owner_ask", "im_e_owner_saved", "im_e_ended_ask"]);

const EMPTY: ImportResult = {
  dryRun: true,
  fileName: "",
  created: { properties: 0, units: 0, rooms: 0, owners: 0, tenants: 0, leases: 0, vacant: 0 },
  reused: { units: 0, tenants: 0, leases: 0 },
  duplicateRows: 0,
  errors: [],
  warnings: [],
};

export function ImportWizard({ detailsEnabled = false, region = null, bills = false, brandV3 = false, look }: { detailsEnabled?: boolean; region?: ImportRegion | null; bills?: boolean; brandV3?: boolean; /** Brand 4.0: same steps, checks and requests, drawn by v4/import.tsx */ look?: "v4" }) {
  const t = useT();
  const locale = useLocale();
  const steps = [t("im_s1"), t("im_s2"), t("im_s3")];
  const [step, setStep] = useState(0);
  const [fileName, setFileName] = useState("");
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [encodingChoice, setEncodingChoice] = useState<"auto" | "utf-8" | "big5">("auto");
  const [detected, setDetected] = useState("");
  const [table, setTable] = useState<string[][]>([]);
  const [rowNumbers, setRowNumbers] = useState<number[]>([]);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [previewDone, setPreviewDone] = useState(false);
  const [previewFailed, setPreviewFailed] = useState(false), [checks, setChecks] = useState(0);
  const [failed, setFailed] = useState(false);
  const [progress, setProgress] = useState("");
  const [done, setDone] = useState<ImportResult>(EMPTY);
  const [serverIssues, setServerIssues] = useState<ImportIssue[]>([]);
  const [serverErrors, setServerErrors] = useState<ImportIssue[]>([]);
  const [sameOwners, setSameOwners] = useState<SameOwners>(() => noAnswers(bills));
  const submitGuard = useRef(false);
  const tRef = useRef(t);
  tRef.current = t;

  const mapping = useMemo(() => (table[0] ? matchColumns(table[0]) : null), [table]);
  const openingRows = useMemo(() => openingBalanceRows(table), [table]);
  const ignored = useMemo(() => ignoredHeaders(table[0] ?? []), [table]);
  const parsed = useMemo(() => (mapping ? validateImportRows(tableToRows(table, mapping, detailsEnabled ? rowNumbers : undefined), undefined, region, sameOwners) : []), [mapping, table, rowNumbers, detailsEnabled, region, sameOwners]);
  const missing = mapping ? missingRequired(mapping) : [];
  const serverByLine = useMemo(() => {
    const map = new Map<number, ImportIssue[]>();
    for (const issue of [...serverIssues, ...serverErrors]) {
      const list = map.get(issue.line) ?? [];
      list.push(issue);
      map.set(issue.line, list);
    }
    return map;
  }, [serverIssues, serverErrors]);
  const viewed = useMemo(
    () =>
      parsed.map((row) => {
        const extra = serverByLine.get(row.line);
        if (!extra?.length) return row;
        return { ...row, issues: [...row.issues, ...extra] };
      }),
    [parsed, serverByLine],
  );
  const ownerQuestions = useMemo(() => ownerQuestionsOf(viewed), [viewed]);
  const stayRows = viewed.filter((row) => row.issues.some((issue) => issue.key === "im_e_ended_ask")), openQuestions = ownerQuestions.length + stayRows.length;
  const problemRows = viewed.filter((row) => rowHasError(row));
  const sendable = viewed.filter((row) => !rowHasError(row));
  const importable = sendable.filter((row) => !row.issues.some((issue) => issue.key === "im_row_exists"));
  const importableCount = importable.length;
  // On the result page a row that turned out to be in Condola already added no lease.
  const existing = new Set((step === 3 ? done.warnings : []).filter((issue) => issue.key === "im_row_exists").map((issue) => issue.line));
  // Rows refused only when saving can be anywhere in the file: all of them are shown, with the reason, in place of the first five.
  const refusedLines = new Set(serverErrors.map((issue) => issue.line));
  const refused = viewed.filter((row) => refusedLines.has(row.line));
  const preview = refused.length ? refused : viewed.filter((row, at) => at < PREVIEW_ROWS || rowHasError(row) || row.issues.some((issue) => issue.key === IMPORT_NOTICE));
  // MGT-222-AC6: with a problem anywhere in the file, the table says which row each one is and everything that is wrong with it.
  const problems = !refused.length && problemRows.length > 0;
  const reasons = detailsEnabled || refused.length > 0 || problems;
  // Without error details `line` counts the rows that were read; the file can have empty lines between them.
  const fileLine = (line: number) => (detailsEnabled ? line : rowNumbers[line - 1] ?? line);
  const added = bills && previewDone ? importable.filter((row) => !existing.has(row.line)) : [], today = region?.today ?? taipeiToday();
  const linesOf = (rows: ParsedImportRow[]) => rows.map((row) => fileLine(row.line));
  const leaseNotes = [stayNote(locale, linesOf(previewDone ? importable.filter((row) => row.stays && !existing.has(row.line)) : []), step === 3),
    goneNote(locale, linesOf(viewed.filter((row) => sameOwners.gone?.includes(String(row.line)))), step === 3), depositNote(locale, added.filter((row) => hasOpenDeposit(row, today)).length),
    firstMonthNote(locale, added.filter((row) => hasFullFirstMonth(row, today)).map((row) => fileLine(row.line)), step === 3)].filter(Boolean);
  const noDeposit = previewDone ? noDepositNote(locale, importable.filter((row) => !existing.has(row.line) && hasNoDeposit(row)).map((row) => fileLine(row.line))) : "";
  const stepperAt = step >= 2 ? 3 : step + 1;
  const canRun = previewDone && !busy && !previewing && !previewFailed && importableCount > 0 && openQuestions === 0;

  useEffect(() => {
    if (step !== 2) return;
    const headers = table[0];
    if (!headers) return;
    const matched = matchColumns(headers);
    if (missingRequired(matched).length) return;
    const rows = validateImportRows(tableToRows(table, matched, detailsEnabled ? rowNumbers : undefined), undefined, region, sameOwners).filter((row) => !rowHasError(row));
    let cancelled = false;
    setPreviewing(true);
    setPreviewDone(false);
    setPreviewFailed(false);
    setServerIssues([]);
    setServerErrors([]);
    if (rows.length === 0) {
      setPreviewing(false);
      setPreviewDone(true);
      return;
    }
    void (async () => {
      const found: ImportIssue[] = [];
      for (let offset = 0; offset < rows.length; offset += IMPORT_PREVIEW_BATCH) {
        const issues = await postPreview(fileName, requestRows(rows.slice(offset, offset + IMPORT_PREVIEW_BATCH)), sameOwners);
        found.push(...issues);
      }
      if (!cancelled) {
        setServerIssues(found);
        setPreviewDone(true);
      }
    })()
      .catch((error: unknown) => {
        if (cancelled) return;
        setPreviewFailed(true);
        setNotice(messageFrom(tRef.current, error));
      })
      .finally(() => {
        if (!cancelled) setPreviewing(false);
      });
    return () => {
      cancelled = true;
    };
  }, [step, table, rowNumbers, fileName, detailsEnabled, region, sameOwners, checks]);

  // The file chosen last. One that is read more slowly than the next must not take its place, with the answers given for that one.
  const reading = useRef(0);
  async function loadFile(file: File, choice: "auto" | "utf-8" | "big5") {
    const turn = ++reading.current;
    setNotice("");
    setFailed(false);
    setPreviewFailed(false);
    setPreviewDone(false);
    setProgress("");
    setServerIssues([]);
    setServerErrors([]);
    setSameOwners(noAnswers(bills));
    const buffer = new Uint8Array(await file.arrayBuffer());
    if (turn !== reading.current) return;
    setBytes(buffer);
    setFileName(file.name);
    try {
      const read = await readSpreadsheet(file.name, buffer, file.name.toLowerCase().endsWith(".xlsx") ? "auto" : choice, { reject1904: detailsEnabled });
      if (turn !== reading.current) return;
      if (read.rows.length < 2) {
        setNotice(t("im_empty"));
        setTable([]);
        setStep(1);
        return;
      }
      if (read.rows.length - 1 > IMPORT_MAX_ROWS) {
        setNotice(t("im_too_many", { n: read.rows.length - 1, max: IMPORT_MAX_ROWS }));
        setTable([]);
        setStep(1);
        return;
      }
      const matched = matchColumns(read.rows[0] ?? []);
      const absent = missingRequired(matched);
      setDetected(read.encoding);
      setRowNumbers(read.rowNumbers);
      setTable(read.rows);
      if (absent.length) {
        setNotice(t("im_map_miss", { n: absent.length }));
        setPreviewing(false);
        setStep(1);
        return;
      }
      setPreviewing(true);
      setStep(2);
    } catch (error) {
      if (turn !== reading.current) return;
      const code = error instanceof SpreadsheetError ? error.code : "xlsx";
      setNotice(code === "epoch" ? t("im_xlsx_epoch") : code === "xls" ? t("im_xls_note") : code === "empty" ? t("im_empty") : t("im_xlsx_bad"));
      setTable([]);
      setStep(1);
    }
  }

  async function downloadTemplate(kind: "csv" | "xlsx") {
    const headersZh = templateHeaders("zh-TW");
    if (kind === "csv") {
      downloadBlob("condola-import-zh-TW.csv", new Blob([csvDocument([headersZh])], { type: "text/csv;charset=utf-8" }));
    } else {
      const bytesXlsx = await buildXlsx([headersZh]);
      downloadBlob(
        "condola-import-zh-TW.xlsx",
        new Blob([copyBytes(bytesXlsx)], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }),
      );
    }
    setNotice(t("im_tpl_done"));
  }

  async function runCommit() {
    if (!claimFormSubmit(submitGuard)) return;
    const rows = requestRows(importable);
    if (rows.length === 0 || missing.length > 0 || !previewDone || previewing || previewFailed) {
      releaseFormSubmit(submitGuard);
      return;
    }
    setBusy(true);
    setFailed(false);
    setNotice("");
    setProgress(t("im_progress_n", { done: 0, total: rows.length }));
    try {
      const result = await postImport("commit", fileName, rows, sameOwners, (doneRows, total) => {
        setProgress(t("im_progress_n", { done: doneRows, total }));
      });
      const errors = result.errors.filter((issue) => issue.severity === "error");
      // Rows refused before weren't sent again: they stay named on the result page and in the download.
      const sent = new Set(rows.map((row) => row.line));
      setServerErrors((before) => [...before.filter((issue) => !sent.has(issue.line)), ...errors]);
      const created =
        result.created.properties +
        result.created.units +
        result.created.rooms +
        result.created.leases +
        result.created.tenants +
        result.created.owners;
      if (errors.length > 0 && created === 0 && result.duplicateRows === 0) {
        setFailed(true);
        setNotice(t("im_none"));
        setProgress("");
        return;
      }
      setDone(result);
      setProgress("");
      setStep(3);
    } catch {
      setFailed(true);
      setNotice(t("im_none"));
      setProgress("");
    } finally {
      setBusy(false);
      releaseFormSubmit(submitGuard);
    }
  }

  /** An answer checks the rows again, so what the last save said no longer holds. */
  function answer(change: (previous: SameOwners) => SameOwners) {
    setFailed(false);
    setNotice("");
    setSameOwners(change);
  }

  /** A lease in the file has ended: only the person importing knows whether its tenant still lives there. */
  function stayQuestion(row: ParsedImportRow): ImportQuestionV4 {
    const line = String(row.line), space = spaceText(table, mapping, row, detailsEnabled ? rowNumbers : undefined), name = row.tenantName ?? t("im_col_tenant");
    return { id: `stay-${line}`, name, other: true, labels: { yes: t("im_stay_yes"), no: t("im_stay_no") }, note: t("im_stay_note"),
      text: t("im_stay_q", { n: fileLine(row.line), place: `${row.propertyName} ${space}`.trim(), name, date: slashDay(row.endDate ?? "") }),
      yes: () => answer((previous) => ({ ...previous, stay: [...(previous.stay ?? []), line] })), no: () => answer((previous) => ({ ...previous, gone: [...(previous.gone ?? []), line] })) };
  }

  function reasonOf(issue: ImportIssue) {
    // These two sentences name a row: the same number as in the list.
    return t(issue.key, (issue.key === "im_e_phone_name" || issue.key === "im_e_dup") && issue.vars?.n ? { ...issue.vars, n: fileLine(Number(issue.vars.n)) } : issue.vars);
  }

  function describeIssue(issue: ImportIssue, colon = ": ", stop = "") {
    const fields = issueFields(issue).map((field) => {
      const index = mapping?.[field];
      return index === null || index === undefined ? fieldLabel(field, locale) : table[0]?.[index] || fieldLabel(field, locale);
    });
    const reason = reasonOf(issue);
    const guidance = issue.key === "im_e_date" ? `${stop} ${t("im_date_format_help")}`.replace("。 ", "。") : "";
    return `${fields.length ? `${fields.join(" / ")}${colon}` : ""}${reason}${guidance}`;
  }

  function downloadProblems() {
    if (detailsEnabled) {
      const issues = mergeImportErrors(parsed.flatMap((row) => row.issues), serverIssues, serverErrors);
      const lines = importProblemRows(table, issues, t("im_source_line"), t("im_problem_col"), (issue) => describeIssue(issue), rowNumbers);
      downloadBlob("condola-import-errors.csv", new Blob([csvDocument(lines)], { type: "text/csv;charset=utf-8" }));
      return;
    }
    const extra = new Map<number, string>();
    for (const issue of [...serverIssues, ...serverErrors]) {
      if (issue.severity !== "error") continue;
      const text = reasonOf(issue);
      extra.set(issue.line, extra.has(issue.line) ? `${extra.get(issue.line)}；${text}` : text);
    }
    const lines: string[][] = [[...(table[0] ?? []), t("im_problem_col")]];
    const seen = new Set<number>();
    for (const row of problemRows) {
      seen.add(row.line);
      const reason = row.issues
        .filter((issue) => issue.severity === "error")
        .map(reasonOf)
        .join("；");
      lines.push([...(table[row.line - 1] ?? []), reason]);
    }
    for (const [line, reason] of extra) {
      if (seen.has(line)) continue;
      lines.push([...(table[line - 1] ?? []), reason]);
    }
    downloadBlob("condola-import-errors.csv", new Blob([csvDocument(lines)], { type: "text/csv;charset=utf-8" }));
  }

  if (look) {
    const cell = (row: ParsedImportRow, field: (typeof IMPORT_FIELDS)[number]) => cellText(table, mapping, row.line, field, detailsEnabled ? rowNumbers : undefined);
    const list = preview.map((row): ImportRowV4 => {
      const status = rowStatus(row, t, previewDone), rent = cell(row, "rent"), elsewhere = status.ok ? row.issues.find((issue) => issue.key === IMPORT_NOTICE) : undefined;
      return { line: fileLine(row.line), problem: rowHasError(row), ok: status.ok, status: status.ok ? t("im_can") : status.text, notice: elsewhere ? t(elsewhere.key, elsewhere.vars) : "", reasons: mergeImportErrors(row.issues).map((issue) => locale === "zh-TW" ? describeIssue(issue, "：", "。") : describeIssue(issue, ": ", ".")),
        ask: rowHasError(row) && row.issues.every((issue) => issue.severity !== "error" || QUESTIONS.has(issue.key)),
        property: cell(row, "propertyName"), space: spaceText(table, mapping, row, detailsEnabled ? rowNumbers : undefined), tenant: cell(row, "tenantName"),
        rent: /^\d+$/.test(rent) ? `NT$${Number(rent).toLocaleString("en-US")}` : rent };
    });
    const created = Object.values(done.created).some((n) => n > 0), result = step === 3;
    return <ImportV4 view={{
      step, asksEnded: bills, fileName, rows: Math.max(0, table.length - 1), notice, missing: table.length ? missing.map((field) => fieldLabel(field, locale)) : [],
      encoding: { choice: encodingChoice, found: detected, choose: (choice) => {
        setEncodingChoice(choice);
        if (bytes && fileName && !fileName.toLowerCase().endsWith(".xlsx")) void loadFile(new File([copyBytes(bytes)], fileName), choice);
      } },
      template: (kind) => kind === "en" ? downloadBlob("condola-import-en.csv", new Blob([csvDocument([templateHeaders("en")])], { type: "text/csv;charset=utf-8" })) : void downloadTemplate(kind),
      pick: (file) => void loadFile(file, encodingChoice), go: (to) => { setNotice(""); setFailed(false); setStep(to); },
      checked: previewDone && !previewing, checkFailed: previewFailed, recheck: () => { setNotice(""); setChecks((n) => n + 1); }, busy, failed, retry: failed && !busy && !refused.length, canRun, run: () => void runCommit(), progress,
      ready: importableCount, problems: problemRows.length, refused: refused.length > 0, list,
      questions: [...ownerQuestions.map((question): ImportQuestionV4 => ({
        id: `${question.kind}-${question.value}`, name: question.name, other: Boolean(question.email), note: t(question.email ? "im_owner_q_email_note" : "im_owner_q_no"),
        text: t(question.key, { name: question.name, props: question.count > 3 ? t("im_owner_q_props", { props: question.props, n: question.count }) : question.props, email: question.email }),
        yes: () => answer((previous) => ({ ...previous, [question.kind]: [...previous[question.kind], question.value] })), no: () => answer((previous) => ({ ...previous, other: [...previous.other, question.value] })),
      })), ...stayRows.map(stayQuestion)],
      notes: [...(openingRows ? [{ id: "import-opening-notice", text: openingNote(locale, openingRows, result), warn: true }] : []), ...(noDeposit && !result ? [{ id: "import-no-deposit", text: noDeposit, warn: true }] : []), ...leaseNotes.map((text) => ({ id: "import-lease-note", text, warn: true })),
        ...(ignored.length ? [{ id: "import-ignored-id", text: importPageCopy(locale).ignored(ignored), warn: false }] : [])],
      download: downloadProblems, result: done, imported: importable.filter((row) => !existing.has(row.line)).length, already: done.duplicateRows > 0 ? created ? t("im_dup_some", { n: done.duplicateRows }) : t("im_already") : "",
      next: brandV3 ? importPageCopy(locale).nextFee : t("im_next_fee"), again: () => { setStep(0); setTable([]); setBytes(null); setFileName(""); setServerErrors([]); },
    }} />;
  }
  return (
    <div data-testid="import-wizard">
      <div className="import-steps" aria-label={t("im_title")}>
        {steps.map((label, index) => {
          const number = index + 1;
          const done = number < stepperAt;
          const on = number === stepperAt;
          return (
            <div key={label} className={`st${on ? " on" : ""}${done ? " done" : ""}`}>
              <b>{done ? "✓" : number}</b>
              {label}
            </div>
          );
        })}
      </div>
      {notice ? (
        <div className="alert bad" data-testid="import-notice" style={{ margin: "12px 0" }}>
          {notice}
          {failed && !busy && !refused.length ? (
            <button className="btn" type="button" data-testid="import-retry" style={{ marginLeft: 12 }} onClick={() => void runCommit()}>
              {t("im_retry")}
            </button>
          ) : null}
        </div>
      ) : null}

      {step === 0 ? (
        <div className="card pad">
          <h2>{t("im_s1")}</h2>
          <p className="muted">{t("im_tpl_sub")}</p>
          <p className="small">{t("im_up_types")}</p>
          <div className="row" style={{ margin: "12px 0" }}>
            <button className="btn" type="button" data-testid="import-template-zh" onClick={() => downloadTemplate("csv")}>
              {t("im_tpl_zh")}
            </button>
            <button className="btn" type="button" data-testid="import-template-xlsx" onClick={() => downloadTemplate("xlsx")}>
              {t("im_tpl_zh")} .xlsx
            </button>
            <button
              className="btn"
              type="button"
              data-testid="import-template-en"
              onClick={() => downloadBlob("condola-import-en.csv", new Blob([csvDocument([templateHeaders("en")])], { type: "text/csv;charset=utf-8" }))}
            >
              {t("im_tpl_en")}
            </button>
          </div>
          <ul className="small">
            <li>{t("im_tpl_r1")}</li>
            <li>{t("im_tpl_r2")}</li>
            <li>{t(bills ? "im_tpl_r3_ask" : "im_tpl_r3")}</li>
            <li>{t("im_tpl_r4", { cap: 2 })}</li>
            <li>{t("im_tpl_r5")}</li>
          </ul>
          <div className="import-foot">
            <span />
            <button className="btn pri" type="button" data-testid="import-to-upload" onClick={() => setStep(1)}>
              {t("im_next_upload")}
            </button>
          </div>
        </div>
      ) : null}

      {step === 1 ? (
        <div className="card pad" data-testid="import-upload">
          <h2>{t("im_s2")}</h2>
          <p className="muted">{t("im_up_sub")}</p>
          <p className="small">{t("im_local")}</p>
          <label className="small" style={{ display: "block", marginTop: 12 }}>
            {t("im_enc")}
            <select
              className="inp"
              data-testid="import-encoding"
              value={encodingChoice}
              style={{ maxWidth: 220, marginLeft: 8 }}
              onChange={(event) => {
                const choice = event.target.value as "auto" | "utf-8" | "big5";
                setEncodingChoice(choice);
                if (bytes && fileName && !fileName.toLowerCase().endsWith(".xlsx")) {
                  const file = new File([copyBytes(bytes)], fileName);
                  void loadFile(file, choice);
                }
              }}
            >
              <option value="auto">{t("im_enc_auto")}</option>
              <option value="utf-8">UTF-8</option>
              <option value="big5">Big5 / CP950</option>
            </select>
          </label>
          <p className="small muted">{t("im_enc_hint")}</p>
          <input
            className="inp"
            data-testid="import-file"
            type="file"
            accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            style={{ marginTop: 12 }}
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void loadFile(file, encodingChoice);
            }}
          />
          {missing.length && table.length ? (
            <p className="alert bad" data-testid="import-map-missing" style={{ marginTop: 12 }}>
              {t("im_map_miss", { n: missing.length })}
            </p>
          ) : null}
          <div className="import-foot">
            <button className="btn" type="button" onClick={() => setStep(0)}>
              {t("im_s1")}
            </button>
            <span />
          </div>
        </div>
      ) : null}

      {step === 2 ? (
        <div className="card pad" data-testid="import-preview">
          <div className="import-preview-hd">
            <b>{fileName}</b>
            <button className="btn sm" type="button" data-testid="import-restart" disabled={busy} onClick={() => setStep(1)}>
              {t("im_restart")}
            </button>
            <span>
              {previewDone ? (
                <>
                  {t("im_can")}{" "}
                  <b className="import-ok" data-testid="import-ok-count">
                    {importableCount}
                  </b>{" "}
                  {t("im_unit")}、
                </>
              ) : (
                <span data-testid="import-checking">{t("im_checking")}</span>
              )}
              {previewDone ? null : "、"}
              {t("im_problem")}{" "}
              <b className="import-danger" data-testid="import-err-count">
                {problemRows.length}
              </b>{" "}
              {t("im_unit")}
            </span>
          </div>
          {ownerQuestions.map((question) => (
            <div className="alert" style={{ display: "block" }} key={`${question.kind}-${question.value}`} data-testid="import-owner-question" role="group" aria-label={question.name}>
              <p>
                {t(question.key, { name: question.name, props: question.count > 3 ? t("im_owner_q_props", { props: question.props, n: question.count }) : question.props, email: question.email })}
              </p>
              <p className="small">{t(question.email ? "im_owner_q_email_note" : "im_owner_q_no")}</p>
              <div className="row wrap" style={{ marginTop: 8 }}>
                <button
                  className="btn sm"
                  type="button"
                  data-testid="import-owner-same"
                  disabled={busy || previewing}
                  onClick={() => answer((previous) => ({ ...previous, [question.kind]: [...previous[question.kind], question.value] }))}
                >
                  {t("im_owner_q_yes")}
                </button>
                {question.email ? (
                  <button
                    className="btn sm"
                    type="button"
                    data-testid="import-owner-other"
                    disabled={busy || previewing}
                    onClick={() => answer((previous) => ({ ...previous, other: [...previous.other, question.value] }))}
                  >
                    {t("im_owner_q_other")}
                  </button>
                ) : null}
              </div>
            </div>
          ))}
          {stayRows.map(stayQuestion).map((question) => (
            <div className="alert" style={{ display: "block" }} key={question.id} data-testid="import-stay-question" role="group" aria-label={question.name}>
              <p>{question.text}</p>
              <p className="small">{question.note}</p>
              <div className="row wrap" style={{ marginTop: 8 }}>
                <button className="btn sm" type="button" data-testid="import-stay-yes" disabled={busy || previewing} onClick={question.yes}>{question.labels?.yes}</button>
                <button className="btn sm" type="button" data-testid="import-stay-no" disabled={busy || previewing} onClick={question.no}>{question.labels?.no}</button>
              </div>
            </div>
          ))}
          {previewDone && importableCount === 0 ? (
            <p className="alert" data-testid="import-nothing" role="status">
              {t("im_nothing")}
            </p>
          ) : null}
          <p className="small muted" data-testid="import-row-count">
            {refused.length ? null : <>{problems ? importPageCopy(locale).problemRows : t("im_preview_help")}{" "}</>}
            <span data-testid="import-encoding-value">{detected}</span> {t("im_rows_n", { n: Math.max(0, table.length - 1) })}
          </p>
          {openingRows ? <p className="alert warn" data-testid="import-opening-notice">{openingNote(locale, openingRows, false)}</p> : null}
          {noDeposit ? <p className="alert" data-testid="import-no-deposit">{noDeposit}</p> : null}
          {leaseNotes.map((note) => <p className="alert" key={note} data-testid="import-lease-note">{note}</p>)}
          {ignored.length ? (
            <p className="alert" data-testid="import-ignored-id">
              {importPageCopy(locale).ignored(ignored)}
            </p>
          ) : null}
          <div style={{ overflowX: "auto" }}>
            <table className="t" data-testid="import-preview-table">
              <thead>
                <tr>
                  {reasons ? <th>{t("im_source_line")}</th> : null}
                  <th>{t("im_col_status")}</th>
                  <th>{t("im_col_property")}</th>
                  <th>{t("im_col_space")}</th>
                  <th>{t("im_col_tenant")}</th>
                  <th>{t("im_col_rent")}</th>
                </tr>
              </thead>
              <tbody>
                {preview.map((row) => {
                  const bad = previewBadColumns(row);
                  const status = rowStatus(row, t, previewDone);
                  return (
                    <tr key={row.line} data-testid="import-issue-row" data-line={row.line}>
                      {reasons ? <td>{fileLine(row.line)}</td> : null}
                      <td className={status.ok ? "import-ok" : "import-warn"} style={reasons ? { whiteSpace: "normal", minWidth: 180, maxWidth: 440, overflowWrap: "anywhere" } : undefined}>
                        {reasons && !detailsEnabled && rowHasError(row) ? null : status.text}
                        {reasons ? mergeImportErrors(row.issues).map((issue, index) => (
                          <div key={`${issue.key}-${index}`}>{describeIssue(issue)}</div>
                        )) : null}
                      </td>
                      <PreviewCell
                        bad={bad.has("property")}
                        title={cellTitle(row, "property", t)}
                        text={shownCell(cellText(table, mapping, row.line, "propertyName", detailsEnabled ? rowNumbers : undefined), bad.has("property"), t("im_blank"))}
                      />
                      <PreviewCell
                        bad={bad.has("space")}
                        title={cellTitle(row, "space", t)}
                        text={shownCell(spaceText(table, mapping, row, detailsEnabled ? rowNumbers : undefined), bad.has("space"), t("im_blank"))}
                      />
                      <PreviewCell
                        bad={bad.has("tenant")}
                        title={cellTitle(row, "tenant", t)}
                        text={shownCell(cellText(table, mapping, row.line, "tenantName", detailsEnabled ? rowNumbers : undefined), bad.has("tenant"), t("im_blank"))}
                      />
                      <PreviewCell
                        bad={bad.has("rent")}
                        title={cellTitle(row, "rent", t)}
                        text={shownCell(cellText(table, mapping, row.line, "rent", detailsEnabled ? rowNumbers : undefined), bad.has("rent"), t("im_blank"))}
                      />
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {progress ? (
            <p data-testid="import-progress" role="status">
              {progress}
            </p>
          ) : null}
          <div className="import-foot">
            <button className="btn" type="button" data-testid="import-errors-csv" disabled={problemRows.length === 0} onClick={downloadProblems}>
              {t("im_dl_problems")}
            </button>
            {previewDone && openQuestions ? (
              <p className="small" data-testid="import-owner-left" role="status">{t("im_owner_q_left", { n: openQuestions })}</p>
            ) : null}
            <button className="btn pri" type="button" data-testid="import-run" disabled={busy || !canRun} onClick={() => void runCommit()}>
              {importableCount > 0 ? t("im_run", { n: importableCount }) : t("im_run_empty")}
            </button>
          </div>
        </div>
      ) : null}

      {step === 3 ? (
        <div className="card pad" data-testid="import-result">
          <h2>{t("im_res_h")}</h2>
          {openingRows ? <p className="alert warn" data-testid="import-opening-notice">{openingNote(locale, openingRows, true)}</p> : null}
          {leaseNotes.map((note) => <p className="alert" key={note} data-testid="import-lease-note">{note}</p>)}
          {ignored.length ? (
            <p className="alert" data-testid="import-ignored-id">
              {importPageCopy(locale).ignored(ignored)}
            </p>
          ) : null}
          {done.duplicateRows > 0 ? (
            <p className="alert" data-testid="import-duplicate-notice">
              {done.created.properties + done.created.units + done.created.rooms + done.created.leases + done.created.tenants + done.created.owners === 0
                ? t("im_already")
                : t("im_dup_some", { n: done.duplicateRows })}
            </p>
          ) : null}
          <Summary result={done} />
          <p>{brandV3 ? importPageCopy(locale).nextFee : t("im_next_fee")}</p>
          {serverErrors.length ? <p data-testid="import-server-errors">{t("im_err_n", { n: new Set(serverErrors.map((issue) => issue.line)).size })}</p> : null}
          <div className="row wrap" data-testid="import-result-actions" style={{ marginTop: 12 }}>
            <ImportDepositLink className="btn txt" />
            <Link className="btn" href="/m/properties" data-testid="import-go-props">
              {t("im_go_props")}
            </Link>
            <Link className="btn" href="/m/leases">
              {t("im_go_leases")}
            </Link>
            <button className="btn" type="button" data-testid="import-errors-csv" onClick={downloadProblems}>
              {t("im_dl_problems")}
            </button>
            <button
              className="btn"
              type="button"
              data-testid="import-again"
              onClick={() => {
                setStep(0);
                setTable([]);
                setBytes(null);
                setServerErrors([]);
              }}
            >
              {t("im_again")}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** One question per name in the file, and one per owner already in Condola and Email in the file. */
export function ownerQuestionsOf(rows: ParsedImportRow[]) {
  const questions = new Map<string, { kind: "file" | "saved"; value: string; key: string; name: string; props: string; count: number; email: string }>();
  for (const issue of rows.flatMap((row) => row.issues)) {
    const name = String(issue.vars?.name ?? "");
    if (issue.key === "im_e_owner_ask") questions.set(`file:${name}`, { kind: "file", value: name, key: "im_owner_q_file", name, props: "", count: 0, email: "" });
    if (issue.key === "im_e_owner_saved") {
      const props = String(issue.vars?.props ?? "");
      const email = String(issue.vars?.email ?? "");
      const value = savedAnswer(String(issue.vars?.id ?? ""), email);
      const key = `im_owner_q_saved${email ? "_email" : ""}${props ? "" : "_none"}`;
      questions.set(`saved:${value}`, { kind: "saved", value, key, name, props, count: Number(issue.vars?.count ?? 0), email });
    }
  }
  return [...questions.values()];
}

function PreviewCell({ bad, title, text }: { bad: boolean; title: string; text: string }) {
  return (
    <td className={bad ? "import-bad" : undefined} title={bad ? title : undefined} data-testid={bad ? "import-bad-cell" : undefined}>
      {text}
    </td>
  );
}

function Summary({ result }: { result: ImportResult }) {
  const t = useT();
  return (
    <div data-testid="import-summary">
      <p>
        {t("im_c_props")} <b data-testid="import-count-properties">{result.created.properties}</b>
      </p>
      <p>
        {t("im_c_units")} <b data-testid="import-count-units">{result.created.units}</b>
      </p>
      <p>
        {t("im_c_rooms")} <b>{result.created.rooms}</b>
      </p>
      <p>
        {t("im_c_owners")} <b>{result.created.owners}</b>
      </p>
      <p>
        {t("im_c_tenants")} <b data-testid="import-count-tenants">{result.created.tenants}</b>
      </p>
      <p>
        {t("im_c_leases")} <b data-testid="import-count-leases">{result.created.leases}</b>
      </p>
      <p>
        {t("im_c_vacant")} <b>{result.created.vacant}</b>
      </p>
      {result.reused.units ? <p data-testid="import-reused-units">{t("im_reused_units", { n: result.reused.units })}</p> : null}
      {result.reused.tenants ? <p data-testid="import-reused-tenants">{t("im_reused_tenants", { n: result.reused.tenants })}</p> : null}
      {result.reused.leases ? <p data-testid="import-reused-leases">{t("im_reused_leases", { n: result.reused.leases })}</p> : null}
    </div>
  );
}

function rowStatus(row: ParsedImportRow, t: ReturnType<typeof useT>, checked: boolean) {
  const error = row.issues.find((issue) => issue.severity === "error");
  if (!checked && !error) return { ok: false, text: t("im_checking") };
  if (!error && row.issues.some((issue) => issue.key === "im_row_exists")) return { ok: false, text: t("im_already") };
  const notice = row.issues.find((issue) => issue.key === IMPORT_NOTICE);
  if (!error) return { ok: true, text: notice ? `${t("im_row_ok")} · ${t(notice.key, notice.vars)}` : t("im_row_ok") };
  const field = String(error.vars?.f ?? "");
  if (error.key === "im_e_req" && (field === "月租" || field === "Rent")) return { ok: false, text: t("im_rent_blank") };
  return { ok: false, text: t("im_row_bad", { reason: t(error.key, error.vars) }) };
}

function cellTitle(row: ParsedImportRow, column: PreviewColumn, t: ReturnType<typeof useT>) {
  const issue = row.issues.find((item) => item.severity === "error" && issuePreviewColumns(item).includes(column));
  if (!issue) return t("im_cell_required");
  if (issue.key === "im_e_req") return t("im_cell_required");
  return t(issue.key, issue.vars);
}

function cellText(
  table: string[][],
  mapping: ReturnType<typeof matchColumns> | null,
  line: number,
  field: (typeof IMPORT_FIELDS)[number],
  rowNumbers?: number[],
) {
  if (!mapping) return "";
  const index = mapping[field];
  if (index === null || index === undefined) return "";
  return String(table[rowNumbers ? rowNumbers.indexOf(line) : line - 1]?.[index] ?? "").trim();
}

function spaceText(table: string[][], mapping: ReturnType<typeof matchColumns> | null, row: ParsedImportRow, rowNumbers?: number[]) {
  return [cellText(table, mapping, row.line, "unitLabel", rowNumbers), cellText(table, mapping, row.line, "roomLabel", rowNumbers)].filter(Boolean).join(" ");
}

function shownCell(value: string, bad: boolean, blankLabel: string) {
  if (!value && bad) return blankLabel;
  return value;
}

function requestRows(rows: ParsedImportRow[]): ImportRequestRow[] {
  return rows.map((row) => ({
    line: row.line,
    propertyName: row.propertyName,
    address: row.address,
    ownerName: row.ownerName,
    ownerEmail: row.ownerEmail ?? "",
    rentalMode: row.kind === "room" ? "分租" : "整層",
    unitLabel: row.unitLabel,
    roomLabel: row.roomLabel ?? "",
    roomType: row.roomType,
    area: row.area === null ? "" : String(row.area),
    rent: String(row.rentMajor),
    tenantName: row.tenantName ?? "",
    tenantPhone: row.tenantPhone ?? "",
    tenantEmail: row.tenantEmail ?? "",
    startDate: row.startDate ?? "",
    endDate: row.endDate ?? "",
    deposit: row.lease ? String(row.depositMajor) : "",
    dueDay: row.dueDay === null ? "" : String(row.dueDay),
    electricity: row.electricity ?? "",
    rate: row.rate === null ? "" : String(row.rate),
    billKwh: row.billKwh === null ? "" : String(row.billKwh),
    billAmount: row.billAmountMinor === null ? "" : String(row.billAmountMinor / 100),
    depositReason: row.depositReason ?? "",
    rateReason: row.rateReason ?? "",
    notes: row.notes ?? "",
  }));
}

async function postPreview(fileName: string, rows: ImportRequestRow[], sameOwners: SameOwners) {
  const response = await fetch("/api/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "preview", fileName, rows, sameOwners }),
  });
  const body = (await response.json()) as { issues?: ImportIssue[]; error?: string; vars?: Record<string, string | number> };
  if (!response.ok) throw body;
  return body.issues ?? [];
}

async function postImport(
  mode: "commit",
  fileName: string,
  rows: ImportRequestRow[],
  sameOwners: SameOwners,
  onProgress: (done: number, total: number) => void,
): Promise<ImportResult> {
  const response = await fetch("/api/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode, fileName, rows, sameOwners }),
  });
  if (!response.ok || !response.body) {
    const body = await response.json().catch(() => ({ error: "im_none" }));
    throw body;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let result: ImportResult | null = null;
  const consume = (line: string) => {
    if (!line.trim()) return;
    const event = JSON.parse(line) as {
      type?: string;
      done?: number;
      total?: number;
      result?: ImportResult;
      error?: string;
    };
    if (event.type === "progress" && typeof event.done === "number" && typeof event.total === "number") {
      onProgress(event.done, event.total);
      return;
    }
    if (event.type === "result" && event.result) {
      result = event.result;
      return;
    }
    if (event.type === "error") throw event;
  };
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) consume(line);
  }
  buffer += decoder.decode();
  if (buffer.trim()) consume(buffer);
  if (!result) throw { error: "im_none" };
  return result;
}

function messageFrom(t: ReturnType<typeof useT>, error: unknown) {
  if (error && typeof error === "object" && "error" in error) {
    const body = error as { error?: string; vars?: Record<string, string | number> };
    if (body.error) return t(body.error, body.vars);
  }
  return t("i_generic");
}

function copyBytes(bytes: Uint8Array) {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function downloadBlob(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}
