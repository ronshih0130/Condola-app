import type { Client } from 'pg';
import { invitationMail, type InvitationMailRow } from './b129-email-copy';
import { portalInviteUrl } from './portal-invite';

/** Uses the admitted org and invitation source, never a request email/deadline.
 * Caller owns the delivery claim and S3a suppression check. Staff Q5 is template-only and cannot enter this delivery preparation. */
export async function prepareInvitationMail(client: Pick<Client, 'query'>, input: {
  orgId: string; sourceKind: string; sourceId: string; origin: string; now: Date;
  envV2: boolean; mode?: 'fresh' | 'resend';
}) {
  const flags = (await client.query<{ v2: unknown; v3: unknown; org_timezone: string | null }>(
    "SELECT feature_flags->'brand_v2' AS v2,feature_flags->'brand_v3' AS v3,timezone AS org_timezone FROM public.organizations WHERE id=$1", [input.orgId])).rows[0];
  if (!(input.envV2 || flags?.v2 === true) || flags?.v3 !== true) return { state: 'legacy' as const };
  const row = (await client.query<Omit<InvitationMailRow, "kind"> & { kind: string; invitation_id: string; email: string; locale: string; suppressed: boolean; status: string }>(
    "SELECT * FROM app.b129_invitation_labels($1,$2,$3,$4)",
    [input.orgId, input.sourceKind, input.sourceId, input.envV2])).rows[0];
  // Non-invitation b028 events retain their existing adapter behavior.
  if (!row) return { state: input.sourceKind === 'b028_event' ? 'legacy' as const : 'unavailable' as const };
  if (row.kind === 'other') return { state: 'other' as const };
  if (!['owner','tenant'].includes(row.kind)) return { state: 'unavailable' as const };
  if (row.suppressed) return { state: 'suppressed' as const };
  if (row.locale !== 'zh-TW') return { state: 'legacy' as const };
  if (row.status !== 'pending') return { state: 'unavailable' as const };
  const token = (await client.query<{ token: string }>(
    'SELECT s.token FROM public.portal_invite_secrets s JOIN public.invitations i ON i.id=s.invitation_id WHERE i.org_id=$1 AND i.id=$2',
    [input.orgId,row.invitation_id])).rows[0]?.token;
  if (!token || !row.email) return { state: 'legacy' as const };
  if (row.email.endsWith('@demo.condola.local')) return { state: 'unavailable' as const };
  const url = portalInviteUrl(input.origin, token);
  const rendered = invitationMail({ ...row, org_timezone: flags?.org_timezone, kind: row.kind as InvitationMailRow["kind"] }, url, true, input.now, input.mode);
  if (!rendered) return { state: 'unavailable' as const };
  return { state: 'ready' as const, message: { to: row.email, ...rendered, path: url } };
}
