import { dictionary, type Locale, type T } from "@/i18n";
import type { PdfBlock, PdfDocument, PdfRow } from "@/lib/pdf-document";
import { formatDate } from "@/server/format";
import { CALC_S1_POLICY } from "./statement-offsets";
import { isS3Statement, s3StatementRows, moneyLabel, ownerSettlementBig, shownMinor, statementPeriodNetBig, statementSignedMoney } from "@/server/statement-format";
import { withCorrectionRow, type CorrectionNote } from "./correction-notes";
import { statementGroups, sumName } from "./statement-groups";
import { settledNotes, type SettledLine, type SettledNotes } from "@/i18n/lanes/brand-v3-settled-report";
import { renderOfficialLease } from "@/server/official-lease";
import { can } from "@/server/perms";
import type { CalendarMode, Session } from "@/server/types";

export function canDownloadLeasePdf(session: Session) {
  if (session.kind === "tenant") return true;
  if (session.kind === "staff") return can(session, "props.view");
  return false;
}

export function canDownloadStatementPdf(session: Session) {
  if (session.kind === "owner") return true;
  if (session.kind === "staff") return can(session, "stmt.view");
  return false;
}

export type LeasePdfSource = {
  id: string;
  orgId: string;
  documentSha256: string | null;
  currency: string;
  rentMinor: number;
  depositMinor: number;
  depositMonths: string | null;
  depositOverrideReason: string | null;
  dueDay: number;
  rentFrequency: string;
  startDate: string;
  endDate: string | null;
  place: string;
  tenant: string;
  ownerName: string | null;
  address: unknown;
  addressDisplay: string;
  floor: string | null;
  roomLabel: string | null;
  scope: "whole" | "partial";
  electricityMethod: string | null;
  ratePerKwh: string | null;
  bankName: string | null;
};

export type StatementPdfLine<T = number> = { lineType: string; description: string | null; amount: T; date?: string | null; due?: string; correction?: CorrectionNote; ownerPart?: boolean } & SettledLine;

export type StatementPdfSource<T = number> = {
  id: string;
  orgId: string;
  ownerName: string;
  periodStart: string;
  periodEnd: string;
  currency: string;
  opening: T;
  rent: T;
  directRent?: T | null;
  prepayDraws?: T;
  deposit?: T | null;
  calculationPolicy?: string | null;
  feeKind?: string | null;
  feePercentBp?: string | null;
  feeHybridMode?: string | null;
  feeFixedMinor?: string | null;
  feeLimited?: boolean | null;
  /** MGT-236-AC12 and AC15: what came back of an earlier fee, and what the sentences below the rows say. */
  feeReturned?: string | null; settledOpen?: SettledNotes["settledOpen"]; settledTaken?: SettledNotes["settledTaken"];
  /** Brand 3.0: the rows stand under headings. */
  headings?: boolean;
  other: T;
  fee: T;
  expenses: T;
  payouts: T;
  closing: T;
  lines: StatementPdfLine<T>[];
  addresses: string[];
  audience: "owner" | "staff";
};

export function buildLeasePdf(source: LeasePdfSource, t: T): PdfDocument {
  const rendered = renderOfficialLease({
    tenantName: source.tenant,
    ownerName: source.ownerName,
    address: source.address,
    addressDisplay: source.addressDisplay,
    floor: source.floor,
    roomLabel: source.roomLabel,
    scope: source.scope,
    startDate: source.startDate,
    endDate: source.endDate,
    rentMinor: source.rentMinor,
    rentFrequency: source.rentFrequency,
    dueDay: source.dueDay,
    depositMinor: source.depositMinor,
    depositMonths: source.depositMonths,
    electricityMethod: source.electricityMethod,
    ratePerKwh: source.ratePerKwh,
    bankName: source.bankName,
    // bank_accounts has no holder column. Do not copy the 屋主 name into 戶名.
    accountHolder: null,
  });
  const preface = [t("pdf_paper_note")];
  if (source.depositOverrideReason) preface.push(`${t("pdf_deposit_reason")}：${source.depositOverrideReason}`);
  const hash = source.documentSha256?.trim() || "";
  return {
    filename: "lease.pdf",
    title: "住宅租賃契約書範本",
    subtitle: source.place,
    blocks: [
      { kind: "text", heading: "", lines: preface },
      { kind: "text", heading: "", lines: rendered.text.split("\n") },
    ],
    footerLabel: hash ? t("pdf_hash_label") : t("pdf_hash_missing"),
    footerHash: hash,
  };
}

export function buildStatementPdf(source: StatementPdfSource<number | string | bigint>, locale: Locale, calendar: CalendarMode, t: T): PdfDocument {
  const dict = dictionary(locale);
  const money = (minor: bigint) => moneyLabel(minor, source.currency, locale);
  const signed = (minor: bigint) => statementSignedMoney(minor, source.currency, locale);
  const s3 = isS3Statement(source.calculationPolicy), headings = source.headings === true;
  const expenseMoney = s3 || source.calculationPolicy === CALC_S1_POLICY ? signed : money;
  // MGT-213-AC6. An older calculation outside Brand 3.0 stays as it was.
  const shown = (key: string, minor: number | string | bigint, was: (value: bigint) => string) => s3 || headings ? signed(shownMinor(key, minor)) : was(BigInt(minor));
  const blocks: PdfBlock[] = [];
  const addresses = source.addresses.map((address) => address.trim()).filter(Boolean);
  if (addresses.length) {
    blocks.push({ kind: "text", heading: "", lines: addresses.map((address) => `${t("i_address")}：${address}`) });
  }
  if (s3) {
    const rows = s3StatementRows(source, locale).map(line => ({ label: line.label, value: line.amount }));
    blocks.push({ kind: "rows", heading: "", rows });
  } else {
    const figures = ownerSettlementBig(source);
    const periodNet = statementPeriodNetBig(figures);
    const directRent = BigInt(source.directRent ?? 0);
    const rows: PdfRow[] = [
      { label: t("i_stmt_opening"), value: signed(figures.opening) },
      { label: t(headings ? sumName("i_rent_received") : "i_rent_received"), value: money(figures.rent) },
      ...(directRent !== BigInt(0) ? [{ label: t("i_stmt_direct_rent"), value: signed(directRent) }] : []),
      { label: t("i_other_income"), value: money(figures.other) },
      { label: t("i_fee"), value: shown("management_fee", figures.fee, money) },
      { label: t(headings ? sumName("i_expenses") : "i_expenses"), value: shown("expenses", figures.expenses, expenseMoney) },
    ];
    if (figures.payouts !== BigInt(0)) {
      rows.push({ label: t("i_payouts"), value: shown("payouts", figures.payouts, signed) });
    }
    if (periodNet < 0) {
      rows.push({ label: t("owner_owes"), value: signed(periodNet) });
    } else {
      rows.push({ label: t("i_net_owner"), value: money(periodNet) });
    }
    rows.push({ label: t("i_stmt_closing"), value: signed(figures.closing) });
    blocks.push({ kind: "rows", heading: "", rows });
    blocks.push({
      kind: "text",
      heading: "",
      lines: [
        t("i_stmt_formula", {
          opening: signed(figures.opening),
          net: signed(periodNet),
          closing: signed(figures.closing),
        }),
      ],
    });
    if (periodNet < 0) {
      blocks.push({
        kind: "text",
        heading: "",
        lines: [t("i_stmt_negative", { amount: signed(periodNet) })],
      });
    }
  }
  if (source.deposit && BigInt(source.deposit) !== BigInt(0)) {
    blocks.push({ kind: "text", heading: "", lines: [t("i_deposit_separate", { amount: signed(BigInt(source.deposit)) })] });
  }
  // MGT-213-AC1: Brand 3.0 has the headings and rows of the report on screen; 2.0 keeps its one list.
  const visibleLines = withCorrectionRow(source.lines.filter(line => line.correction || line.lineType !== "expense" || BigInt(line.amount) !== BigInt(0))
    .map(line => ({ ...line, amount: String(line.amount) })), source.currency, locale);
  if (headings) for (const group of statementGroups(source.lines.map(line => ({ ...line, line_type: line.lineType, amount: String(line.amount) })), source, locale)) {
    blocks.push({
      kind: "rows",
      heading: group.heading,
      // A note may have several lines. A row is one text, and the drawing leaves line breaks out, so they are spaces here.
      rows: group.rows.map(row => ({ ...row, label: row.label.replace(/\s*\n\s*/g, " ") })).map(row => ({
        label: row.date ? `${row.label} · ${formatDate(row.date, locale, calendar, dict)}` : row.label,
        value: signed(shownMinor(group.key, row.amount)),
        ...(row.under || row.notes?.length ? { note: [row.under, ...row.notes ?? []].filter(Boolean).join(locale === "en" ? " " : "") } : {}),
      })),
    });
  } else if (visibleLines.length) {
    blocks.push({
      kind: "rows",
      heading: t("pdf_lines"),
      rows: visibleLines.map((line) => ({
        label: line.description || t("i_expenses"),
        value: shown(line.lineType, line.amount, line.lineType === "expense" ? expenseMoney : money),
        ...(line.notes?.length ? { note: line.notes.join(locale === "en" ? " " : "") } : {}),
      })),
    });
  }
  const corrected = settledNotes(source, signed, locale);
  if (corrected.length) blocks.push({ kind: "text", heading: "", lines: corrected });
  const notes = [t("i_actor")];
  if (source.audience === "staff") notes.push(t("i_einvoice"));
  blocks.push({ kind: "text", heading: "", lines: notes });
  const period = `${formatDate(source.periodStart, locale, calendar, dict)} - ${formatDate(source.periodEnd, locale, calendar, dict)}`;
  return {
    filename: "owner-statement.pdf",
    title: t("pdf_statement_title"),
    subtitle: `${source.ownerName} · ${period}`,
    blocks,
    footerLabel: t("i_period"),
    footerHash: `${source.periodStart}/${source.periodEnd}`,
  };
}
