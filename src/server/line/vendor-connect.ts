import { svc } from "../db";
import { hashVendorToken, vendorTokenAcceptable } from "../vendor-repair-rules";
import { readLineConfig } from "./config";
import { lineHash } from "./login-token";

/** VEN-33: what the job page may say about LINE to whoever holds the link. */
export type VendorJobLine = { state: "none" } | { state: "offer" } | { state: "taken" }
 | { state: "connected"; signedIn: boolean; receives: boolean; friend: "yes" | "no" | "unknown"; friendId: string | null };

/** LINE is an extra here: when it can't be read, the job page is as it was. `just`: straight back from connecting. */
export async function vendorJobLine(token: string, sessionToken: string | undefined, just: boolean): Promise<VendorJobLine> {
 if (!readLineConfig().platformEnabled || !vendorTokenAcceptable(token)) return { state: "none" };
 try {
  return await svc(null, async c => (await c.query<{ line: VendorJobLine }>("SELECT app.ven33_job_line($1,$2,$3) AS line",
   [hashVendorToken(token), sessionToken ? lineHash(sessionToken) : null, just])).rows[0].line);
 } catch { return { state: "none" }; }
}
