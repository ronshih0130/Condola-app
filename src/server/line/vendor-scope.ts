import { randomBytes } from "node:crypto";
import type { Client } from "pg";
import { brandV2Enabled } from "../brand-v2";
import { MAY_RESET } from "../person-lock";
import { lockTicketThenJobs, vendorLinkEnabledOn } from "../vendor-repair";
import { COST_CHECKED_SQL } from "../vendor-repair-rules";
import { vendorLinkCapability, vendorLinkSafeView } from "../vendor-link-rules";
import { lineHash, rejectLine } from "./login-token";
import type { LineFlow } from "./login-link";

export { LINE_JOB_COOKIE } from "@/lib/cookie-names";
export type VendorScope = {
 job_id: string; org_id: string; ticket_id: string; vendor_name: string; contact_window: string;
 expires_at: string; reported_at: string | null; reported_cost_minor: string | null;
 capability: "write" | "read_only";
};
/** Original vendor token rules, plus mandatory assignment/sharing. No legacy cleanup writes. */
export async function vendorScopeOn(c: Client, hash: string, expectedOrg?: string, write = false): Promise<VendorScope> {
 const peek = (await c.query("SELECT id,org_id,ticket_id FROM repair_vendor_jobs WHERE token_hash=$1", [hash])).rows[0];
 if (!peek || expectedOrg && peek.org_id !== expectedOrg) rejectLine(404, "not_found");
 await lockTicketThenJobs(c, peek.org_id, peek.ticket_id);
 const job = (await c.query(`SELECT o.*,j.active,j.revoked_at,t.status FROM app.open_vendor_job($1) o
  JOIN repair_vendor_jobs j ON j.id=o.job_id AND j.org_id=o.org_id
  JOIN maintenance_tickets t ON t.id=j.ticket_id AND t.org_id=j.org_id
  JOIN contacts v ON v.id=j.vendor_contact_id AND v.org_id=j.org_id
  WHERE j.vendor_contact_id=t.assigned_vendor_contact_id AND j.scope='case_collaboration'
   AND j.sharing_approved_at IS NOT NULL AND v.is_vendor AND v.archived_at IS NULL`, [hash])).rows[0];
 if (!job) rejectLine(404, "not_found");
 const capability = vendorLinkCapability({ active: job.active, revokedAt: job.revoked_at,
  expiresAt: job.expires_at, ticketStatus: job.status, now: new Date() });
 if (capability === "invalid" || write && capability !== "write") rejectLine(404, "not_found");
 return { ...job, capability };
}
export async function finishVendorFlowOn(c: Client, f: LineFlow) {
 if (f.kind === "esign_identity") rejectLine(404, "not_found");
 const scope = (await c.query("SELECT * FROM app.b035_vendor_flows WHERE flow_id=$1", [f.id])).rows[0];
 if (!scope) return null;
 if (!f.verified_hash || f.persona !== "vendor" || f.kind !== "login") rejectLine(404, "not_found");
 // B-041 S-a2.3: the one canonical provider/hash lock (same key as app.b033_link and app.b101_match).
 await c.query("SELECT app.lock_line_owner('line',$1)", [f.verified_hash]);
 const job = await vendorScopeOn(c, scope.token_hash, f.org_id);
 if (job.job_id !== scope.job_id) rejectLine(404, "not_found");
 const identity = (await c.query(`SELECT * FROM app.b033_line_identities
  WHERE line_channel_id=$1 AND provider_user_hash=$2 FOR SHARE`, [f.line_channel_id, f.verified_hash])).rows[0];
 const link = identity && (await c.query(`SELECT id FROM line_account_links WHERE login_identity_id=$1
  AND org_id=$2 AND persona='vendor' AND status='linked' AND unlinked_at IS NULL
  AND app.b033_contact_user(org_id,contact_id,'vendor')=$3 FOR SHARE`, [identity.id, f.org_id, identity.user_id])).rows[0];
 if (identity && (identity.status !== "linked" || identity.unlinked_at || !link)) rejectLine(404, "not_found");
 const jobClaim = randomBytes(32).toString("base64url");
 await c.query(`UPDATE app.b035_vendor_flows SET claim_hash=$2,
  claim_expires_at=least(clock_timestamp()+interval '5 minutes',$3::timestamptz),identity_id=$4,link_id=$5 WHERE flow_id=$1`,
  [f.id, lineHash(jobClaim), job.expires_at, identity?.id ?? null, link?.id ?? null]);
 await c.query("UPDATE app.b033_line_flows SET consumed_at=clock_timestamp() WHERE id=$1", [f.id]);
 return { next: "/v/liff/job", jobClaim };
}
/** What staff shared through vendor_link (VEN-01): nothing of the repair while that switch is not in effect. */
export async function vendorViewOn(c: Client, job: VendorScope) {
 if (!(await vendorLinkEnabledOn(c, job.org_id))) rejectLine(404, "not_found");
 const row = (await c.query(`SELECT j.shared_description description,j.contact_window AS window,
  coalesce(nullif(btrim(p.address_display),''),p.name) address,coalesce(u.label,'') place,
  p.currency,j.reported_at IS NOT NULL reported,(SELECT o.name FROM organizations o WHERE o.id=j.org_id) company,${COST_CHECKED_SQL} checked,t.status,j.expires_at::text AS "expiresAt",
  CASE WHEN app.b097_photos_open(j.id) THEN (SELECT count(*)::int FROM ticket_attachments a WHERE a.org_id=j.org_id AND a.ticket_id=j.ticket_id
   AND a.vendor_job_id=j.id AND NOT a.is_internal AND NOT app.b097_photo_shown(a.id,a.vendor_job_id,a.phase)) ELSE 0 END unsent
  FROM repair_vendor_jobs j JOIN maintenance_tickets t ON t.id=j.ticket_id AND t.org_id=j.org_id
  JOIN properties p ON p.id=t.property_id AND p.org_id=t.org_id
  LEFT JOIN units u ON u.id=t.unit_id AND u.org_id=t.org_id WHERE j.id=$1 AND j.org_id=$2`,
  [job.job_id, job.org_id])).rows[0];
 if (!row) rejectLine(404, "not_found");
 return { ...vendorLinkSafeView(row), currency: row.currency, reported: row.reported, company: row.company as string, checked: row.checked as boolean, capability: job.capability, ...(row.unsent ? { unsentPhotos: row.unsent as number } : {}) };
}
/** The account the vendor of this job already has and can sign in to without LINE. LINE is only connected to it by whoever is signed in to
 * it in this browser. Null: no account yet; this LINE is connected to it now; or the account has no such sign-in (LINE made it, or it has
 * neither a password nor an address that may set one).
 * `taken`: another LINE is connected to the account now.
 * `hold`: read under the company's vendor-account lock, so the answer stays the same until this transaction ends. */
export async function vendorOwnAccountOn(c: Client, f: LineFlow, hold: boolean): Promise<{ id: string; taken: boolean } | null> {
 if (hold) await c.query("SELECT app.b101_lock($1,$2)", [f.org_id, brandV2Enabled()]);
 return (await c.query<{ id: string; taken: boolean }>(`WITH own AS (SELECT u.id, x.id AS contact FROM app.b035_vendor_flows v JOIN contacts x ON x.org_id=$2 AND x.id=v.b101_contact_id
   LEFT JOIN app.b026_vendor_accounts a ON a.org_id=x.org_id AND a.contact_id=x.id JOIN auth.users u ON u.id=coalesce(a.user_id,x.user_id)
   WHERE v.flow_id=$1 AND u.email NOT LIKE '%@line.invalid' AND ${MAY_RESET}),
  known AS (SELECT i.id, i.line_channel_id=$3 AND i.provider_user_hash=$4 AS this, l.org_id, l.contact_id FROM own JOIN app.b033_line_identities i ON i.user_id=own.id
   LEFT JOIN line_account_links l ON l.login_identity_id=i.id AND l.status='linked' AND l.unlinked_at IS NULL)
  SELECT own.id, EXISTS (SELECT 1 FROM known k WHERE NOT k.this AND k.contact_id IS NOT NULL) AS taken FROM own
  WHERE NOT EXISTS (SELECT 1 FROM known k WHERE k.this AND k.org_id=$2 AND k.contact_id=own.contact)`,
  [f.id, f.org_id, f.line_channel_id, f.verified_hash])).rows[0] ?? null;
}
