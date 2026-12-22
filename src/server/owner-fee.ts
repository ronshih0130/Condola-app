import type { Client } from "pg";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { brandV3EnabledForOrg } from "./brand-v3";
import { maybe, one, tx } from "./db";
import { FlowError } from "./errors";
import { addMonth, amountText, feeMonths, feeRuleInForceSql, parseOwnerFee, percentText, type OwnerFeeInput, type OwnerFeeKind, type OwnerFeeProblem } from "./owner-fee-rules";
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
};
export type OwnerFeeRead = { state: "ready"; view: OwnerFeeView } | { state: "missing" };
export type OwnerFeeSaved = { ok: true } | { ok: false; reason: OwnerFeeProblem | "month" };

const nativeAdmin = (session: Session) => session.kind === "staff" && session.role === "admin" && !session.customRole;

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
const months = (row: Facts) => row.charged && row.last_issued ? feeMonths(row.last_issued, row.this_month) : null;

type InForce = { agreement: string; from: string; kind: string; percent_bp: number | null; fixed: string | null; name: string };
const inForce = (client: Client, orgId: string, ownerId: string, month: string) => maybe<InForce>(client,
  `SELECT ma.id::text AS agreement, to_char(ma.effective_from,'YYYY-MM') AS "from", fr.kind::text, fr.percent_bp, fr.fixed_amount_minor::text AS fixed, fr.name
   ${feeRuleInForceSql("$1", "$2", "(($3||'-01')::date + interval '1 month - 1 day')::date")}`, [orgId, ownerId, month]);

export async function readOwnerFee(session: Session, ownerId: string): Promise<OwnerFeeRead> {
  session = await guardEffectiveSession(session, "stmt.view");
  assertPerm(session, "stmt.view");
  if (!isUuid(ownerId)) return { state: "missing" };
  return tx(session.userId, (client) => withEffectiveAuthority(client, session, "stmt.view", async () => {
    const row = await facts(client, session, ownerId);
    if (!row) return { state: "missing" as const };
    const now = await inForce(client, session.orgId, ownerId, row.this_month);
    const next = await inForce(client, session.orgId, ownerId, addMonth(row.this_month));
    const kind = next?.kind === "percent" ? "percent" as const : next?.kind === "fixed" ? (next.fixed === "0" ? "none" as const : "fixed" as const) : null;
    return { state: "ready" as const, view: {
      name: row.name, canEdit: nativeAdmin(session), currency: row.currency, months: months(row),
      setting: next && { kind, label: next.name,
        percent: kind === "percent" ? percentText(next.percent_bp ?? 0) : "", amount: kind === "fixed" ? amountText(next.fixed ?? "0", row.minor_unit) : "" },
      startsLater: next && next.agreement !== now?.agreement ? next.from : null,
    } };
  }), { orgId: session.orgId, environment: session.environment }, { isolation: "repeatable read", readOnly: true });
}

/**
 * MGT-197-AC4. Until a report has been issued with a setting, the choice counts for every report that isn't issued, earlier
 * months too. After that it starts with the chosen month. An issued report keeps its own copy of the rule and never changes.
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
    if (!parsed.ok) return { ok: false as const, reason: parsed.problem };
    const allowed = months(row);
    if (allowed && !allowed.includes(input.month ?? "")) return { ok: false as const, reason: "month" as const };
    const from = allowed ? `${input.month}-01` : "2000-01-01", { kind, percentBp, amountMinor } = parsed.value;
    const label = kind === "none" ? "不收管理費" : kind === "percent" ? `租金百分比 ${percentText(percentBp!)}%` : `固定金額 ${row.currency} ${amountText(amountMinor!, row.minor_unit)}`;
    await client.query("DELETE FROM management_agreements WHERE org_id=$1 AND owner_contact_id=$2 AND ($3::boolean OR effective_from >= $4::date)",
      [session.orgId, input.ownerId, !allowed, from]);
    await client.query(`UPDATE management_agreements SET effective_to=$3::date
      WHERE org_id=$1 AND owner_contact_id=$2 AND (effective_to IS NULL OR effective_to > $3::date)`, [session.orgId, input.ownerId, from]);
    const rule = await one<{ id: string }>(client, `INSERT INTO fee_rules(org_id,name,purpose,kind,basis,currency,percent_bp,fixed_amount_minor)
      VALUES($1,$2,'management_fee',$3::fee_rule_kind,$4::fee_basis,$5,$6,$7) RETURNING id::text`,
      [session.orgId, label, kind === "percent" ? "percent" : "fixed", kind === "percent" ? "collected_rent" : "flat", row.currency, percentBp, kind === "none" ? "0" : amountMinor]);
    await client.query("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,$4::date)",
      [session.orgId, input.ownerId, rule.id, from]);
    return { ok: true as const };
  }), { orgId: session.orgId, environment: session.environment });
}
