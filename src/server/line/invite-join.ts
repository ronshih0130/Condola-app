import type { Client } from "pg";
import type { LineFlow } from "./login-link";
import { HOLD_LIMIT } from "../person-lock";
import { mintedLoginEmail } from "../portal-login";

export type JoinAccount = { id: string; has_password: boolean; last_sign_in_at: Date | null };
export type JoinBranch = "new" | "same_line" | "existing";
/** `shownTerms`: checksums of the texts behind the links of the consent box. `termsChange`: a tick made before LINE was about other texts. */
export type JoinView = { lineJoin?: true; /** Looks only (joinLookOn). */ brandV4?: true; joinWithoutCredentials?: boolean; joinTicked?: true; shownTerms?: string; termsChange?: import("./line-terms").LineTermsRefusal["change"]; joinIdentity?: string | string[]; emailCode?: import("./invite-email-code").EmailCodeView; joinExpired?: boolean; joinDead?: boolean; joinContactCompany?: boolean; /** With joinContactCompany: this LINE is a colleague's, and another Email joins. */ joinStaffLine?: true };

/** PLT-59: flag metadata only, held through the enclosing transaction. Missing/malformed is OFF. */
export async function lineJoinEnabledOn(c: Client, orgId: string): Promise<boolean> {
 const setting = (await c.query("SELECT value FROM platform_settings WHERE key='plt59_line_join' FOR SHARE")).rows[0]?.value;
 if (setting?.enabled !== true || !Array.isArray(setting.allowed_org_ids)
  || !setting.allowed_org_ids.every((id: unknown) => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
  || !setting.allowed_org_ids.includes(orgId) || typeof setting.expires_at !== "string"
  || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/.test(setting.expires_at)
  || !Number.isFinite(Date.parse(setting.expires_at)) || Date.parse(setting.expires_at) <= Date.now()) return false;
 return (await c.query("SELECT feature_flags->'plt59_line_join' AS enabled FROM organizations WHERE id=$1 FOR SHARE", [orgId])).rows[0]?.enabled === true;
}
/** Joining by invitation with LINE has one form: without a password. Tenants join where plt59_line_join is on, owners where
 * their LINE portal is on (PLT-74). The page, the card and the join all ask here. Everybody else joins by Email (PLT-59-AC10). */
export async function lineInviteJoinOn(c: Client, orgId: string, persona: LineFlow["persona"]): Promise<boolean> {
 if (persona === "tenant") return lineJoinEnabledOn(c, orgId);
 return persona === "owner" && (await c.query("SELECT app.b033_portal_enabled($1,'owner') AS enabled", [orgId])).rows[0]?.enabled === true;
}
/** `$n` is the role a contact has to have here. */
export const contactRoleSql = (n: number, contact = "c") => `CASE $${n} WHEN 'tenant' THEN ${contact}.is_tenant WHEN 'owner' THEN ${contact}.is_owner ELSE false END`;
export function inviteFlowSeconds(kind: LineFlow["kind"], persona: LineFlow["persona"], enabled: boolean) {
 return enabled && kind === "invite" && persona !== "vendor" ? 900 : 300;
}

/** Caller holds invitation/flow/contact and auth.users FOR UPDATE. No client branch input.
 * The auth row lock also serializes new FK references to this principal with this decision.
 * Global negative checks intentionally have NO org/status/archived filters (CoS rule 12).
 */
export async function inviteJoinBranchOn(c: Client, f: LineFlow, contactUser: string | null,
 account: JoinAccount | undefined, pinnedEmail: string | null): Promise<JoinBranch> {
 if (!f.verified_hash || f.kind !== "invite" || f.persona === "vendor" || !pinnedEmail) return "existing";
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
 return await pristineAccountOn(c, contactUser, account, f.contact_id) ? "new" : "existing";
}

/** Shared PR 1 pristine guard. Caller holds the contact and auth.users rows FOR UPDATE. */
async function pristineAccountOn(c: Client, contactUser: string | null,
 account: JoinAccount | undefined, contactId: string | null): Promise<boolean> {
 if (!account || account.has_password || account.last_sign_in_at !== null || contactUser !== account.id || !contactId) return false;
 return unusedOn(c, account.id, contactId);
}

/** Nobody signs in with it, and no company, contact (but the one given), vendor or LINE account names it. */
async function unusedOn(c: Client, userId: string, contactId: string | null): Promise<boolean> {
 const guard = (await c.query(`SELECT
  NOT EXISTS(SELECT 1 FROM org_members WHERE user_id=$1)
  AND NOT EXISTS(SELECT 1 FROM contacts WHERE user_id=$1 AND ($2::uuid IS NULL OR id<>$2))
  AND NOT EXISTS(SELECT 1 FROM app.b026_vendor_accounts WHERE user_id=$1)
  AND NOT EXISTS(SELECT 1 FROM app.b033_line_identities WHERE user_id=$1)
  AND NOT EXISTS(SELECT 1 FROM app.staff_line_bindings WHERE user_id=$1)
  AND NOT EXISTS(SELECT 1 FROM auth.identities WHERE user_id=$1)
  AND NOT EXISTS(SELECT 1 FROM user_mfa WHERE user_id=$1) AS eligible`, [userId, contactId])).rows[0];
 return guard?.eligible === true;
}

/** PLT-81-AC8: what the right code says about an account without a password that can't join here. LINE is named only when
 * it is connected, and to a tenant or an owner only where LINE can join: without a password, and once in a company. Everybody
 * else asks the company. */
export async function noPasswordAnswerOn(c: Client, email: string, kind: "owner" | "tenant" | "team_member", orgId: string, contactId: string | null = null): Promise<"line" | "company"> {
 if (kind !== "team_member" && !await lineInviteJoinOn(c, orgId, kind)) return "company";
 const linked = await c.query(`SELECT 1 FROM app.b033_line_identities i JOIN auth.users u ON u.id=i.user_id
  WHERE lower(u.email)=lower($1) AND i.status='linked' AND i.unlinked_at IS NULL
   AND NOT EXISTS(SELECT 1 FROM contacts x WHERE x.org_id=$3 AND x.user_id=u.id AND ${contactRoleSql(2, "x")} AND x.archived_at IS NULL AND x.id<>$4) LIMIT 1`,
 [email, kind, orgId, contactId]);
 return linked.rowCount ? "line" : "company";
}

/** PLT-59: nobody has used this account yet, and it holds something beside this contact: another contact, a membership or a
 * vendor link. It opens with its own invitation, not with this one. The caller holds the account's row. */
export async function waitsForAnotherInvitationOn(c: Client, userId: string, contactId: string | null): Promise<boolean> {
 return (await c.query(`SELECT 1 FROM auth.users u WHERE u.id=$1 AND coalesce(btrim(u.encrypted_password),'')='' AND u.last_sign_in_at IS NULL
  AND NOT EXISTS(SELECT 1 FROM auth_sessions WHERE user_id=$1)
  AND NOT EXISTS(SELECT 1 FROM invitations WHERE accepted_by=$1)
  AND NOT EXISTS(SELECT 1 FROM app.b033_line_identities WHERE user_id=$1)
  AND NOT EXISTS(SELECT 1 FROM app.staff_line_bindings WHERE user_id=$1)
  AND NOT EXISTS(SELECT 1 FROM auth.identities WHERE user_id=$1)
  AND NOT EXISTS(SELECT 1 FROM user_mfa WHERE user_id=$1)
  AND (EXISTS(SELECT 1 FROM contacts WHERE user_id=$1 AND id IS DISTINCT FROM $2::uuid)
   OR EXISTS(SELECT 1 FROM org_members WHERE user_id=$1)
   OR EXISTS(SELECT 1 FROM app.b026_vendor_accounts WHERE user_id=$1))`, [userId, contactId])).rowCount === 1;
}

type JoinScope = Pick<LineFlow, "org_id" | "contact_id" | "persona">;
/** One account is a tenant of a company once, and an owner once (contacts_org_user_tenant_uniq, contacts_org_user_owner_uniq). */
export async function hereAlreadyOn(c: Client, f: JoinScope, userId: string): Promise<boolean> {
 return (await c.query(`SELECT 1 FROM contacts c WHERE c.org_id=$1 AND c.user_id=$2 AND c.id IS DISTINCT FROM $3::uuid
  AND ${contactRoleSql(4)} AND c.archived_at IS NULL LIMIT 1`, [f.org_id, userId, f.contact_id, f.persona])).rowCount === 1;
}
/** PLT-74-AC4: this LINE can't join as this owner, whatever the person does. It belongs to another account, it was disconnected
 * and its login has no password (with one, the last step leads to the join by Email), the account already is another owner of
 * this company, or this contact is already connected in another way. */
export async function ownerCannotJoinOn(c: Client, f: LineFlow, userId: string | null): Promise<boolean> {
 if (f.persona !== "owner") return false;
 if ((await c.query(`SELECT 1 FROM app.b033_line_identities i JOIN auth.users u ON u.id=i.user_id WHERE i.line_channel_id=$1 AND i.provider_user_hash=$2
  AND (i.user_id IS DISTINCT FROM $3::uuid OR (i.status<>'linked' OR i.unlinked_at IS NOT NULL) AND coalesce(btrim(u.encrypted_password),'')='')`, [f.line_channel_id, f.verified_hash, userId])).rowCount) return true;
 if ((await c.query(`SELECT 1 FROM line_account_links l LEFT JOIN app.b033_line_identities i ON i.id=l.login_identity_id
  WHERE l.contact_id=$1 AND l.line_channel_id=$2 AND l.status IN ('pending','linked')
   AND (l.persona IS DISTINCT FROM 'owner' OR i.provider_user_hash IS DISTINCT FROM $3)`, [f.contact_id, f.line_channel_id, f.verified_hash])).rowCount) return true;
 return userId !== null && hereAlreadyOn(c, f, userId);
}

/** Whoever is staff at any company sees only the staff pages (identity.ts: staff first, and no way to change it yet). Until there
 * is one, a staff account doesn't join as a tenant or an owner. A paused colleague is staff again later. As in resolveStaffOrg, only a
 * real company counts: the test company keeps its copy of a colleague who left. */
export async function staffAccountOn(c: Client, userId: string): Promise<boolean> {
 return (await c.query("SELECT 1 FROM org_members m JOIN organizations o ON o.id=m.org_id WHERE m.user_id=$1 AND m.status='active' AND o.environment='live' LIMIT 1", [userId])).rowCount === 1;
}
/** The other way round: a tenant or an owner who became staff would lose their pages. Who is staff already loses nothing. */
export async function losesPortalOn(c: Client, userId: string): Promise<boolean> {
 return (await c.query("SELECT 1 FROM contacts WHERE user_id=$1 AND archived_at IS NULL AND (is_tenant OR is_owner) LIMIT 1", [userId])).rowCount === 1
  && !await staffAccountOn(c, userId);
}

/** PLT-81-AC8 for staff: an account that was made once, that nobody has used and that holds nothing: no contact, and with it
 * no lease or ownership, no vendor link, no membership, at any company. Takes no lock, because the caller then asks the
 * sign-in service to write this very row. */
export async function unusedAccountOn(c: Client, email: string): Promise<boolean> {
 const account = (await c.query<{ id: string }>(`SELECT id::text FROM auth.users WHERE lower(email)=lower($1)
  AND coalesce(encrypted_password,'')='' AND last_sign_in_at IS NULL
  AND NOT EXISTS(SELECT 1 FROM auth_sessions s WHERE s.user_id=auth.users.id)
  AND NOT EXISTS(SELECT 1 FROM invitations i WHERE i.accepted_by=auth.users.id)
  AND NOT EXISTS(SELECT 1 FROM app.unit_bindings b WHERE b.user_id=auth.users.id)
  AND NOT EXISTS(SELECT 1 FROM app.line_identity_owners o WHERE o.live_user_id=auth.users.id)`, [email])).rows[0];
 return Boolean(account) && unusedOn(c, account.id, null);
}

/** Lock the contact's own wizard user by ID and apply the same PR 1 guard.
 * Caller holds the contact row; optionally recheck a minted login on the locked row.
 */
export async function pristineWizardUserOn(c: Client, userId: string, contactId: string,
 requireMintedEmail = false, mode: "wait" | "nowait" = "wait"): Promise<boolean> {
 const account = (await c.query<JoinAccount & { email: string | null }>(`SELECT id,email,
  encrypted_password IS NOT NULL AND encrypted_password<>'' AS has_password,last_sign_in_at,${HOLD_LIMIT}
  FROM auth.users WHERE id=$1 FOR UPDATE${mode === "nowait" ? " NOWAIT" : ""}`, [userId])).rows[0];
 if (!account || (requireMintedEmail && !mintedLoginEmail(account.email ?? ""))) return false;
 return pristineAccountOn(c, userId, account, contactId);
}

/** AC0/AC8: only the contact's own pristine minted auto-user joins with LINE alone (no credentials). LINE is its first
 * login method, not its only possible one: nothing here blocks adding a real email or Google later (Ron 12/06). */
export async function mintedWizardJoinOn(c: Client, f: LineFlow, contactUser: string | null, loginEmail: string | null,
 /** The caller already pinned lineJoinEnabledOn=true in this transaction; do not re-read it (one flag decision per accept). */
 joinEnabledPinned = false): Promise<boolean> {
 if (!f.verified_hash || f.kind !== "invite" || f.persona !== "tenant" || !f.contact_id
  || !contactUser || !mintedLoginEmail(loginEmail ?? "") || (!joinEnabledPinned && !await lineJoinEnabledOn(c, f.org_id))) return false;
 return pristineWizardUserOn(c, contactUser, f.contact_id, true);
}

/** Same organization display name used by the join email. */
export async function joinCompanyOn(c: Client, orgId: string): Promise<string> {
 return (await c.query("SELECT name FROM organizations WHERE id=$1", [orgId])).rows[0]?.name ?? "";
}
