import type { LeaseStepRow } from "@/lib/b3-today";
import { logServerError } from "@/server/errors";
import { companySigningsToday3, type OpenSigning3 } from "@/server/esign/signer-ui";
import type { ListData, ListRow } from "@/server/mgt175-lists";
import { readLeaseSteps } from "@/server/today-lease-steps";
import type { Session } from "@/server/types";

export type LeaseTurnsV4 = { signings: OpenSigning3[]; steps: LeaseStepRow[] };
/** A lease that is not signed yet; the others keep the turn of the list's own read. */
export const unsigned = (row: Pick<ListRow, "status">) => row.status === "pending_signature" || row.status === "draft";

/** Whose turn an unsigned lease is: the two reads of 今天 (MGT-210, MGT-191), with their own permission checks, and only when
 * such a lease is in the list. A failed read costs the extra line, never the list. */
export async function readLeaseTurns(session: Session, data: ListData, deps = { signings: companySigningsToday3 as (session: Session) => ReturnType<typeof companySigningsToday3>, steps: readLeaseSteps }): Promise<LeaseTurnsV4> {
  if (data.state !== "ready" || !data.rows.some(unsigned)) return { signings: [], steps: [] };
  const rows = async <T,>(read: Promise<{ state: "ready"; rows: T[] } | { state: "off" }>): Promise<T[]> => {
    try { const found = await read; return found.state === "ready" ? found.rows : []; }
    catch (error) { logServerError("b4_lease_turns", error); return []; }
  };
  const [signings, steps] = await Promise.all([rows(deps.signings(session)), rows(deps.steps(session))]);
  return { signings, steps };
}
