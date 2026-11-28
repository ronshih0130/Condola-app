import type { Client } from 'pg';
/** Service transaction only, after current lease/organization authorization. Shared by 今天 and later consumers. */
export const EFFECTIVE_MOVE_OUT_NOTICE_SQL = 'app.read_effective_move_out_notice';
export async function readEffectiveMoveOutNotice(client: Client, orgId: string, leaseId: string, today: string) {
  return (await client.query<{managed: boolean; planned_on: string | null; source: string | null; declined: boolean; revision: number | null}>(
    `SELECT managed,planned_on::text,source,declined,revision FROM ${EFFECTIVE_MOVE_OUT_NOTICE_SQL}($1,$2,$3::date)`,[orgId,leaseId,today])).rows[0] ?? null;
}
