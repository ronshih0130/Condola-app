import type { Client } from 'pg';
import { invitationMail, type InvitationMailRow } from './b129-email-copy';
import { roomInviteTargetSql } from "./portal-tenant-gate";
import { portalInviteUrl } from './portal-invite';
import { cancelledEmailOn } from './join-email';

/** Uses the admitted org and invitation source, never a request email/deadline.
 * Caller owns the delivery claim and S3a suppression check. Staff Q5 is template-only and cannot enter this delivery preparation. */
export async function prepareInvitationMail(client: Pick<Client, 'query'>, input: {
  orgId: string; sourceKind: string; sourceId: string; origin: string; now: Date;
  envV2: boolean; mode?: 'fresh' | 'resend';
}) {
  const flags = (await client.query<{ v2: unknown; v3: unknown; org_timezone: string | null; room_invitation: boolean }>(
    "SELECT feature_flags->'brand_v2' AS v2,feature_flags->'brand_v3' AS v3,timezone AS org_timezone,app.mgt172_room_invitation_source(id,$2,$3) AS room_invitation FROM public.organizations WHERE id=$1", [input.orgId,input.sourceKind,input.sourceId])).rows[0];
  if (!(input.envV2 || flags?.v2 === true) || flags?.v3 !== true) return { state: flags?.room_invitation === true ? 'unavailable' as const : 'legacy' as const };
  const row = (await client.query<Omit<InvitationMailRow, "kind"> & { kind: string; invitation_id: string; email: string; locale: string; suppressed: boolean; status: string }>(
    "SELECT * FROM app.b129_invitation_labels($1,$2,$3,$4)",
    [input.orgId, input.sourceKind, input.sourceId, input.envV2])).rows[0];
  // Non-invitation b028 events retain their existing adapter behavior.
  if (!row) return { state: input.sourceKind === 'b028_event' && flags?.room_invitation !== true ? 'legacy' as const : 'unavailable' as const };
  if (row.kind === 'other') return { state: 'other' as const };
  if (!['owner','tenant'].includes(row.kind)) return { state: 'unavailable' as const };
  if (row.suppressed) return { state: 'suppressed' as const };
  // PLT-77-AC4: the record still has the Email of a cancelled join. Staff can hand the link over themselves (PLT-59-AC10); no mail takes it there.
  const invited = (await client.query<{ invited_contact: string }>(
    'SELECT i.contact_id::text AS invited_contact FROM public.invitations i WHERE i.org_id=$1 AND i.id=$2', [input.orgId, row.invitation_id])).rows[0];
  if (invited && await cancelledEmailOn(client, input.orgId, invited.invited_contact)) return { state: 'unavailable' as const };
  // PLT-57-AC5: the existing template needs a property label. For MGT-172
  // derive it from the scoped invitation target, never a caller-provided label.
  if (flags?.room_invitation === true) {
    const target = (await client.query<{ property: string | null; enabled: boolean }>(`
      SELECT (SELECT p.name FROM public.units u JOIN public.properties p ON p.org_id=u.org_id AND p.id=u.property_id
       LEFT JOIN public.rooms r ON r.org_id=u.org_id AND r.unit_id=u.id AND r.id=i.target_room_id
       WHERE u.org_id=i.org_id AND (u.id=i.target_unit_id OR r.id IS NOT NULL)) AS property,
       ${roomInviteTargetSql("i")} AS enabled
      FROM public.invitations i WHERE i.id=$1 AND i.org_id=$2 AND i.kind='tenant'
        AND (i.target_room_id IS NOT NULL OR i.target_unit_id IS NOT NULL)`,
      [row.invitation_id,input.orgId])).rows[0];
    if (!target?.enabled || !target.property || row.locale !== 'zh-TW') return { state: 'unavailable' as const };
    row.property=target.property;
  }
  if (row.locale !== 'zh-TW') return { state: 'legacy' as const };
  if (row.status !== 'pending') return { state: 'unavailable' as const };
  const token = (await client.query<{ token: string }>(
    'SELECT s.token FROM public.portal_invite_secrets s JOIN public.invitations i ON i.id=s.invitation_id WHERE i.org_id=$1 AND i.id=$2',
    [input.orgId,row.invitation_id])).rows[0]?.token;
  if (!token || !row.email) return { state: flags?.room_invitation === true ? 'unavailable' as const : 'legacy' as const };
  if (row.email.endsWith('@demo.condola.local')) return { state: 'unavailable' as const };
  const url = portalInviteUrl(input.origin, token);
  const rendered = invitationMail({ ...row, org_timezone: flags?.org_timezone, kind: row.kind as InvitationMailRow["kind"] }, url, true, input.now, input.mode);
  if (!rendered) return { state: 'unavailable' as const };
  return { state: 'ready' as const, message: { to: row.email, ...rendered, path: url } };
}
