import { createHash } from "node:crypto";
import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { DAILY_OPS_FLAG_SQL } from "./b057-daily-ops-flags";
import { recordMoneyBackHref } from "./b074-record-money";
import { svc, tx } from "./db";
import { createTicket } from "./domain";
import { FlowError, logServerError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { can, canTicketPhotos } from "./perms";
import { isUuid } from "./repair-rules";
import { staffAnswerFormOn } from "./staff-visit-answer";
import type { Session } from "./types";

/**
 * B-074 slice A3 (MGT-143-AC2, AC3, AC5; Brand 3.0 frame R6-PHOTO 「拍照建立報修」; CoS 12/05 Q-M1).
 * - Who: staff with tickets.update AND canTicketPhotos (P-ADM, P-MGR, P-MNT; an accountant has neither). Tenants,
 *   owners and vendors are forbidden.
 * - Where: brand_v3 AND the org flag photo_repair_v1 (default OFF; a failed lookup is OFF); pages and the route check both.
 * - What: the repair is created on the unit's one active lease through the unchanged staff createTicket path
 *   (status open, tickets.update). A unit with no active lease, or with several (room leases), is refused and nothing
 *   is written (Q-M1). A request receipt (app.b074_photo_repair_*) in the same transaction makes a retried
 *   「建立報修」 return the repair the first attempt created. The photo then goes through the existing
 *   /api/tickets/photos/sign → upload → /api/tickets/photos/confirm.
 * - Nothing here sends anything outside the app.
 */
export const PHOTO_REPAIR_FLAG = "photo_repair_v1";
/** The repair's title when 發生什麼事 is left empty (a new string, proposed to the CoS 12/05). */
export const PHOTO_REPAIR_DEFAULT_TITLE = "照片報修";
const DESCRIPTION_MAX = 200;

/** The item predicate alone. A failed read THROWS. */
export async function photoRepairFlagOn(orgId: string): Promise<boolean> {
  if (!isUuid(orgId)) return false;
  return svc(null, async client => (await client.query<{ on: boolean }>(DAILY_OPS_FLAG_SQL, [orgId, PHOTO_REPAIR_FLAG])).rows[0]?.on === true);
}

/** MGT-143-AC3: the item flag for the organization (brand_v3 is checked separately by each page and route, like
 * recordMoneyEnabledForOrg). A failed lookup, or a missing org, is false. */
export async function photoRepairEnabledForOrg(orgId: string | null | undefined, lookup: (orgId: string) => Promise<unknown> = photoRepairFlagOn): Promise<boolean> {
  if (!orgId) return false;
  try { return (await lookup(orgId)) === true; } catch { return false; }
}

/** The viewer may create a repair with a photo: staff, tickets.update and the ticket-photo capability. */
export function photoRepairAllowed(session: Session): boolean {
  return session.kind === "staff" && !session.needsSandbox && can(session, "tickets.update") && canTicketPhotos(session);
}

export type PhotoRepairUnit = { unitId: string; propertyName: string; unitLabel: string; status: "one" | "vacant" | "multiple" };
export type PhotoRepairChoices = { state: "forbidden" | "unavailable" } | { state: "ready"; units: PhotoRepairUnit[] };

const TODAY_SQL = "(SELECT (now() AT TIME ZONE lp.timezone)::date FROM properties lp WHERE lp.id = l.property_id)";
const HAS_LEFT_SQL = (l: string) => `app.b124_lease_ended(${l}.status::text, ${l}.terminated_on, ${l}.moved_out_on, ${TODAY_SQL})`;
/** MGT-202-AC5c: a repair belongs to who lives there today: never to a tenant who has left, nor to the next one while the present one is there. */
const REPAIR_LEASE_SQL = `l.status = 'active' AND NOT ${HAS_LEFT_SQL("l")} AND (l.start_date <= ${TODAY_SQL} OR NOT EXISTS (SELECT 1 FROM leases o
    WHERE o.org_id = l.org_id AND o.unit_id = l.unit_id AND o.id <> l.id AND o.status = 'active' AND o.start_date <= ${TODAY_SQL} AND NOT ${HAS_LEFT_SQL("o")}
      AND (o.target_room_id = l.target_room_id OR o.target_unit_id IS NOT NULL OR l.target_unit_id IS NOT NULL)))`;

/** $1 org (session). Every unit on a non-archived property, with how many active leases a repair can belong to (0, 1 or more). */
export const PHOTO_REPAIR_UNITS_SQL = `SELECT u.id::text AS "unitId", p.name AS "propertyName", u.label AS "unitLabel",
  (SELECT count(*) FROM leases l WHERE l.org_id = u.org_id AND l.unit_id = u.id AND ${REPAIR_LEASE_SQL})::int AS active
  FROM units u JOIN properties p ON p.id = u.property_id AND p.org_id = u.org_id
 WHERE u.org_id = $1 AND u.archived_at IS NULL AND p.archived_at IS NULL
 ORDER BY p.name, u.label, u.id`;

/** $1 org, $2 unit. The unit (if it is this organization's and not archived) and up to two of its active leases;
 * the writer needs exactly one. */
const UNIT_LEASES_SQL = `SELECT u.id::text AS unit,
  ARRAY(SELECT l.id::text FROM leases l WHERE l.org_id = u.org_id AND l.unit_id = u.id AND ${REPAIR_LEASE_SQL} ORDER BY l.id LIMIT 2) AS leases
  FROM units u JOIN properties p ON p.id = u.property_id AND p.org_id = u.org_id AND p.archived_at IS NULL
 WHERE u.org_id = $1 AND u.id = $2 AND u.archived_at IS NULL`;

function unitStatus(active: number): PhotoRepairUnit["status"] {
  return active === 1 ? "one" : active === 0 ? "vacant" : "multiple";
}

type Deps = { transaction?: typeof tx };

export async function photoRepairChoices(input: Session, deps: Deps = {}): Promise<PhotoRepairChoices> {
  try {
    const session = await guardEffectiveSession(input, "tickets.update");
    if (!photoRepairAllowed(session)) return { state: "forbidden" };
    const rows = await (deps.transaction ?? tx)(session.userId, client => withEffectiveReadAuthority(client, session, "tickets.update", async () => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return (await client.query<{ unitId: string; propertyName: string; unitLabel: string; active: number }>(PHOTO_REPAIR_UNITS_SQL, [session.orgId])).rows;
    }), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
    return { state: "ready", units: rows.map(row => ({ unitId: row.unitId, propertyName: row.propertyName, unitLabel: row.unitLabel, status: unitStatus(Number(row.active)) })) };
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") return { state: "forbidden" };
    logServerError("b074_photo_repair_choices", error);
    return { state: "unavailable" };
  }
}

/** 「已依前一頁帶入」: the unit of the page the 「＋」 was opened from (a unit, a tenant or a lease page), else none.
 * Read as the viewer (RLS) in their organization; anything unreadable is simply not prefilled. */
export async function photoRepairPrefill(input: Session, from: unknown, deps: Deps = {}): Promise<string | undefined> {
  if (typeof from !== "string") return undefined;
  const match = /^\/m\/(units|tenants|leases)\/([0-9a-fA-F-]{36})(?:[/?#]|$)/.exec(from);
  if (!match || !isUuid(match[2])) return undefined;
  try {
    const session = await guardEffectiveSession(input, "tickets.update");
    if (!photoRepairAllowed(session)) return undefined;
    const sql = match[1] === "units"
      ? `SELECT u.id::text AS id FROM units u WHERE u.org_id = $1 AND u.id = $2`
      : match[1] === "leases"
        ? `SELECT l.unit_id::text AS id FROM leases l WHERE l.org_id = $1 AND l.id = $2`
        : `SELECT l.unit_id::text AS id FROM lease_parties lp JOIN leases l ON l.id = lp.lease_id AND l.org_id = lp.org_id
            WHERE lp.org_id = $1 AND lp.contact_id = $2 AND l.status = 'active' ORDER BY l.start_date DESC, l.id LIMIT 2`;
    const rows = await (deps.transaction ?? tx)(session.userId, client => withEffectiveReadAuthority(client, session, "tickets.update", async () =>
      (await client.query<{ id: string }>(sql, [session.orgId, match[2]])).rows), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
    // A tenant on two active leases has no single unit to prefill.
    return rows.length === 1 ? rows[0].id : undefined;
  } catch {
    return undefined;
  }
}

/** Only a same-site manager path may be the 「取消」 target; the form itself falls back to /m/tickets. */
export function photoRepairBackHref(from: unknown): string {
  const back = recordMoneyBackHref(from);
  // recordMoneyBackHref's own fallback is /m/payments; only a real /m/payments origin keeps it.
  if (back === "/m/payments" && from !== "/m/payments") return "/m/tickets";
  return /^\/m\/tickets\/new\/photo(?:[/?#]|$)/.test(back) ? "/m/tickets" : back;
}

export type PhotoRepairResult =
  | { ok: true; ticketId: string }
  | { ok: false; error: "vacant" | "multiple" | "errors.forbidden" | "errors.notFound" | "errors.invalid" | "errors.generic" };

/** The receipt's payload: the same key with another unit or sentence is refused, never silently replayed. */
export function photoRepairDigest(unitId: string, description: string): string {
  return createHash("sha256").update(JSON.stringify({ v: 1, unitId, description })).digest("hex");
}

/** app.b074_photo_repair_lookup's refusal: a raised 23505 with no constraint (mapDbError keeps only code and constraint).
 * A real unique-index conflict (for example a concurrent ticket number) names its constraint and stays errors.generic. */
function photoRepairReused(error: unknown): boolean {
  const cause = error instanceof FlowError ? (error as { cause?: { code?: unknown; constraint?: unknown } }).cause : undefined;
  return cause?.code === "23505" && cause.constraint === undefined;
}

export async function createPhotoRepair(input: Session, body: unknown, deps: Deps = {}): Promise<PhotoRepairResult> {
  const fields = body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  const requestId = fields?.requestId, unitId = fields?.unitId, raw = fields?.description ?? "";
  if (typeof requestId !== "string" || !isUuid(requestId) || typeof unitId !== "string" || !isUuid(unitId) || typeof raw !== "string") {
    return { ok: false, error: "errors.invalid" };
  }
  const description = raw.replace(/\s+/g, " ").trim();
  if (description.length > DESCRIPTION_MAX) return { ok: false, error: "errors.invalid" };
  let session: Session;
  try {
    session = await guardEffectiveSession(input, "tickets.update");
  } catch {
    return { ok: false, error: "errors.forbidden" };
  }
  if (!photoRepairAllowed(session)) return { ok: false, error: "errors.forbidden" };
  try {
    const digest = photoRepairDigest(unitId, description);
    const found = await (deps.transaction ?? tx)(session.userId, client => withEffectiveReadAuthority(client, session, "tickets.update", async () => {
      // A retry after a lost answer returns the repair even if the unit's leases changed since (writes nothing).
      const prior = (await client.query<{ id: string | null }>("SELECT app.b074_photo_repair_lookup($1,$2,$3)::text AS id", [session.orgId, requestId, digest])).rows[0]?.id;
      if (prior) return { prior };
      return (await client.query<{ unit: string; leases: string[] }>(UNIT_LEASES_SQL, [session.orgId, unitId])).rows[0];
    }), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
    if (found && "prior" in found) return { ok: true, ticketId: found.prior };
    if (!found) return { ok: false, error: "errors.notFound" };
    if (found.leases.length === 0) return { ok: false, error: "vacant" };
    if (found.leases.length > 1) return { ok: false, error: "multiple" };
    const ticketId = await createTicket(session,
      { leaseId: found.leases[0], category: "other", title: description || PHOTO_REPAIR_DEFAULT_TITLE, description },
      undefined, { requestId, digest },
      // MGT-205-AC5: the lease's one tenant is whose repair it is. Nobody is asked here, so with two or more the repair page asks.
      ...(await staffAnswerFormOn(session) ? [{ requestId, contactId: null, slots: null, asked: false }] : []));
    return { ok: true, ticketId };
  } catch (error) {
    if (error instanceof FlowError && (error.key === "errors.forbidden" || error.key === "errors.notFound")) return { ok: false, error: error.key };
    // The same request id with another unit or sentence (app.b074_photo_repair_lookup raises 23505): nothing was written.
    if (photoRepairReused(error)) return { ok: false, error: "errors.invalid" };
    logServerError("b074_photo_repair_create", error);
    return { ok: false, error: "errors.generic" };
  }
}
