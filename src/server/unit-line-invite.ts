import { createHash, randomBytes, randomUUID } from "node:crypto";
import { brandV3ReadForOrg } from "./brand-v3";
import type { Client } from "pg";
import { makeT, type Locale } from "@/i18n";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { svc, type SvcOptions } from "./db";
import { FlowError } from "./errors";
import { lockActive, nextFailure } from "./lockout";
import { lockPersonOn } from "./person-lock";
import type { Session } from "./types";

export const UNIT_LINE_TOKEN_ATTEMPT_LIMIT = 8;
export const UNIT_LINE_IP_ATTEMPT_LIMIT = 20;

export function newInviteToken(): string {
  return randomBytes(32).toString("base64url");
}

export function inviteTokenBytes(token: string): number {
  return Buffer.from(token, "base64url").length;
}

export function hashInviteToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function referrerHeaders(): Record<string, string> {
  return { "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" };
}

// 32-byte base64url token from newInviteToken() is exactly 43 chars.
export const INVITE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function joinLandingHeaders(): Record<string, string> {
  return {
    ...referrerHeaders(),
    "Content-Security-Policy":
      "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'",
    "X-Content-Type-Options": "nosniff",
  };
}

export function maskToken(token: string): string {
  if (token.length > 8) return token.slice(0, 2) + "…" + token.slice(-2);
  return "***";
}

export function landingHtml(locale: Locale = "zh-TW"): string {
  const message = makeT(locale)("i_uli_link_unusable");
  return [
    "<!doctype html>",
    `<html lang="${locale}">`,
    "<head>",
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    '<meta name="referrer" content="no-referrer" />',
    "<title>Condola</title>",
    "</head>",
    "<body>",
    "<main>",
    "<h1>Condola</h1>",
    `<p>${escapeHtml(message)}</p>`,
    "</main>",
    "</body>",
    "</html>",
  ].join("\n");
}

export function roleHomeFor(kind: Session["kind"], role: Session["role"], flagOn: boolean): string {
  if (flagOn && kind === "staff" && role === "accountant") return "/m/payments";
  if (kind === "tenant") return "/t";
  if (kind === "owner") return "/o";
  if (role === "admin" || role === "manager" || role === "accountant") return "/m";
  return "/m/tickets";
}

export function staffCanManage(session: Session): boolean {
  return session.kind === "staff" && (session.role === "admin" || session.role === "manager");
}

async function requireInviteStaff(session: Session): Promise<Session> {
  if (!staffCanManage(session)) throw new FlowError("errors.forbidden");
  return guardEffectiveSession(session, "leases.edit");
}

export function mapSqlError(err: unknown): never {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes("rate_limited")) throw new FlowError("errors.rateLimited");
  const codes = [
    "flag_off",
    "not_found",
    "expired",
    "revoked",
    "seat_cap",
    "staff_conflict",
    "identity_conflict",
    "multi_unit",
    "room_mismatch",
  ];
  for (const code of codes) {
    if (msg.includes(code)) throw new FlowError("errors." + code);
  }
  throw err;
}

async function withSql<T>(userId: string | null, fn: (client: Client) => Promise<T>, options?: SvcOptions): Promise<T> {
  return svc(userId, async (client) => {
    try {
      return await fn(client);
    } catch (err) {
      mapSqlError(err);
    }
  }, options);
}

function tokenAttemptKey(token: string): string {
  return `uli-token:${hashInviteToken(token)}`;
}

function ipAttemptKey(ip: string | undefined): string {
  return `uli-ip:${(ip || "unknown").trim().slice(0, 128) || "unknown"}`;
}

async function attemptLocked(key: string): Promise<boolean> {
  return withSql(null, async (client) => {
    const row = await client.query<{ locked_until: Date | null }>(
      `SELECT locked_until FROM app.unit_invite_attempts WHERE key = $1`,
      [key],
    );
    return lockActive(row.rows[0]?.locked_until ?? null, new Date());
  });
}

async function noteAttempt(key: string, limit: number): Promise<void> {
  await withSql(null, async (client) => {
    const now = new Date();
    const row = await client.query<{ failed_count: number; locked_until: Date | null }>(
      `SELECT failed_count, locked_until FROM app.unit_invite_attempts WHERE key = $1`,
      [key],
    );
    const current = row.rows[0];
    if (current && lockActive(current.locked_until, now)) return;
    const base = current && current.locked_until && !lockActive(current.locked_until, now) ? 0 : (current?.failed_count ?? 0);
    const next = nextFailure(base, now, limit);
    await client.query(
      `INSERT INTO app.unit_invite_attempts (key, failed_count, locked_until, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (key) DO UPDATE
         SET failed_count = EXCLUDED.failed_count, locked_until = EXCLUDED.locked_until, updated_at = now()`,
      [key, next.failedCount, next.lockedUntil],
    );
  });
}

async function noteFailure(token: string, ip: string | undefined): Promise<void> {
  await noteAttempt(tokenAttemptKey(token), UNIT_LINE_TOKEN_ATTEMPT_LIMIT);
  await noteAttempt(ipAttemptKey(ip), UNIT_LINE_IP_ATTEMPT_LIMIT);
}

export async function unitLineInviteOn(orgId: string): Promise<boolean> {
  return withSql(null, async (client) => {
    const res = await client.query<{ on: boolean }>("SELECT app.unit_line_invite_on($1) AS on", [orgId]);
    return res.rows[0]?.on === true;
  });
}

async function audit(
  client: Client,
  orgId: string,
  actorUserId: string | null,
  actorRole: string | null,
  tableName: string,
  rowId: string,
  action: "insert" | "update" | "delete",
  eventType: string,
  reason?: string,
) {
  await client.query(
    `INSERT INTO public.audit_log (org_id, actor_user_id, actor_role, table_name, row_id, action, event_type, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [orgId, actorUserId, actorRole, tableName, rowId, action, eventType, reason ?? null],
  );
}

export async function issueInvite(session: Session, unitId: string): Promise<{ token: string; path: string }> {
  session = await requireInviteStaff(session);
  if (!(await unitLineInviteOn(session.orgId))) throw new FlowError("errors.notFound");
  const token = newInviteToken();
  const hash = hashInviteToken(token);
  try {
    await withSql(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
      const { rows } = await client.query<{ id: string }>("SELECT app.unit_line_issue($1, $2, $3, $4) AS id", [session.orgId, unitId, hash, session.userId]);
      await client.query("SELECT app.unit_line_store_display($1, $2)", [rows[0].id, token]);
      await audit(client, session.orgId, session.userId, session.role, "unit_invite_secrets", unitId, "insert", "unit_line_issue", maskToken(token));
    }));
  } catch (err) {
    mapSqlError(err);
  }
  return { token, path: `/join/${token}` };
}

export async function rotateInvite(session: Session, unitId: string): Promise<{ token: string; path: string }> {
  session = await requireInviteStaff(session);
  if (!(await unitLineInviteOn(session.orgId))) throw new FlowError("errors.notFound");
  const token = newInviteToken();
  const hash = hashInviteToken(token);
  try {
    await withSql(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
      const { rows } = await client.query<{ id: string }>("SELECT app.unit_line_rotate($1, $2, $3, $4) AS id", [session.orgId, unitId, hash, session.userId]);
      await client.query("SELECT app.unit_line_store_display($1, $2)", [rows[0].id, token]);
      await audit(client, session.orgId, session.userId, session.role, "unit_invite_secrets", unitId, "insert", "unit_line_rotate", maskToken(token));
    }));
  } catch (err) {
    mapSqlError(err);
  }
  return { token, path: `/join/${token}` };
}


export function joinUrl(token: string): string {
  return `/join/${token}`;
}

export async function currentInvite(
  session: Session,
  unitId: string,
): Promise<{ token: string; path: string; expires_at: Date; bound: number; cap: number } | null> {
  session = await requireInviteStaff(session);
  if (!(await unitLineInviteOn(session.orgId))) throw new FlowError("errors.notFound");
  return withSql(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
    const { rows } = await client.query<{ token: string; expires_at: Date }>(
      `SELECT d.token, s.expires_at
         FROM app.unit_invite_secrets s
         JOIN app.unit_invite_display d ON d.secret_id = s.id
        WHERE s.org_id = $1 AND s.unit_id = $2 AND s.room_id IS NULL
          AND s.revoked_at IS NULL AND s.expires_at > now()
        ORDER BY s.created_at DESC
        LIMIT 1`,
      [session.orgId, unitId],
    );
    if (rows.length === 0) return null;
    const token = rows[0].token;
    const { rows: bindRows } = await client.query<{ bound: number }>(
      `SELECT count(*)::int AS bound
         FROM app.unit_bindings
        WHERE org_id = $1 AND unit_id = $2 AND room_id IS NULL
          AND status IN ('pending', 'lease_linked')`,
      [session.orgId, unitId],
    );
    return {
      token,
      path: joinUrl(token),
      expires_at: rows[0].expires_at,
      bound: bindRows[0].bound,
      cap: 4,
    };
  }));
}

export async function acceptBind(input: {
  orgId: string;
  unitId: string;
  token: string;
  lineSub: string;
  enteredName?: string;
  displayName?: string;
  ip?: string;
  userId?: string;
}): Promise<{ bindingId: string; userId: string }> {
  if (!(await unitLineInviteOn(input.orgId))) throw new FlowError("errors.notFound");
  if (/^\d{6}$/.test(input.token) || inviteTokenBytes(input.token) !== 32) {
    await noteFailure(input.token, input.ip);
    throw new FlowError("errors.invalid");
  }
  if ((await attemptLocked(tokenAttemptKey(input.token))) || (await attemptLocked(ipAttemptKey(input.ip)))) {
    throw new FlowError("errors.rateLimited");
  }
  const hash = hashInviteToken(input.token);
  const lineHash = createHash("sha256").update(input.lineSub).digest("hex");
  try { await assertRoomTokenLive(input.orgId, hash); } catch (err) { await noteFailure(input.token, input.ip); throw err; }
  const displayName = input.displayName || input.enteredName || "tenant";

  try {
    return await withSql(input.userId ?? null, async (client) => {
      let userId = input.userId;
      if (!userId) {
        const existing = await client.query<{ user_id: string }>(
          `SELECT user_id::text FROM app.unit_bindings
            WHERE line_identity_hash = $1
            ORDER BY (status IN ('pending','lease_linked')) DESC, bound_at DESC
            LIMIT 1`,
          [lineHash],
        );
        if (existing.rows[0]) userId = existing.rows[0].user_id;
      }
      if (!userId) {
        const email = `portal-${randomUUID()}@demo.condola.local`;
        const provisioned = await client.query<{ id: string }>(
          "SELECT app.provision_portal_user($1, $2, null) AS id",
          [email, displayName],
        );
        userId = provisioned.rows[0].id;
      }
      const contact = await client.query<{ id: string }>(
        `INSERT INTO public.contacts (org_id, user_id, is_tenant, display_name)
         VALUES ($1, $2, true, $3)
         ON CONFLICT (org_id, user_id) WHERE user_id IS NOT NULL AND is_tenant AND archived_at IS NULL
         DO UPDATE SET is_tenant = true
         RETURNING id`,
        [input.orgId, userId, displayName],
      );
      const contactId = contact.rows[0].id;
      const res = await client.query<{ id: string }>(
        "SELECT app.unit_line_accept($1, $2, $3, $4, $5, $6, $7, $8, $9) AS id",
        [input.orgId, input.unitId, hash, userId, lineHash, displayName, input.enteredName ?? null, contactId, input.ip ?? null],
      );
      const bindingId = res.rows[0].id;
      await audit(client, input.orgId, userId, null, "unit_bindings", bindingId, "insert", "unit_line_bound");
      return { bindingId, userId };
    });
  } catch (err) {
    await noteFailure(input.token, input.ip);
    throw err;
  }
}

/**
 * B-102: a ROOM invite exists only under brand_v3 (effective v2 + org brand_v3). If the flag is turned off after a
 * room invite was issued, its token stops working (404 like any unknown token) instead of binding a room that no
 * staff screen can show. Unit tokens are unaffected.
 */
async function assertRoomTokenLive(orgId: string, hash: string): Promise<void> {
  const room = await withSql(null, async (client) => (await client.query<{ room_id: string | null }>(
    "SELECT room_id::text FROM app.unit_invite_secrets WHERE org_id = $1 AND token_hash = $2", [orgId, hash])).rows[0]?.room_id ?? null);
  if (room && !(await brandV3ReadForOrg(orgId).catch(() => false))) throw new FlowError("errors.not_found");
}

export function existingLoginHash(userId: string): string {
  return createHash("sha256").update("existing-login:" + userId).digest("hex");
}

// TEN-29-AC2: existing-account bind; same unit lock and 4-seat cap as LINE accept. No new-signup path.
export async function acceptBindExisting(input: {
  orgId: string;
  unitId: string;
  token: string;
  userId: string;
  ip?: string;
  displayName?: string;
}): Promise<{ bindingId: string; userId: string }> {
  if (!(await unitLineInviteOn(input.orgId))) throw new FlowError("errors.notFound");
  if (!input.userId) throw new FlowError("errors.forbidden");
  if (/^\d{6}$/.test(input.token) || inviteTokenBytes(input.token) !== 32) {
    await noteFailure(input.token, input.ip);
    throw new FlowError("errors.invalid");
  }
  if ((await attemptLocked(tokenAttemptKey(input.token))) || (await attemptLocked(ipAttemptKey(input.ip)))) {
    throw new FlowError("errors.rateLimited");
  }
  const hash = hashInviteToken(input.token);
  const lineHash = existingLoginHash(input.userId);
  try { await assertRoomTokenLive(input.orgId, hash); } catch (err) { await noteFailure(input.token, input.ip); throw err; }
  const displayName = input.displayName || "tenant";

  try {
    return await withSql(input.userId, async (client) => {
      const userId = input.userId;
      const contact = await client.query<{ id: string }>(
        `INSERT INTO public.contacts (org_id, user_id, is_tenant, display_name)
         VALUES ($1, $2, true, $3)
         ON CONFLICT (org_id, user_id) WHERE user_id IS NOT NULL AND is_tenant AND archived_at IS NULL
         DO UPDATE SET is_tenant = true
         RETURNING id`,
        [input.orgId, userId, displayName],
      );
      const contactId = contact.rows[0].id;
      const res = await client.query<{ id: string }>(
        "SELECT app.unit_line_accept($1, $2, $3, $4, $5, $6, $7, $8, $9) AS id",
        [input.orgId, input.unitId, hash, userId, lineHash, displayName, null, contactId, input.ip ?? null],
      );
      const bindingId = res.rows[0].id;
      await audit(client, input.orgId, userId, null, "unit_bindings", bindingId, "insert", "unit_line_bound");
      return { bindingId, userId };
    });
  } catch (err) {
    await noteFailure(input.token, input.ip);
    throw err;
  }
}

export async function removeBinding(session: Session, bindingId: string): Promise<void> {
  session = await requireInviteStaff(session);
  if (!(await unitLineInviteOn(session.orgId))) throw new FlowError("errors.notFound");

  try {
    await withSql(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
      const binding = await client.query<{ user_id: string; contact_id: string | null }>(
        "SELECT user_id, contact_id FROM app.unit_bindings WHERE id = $1 AND org_id = $2",
        [bindingId, session.orgId],
      );
      const userId = binding.rows[0]?.user_id ?? null;
      const contactId = binding.rows[0]?.contact_id ?? null;
      await client.query("SELECT app.unit_line_remove($1, $2, $3)", [session.orgId, bindingId, session.userId]);
      if (userId) {
        await client.query(
          `INSERT INTO app.unit_bind_impostor_flags (org_id, binding_id, table_name, row_id, reason)
           SELECT $1, $2, 'maintenance_tickets', t.id, 'impostor-touched'
           FROM public.maintenance_tickets t
           WHERE t.org_id = $1 AND t.reported_by_user = $3`,
          [session.orgId, bindingId, userId],
        );
        await client.query(
          `INSERT INTO app.unit_bind_impostor_flags (org_id, binding_id, table_name, row_id, reason)
           SELECT $1, $2, 'messages', t.id, 'impostor-touched'
           FROM public.messages t
           WHERE t.org_id = $1 AND t.sender_user_id = $3`,
          [session.orgId, bindingId, userId],
        );
      }
      if (contactId) {
        await client.query(
          `INSERT INTO app.unit_bind_impostor_flags (org_id, binding_id, table_name, row_id, reason)
           SELECT $1, $2, 'identity_documents', t.id, 'impostor-touched'
           FROM public.identity_documents t
           WHERE t.org_id = $1 AND t.contact_id = $3`,
          [session.orgId, bindingId, contactId],
        );
      }
      await audit(client, session.orgId, session.userId, session.role, "unit_bindings", bindingId, "update", "unit_line_remove");
    }), { first: async (client) => {
      // Removing the last room of a person signs them out, so the person comes first (person-lock.ts).
      const bound = (await client.query<{ user_id: string | null }>(
        "SELECT user_id FROM app.unit_bindings WHERE id = $1 AND org_id = $2", [bindingId, session.orgId])).rows[0]?.user_id;
      if (bound) await lockPersonOn(client, bound);
    } });
  } catch (err) {
    mapSqlError(err);
  }
}

export async function includeOnLease(
  session: Session,
  leaseId: string,
  unitId: string,
  bindingIds: string[],
): Promise<void> {
  session = await requireInviteStaff(session);
  if (!(await unitLineInviteOn(session.orgId))) throw new FlowError("errors.notFound");
  try {
    await withSql(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
      await client.query("SELECT app.unit_line_include_on_lease($1, $2, $3, $4)", [
        session.orgId,
        leaseId,
        unitId,
        bindingIds,
      ]);
    }));
  } catch (err) {
    mapSqlError(err);
  }
}

export interface TenantPortalView {
  viewLeaseLabel: string;
  showPay: boolean;
  showId: boolean;
  showRepair: boolean;
  showMessages: boolean;
}

export async function tenantPortalView(orgId: string, userId: string, unitId: string): Promise<TenantPortalView> {
  return withSql(null, async (client) => {
    const res = await client.query<{ status: string }>(
      `SELECT status FROM app.unit_bindings
        WHERE org_id = $1 AND user_id = $2 AND unit_id = $3 AND status IN ('pending','lease_linked')`,
      [orgId, userId, unitId],
    );
    const row = res.rows[0];
    if (row?.status === "lease_linked") {
      return { viewLeaseLabel: "lease", showPay: true, showId: true, showRepair: true, showMessages: true };
    }
    if (row?.status === "pending") {
      return {
        viewLeaseLabel: "等待管理方確認租約",
        showPay: false,
        showId: false,
        showRepair: false,
        showMessages: false,
      };
    }
    return { viewLeaseLabel: "", showPay: false, showId: false, showRepair: false, showMessages: false };
  });
}

export async function listBindings(session: Session, unitId: string): Promise<Record<string, unknown>[]> {
  session = await requireInviteStaff(session);
  return withSql(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
    const res = await client.query(
      "SELECT * FROM app.unit_bindings WHERE org_id = $1 AND unit_id = $2 ORDER BY bound_at DESC",
      [session.orgId, unitId],
    );
    return res.rows as Record<string, unknown>[];
  }));
}

export async function listInvites(session: Session, unitId: string): Promise<Record<string, unknown>[]> {
  session = await requireInviteStaff(session);
  return withSql(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
    const res = await client.query(
      "SELECT id, org_id, unit_id, expires_at, revoked_at, issued_by, created_at FROM app.unit_invite_secrets WHERE org_id = $1 AND unit_id = $2 ORDER BY created_at DESC",
      [session.orgId, unitId],
    );
    return res.rows as Record<string, unknown>[];
  }));
}

/**
 * B-102 INV-ROOM (MGT-147): one invite per room of a by_room unit. Same staff admission and audit as the unit
 * invite; the SQL gateway re-checks the flag, the unit (by_room, live) and the room (live, in that unit).
 * Issue and rotate are the same operation for a room (the gateway revokes the room's live secret first).
 */
/**
 * B-102: get-or-create for a room (opening its panel or the all-rooms list). Atomic in SQL: a live room invite is
 * kept, so concurrent openings never revoke each other's link. Returns whether a new invite was created.
 */
export async function ensureRoomInvite(session: Session, unitId: string, roomId: string): Promise<boolean> {
  session = await requireInviteStaff(session);
  if (!(await unitLineInviteOn(session.orgId))) throw new FlowError("errors.notFound");
  // B-102: room invites exist only under brand_v3; every room helper refuses on its own, not only its callers.
  if (!(await brandV3ReadForOrg(session.orgId).catch(() => false))) throw new FlowError("errors.notFound");
  const token = newInviteToken();
  const hash = hashInviteToken(token);
  try {
    return await withSql(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
      const { rows } = await client.query<{ id: string | null }>("SELECT app.unit_line_ensure_room($1, $2, $3, $4, $5) AS id", [session.orgId, unitId, roomId, hash, session.userId]);
      if (!rows[0]?.id) return false;
      await client.query("SELECT app.unit_line_store_display($1, $2)", [rows[0].id, token]);
      await audit(client, session.orgId, session.userId, session.role, "unit_invite_secrets", roomId, "insert", "unit_line_issue_room", maskToken(token));
      return true;
    }));
  } catch (err) {
    mapSqlError(err);
  }
}

export async function issueRoomInvite(session: Session, unitId: string, roomId: string): Promise<{ token: string; path: string }> {
  session = await requireInviteStaff(session);
  if (!(await unitLineInviteOn(session.orgId))) throw new FlowError("errors.notFound");
  // B-102: room invites exist only under brand_v3; every room helper refuses on its own, not only its callers.
  if (!(await brandV3ReadForOrg(session.orgId).catch(() => false))) throw new FlowError("errors.notFound");
  const token = newInviteToken();
  const hash = hashInviteToken(token);
  try {
    await withSql(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
      const { rows } = await client.query<{ id: string }>("SELECT app.unit_line_issue_room($1, $2, $3, $4, $5) AS id", [session.orgId, unitId, roomId, hash, session.userId]);
      await client.query("SELECT app.unit_line_store_display($1, $2)", [rows[0].id, token]);
      await audit(client, session.orgId, session.userId, session.role, "unit_invite_secrets", roomId, "insert", "unit_line_issue_room", maskToken(token));
    }));
  } catch (err) {
    mapSqlError(err);
  }
  return { token, path: `/join/${token}` };
}

/** B-102: the room's live invite and its own seat count (4 per room). Null when the room has no live invite. */
export async function currentRoomInvite(
  session: Session,
  unitId: string,
  roomId: string,
): Promise<{ token: string; path: string; expires_at: Date; bound: number; cap: number } | null> {
  session = await requireInviteStaff(session);
  if (!(await unitLineInviteOn(session.orgId))) throw new FlowError("errors.notFound");
  // B-102: room invites exist only under brand_v3; every room helper refuses on its own, not only its callers.
  if (!(await brandV3ReadForOrg(session.orgId).catch(() => false))) throw new FlowError("errors.notFound");
  return withSql(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
    const { rows } = await client.query<{ token: string; expires_at: Date }>(
      `SELECT d.token, s.expires_at
         FROM app.unit_invite_secrets s
         JOIN app.unit_invite_display d ON d.secret_id = s.id
         JOIN public.rooms r ON r.org_id = s.org_id AND r.unit_id = s.unit_id AND r.id = s.room_id AND r.archived_at IS NULL
         JOIN public.units u ON u.org_id = s.org_id AND u.id = s.unit_id AND u.rental_mode = 'by_room' AND u.archived_at IS NULL
        WHERE s.org_id = $1 AND s.unit_id = $2 AND s.room_id = $3
          AND s.revoked_at IS NULL AND s.expires_at > now()
        ORDER BY s.created_at DESC
        LIMIT 1`,
      [session.orgId, unitId, roomId],
    );
    if (rows.length === 0) return null;
    const { rows: bindRows } = await client.query<{ bound: number }>(
      `SELECT count(*)::int AS bound FROM app.unit_bindings
        WHERE org_id = $1 AND unit_id = $2 AND room_id = $3 AND status IN ('pending', 'lease_linked')`,
      [session.orgId, unitId, roomId],
    );
    return { token: rows[0].token, path: joinUrl(rows[0].token), expires_at: rows[0].expires_at, bound: bindRows[0].bound, cap: 4 };
  }));
}
