import type { Client } from "pg";
import { one } from "./db";
import { FlowError } from "./errors";
import { excludedItems, type ExcludedItem } from "./j32-full-bill-view";
import type { PlannedMonth } from "./prepaid-rent-rules";
import type { Session } from "./types";

/** What 「帳單預覽」 would make of one month. reason: its own code for a month it can't bill; item: the part it wants checked first. */
export type MonthPlan = { month: string; ready: PlannedMonth & { digest: string; /** Who keeps a deposit of this home is known. */ keeper: boolean } } | { month: string; ready: null; reason: string; item?: ExcludedItem };
type Raw = { state?: unknown; reason?: unknown; dueDate?: unknown; totalMinor?: unknown; digest?: unknown; parts?: unknown } | null;

/**
 * MGT-245: the planner behind 「帳單預覽」 for one lease and up to twelve months. Its gateway plans every lease of the company
 * for one month, and the planner itself is private. So this one statement, and nothing else, runs as the connection's owner,
 * the way j32-c-deposit.ts does it. The caller has checked both rights; the statement asks the database again, with the same
 * private check the writer uses (administrator or accountant, stmt.generate, a session that isn't paused), before it plans.
 * AC5: with the plan comes whether the deposit's keeper is known, by the same private rule as when its bill is paid in full.
 */
const PLAN_SQL = `WITH allowed AS MATERIALIZED (
    SELECT app.j32_issue_authority($1::uuid,$2::uuid,$3::text,$4::uuid) IS NOT NULL AND app.j32_issue_flags_on($1::uuid) AS ok)
  SELECT m.month, CASE WHEN a.ok THEN app.j32_full_bill_plan($1::uuid,$5::uuid,(m.month||'-01')::date,$7::date) END AS plan, a.ok,
      CASE WHEN a.ok THEN EXISTS (SELECT 1 FROM public.leases l CROSS JOIN LATERAL app.b135_resolve_custodian(l.org_id,l.property_id,clock_timestamp()) r
        WHERE l.org_id=$1::uuid AND l.id=$5::uuid AND r.custodian IS NOT NULL) ELSE false END AS keeper
    FROM allowed a CROSS JOIN unnest($6::text[]) WITH ORDINALITY AS m(month,at) ORDER BY m.at`;

export async function planMonths(client: Client, session: Session, leaseId: string, months: readonly string[], today: string): Promise<MonthPlan[]> {
  if (!months.length || months.length > 12) throw new TypeError("prepaid months to plan");
  const state = await one<{ role: string; owner: boolean }>(client, "SELECT current_user::text AS role,current_user=session_user AS owner");
  if (!state.owner && state.role !== "authenticated") throw new FlowError("errors.forbidden");
  // SAVEPOINT fails outside an open transaction, before any role change.
  await client.query("SAVEPOINT mgt245_role_check");
  await client.query("RELEASE SAVEPOINT mgt245_role_check");
  await client.query("SET LOCAL ROLE NONE");
  // An error aborts the transaction, and the rollback restores the role.
  const { rows } = await client.query<{ month: string; plan: Raw; ok: boolean; keeper: boolean }>(PLAN_SQL,
    [session.orgId, session.liveOrgId, session.environment, session.sessionId, leaseId, months, today]);
  if (!state.owner) await client.query("SET LOCAL ROLE authenticated");
  if (rows.length !== months.length || rows.some(row => !row.ok)) throw new FlowError("errors.forbidden");
  return rows.map(row => parsePlan(row.month, row.plan, row.keeper));
}

const text = (value: unknown) => typeof value === "string" ? value : null;
/** Throws on an answer that can't be shown truthfully. */
export function parsePlan(month: string, raw: Raw, keeper: boolean): MonthPlan {
  if (!raw) return { month, ready: null, reason: "unsupported" };
  if (raw.state !== "ready") return { month, ready: null, reason: text(raw.reason) ?? (raw.state === "generated" ? "already_issued" : "unsupported") };
  const digest = text(raw.digest), dueDate = text(raw.dueDate), totalMinor = String(raw.totalMinor);
  if (!digest || !/^[0-9a-f]{64}$/.test(digest) || !dueDate || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || !Array.isArray(raw.parts)) throw new TypeError("prepaid plan shape");
  const parts = raw.parts.map((part: Record<string, unknown>) => {
    const kind = text(part?.kind), state = text(part?.state), calculation = part?.calculation as Record<string, unknown> | null;
    if (!kind || !state) throw new TypeError("prepaid part shape");
    return { kind, state, amountMinor: part.amountMinor === null || part.amountMinor === undefined ? null : String(part.amountMinor),
      sourceId: text(part.sourceId), frequency: kind === "other" ? text(calculation?.frequency) : null, reasonCode: text(part.reasonCode) };
  });
  const check = parts.findIndex(part => part.state === "pending_confirmation");
  if (check >= 0) return { month, ready: null, reason: `check_${parts[check].kind}`, item: excludedItems({ parts: [raw.parts[check]] })[0] };
  return { month, ready: { month, dueDate, totalMinor, digest, keeper, parts: parts.map(part => ({ kind: part.kind, state: part.state, amountMinor: part.amountMinor, sourceId: part.sourceId, frequency: part.frequency })) } };
}
