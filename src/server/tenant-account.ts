import type { Client } from "pg";
import type { tenantLeases } from "./queries";
import { many, tx } from "./db";
import { effectiveReadOptions, guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { FlowError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { dropSetUpsOn, lockPersonOn } from "./person-lock";
import { tenantCancellation } from "./tenant-lease-history";
import { mgt190, mgt190English } from "../i18n/lanes/brand-v3-mgt190";
import type { Session } from "./types";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type TenantSessionRow = { id: string; created_at: string; last_active_at: string; expires_at: string; current: boolean };
const tenant = (s: Session) => s.kind === "tenant" && uuid.test(s.orgId) && uuid.test(s.sessionId ?? "");

/** B-020: own active sessions; null when the flag is OFF or the caller is not an admitted tenant. */
export async function tenantSessions(session: Session): Promise<TenantSessionRow[] | null> {
  if (!tenant(session)) return null;
  session = await guardEffectiveSession(session, null);
  try {
    return await tx(session.userId, async (client) => (await client.query<Omit<TenantSessionRow, "current">>(
      `SELECT id::text,created_at::text,last_active_at::text,expires_at::text FROM app.b020_my_sessions($1)`, [session.orgId])).rows
      .map((r) => ({ ...r, current: r.id === session.sessionId })), requireOrgScope(session), { readOnly: true });
  } catch { return null; }
}

// Flag portion of app.b020_admit (20261106140000_b020_tenant_account.sql:47-50).
// Keep JSONB containment in Postgres. A mixed array can still contain this exact UUID.
export const TENANT_ACCOUNT_GATE_SQL = `SELECT EXISTS (
       SELECT 1 FROM public.platform_settings f
       JOIN public.organizations o ON o.id = $1::uuid
       WHERE f.key = 'tenant_account_settings'
         AND f.value->'enabled' = 'true'::jsonb
         AND jsonb_typeof(f.value->'allowed_org_ids') = 'array'
         AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)
         AND o.feature_flags->'tenant_account_settings' = 'true'::jsonb
     ) AS enabled`;

async function tenantAccountGateOn(client: Client, session: Session): Promise<boolean> {
  if (!tenant(session)) return false;
  const { rows } = await client.query<{ enabled: boolean }>(TENANT_ACCOUNT_GATE_SQL, [session.orgId]);
  if (typeof rows[0]?.enabled !== "boolean") throw new Error("Missing tenant account gate result");
  return rows[0].enabled;
}

/** B047 Q9: only B020 can admit the tenant. Never load session details on /t. */
async function tenantAccountEntryAllowed(client: Client, session: Session): Promise<boolean> {
  if (!await tenantAccountGateOn(client, session)) return false;
  return (await client.query<{ allowed: boolean }>(
    "SELECT EXISTS(SELECT 1 FROM app.b020_my_sessions($1)) AS allowed", [session.orgId])).rows[0]?.allowed === true;
}

type TenantLeases = Awaited<ReturnType<typeof tenantLeases>>;

/** /t only. Keep the shared picker projection and authority, including on an empty result. */
export async function tenantHomeLeases(session: Session, v3 = false) {
  session = await guardEffectiveSession(session, null);
  let fallback: TenantLeases | undefined;
  let notice: { cancellationMessage?: string } = {};
  try {
    return await tx(session.userId, async client => {
      const leases = await withEffectiveReadAuthority(client, session, null, () => many<TenantLeases[number]>(
        client,
        `SELECT lease_id::text, org_id::text, firm_name, property_name, address_display, unit_label, room_label,
              lease_status::text, start_date::text, end_date::text, thread_id::text
         FROM tenant_lease_picker`,
      ));
      if (v3 && !leases.length) {
        const cancelled = await tenantCancellation(session, client);
        if (cancelled) notice = { cancellationMessage: (session.locale === "en" ? mgt190English : mgt190).tenant(cancelled.company) };
      }
      // resolveIdentity already pinned the owned selection. Never take the first picker's org.
      try {
        return { leases, ...notice, accountAllowed: await tenantAccountEntryAllowed(client, session) };
      } catch (error) {
        // Let tx roll back and log the fault. Only the optional read may fall back.
        fallback = leases;
        throw error;
      }
    }, requireOrgScope(session), { ...effectiveReadOptions(session), readOnly: true });
  } catch (error) {
    if (!fallback) throw error;
    return { leases: fallback, ...notice, accountAllowed: false };
  }
}

/** Revoke another of the caller's sessions; the current session cannot be revoked here. */
export async function revokeTenantSession(session: Session, sessionId: string) {
  if (!tenant(session) || !uuid.test(sessionId) || sessionId === session.sessionId) return { state: "unavailable" as const };
  session = await guardEffectiveSession(session, null);
  try {
    await tx(session.userId, async (client) => {
      const ended = (await client.query<{ ok: boolean }>(
        `SELECT app.b020_revoke_session($1,$2,$3) AS ok`, [session.orgId, sessionId, session.sessionId])).rows[0].ok;
      // Nothing ended: the open set-ups stay too.
      if (!ended) throw new FlowError("errors.notFound");
    }, requireOrgScope(session), { first: async (client) => {
      await lockPersonOn(client, session.userId);
      await dropSetUpsOn(client, session.userId);
    } });
    return { state: "revoked" as const };
  } catch { return { state: "unavailable" as const }; }
}

/** Idempotent data request (backend only; UI waits for approved copy). */
export async function submitTenantDataRequest(session: Session, input: { requestId: string; kind: "export" | "correction" | "deletion" }) {
  if (!tenant(session) || !uuid.test(input?.requestId ?? "") || !["export", "correction", "deletion"].includes(input?.kind)) return { state: "unavailable" as const };
  session = await guardEffectiveSession(session, null);
  try {
    const id = await tx(session.userId, async (client) => (await client.query<{ id: string }>(
      `SELECT app.b020_submit_data_request($1,$2,$3)::text AS id`, [session.orgId, input.requestId, input.kind])).rows[0].id, requireOrgScope(session));
    return { state: "submitted" as const, id };
  } catch { return { state: "unavailable" as const }; }
}
