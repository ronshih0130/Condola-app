import { svc } from "./db";

const BATCH_SIZE = 500;
const MAX_BATCHES = 40;

/** Each invocation owns a separate transaction so lease locks are bounded. */
export async function expireLeases(
  batch: (limit: number) => Promise<number> = (limit) => svc(null, async (client) => {
    const result = await client.query<{ count: number }>(
      "SELECT public.expire_formed_leases($1) AS count", [limit],
    );
    return result.rows[0].count;
  }),
): Promise<number> {
  let expired = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const count = await batch(BATCH_SIZE);
    expired += count;
    if (count < BATCH_SIZE) break;
  }
  return expired;
}
