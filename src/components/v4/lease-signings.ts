import { logServerError } from "@/server/errors";
import { companySigningsToday3, type OpenSigning3 } from "@/server/esign/signer-ui";
import type { ListData } from "@/server/mgt175-lists";
import type { Session } from "@/server/types";

/** Whose signature an open signing still needs: the read of 今天 (MGT-210), with its own permission checks, and only when
 * a lease in the list waits for signing. A failed read costs the extra line, never the list. */
export async function readLeaseSignings(session: Session, data: ListData, read = companySigningsToday3): Promise<OpenSigning3[]> {
  if (data.state !== "ready" || !data.rows.some(row => row.status === "pending_signature")) return [];
  try { const found = await read(session); return found.state === "ready" ? found.rows : []; }
  catch (error) { logServerError("b4_lease_signings", error); return []; }
}
