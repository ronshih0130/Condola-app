import type { Client } from "pg";
import { tx } from "./db";
import { ownerNetLedgerEnabled } from "./owner-net-ledger-flags";
import type { ReportDeliveryResult } from "./report-delivery-adapter";
import type { Session } from "./types";

export type DeliveryView = { id: string; version_id: string | null; channel: "email"; result: ReportDeliveryResult; adapter: "mock"; actor_user_id: string; created_at: string };

export async function statementDeliveryEnabledOn(client: Client, orgId: string) {
  return await ownerNetLedgerEnabled(client, orgId) && await ownerNetLedgerEnabled(client, orgId, "monthly_report_delivery");
}

export function statementDeliveryEnabledForOrg(session: Session) {
  return tx(session.userId, client => statementDeliveryEnabledOn(client, session.orgId),
    { orgId: session.orgId, environment: session.environment }, { readOnly: true }).catch(() => false);
}

// The reader orders by created_at DESC, id ASC. Preserve that order and match
// the displayed identity, including the NULL version of the original issue.
export function currentDelivery(deliveries: DeliveryView[], versionId: string | null) {
  return deliveries.find(event => event.version_id === versionId);
}

export async function rosterDeliveryOn(client: Client, orgId: string, statements: { id: string; versionId: string | null }[]) {
  const results = new Map<string, ReportDeliveryResult | null>();
  if (!statements.length || !await statementDeliveryEnabledOn(client, orgId)) return results;
  const { rows } = await client.query<{ id: string; result: ReportDeliveryResult | null }>(
    `SELECT s.id::text, latest.result
       FROM unnest($1::uuid[], $2::uuid[]) AS s(id, version_id)
       LEFT JOIN LATERAL (
         SELECT e.result FROM app.b014_delivery_events_for(s.id) e
          WHERE e.version_id IS NOT DISTINCT FROM s.version_id
          ORDER BY e.created_at DESC, e.id LIMIT 1
       ) latest ON true`,
    [statements.map(s => s.id), statements.map(s => s.versionId)],
  );
  return new Map(rows.map(row => [row.id, row.result]));
}
