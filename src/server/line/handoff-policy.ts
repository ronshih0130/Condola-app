import type { Client } from "pg";
import { svc } from "../db";
import type { LineEnv } from "./config";

/** Trusted environment half, explicitly bound in SQL. Unknown organization/read fails closed. */
export async function legacyLineAllowed(orgId: string, env: LineEnv = process.env): Promise<boolean> {
  try {
    return await handoffTransaction(env)(null, async c =>
      (await c.query<{ allowed: boolean }>("SELECT app.b120_brand($1,$2) IS FALSE AS allowed", [orgId, env.BRAND_V2 === "true"])).rows[0]?.allowed === true);
  } catch { return false; }
}
export function handoffTransaction(env: LineEnv, errorLog?: "caller") {
  return <T>(userId: string | null, fn: (client: Client) => Promise<T>): Promise<T> => svc(userId, async c => {
    await c.query("SELECT set_config('app.b120_env_v2',$1,true)", [String(env.BRAND_V2 === "true")]);
    return fn(c);
  }, errorLog ? { errorLog } : undefined);
}
