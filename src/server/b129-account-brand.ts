import { query } from './db';
import { brandV3ReadForOrg } from './brand-v3';

/** Account actions have no active org. Never choose a random membership or trust user metadata.
 * No-org and mixed-brand accounts retain the existing copy; failed reads propagate. Each reader receives only the org ID (no callback index or array). */
export async function accountBrandV3(userId: string,
  lookup = async (id: string): Promise<string[]> => !process.env.DATABASE_URL ? [] : (await query<{ org_id: string }>(
    `SELECT org_id::text FROM org_members WHERE user_id=$1 AND status='active'
     UNION SELECT org_id::text FROM contacts WHERE user_id=$1 AND archived_at IS NULL`, [id])).rows.map(r => r.org_id),
  brand: (id: string) => Promise<boolean> = brandV3ReadForOrg): Promise<boolean> {
  const orgs = await lookup(userId);
  if (!orgs.length) return false;
  return (await Promise.all(orgs.map(id => brand(id)))).every(Boolean);
}
