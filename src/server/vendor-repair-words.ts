import type { Client } from "pg";
import { outboundRepairLabel } from "./b129-email-copy";
import { vendorLinkEnabledOn } from "./vendor-repair";

const MAX = 60;

/** One line of what staff shared, else the category as LINE and Email already name it. Never the repair's own title. */
export function vendorRepairWords(shared: string | null, category: string | null): string {
  const line = Array.from((shared ?? "").replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim());
  if (line.length > MAX) return `${line.slice(0, MAX - 1).join("").trimEnd()}…`;
  return line.join("") || outboundRepairLabel(category ?? undefined) || "其他";
}

/** How a vendor's message or document names each job's repair. The shared text only while vendor_link is in effect (VEN-01). */
export async function vendorRepairWordsOn(client: Client, orgId: string, jobIds: string[]): Promise<Map<string, string>> {
  if (!jobIds.length) return new Map();
  const enhanced = await vendorLinkEnabledOn(client, orgId);
  const rows = (await client.query<{ id: string; shared: string | null; category: string | null }>(
    `SELECT j.id::text, CASE WHEN j.sharing_approved_at IS NOT NULL THEN j.shared_description END AS shared,
            coalesce(t.repair_category, t.category::text) AS category
       FROM public.repair_vendor_jobs j JOIN public.maintenance_tickets t ON t.id = j.ticket_id AND t.org_id = j.org_id
      WHERE j.org_id = $1 AND j.id = ANY($2::uuid[])`, [orgId, jobIds])).rows;
  return new Map(rows.map(row => [row.id, vendorRepairWords(enhanced ? row.shared : null, row.category)]));
}
