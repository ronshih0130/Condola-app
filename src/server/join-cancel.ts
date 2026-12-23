import type { Client } from "pg";
import { asService } from "./b109b-run-split";
import { assertCustomAuthorityOn, guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { FlowError } from "./errors";
import { EsignRepo } from "./esign/repo";
import { requireOrgScope } from "./org-guard";
import { isUuid } from "./repair-rules";
import { assertStaff, type Session } from "./types";

export type DetachInput = { contactId: string; version: string; reason: string; idempotencyKey: string };
export type Detached = { cancellationId: string; replayed: boolean; inviteClosed: boolean };
/** Signings that end with the join, in lock order. */
export type OpenSigning = { lease_id: string; case_id: string; version_id: string; status: string };

const REFUSED: Record<string, string> = {
  notFound: "errors.notFound", required: "errors.required", changed: "errors.joinChanged", signingOpen: "errors.joinChanged",
};

/** PLT-77-AC8: what the administrator is looking at. Null when nobody has joined. */
export async function joinVersionOn(client: Client, session: Session, contactId: string): Promise<string | null> {
  assertStaff(session, ["admin"], "leases.edit");
  await assertCustomAuthorityOn(client, session, "leases.edit");
  return asService(client, async () => (await client.query<{ version: string | null }>(
    "SELECT app.plt77_join_version($1,$2) AS version", [session.orgId, contactId])).rows[0]?.version ?? null);
}

export async function openSigningsOn(client: Client, session: Session, contactId: string): Promise<OpenSigning[]> {
  assertStaff(session, ["admin"], "leases.edit");
  await assertCustomAuthorityOn(client, session, "leases.edit");
  return asService(client, async () => (await client.query<OpenSigning>(
    "SELECT lease_id::text,case_id::text,version_id::text,status FROM app.plt77_open_signings($1,$2)", [session.orgId, contactId])).rows);
}

function checked(input: DetachInput): DetachInput {
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!isUuid(input.contactId) || !isUuid(input.idempotencyKey) || !reason || reason.length > 2000) throw new FlowError("errors.required");
  if (typeof input.version !== "string" || !/^[0-9a-f]{64}$/.test(input.version)) throw new FlowError("errors.joinChanged");
  return { ...input, reason };
}

/** One of this file's commands. A refusal is a database error, so it must end the transaction. */
async function command<T>(client: Client, sql: string, values: unknown[]): Promise<T> {
  try {
    return await asService(client, async () => (await client.query<{ result: T }>(sql, values)).rows[0].result);
  } catch (error) {
    const { code, message } = error as { code?: string; message?: string };
    if (code === "P0078" && message && message in REFUSED) throw new FlowError(REFUSED[message]);
    if (code === "42501") throw new FlowError("errors.forbidden");
    throw error;
  }
}

/**
 * PLT-77-AC3, inside the caller's transaction (tx with this session's organization scope). The database checks the
 * live administrator again and locks. With an open signing it refuses: cancelJoinOn voids those first.
 */
export async function detachContactOn(client: Client, session: Session, raw: DetachInput): Promise<Detached> {
  assertStaff(session, ["admin"], "leases.edit");
  await assertCustomAuthorityOn(client, session, "leases.edit");
  const input = checked(raw);
  return command(client, "SELECT app.plt77_detach_contact($1,$2,$3,$4,$5,$6,$7,$8) AS result",
    [session.orgId, session.liveOrgId, session.environment, session.sessionId, input.contactId, input.version, input.reason, input.idempotencyKey]);
}

/** Signing evidence and the portals never get the administrator's own words. */
const VOID_REASON = "Join cancelled";

/** Everything of one cancellation in the caller's transaction: open signings end, then the access. */
export async function cancelJoinOn(client: Client, session: Session, raw: DetachInput): Promise<Detached> {
  assertStaff(session, ["admin"], "leases.edit");
  await assertCustomAuthorityOn(client, session, "leases.edit");
  const input = checked(raw);
  const begun = await command<{ replayed: boolean; signings: { caseId: string; versionId: string }[] }>(client,
    "SELECT app.plt77_cancel_begin($1,$2,$3,$4,$5,$6,$7) AS result",
    [session.orgId, session.liveOrgId, session.environment, session.sessionId, input.contactId, input.version, input.idempotencyKey]);
  if (begun.signings.length) {
    const repo = new EsignRepo({ check: async () => false });
    await asService(client, async () => {
      for (const signing of begun.signings) {
        await repo.voidLocked(client, session.userId, signing.caseId, signing.versionId, VOID_REASON, new Date().toISOString());
      }
    });
    // The void changed what the version covers. The locks are held, so nothing else did.
    const version = await joinVersionOn(client, session, input.contactId);
    if (!version) throw new FlowError("errors.joinChanged");
    input.version = version;
  }
  return detachContactOn(client, session, input);
}

/** Someone writing at the same moment can hold a row this needs and wait for one it has. Nothing was written then. */
const RETRY = new Set(["40P01", "40001", "55P03"]);

/** PLT-77 「取消這次加入」. */
export async function cancelJoin(session: Session, input: DetachInput): Promise<Detached> {
  session = await guardEffectiveSession(session, "leases.edit");
  assertStaff(session, ["admin"], "leases.edit");
  // Only in the company's real data, never in practice mode. The database refuses it too.
  if (session.environment !== "live" || session.orgId !== session.liveOrgId) throw new FlowError("errors.forbidden");
  for (let attempt = 1; ; attempt++) {
    try {
      return await tx(session.userId, client => withEffectiveAuthority(client, session, "leases.edit",
        () => cancelJoinOn(client, session, input)), requireOrgScope(session));
    } catch (error) {
      const code = (error as { cause?: { code?: string } }).cause?.code;
      if (attempt === 3 || !code || !RETRY.has(code)) throw error;
      await new Promise(resolve => setTimeout(resolve, 100 * attempt));
    }
  }
}
