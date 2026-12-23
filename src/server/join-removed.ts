import { svc } from "./db";

/**
 * PLT-77-AC5. The company to ask, for a signed-in account whose last access was a cancelled join. Null for everyone
 * else, who signs in as before. Reads only the caller's own account.
 */
export async function removedCompany(): Promise<string | null> {
  const { readSignupIdentity } = await import("./signup");
  const identity = await readSignupIdentity();
  if (!identity) return null;
  return svc(identity.user_id, async client => (await client.query<{ company: string | null }>(
    "SELECT app.plt77_removed_company($1) AS company", [identity.user_id])).rows[0]?.company ?? null, { readOnly: true });
}
