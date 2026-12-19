/**
 * Spec-Change: docs/privacy/f20-cotenant-inventory.md (Ron 2026-12-19).
 * The existing PR-043 byte-parity tests still compare the complete expected
 * source and every query. Their expected source now implements the approved
 * F20 balance and own-report boundary. Each replacement must match exactly
 * once in the historic reference source.
 */
function replaceOnce(source: string, from: string, to: string): string {
  if (source.split(from).length !== 2) throw new Error("F20 expected source edit did not match exactly once");
  return source.replace(from, () => to);
}

export function withF20TenantHistory(source: string): string {
  source = replaceOnce(source,
    "import { monthlyDuePeriods, type MonthlyDuePeriod } from './tenant-monthly-due-rules';",
    "import { monthlyDuePeriods, type MonthlyDuePeriod } from './tenant-monthly-due-rules';\nimport { billWithLeaseDue, readTenantLeaseDue } from './tenant-lease-due';");
  source = replaceOnce(source,
    "  const bill=summarizeBill(lease.status,parsed,lease.timezone,new Date());",
    "  const due=await readTenantLeaseDue(c,s.orgId,leaseId);\n  const bill=billWithLeaseDue(summarizeBill(lease.status,parsed,lease.timezone,new Date()),due);");
  source = replaceOnce(source,
    "   const redo=await c.query<{own:boolean}>(`SELECT EXISTS(SELECT 1 FROM (SELECT x.org_id,x.lease_id,x.source,x.submitted_by,x.payer_contact_id FROM public.payments x WHERE x.org_id=$1::uuid AND x.lease_id=$3::uuid AND x.source='tenant_portal' AND x.status='rejected' ORDER BY x.submitted_at DESC,x.id DESC LIMIT 1) p WHERE ${personal} AND NOT EXISTS(SELECT 1 FROM public.payments q WHERE q.org_id=$1::uuid AND q.lease_id=$3::uuid AND q.source='tenant_portal' AND q.status='submitted')) own`,[s.orgId,s.userId,leaseId]);\n   turnLatestRejectedOwn=redo.rows[0]?.own===true;",
    "   turnLatestRejectedOwn=due.canReReport;");
  return replaceOnce(source,
    "tenantPayeeVisible(lease.status,lines.length===0,lines)",
    "tenantPayeeVisible(lease.status,lines.length===0&&bill.balanceMinor<=0,lines.length===0&&bill.balanceMinor>0?undefined:lines)");
}

export function withF20TenantMoney(source: string): string {
  source = replaceOnce(source,
    'import { requireOrgScope } from "./org-guard";',
    'import { requireOrgScope } from "./org-guard";\nimport { readTenantLeaseDue } from "./tenant-lease-due";');
  source = replaceOnce(source,
    "    const dueMinor = billLines.reduce((sum, line) => sum + line.amountMinor, 0);\n    const balance = invoices.reduce((sum, invoice) => sum + Number(invoice.balance), 0);",
    "    const { balanceMinor: balance } = await readTenantLeaseDue(client, session.orgId, leaseId);\n    const dueMinor = balance;");
  return replaceOnce(source,
    "    return { lease, dueMinor, balance, paidMinor, currency: lease.currency, rentLines, depositLines, utilityLines, otherLines };\n  }), requireOrgScope(session), effectiveReadOptions(session));",
    "    return { lease, dueMinor, balance, paidMinor, currency: lease.currency, rentLines, depositLines, utilityLines, otherLines };\n  }), requireOrgScope(session), { isolation: \"repeatable read\", readOnly: true });");
}
