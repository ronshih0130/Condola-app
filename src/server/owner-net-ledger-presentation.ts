import { makeT } from "@/i18n";
import { ownerActorLabel } from "@/i18n/lanes/brand-v3-owner-payment";
import { contextInstant } from "@/lib/notification-context";
import { formatInZone } from "./time";
import { combinedFeeLabel } from "./statement-groups";
import { costName, isS3Statement, s3StatementRows, shownMinor } from "./statement-format";
import { computeOwnerNet, reconcileSnapshot } from "./owner-net-ledger-rules";
import type { ownerNetLedgerView } from "./owner-net-ledger";

type Ledger = NonNullable<Awaited<ReturnType<typeof ownerNetLedgerView>>>;
export type LedgerPanelLine = { key: string; label?: string; amount: string; affectsBalance: boolean };
export type LedgerBreakdown = { lines: LedgerPanelLine[]; net: string | null; negative: boolean; reconciles: boolean; hasDirectRent: boolean };
export type LedgerPanelView = {
  statementId: string;
  latest: (LedgerBreakdown & { versionNo: number }) | null;
  versions: Array<{ id: string | null; versionNo: number; createdAt: string; actor: string | null; reason: string | null; breakdown: LedgerBreakdown | null; deposit?: string; items?: { label: string; amount: string }[] }>;
  latestVersionId: string | null;
  canRecord: boolean;
  deliveries: Array<{ id: string; versionNo: number; result: string; createdAt: string }> | null;
};

/** Integer minor units → grouped major-unit text. BigInt only; never Number. */
export function formatLedgerMinor(value: bigint, currency: string, minorUnit: number, locale: string): string {
  if (!Number.isInteger(minorUnit) || minorUnit < 0 || minorUnit > 4) throw new TypeError("Invalid minor unit");
  const negative = value < BigInt(0), digits = (negative ? -value : value).toString().padStart(minorUnit + 1, "0");
  const whole = minorUnit ? digits.slice(0, -minorUnit) : digits, fraction = minorUnit ? digits.slice(-minorUnit) : "";
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const code = currency.trim().toUpperCase();
  const body = code === "TWD" && (!fraction || /^0+$/.test(fraction)) ? `NT$${grouped}` : `${code} ${grouped}${fraction ? `.${fraction}` : ""}`;
  void locale;
  return negative ? `−${body}` : body;
}

/** PostgreSQL timestamptz text includes microseconds and may have a short offset. */
export function statementHistoryTime(value: string | null, timezone: string) {
  const instant = value && contextInstant(value);
  if (!instant || !timezone) return "—";
  try {
    return formatInZone(instant, timezone);
  } catch {
    return "—";
  }
}

/** Original statement row = version 1; later versions come from the B-014 history. `headings`: the report beside it is Brand 3.0's.
 * An older calculation elsewhere keeps its amounts without the signs of MGT-213-AC6, as the document beside it does. */
export function ledgerPanelView(ledger: Ledger, input: { statementId: string; locale: string; headings?: boolean }): LedgerPanelView {
  const fmt = (v: bigint) => formatLedgerMinor(v, ledger.currency, ledger.minorUnit, input.locale);
  const original = ledger.original;
  const shown = (snapshot: unknown, key: string, minor: bigint | string) => {
    const policy = (snapshot as { calculation_policy?: string } | null | undefined)?.calculation_policy;
    return fmt(input.headings || isS3Statement(policy) ? shownMinor(key, minor) : BigInt(minor));
  };
  const breakdown = (snapshot: unknown): LedgerBreakdown | null => {
    if (!reconcileSnapshot(snapshot)) return null;
    const s = snapshot as Record<string, string>, n = (k: string) => BigInt(s[k]);
    // Each correction selects its own layout, independently of the base issue.
    if (isS3Statement(s.calculation_policy)) {
      const lines = s3StatementRows({
        currency: ledger.currency, opening: s.opening_minor, rent: s.company_rent_minor, other: s.other_income_minor,
        directRent: s.direct_rent_minor, fee: s.management_fee_minor, expenses: s.expenses_minor,
        prepayDraws: s.prepay_draws_minor, payouts: s.payouts_minor, closing: s.closing_minor,
      }, input.locale === "zh-TW" ? "zh-TW" : "en");
      return { lines, net: null, negative: false, reconciles: true, hasDirectRent: n("direct_rent_minor") !== BigInt(0) };
    }
    const result = computeOwnerNet({
      opening: n("opening_minor"), companyRent: n("company_rent_minor"), directRent: n("direct_rent_minor"),
      otherIncome: n("other_income_minor"), managementFee: n("management_fee_minor"), expenses: n("expenses_minor"),
      payouts: n("payouts_minor"), prepayDraws: n("prepay_draws_minor"),
    });
    return {
      lines: result.lines.map((l) => ({ key: l.key, amount: shown(snapshot, l.key, l.amountMinor), affectsBalance: l.affectsBalance })),
      // 「本期淨額為負」 describes the period net, not the closing balance.
      net: fmt(result.net), negative: result.net < BigInt(0), reconciles: result.closing === n("closing_minor"),
      hasDirectRent: n("direct_rent_minor") !== BigInt(0),
    };
  };
  // OWN-38-AC7: keep staff labels name-only. Null lets the panel localize the fallback.
  const actorLabel = (role: string | null, name: string | null) => {
    if (!role || !name?.trim()) return null;
    return ledger.staff ? name : ownerActorLabel(role, name, input.locale === "zh-TW" ? "zh-TW" : "en");
  };
  const time = (value: string | null) => statementHistoryTime(value, ledger.timezone);
  const items = ({ lines, feeTerms, snapshot }: Pick<Ledger["original"], "lines" | "feeTerms"> & { snapshot?: unknown }) => {
    const locale = input.locale === "zh-TW" ? "zh-TW" : "en";
    const both = input.headings && feeTerms ? combinedFeeLabel({ ...feeTerms, currency: ledger.currency }, locale) : null;
    return lines?.map(line => ({
      label: line.line_type === "management_fee" && both ? both : costName(line.description ?? "—", line, locale),
      amount: shown(snapshot, line.line_type, line.amount),
    }));
  };
  const deposit = (value?: string | null) => value && BigInt(value) !== BigInt(0)
    ? makeT(input.locale === "zh-TW" ? "zh-TW" : "en")("i_deposit_separate", { amount: fmt(BigInt(value)) })
    : undefined;
  const latestBreakdown = ledger.latest ? breakdown(ledger.latest.snapshot) : null;
  const byId = new Map(ledger.versions.map((v) => [v.id, v.version_no]));
  return {
    statementId: input.statementId,
    latest: ledger.latest && latestBreakdown ? { ...latestBreakdown, versionNo: ledger.latest.version_no } : null,
    latestVersionId: ledger.latest?.id ?? null,
    versions: [
      { id: null, versionNo: 1, createdAt: time(original.issuedAt), actor: actorLabel(original.issuedByRole, original.issuedBy), reason: null, breakdown: breakdown(original.snapshot), items: items(original), deposit: deposit(original.deposit) },
      ...[...ledger.versions].sort((a, b) => a.version_no - b.version_no).map((v) => ({
        id: v.id, versionNo: v.version_no, createdAt: time(v.created_at), actor: actorLabel(v.actor_role, v.actor_name), reason: v.reason, breakdown: breakdown(v.snapshot), items: items(v), deposit: deposit(v.deposit),
      })),
    ],
    canRecord: ledger.canRecord,
    deliveries: ledger.deliveries?.map((d) => ({ id: d.id, versionNo: d.version_id ? byId.get(d.version_id) ?? 0 : 1, result: d.result, createdAt: time(d.created_at) })) ?? null,
  };
}
