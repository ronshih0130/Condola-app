import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { FlowError } from "./errors";
import { IMPORT_FIELDS, type ImportField } from "./owner-import";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import type { Session } from "./types";

/**
 * B-058 / DO-2 desktop import grid, server side (design note §1, §7, §8, §10). Flag `ai_import_grid`
 * (organizations.feature_flags, strict boolean true; default absent = OFF; no platform_settings row) is read together
 * with brand_v3. OFF: /m/import renders today's wizard unchanged, POST /api/import/mapping is a 404 before its body,
 * and POST /api/import ignores the grid's commit fields, so it writes exactly what it writes today. Nothing here calls
 * a model or any network service (PLT-42-AC1…AC4 stay release-blocked; 0 outbound).
 * Before it is switched on: the page then has to say that an outside AI service is involved (MGT-183-AC3); `im_local` doesn't say it.
 */
export const IMPORT_GRID_FLAG = "ai_import_grid";
/** gridSkipped bound (design note §7). */
export const GRID_SKIPPED_MAX = 10_000;
/** More columns than any import sheet carries; a longer mapping is malformed. */
export const GRID_COLUMNS_MAX = 200;
/** POST /api/import/mapping body cap: one signature in a small envelope. */
export const GRID_LOOKUP_BODY_LIMIT = 1024;

export type GridAudit = { gridSkipped?: number; headerSignature?: string; mapping?: (ImportField | null)[] };

/** The org's own override. A failed read THROWS (importGridEnabledForOrg turns that into OFF). */
export async function readOrgImportGridFlag(orgId: string): Promise<unknown> {
  const { query } = await import("./db");
  const { rows } = await query<{ flag: unknown }>(
    `SELECT feature_flags -> '${IMPORT_GRID_FLAG}' AS flag FROM public.organizations WHERE id = $1`,
    [orgId],
  );
  return rows[0]?.flag;
}

/** Fail closed: a missing org, a non-true value or a failed lookup is OFF. Never rejects. */
export async function importGridEnabledForOrg(
  orgId: string | null | undefined,
  lookup: (orgId: string) => Promise<unknown> = readOrgImportGridFlag,
): Promise<boolean> {
  if (!orgId) return false;
  try {
    return (await lookup(orgId)) === true;
  } catch {
    return false;
  }
}

export const isHeaderSignature = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

const FIELDS = new Set<string>(IMPORT_FIELDS);

/** A field per column index; each field at most once; null = not imported. */
export function isGridMapping(value: unknown): value is (ImportField | null)[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > GRID_COLUMNS_MAX) return false;
  const seen = new Set<string>();
  for (const item of value) {
    if (item === null) continue;
    if (typeof item !== "string" || !FIELDS.has(item) || seen.has(item)) return false;
    seen.add(item);
  }
  return true;
}

/** A page or a remembered mapping from before MGT-185a-AC5 can still name 期初欠款: only that column is dropped. */
function gridMapping(value: unknown): (ImportField | null)[] | null {
  const mapping: unknown = Array.isArray(value) ? value.map(item => item === "opening" ? null : item) : value;
  return isGridMapping(mapping) ? mapping : null;
}

/**
 * The commit body's optional grid fields (PLT-42-AC4, design note §7): gridSkipped is an integer 0…10,000,
 * headerSignature a SHA-256 hex, mapping a field per column. Anything malformed is rejected (im_body). Only called
 * while the flag is ON; OFF, the route never reads them.
 */
export function parseGridAudit(raw: unknown): GridAudit {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new FlowError("im_body");
  const record = raw as Record<string, unknown>;
  const out: GridAudit = {};
  if (record.gridSkipped !== undefined) {
    const value = record.gridSkipped;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > GRID_SKIPPED_MAX) throw new FlowError("im_body");
    out.gridSkipped = value;
  }
  if (record.headerSignature !== undefined) {
    if (!isHeaderSignature(record.headerSignature)) throw new FlowError("im_body");
    out.headerSignature = record.headerSignature;
  }
  if (record.mapping !== undefined) {
    const mapping = gridMapping(record.mapping);
    if (!mapping) throw new FlowError("im_body");
    out.mapping = mapping;
  }
  return out;
}

/** The lookup API's 403 check before the body: props.edit (admin, manager; MGT-117-AC12). Null when refused. */
export async function authorizeImportGrid(input: Session): Promise<Session | null> {
  try {
    const session = await guardEffectiveSession(input, "props.edit");
    assertPerm(session, "props.edit");
    assertPerm(session, "leases.edit");
    return session.kind === "staff" ? session : null;
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") return null;
    throw error;
  }
}

/**
 * MGT-117-AC10 remembered mapping. Filters this organization's succeeded import_jobs by
 * column_map->>'headerSignature' FIRST, then takes the newest by finished_at, so A → B → A restores A's mapping.
 * RLS-scoped through the session transaction (import_jobs is admin/manager, own org). No cell values are stored or read.
 */
export async function rememberedImportMapping(session: Session, signature: string): Promise<(ImportField | null)[] | null> {
  session = await guardEffectiveSession(session, "props.edit");
  assertPerm(session, "props.edit");
  if (!isHeaderSignature(signature)) throw new FlowError("im_body");
  const found = await tx(session.userId, async client => withEffectiveAuthority(client, session, "props.edit", async () => {
    const { rows } = await client.query<{ mapping: unknown }>(
      `SELECT column_map -> 'mapping' AS mapping
         FROM import_jobs
        WHERE org_id = $1 AND status = 'succeeded' AND column_map ->> 'headerSignature' = $2
        ORDER BY finished_at DESC NULLS LAST, created_at DESC
        LIMIT 1`,
      [session.orgId, signature],
    );
    return rows[0]?.mapping;
  }), requireOrgScope(session), { readOnly: true });
  return gridMapping(found);
}
