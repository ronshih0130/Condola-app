import { svc } from "./db";
import { lineHash } from "./line/login-token";
import { resolveStaffOrg } from "./org-scope";
import { isUuid } from "./repair-rules";

/**
 * A person who works at the remembered company stays there when they join another company as its owner or tenant. The
 * session is the one the join just made, so the person is never named by the browser. Same answer as the next page's own
 * reading of the cookie (resolveStaffOrg). Without an answer the remembered company also stays: nothing is changed on a guess.
 */
export async function staysAtStaffCompany(sessionToken: string | undefined, remembered: string | undefined): Promise<boolean> {
  if (!sessionToken || !remembered || !isUuid(remembered)) return false;
  try {
    return await svc(null, async client => {
      const person = (await client.query<{ user_id: string }>(
        "SELECT user_id::text FROM auth_sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()", [lineHash(sessionToken)])).rows[0];
      return !person || (await resolveStaffOrg(client, person.user_id, remembered, null))?.liveOrgId === remembered;
    });
  } catch {
    return true;
  }
}
