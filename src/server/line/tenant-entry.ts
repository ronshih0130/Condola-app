import { withClient } from "../db";
import { hashInviteToken, portalShownEmail } from "../portal-invite";
import { readLineConfig } from "./config";
import { lineInviteJoinOn, losesPortalOn, staffAccountOn } from "./invite-join";

/** Read-only display gate. Acceptance always revalidates the original invitation inside B-033.
 * Tenant and owner portal invites share the same whitelisted-org gate; the persona comes from
 * the invitation kind so the accept page can bootstrap the correct portal entry.
 * Only where LINE alone finishes the join. Otherwise 「用 Email 加入」 is the way (PLT-59-AC10, PLT-74-AC5). */
export async function lineInviteEntry(token: string): Promise<{ orgId: string; persona: "tenant" | "owner" } | null> {
 if (!readLineConfig().platformEnabled) return null;
 return withClient(async c => {
  const row = (await c.query<{ org_id: string; kind: "tenant" | "owner" }>(`SELECT i.org_id,i.kind FROM invitations i
   JOIN contacts c ON c.org_id=i.org_id AND c.id=i.contact_id
   WHERE i.code_hash=$1 AND i.kind IN ('tenant','owner') AND i.status='pending' AND i.expires_at>now()
   AND (c.user_id IS NOT NULL OR coalesce(btrim(i.email),btrim(c.email),'')<>'')
   AND app.b033_portal_enabled(i.org_id,i.kind::text)`, [hashInviteToken(token)])).rows[0];
  return row && await lineInviteJoinOn(c, row.org_id, row.kind) ? { orgId: row.org_id, persona: row.kind } : null;
 });
}
/** Thin compatibility wrapper: the original tenant-only display gate. */
export async function tenantLineInviteOrg(token: string): Promise<string | null> {
 const entry = await lineInviteEntry(token);
 return entry && entry.persona === "tenant" ? entry.orgId : null;
}
async function lineEntryEnabled(orgId: string, persona: "tenant" | "owner") {
 if (!readLineConfig().platformEnabled) return false;
 return withClient(async c => (await c.query<{ enabled: boolean }>(
  "SELECT app.b033_portal_enabled($1,$2) AS enabled", [orgId, persona])).rows[0]?.enabled === true);
}
export const tenantLineEntryEnabled = (orgId: string) => lineEntryEnabled(orgId, "tenant");
/** PLT-55-AC10: where the LINE row of the notifications page leads. It opens the page that connects LINE, not the sign-in,
 * which only knows a LINE that is connected already. Without LINE for this role there is no link. */
export async function notificationLineHref(orgId: string, persona: "tenant" | "owner"): Promise<string | undefined> {
 if (!await lineEntryEnabled(orgId, persona).catch(() => false)) return undefined;
 return `/${persona === "tenant" ? "t" : "o"}/liff?org=${encodeURIComponent(orgId)}&mode=manage`;
}
/** PLT-76-AC13: a colleague's account, at any company. */
export const signedInAsStaff = (userId: string) => withClient(c => staffAccountOn(c, userId));
/** The other way round: a tenant's or an owner's account, whose pages a staff invitation would take away. */
export const losesPortal = (person: { userId: string }) => withClient(c => losesPortalOn(c, person.userId));

/** PLT-76-AC11: this browser is signed in as someone the invitation does not lead to. Asked before anybody ticks a box;
 * the join decides again under its own locks. It looks at the person, so an invitation without an Email counts too. */
export async function signedInElsewhere(token: string, userId: string): Promise<boolean> {
 return withClient(async c => {
  const row = (await c.query<{ user_id: string | null; login: string | null; email: string | null }>(`SELECT c.user_id,u.email AS login,coalesce(i.email,c.email) AS email
   FROM invitations i JOIN contacts c ON c.org_id=i.org_id AND c.id=i.contact_id LEFT JOIN auth.users u ON u.id=c.user_id
   WHERE i.code_hash=$1 AND i.kind IN ('tenant','owner')`, [hashInviteToken(token)])).rows[0];
  if (!row) return true;
  if (row.user_id) return row.user_id !== userId;
  const email = portalShownEmail(row.login, row.email);
  return !email || !(await c.query("SELECT 1 FROM auth.users WHERE id=$1 AND lower(btrim(email))=lower($2)", [userId, email])).rowCount;
 });
}
