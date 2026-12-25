import type { Client } from "pg";
import { brandV2Enabled } from "../brand-v2";
import { equalHash, lineHash, rejectLine } from "./login-token";
import { HOLD_LIMIT } from "../person-lock";
import { vendorLinkEnabledOn } from "../vendor-repair";
import { channelOn, lineFlowColumns, type BrowserProof, type LineFlow } from "./login-link";

/** Consumed OAuth flows authorize only V-LINK, never a token-only list or account session. */
export async function vendorMatchContextOn(c: Client, handle: string, proof: BrowserProof, recovery = false) {
 const f = (await c.query<LineFlow>(`SELECT ${lineFlowColumns.join(",")} FROM app.b033_line_flows WHERE flow_hash=$1 FOR UPDATE`, [lineHash(handle)])).rows[0];
 if (!f || f.kind === "esign_identity" || f.return_path !== "/v/link" || f.persona !== "vendor" || f.kind !== "login"
  || !equalHash(proof.browser, f.browser_hash) || !equalHash(proof.csrf, f.csrf_hash)) rejectLine(404, "not_found");
 await channelOn(c, f.org_id, "vendor");
 if (!(await c.query("SELECT app.b101_enabled($1,$2) enabled", [f.org_id, brandV2Enabled()])).rows[0].enabled) rejectLine(404, "not_found");
 if (!recovery && (f.expires_at.getTime() <= Date.now() || !f.verified_hash || !f.consumed_at)) rejectLine(404, "not_found");
 // Only the proof-bound flow's original job can supply a back/retry path. No caller return URL.
 const job = (await c.query<{ token: string; job_id: string; purpose: "connect" | "settings" | null }>(`SELECT s.token,j.id AS job_id,v.ven33_purpose AS purpose
  FROM app.b035_vendor_flows v JOIN repair_vendor_jobs j ON j.id=v.job_id AND j.org_id=$2 AND j.token_hash=v.token_hash
  JOIN repair_vendor_secrets s ON s.job_id=j.id WHERE v.flow_id=$1`, [f.id, f.org_id])).rows[0];
 return { f, jobToken: job?.token, jobId: job?.job_id, purpose: job?.purpose ?? null, back: job ? `/v/${encodeURIComponent(job.token)}` : "/v/liff" };
}
export type VendorMatchReview = { jobs: { id: string; description: string }[]; userId: string; identityId: string; orgId: string; snapshot?: string };
/** remove/confirm must carry the snapshot digest the rendered V-LINK received; app.b101_review rejects any other.
 * VEN-01: only while the company's vendor_link is in effect. Asked after the gateway, whose locks keep the answer the
 * same until this transaction ends; a refusal takes back whatever the gateway wrote. */
export async function vendorMatchReviewOn(c: Client, f: LineFlow, action: "list" | "remove" | "confirm" | "skip", jobId?: string, snapshot?: string) {
 if (f.kind === "esign_identity") rejectLine(404, "not_found");
 const review = (await c.query<{ result: VendorMatchReview }>(`SELECT ${HOLD_LIMIT}, app.b101_review($1,$2,$3,$4,$5) result`,
  [f.id, brandV2Enabled(), action, jobId ?? null, snapshot ?? null])).rows[0].result;
 if (!(await vendorLinkEnabledOn(c, f.org_id))) rejectLine(404, "not_found");
 return review;
}
