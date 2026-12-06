import type { Client } from "pg";
import type { LineFlow } from "./login-link";

export type JoinAccount = { id: string; has_password: boolean; last_sign_in_at: Date | null };
export type JoinBranch = "new" | "same_line" | "existing";
export type JoinView = { lineJoin?: true; joinWithoutCredentials?: boolean; joinIdentity?: string; emailCode?: import("./invite-email-code").EmailCodeView; joinExpired?: boolean; joinDead?: boolean; joinContactCompany?: boolean };

/** PLT-59: flag metadata only, held through the enclosing transaction. Missing/malformed is OFF. */
export async function lineJoinEnabledOn(c: Client, orgId: string): Promise<boolean> {
 const setting = (await c.query("SELECT value FROM platform_settings WHERE key='plt59_line_join' FOR SHARE")).rows[0]?.value;
 if (setting?.enabled !== true || !Array.isArray(setting.allowed_org_ids)
  || !setting.allowed_org_ids.every((id: unknown) => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
  || !setting.allowed_org_ids.includes(orgId) || typeof setting.expires_at !== "string"
  || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/.test(setting.expires_at)
  || !Number.isFinite(Date.parse(setting.expires_at)) || Date.parse(setting.expires_at) <= Date.now()
  || Date.now() >= Date.parse("2027-01-01T08:00:00Z")) return false;
 return (await c.query("SELECT feature_flags->'plt59_line_join' AS enabled FROM organizations WHERE id=$1 FOR SHARE", [orgId])).rows[0]?.enabled === true;
}
export function inviteFlowSeconds(kind: LineFlow["kind"], persona: LineFlow["persona"], enabled: boolean) {
 return enabled && kind === "invite" && persona === "tenant" ? 900 : 300;
}

/** Caller holds invitation/flow/contact and auth.users FOR UPDATE. No client branch input.
 * The auth row lock also serializes new FK references to this principal with this decision.
 * Global negative checks intentionally have NO org/status/archived filters (CoS rule 12).
 */
export async function inviteJoinBranchOn(c: Client, f: LineFlow, contactUser: string | null,
 account: JoinAccount | undefined, pinnedEmail: string | null): Promise<JoinBranch> {
 if (!f.verified_hash || f.kind !== "invite" || f.persona !== "tenant" || !pinnedEmail) return "existing";
 if (!account) return contactUser ? "existing" : "new";
 if (contactUser && contactUser !== account.id) return "existing";
 // AC8 first case: this exact channel/hash is an already usable login, never a revoked/history row.
 await c.query("SELECT app.lock_line_owner('line',$1)", [f.verified_hash]);
 const identity = (await c.query(`SELECT id FROM app.b033_line_identities
  WHERE line_channel_id=$1 AND provider_user_hash=$2 AND user_id=$3
   AND status='linked' AND unlinked_at IS NULL FOR UPDATE`, [f.line_channel_id, f.verified_hash, account.id])).rows[0];
 if (identity && (await c.query(`SELECT l.id FROM line_account_links l
  WHERE l.login_identity_id=$1 AND l.status='linked' AND l.unlinked_at IS NULL
   AND app.b033_contact_user(l.org_id,l.contact_id,l.persona)=$2 FOR SHARE`, [identity.id, account.id])).rows[0]) {
  // Match normal login firmRequiresMfa: active org members only, or enabled personal MFA.
  // PR 2 confirms this account with email proof plus the required factor.
  const factor = (await c.query(`SELECT EXISTS(SELECT 1 FROM user_mfa WHERE user_id=$1 AND enabled)
   OR EXISTS(SELECT 1 FROM org_members m JOIN organizations o ON o.id=m.org_id
    WHERE m.user_id=$1 AND m.status='active' AND o.settings->>'require_2fa'='true') AS required`, [account.id])).rows[0];
  return factor?.required === false ? "same_line" : "existing";
 }
 if (account.has_password || account.last_sign_in_at !== null || contactUser !== account.id) return "existing";
 const guard = (await c.query(`SELECT
  NOT EXISTS(SELECT 1 FROM org_members WHERE user_id=$1)
  AND NOT EXISTS(SELECT 1 FROM contacts WHERE user_id=$1 AND id<>$2)
  AND NOT EXISTS(SELECT 1 FROM app.b026_vendor_accounts WHERE user_id=$1)
  AND NOT EXISTS(SELECT 1 FROM app.b033_line_identities WHERE user_id=$1)
  AND NOT EXISTS(SELECT 1 FROM app.staff_line_bindings WHERE user_id=$1)
  AND NOT EXISTS(SELECT 1 FROM auth.identities WHERE user_id=$1)
  AND NOT EXISTS(SELECT 1 FROM user_mfa WHERE user_id=$1) AS eligible`, [account.id, f.contact_id])).rows[0];
 return guard?.eligible === true ? "new" : "existing";
}

/** Same organization display name used by the join email. */
export async function joinCompanyOn(c: Client, orgId: string): Promise<string> {
 return (await c.query("SELECT name FROM organizations WHERE id=$1", [orgId])).rows[0]?.name ?? "";
}
