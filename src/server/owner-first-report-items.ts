import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { many, tx } from "./db";
import { requireOrgScope } from "./org-guard";
import type { Session } from "./types";

type Item = { payment: string | null; text: string | null; amount: string };

/** MGT-200-AC7: what this report holds from before the owner's first one, so the owner reads why. The function answers only the report's own owner. */
export async function ownerFirstReportItems(input: Session, statementId: string) {
  const session = await guardEffectiveSession(input, "stmt.view");
  if (session.kind !== "owner" || session.needsSandbox) return [];
  return tx(session.userId, (client) => withEffectiveReadAuthority(client, session, "stmt.view", () => many<Item>(client,
    `SELECT i.payment, i.text, i.amount FROM public.owner_statements s CROSS JOIN LATERAL app.owner_first_report_items(s.id) i WHERE s.id=$1 AND s.org_id=$2`,
    [statementId, session.orgId])), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
}

/** Which expense lines those are. The report's lines carry no id, so the text decides; a hidden text falls back to the amount. */
export function firstReportLines(lines: readonly { line_type: string; description: string | null; amount: string }[], items: readonly Item[]) {
  const left = items.filter((item) => item.text !== null), marks = lines.map(() => false);
  // The report can deduct less than the whole expense, so equal amounts are matched first.
  for (const whole of [true, false]) lines.forEach((line, index) => {
    if (marks[index] || line.line_type !== "expense") return;
    const at = left.findIndex((item) => (whole ? item.amount === line.amount : BigInt(item.amount) > BigInt(line.amount)) && (line.description === null || item.text === line.description));
    if (at >= 0) { marks[index] = true; left.splice(at, 1); }
  });
  return marks;
}
