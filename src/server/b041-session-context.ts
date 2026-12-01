import type { Client } from "pg";

// B-041 S-a2.4 (PLT-34; DESIGN-r3 §5, §8.1). SHADOW MODE: the protected session context is written and
// projected, but no authorization helper, policy or RPC consults it yet (S-a2.7/S-a2.8 cut over).

export type ContextRole = "staff" | "tenant" | "owner" | "vendor";
export const CONTEXT_ROLES: readonly ContextRole[] = ["staff", "tenant", "owner", "vendor"];

/**
 * How the session being minted was authenticated (DESIGN-r3 §5 auth-method lineage).
 * `none` writes no context: demo sign-in has no real method to record, and a method is never guessed.
 * B-041 S-a2.5 (DESIGN-r3 §3/§4 "MFA lineage", §10 MFA/session): a LINE lineage carries the PROOF's owner and
 * generation (the verified flow's, or a LINE MFA challenge's), never the identity's current owner looked up at mint
 * time. With a `flowId` the mint also writes the app.b033_line_sessions projection with that lineage, before the
 * context, in the same transaction. No owner in the lineage: no LINE context (fail closed, never Email).
 */
export type LineLineage = { method: "line"; identityId: string; flowId?: string; ownerId?: string | null; ownerGeneration?: string | null };
export type ContextLineage = { method: "email" } | LineLineage | { method: "none" };

/**
 * Server-verified evidence of the persona and company this session was minted for (an accepted invitation,
 * a LINE flow). It only CHOOSES among the principal's currently valid grants; it never creates one.
 */
export type ContextHint = { role: ContextRole; orgId: string };

export type MintContext = { lineage?: ContextLineage; hint?: ContextHint };

export type MintPick = { role: ContextRole; orgId: string; environment: string; memberId: string | null; ownerId: string | null; ownerGeneration: string | null; method: "email" | "line" };

/**
 * Chooses at most one context for a session about to be minted on `client`, inside the caller's transaction,
 * BEFORE the auth_sessions INSERT. The context is a currently valid grant of the principal
 * (app.b041_account_grants): the hinted one, or with no hint the ONLY one. Several grants and no hint is
 * ambiguous: none (the person selects later; never staff-first inference). A LINE context needs the active
 * owner of that identity at the lineage's owner and generation (S-a2.5: the proof's, not a fresh lookup); with
 * owner adoption OFF none exists, so a LINE session gets no context.
 * Lock order (S-a2.1/S-a2.2): a staff pick takes its org_members row FOR SHARE here, before the session INSERT
 * takes the principal's KEY SHARE (FK), so a concurrent suspension (member -> principal) cannot deadlock it.
 * `lock: false` is the unlocked probe createSession runs before deciding whether it needs a transaction at all.
 * Scope amendment (Ron, review r1 #2: 「Accept it (Recommended)」): from S-a2.4 on, the merged S-a2.1 status trigger
 * revokes the sessions of these staff contexts on a direct-SQL suspension of that membership (MGT-154-AC5, DESIGN-r3
 * §8.2); the app suspension paths already revoke all of the person's sessions. Proven in
 * b041-sa2-4-session-context.integration.test.ts ("scope amendment" tests).
 */
export async function pickMintContextOn(client: Pick<Client, "query">, userId: string, context: MintContext = {}, lock = true): Promise<MintPick | null> {
  const lineage = context.lineage ?? { method: "email" as const };
  if (lineage.method === "none") return null;
  const identity = lineage.method === "line" ? lineage.identityId : null;
  const picked = (await client.query<{ active_role: ContextRole; org_id: string; environment: string; member_id: string | null; owner_id: string | null; owner_generation: string | null }>(
    `WITH g AS (SELECT * FROM app.b041_account_grants($1::uuid)),
     pick AS (SELECT g.* FROM g WHERE CASE WHEN $2::text IS NULL THEN (SELECT count(*) FROM g)=1
       ELSE g.active_role=$2::text AND g.org_id=$3::uuid END),
     own AS (SELECT o.id, o.generation FROM app.b033_line_identities i
       JOIN app.line_identity_owners o ON o.provider_namespace='line' AND o.provider_user_hash=i.provider_user_hash
      WHERE $4::text='line' AND i.id=$5::uuid AND i.user_id=$1::uuid
        AND o.state='active' AND o.principal_snapshot=$1::uuid AND o.live_user_id=$1::uuid
        AND o.id=$6::uuid AND o.generation=$7::bigint)
     SELECT p.active_role, p.org_id::text AS org_id, p.environment, p.member_id::text AS member_id,
            own.id::text AS owner_id, own.generation::text AS owner_generation
       FROM pick p LEFT JOIN own ON true
      WHERE (SELECT count(*) FROM pick)=1 AND ($4::text<>'line' OR own.id IS NOT NULL)`,
    [userId, context.hint?.role ?? null, context.hint?.orgId ?? null, lineage.method, identity,
      lineage.method === "line" ? lineage.ownerId ?? null : null, lineage.method === "line" ? lineage.ownerGeneration ?? null : null],
  )).rows[0];
  if (!picked) return null;
  // Re-read under the lock: a membership suspended since the pick yields no context (the sign-in itself is unaffected).
  if (lock && picked.member_id && !(await client.query<{ ok: boolean }>(
    "SELECT status::text='active' AS ok FROM public.org_members WHERE id=$1::uuid FOR SHARE", [picked.member_id])).rows[0]?.ok) return null;
  return { role: picked.active_role, orgId: picked.org_id, environment: picked.environment, memberId: picked.member_id,
    ownerId: picked.owner_id, ownerGeneration: picked.owner_generation, method: lineage.method };
}

/**
 * Writes the picked context for the session just inserted on the same client, through the S-a2.2 write guard
 * (which re-checks the active membership under the lock already held). Any error aborts the caller's
 * transaction, so the session and its context commit or roll back together.
 */
export async function insertMintContextOn(client: Pick<Client, "query">, sessionId: string, userId: string, pick: MintPick | null): Promise<number | null> {
  if (!pick) return null;
  const written = await client.query<{ revision: string }>(
    `INSERT INTO app.session_contexts(session_id,user_id,active_role,org_id,environment,member_id,auth_method,owner_id,owner_generation)
     VALUES ($1::uuid,$2::uuid,$3,$4::uuid,$5,$6::uuid,$7,$8::uuid,$9::bigint) RETURNING revision::text`,
    [sessionId, userId, pick.role, pick.orgId, pick.environment, pick.memberId, pick.method, pick.ownerId, pick.ownerGeneration],
  );
  return Number(written.rows[0].revision);
}

/**
 * B-041 S-a2.5: the LINE projection of a session just inserted on the same client, carrying the proof's lineage
 * (no owner: legacy NULL tuple). app.line_session_lineage_guard fails closed (P0033) when the identity has an owner
 * row and the lineage is missing or is not that active owner at its current generation. Written BEFORE the context:
 * a LINE context requires this projection with the same owner lineage (app.b041_session_context_guard).
 */
export async function insertLineSessionOn(client: Pick<Client, "query">, sessionId: string, lineage: LineLineage) {
  if (!lineage.flowId) return;
  const owner = lineage.ownerId ?? null;
  await client.query(
    `INSERT INTO app.b033_line_sessions(session_id,identity_id,flow_id,b041_auth_method,b041_owner_id,b041_owner_generation)
     VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5::uuid,$6::bigint)`,
    [sessionId, lineage.identityId, lineage.flowId, owner ? "line" : null, owner, owner ? lineage.ownerGeneration ?? null : null],
  );
}
