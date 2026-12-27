import type { Client } from "pg";
import { ownerFeeCopy, ownerFeeSetting } from "../i18n/lanes/brand-v3-owner-fee";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { brandV3EnabledForOrg } from "./brand-v3";
import { maybe, one, tx } from "./db";
import { FlowError } from "./errors";
import { addMonth, amountText, feeMonths, feeRuleInForceSql, parseOwnerFee, percentText, type FeeField, type OwnerFeeInput, type OwnerFeeKind, type OwnerFeeProblem } from "./owner-fee-rules";
import { lockOwnerMonths } from "./owner-open-month";
import { assertPerm } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

export type OwnerFeeView = {
  name: string; canEdit: boolean; currency: string;
  /** What next month's report will use; null is "not set". `kind` null is a rule this page can't express: only its name shows. */
  setting: { kind: OwnerFeeKind | null; percent: string; amount: string; label: string } | null;
  /** The month the setting starts with, when this month's report still uses another one. */
  startsLater: string | null;
  /** Null: nothing issued with a setting yet, so a choice counts for every report that isn't issued. */
  months: string[] | null;
  /** For months before the last issued report: the last month a choice starting there counts for. */
  lastMonth?: Record<string, string>;
};
export type OwnerFeeRead = { state: "ready"; view: OwnerFeeView } | { state: "missing" };
export type OwnerFeeSaved = { ok: true } | { ok: false; reason: OwnerFeeProblem | "month"; fields?: FeeField[] };

const nativeAdmin = (session: Session) => session.kind === "staff" && session.role === "admin" && session.customRole?.assigned !== true;

type Facts = { name: string; currency: string; minor_unit: number; this_month: string; charged: boolean; last_issued: string | null };
const facts = (client: Client, session: Session, ownerId: string) => maybe<Facts>(client, `SELECT c.display_name AS name, u.code AS currency, u.minor_unit,
      to_char(now() AT TIME ZONE o.timezone,'YYYY-MM') AS this_month,
      EXISTS (SELECT 1 FROM owner_statements s WHERE s.org_id=c.org_id AND s.owner_contact_id=c.id AND s.status='issued'
               AND s.fee_rule_snapshot->>'kind' IS NOT NULL) AS charged,
      (SELECT to_char(max(s.period_start),'YYYY-MM') FROM owner_statements s
        WHERE s.org_id=c.org_id AND s.owner_contact_id=c.id AND s.status='issued') AS last_issued
    FROM contacts c JOIN organizations o ON o.id=c.org_id
    JOIN currencies u ON u.code=coalesce((SELECT p.currency FROM property_owners po JOIN properties p ON p.org_id=po.org_id AND p.id=po.property_id
        WHERE po.org_id=c.org_id AND po.owner_contact_id=c.id ORDER BY po.effective_to DESC NULLS FIRST, po.effective_from DESC, po.id LIMIT 1), o.default_currency)
   WHERE c.org_id=$1 AND c.id=$2 AND c.is_owner AND c.archived_at IS NULL`, [session.orgId, ownerId]);

type Gap = { month: string; until: string; replaces: string | null };
/** Up to the last issued report: months the owner had a property, without a report, and without a rule or with one no report has
 * used yet (`replaces`), so a mistyped choice can be corrected. `until` is the next month with another rule: a choice stops there
 * and changes no other setting. At most ten years back. */
const gapsBefore = async (client: Client, orgId: string, ownerId: string, currency: string, lastIssued: string) => (await client.query<Gap>(`WITH months AS (
    SELECT generate_series(greatest(date_trunc('month', min(effective_from)), ($4||'-01')::date - interval '10 years'), ($4||'-01')::date, interval '1 month')::date AS first
      FROM property_owners WHERE org_id=$1 AND owner_contact_id=$2
  ), unused AS (
    SELECT a.id FROM management_agreements a WHERE a.org_id=$1 AND a.owner_contact_id=$2 AND a.property_id IS NULL
       AND a.effective_to <= (($4||'-01')::date + interval '1 month')::date
       AND NOT EXISTS (SELECT 1 FROM owner_statements s WHERE s.org_id=$1 AND s.owner_contact_id=$2 AND s.status='issued'
         AND s.fee_rule_snapshot->>'kind' IS NOT NULL AND s.period_end >= a.effective_from AND s.period_end < a.effective_to)
  ), state AS (
    SELECT m.first, (SELECT ma.id ${feeRuleInForceSql("$1", "$2", "(m.first + interval '1 month - 1 day')::date", "$3")}) AS rule,
      EXISTS (SELECT 1 FROM owner_statements s WHERE s.org_id=$1 AND s.owner_contact_id=$2 AND s.period_start=m.first AND s.status IN ('draft','issued')) AS made,
      EXISTS (SELECT 1 FROM property_owners po WHERE po.org_id=$1 AND po.owner_contact_id=$2
               AND po.effective_from < m.first + interval '1 month' AND (po.effective_to IS NULL OR po.effective_to > m.first)) AS owned
      FROM months m
  ) SELECT to_char(s.first,'YYYY-MM') AS month,
      to_char(coalesce((SELECT min(later.first) FROM state later WHERE later.first > s.first AND later.rule IS NOT NULL
        AND later.rule IS DISTINCT FROM s.rule), ($4||'-01')::date + interval '1 month'),'YYYY-MM') AS until, s.rule::text AS replaces
    FROM state s WHERE s.owned AND NOT s.made AND (s.rule IS NULL OR s.rule IN (SELECT id FROM unused)) ORDER BY s.first`, [orgId, ownerId, currency, lastIssued])).rows;
/** Null until a report was issued with a setting; then the months a choice can start with (MGT-197-AC4). */
async function startMonths(client: Client, orgId: string, ownerId: string, row: Facts) {
  if (!row.charged || !row.last_issued) return null;
  const gaps = await gapsBefore(client, orgId, ownerId, row.currency, row.last_issued);
  const lastMonth = Object.fromEntries(gaps.map(gap => [gap.month, gaps.filter(({ month }) => month < gap.until).at(-1)!.month]));
  return { gaps, lastMonth, months: [...gaps.map(gap => gap.month), ...feeMonths(row.last_issued, row.this_month)] };
}

type InForce = { agreement: string; from: string; kind: string; hybrid_mode: string | null; percent_bp: number | null; fixed: string | null; name: string };
const inForce = (client: Client, orgId: string, ownerId: string, month: string, currency: string) => maybe<InForce>(client,
  `SELECT ma.id::text AS agreement, to_char(ma.effective_from,'YYYY-MM') AS "from", fr.kind::text, fr.hybrid_mode::text, fr.percent_bp, fr.fixed_amount_minor::text AS fixed, fr.name
   ${feeRuleInForceSql("$1", "$2", "(($3||'-01')::date + interval '1 month - 1 day')::date", "$4")}`, [orgId, ownerId, month, currency]);

export async function readOwnerFee(session: Session, ownerId: string): Promise<OwnerFeeRead> {
  session = await guardEffectiveSession(session, "stmt.view");
  assertPerm(session, "stmt.view");
  if (!isUuid(ownerId)) return { state: "missing" };
  return tx(session.userId, (client) => withEffectiveAuthority(client, session, "stmt.view", async () => {
    const row = await facts(client, session, ownerId);
    if (!row) return { state: "missing" as const };
    const start = await startMonths(client, session.orgId, ownerId, row);
    const now = await inForce(client, session.orgId, ownerId, row.this_month, row.currency);
    const next = await inForce(client, session.orgId, ownerId, addMonth(row.this_month), row.currency);
    const kind: OwnerFeeKind | null = next?.kind === "percent" ? "percent"
      : next?.kind === "fixed" ? (next.fixed === "0" ? "none" : "fixed")
      : next?.kind === "hybrid" && next.hybrid_mode === "fixed_plus_percent" ? "both" : null;
    return { state: "ready" as const, view: {
      name: row.name, canEdit: nativeAdmin(session), currency: row.currency, months: start?.months ?? null, lastMonth: start?.lastMonth,
      setting: next && { kind, label: next.name,
        percent: kind === "percent" || kind === "both" ? percentText(next.percent_bp ?? 0) : "", amount: kind === "fixed" || kind === "both" ? amountText(next.fixed ?? "0", row.minor_unit) : "" },
      startsLater: next && next.agreement !== now?.agreement ? next.from : null,
    } };
  }), { orgId: session.orgId, environment: session.environment }, { isolation: "repeatable read", readOnly: true });
}

/**
 * MGT-197-AC4. Until a report has been issued with a setting, the choice counts for every report that isn't issued, earlier
 * months too. After that it starts with the chosen month; one before the last report fills only the gap up to
 * the next rule, and can be corrected until a report uses it. An issued report keeps its own copy of the rule and never changes.
 */
export async function saveOwnerFee(session: Session, input: OwnerFeeInput & { ownerId: string; month?: string }): Promise<OwnerFeeSaved> {
  session = await guardEffectiveSession(session, "settings.edit");
  if (!nativeAdmin(session)) throw new FlowError("errors.forbidden");
  if (!isUuid(input.ownerId) || !(await brandV3EnabledForOrg(session.orgId))) throw new FlowError("errors.notFound");
  return tx(session.userId, (client) => withEffectiveAuthority(client, session, "settings.edit", async () => {
    // Issuing a report takes the same lock, so no report can be issued between this check and the change.
    await lockOwnerMonths(client, session.orgId);
    const row = await facts(client, session, input.ownerId);
    if (!row) throw new FlowError("errors.notFound");
    const parsed = parseOwnerFee(input, row.minor_unit);
    if (!parsed.ok) return { ok: false as const, reason: parsed.problem, ...(parsed.fields && { fields: parsed.fields }) };
    const allowed = await startMonths(client, session.orgId, input.ownerId, row);
    if (allowed && !allowed.months.includes(input.month ?? "")) return { ok: false as const, reason: "month" as const };
    const gap = allowed?.gaps.find(({ month }) => month === input.month);
    const from = allowed ? `${input.month}-01` : "2000-01-01", { kind, percentBp, amountMinor } = parsed.value;
    const copy = ownerFeeCopy("zh-TW");
    const amount = amountMinor === null ? "" : `${row.currency} ${amountText(amountMinor, row.minor_unit)}`;
    const label = kind === "none" ? copy.none : kind === "percent" ? `${copy.percent} ${percentText(percentBp!)}%`
      : kind === "both" ? ownerFeeSetting("zh-TW", percentText(percentBp!), amount) : `${copy.fixed} ${amount}`;
    // For an earlier month only the unused row it corrects; otherwise everything from that month on.
    const scope = gap ? [gap.replaces] : null;
    await client.query(`DELETE FROM management_agreements WHERE org_id=$1 AND owner_contact_id=$2 AND ($3::boolean OR effective_from >= $4::date)
      AND ($5::uuid[] IS NULL OR id=ANY($5::uuid[]))`, [session.orgId, input.ownerId, !allowed, from, scope]);
    await client.query(`UPDATE management_agreements SET effective_to=$3::date WHERE org_id=$1 AND owner_contact_id=$2
      AND (effective_to IS NULL OR effective_to > $3::date) AND ($4::uuid[] IS NULL OR id=ANY($4::uuid[]))`, [session.orgId, input.ownerId, from, scope]);
    // Archived from the start: it belongs to this owner's agreement and is never one of the company's rules, which 2.0 links to new owners.
    const rule = await one<{ id: string }>(client, `INSERT INTO fee_rules(org_id,name,purpose,kind,basis,currency,percent_bp,fixed_amount_minor,hybrid_mode,archived_at)
      VALUES($1,$2,'management_fee',$3::fee_rule_kind,$4::fee_basis,$5,$6,$7,$8::hybrid_mode,now()) RETURNING id::text`,
      [session.orgId, label, kind === "both" ? "hybrid" : kind === "percent" ? "percent" : "fixed", percentBp === null ? "flat" : "collected_rent",
        row.currency, percentBp, kind === "none" ? "0" : amountMinor, kind === "both" ? "fixed_plus_percent" : null]);
    await client.query("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from,effective_to) VALUES($1,$2,$3,$4::date,$5::date)",
      [session.orgId, input.ownerId, rule.id, from, gap ? `${gap.until}-01` : null]);
    return { ok: true as const };
  }), { orgId: session.orgId, environment: session.environment });
}
