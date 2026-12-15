// MGT-179 物件頁「新增房間」 writer (hub stories.md MGT-179-AC1…AC4; room-1214 frame 6). Brand 3.0 only: the action is a
// 404 with brand_v3 OFF before this runs. The org comes from the session; the 戶 id from the form is re-checked against
// the property and the org under the archive lock; the room is written by B-042b's create path (insertB042bRoom), so it
// is the same kind of record (AC4). Nothing is outbound.
import { createHash } from "node:crypto";
import { assertCustomAuthorityOn, guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { derivedId, insertB042bRoom } from "./b042b-property-new";
import { B042B_MAX_ROOMS } from "./b042b-property-new-rules";
import { maybe, one, tx } from "./db";
import { FlowError } from "./errors";
import { claimIdempotentSubmit, idempotencyLockKey, stableStringify } from "@/idempotency";
import { mgt179InputFrom, mgt179LabelError, type Mgt179Input, type Mgt179LabelError } from "./mgt179-room-new-rules";
import { requireOrgScope } from "./org-guard";
import { admitActiveArchiveAncestry } from "./record-archive-admission";
import { assertCurrentArchiveCaller } from "./record-archive-caller";
import { isUuid } from "./repair-rules";
import { assertStaff, type Session } from "./types";

export type Mgt179Result =
  | { state: "created"; propertyId: string; roomId: string; label: string; replay: boolean }
  | { state: "invalid"; errors: { label: Mgt179LabelError } };

export async function createRoomV3(session: Session, raw: unknown): Promise<Mgt179Result> {
  // AC1: admin/manager only, on the live role (P-ACC and P-MNT are refused here, whatever the client sent).
  session = await guardEffectiveSession(session, "props.edit");
  assertStaff(session, ["admin", "manager"], "props.edit");
  const input = mgt179InputFrom(raw);
  const required = mgt179LabelError(input.label);
  if (required) return { state: "invalid", errors: { label: required } };
  if (!isUuid(input.propertyId) || !isUuid(input.unitId)) throw new FlowError("errors.notFound");
  if (input.roomType === null) throw new FlowError("errors.required", { field: "roomType" });
  if (!input.submitToken) throw new FlowError("errors.generic");
  const label = input.label.trim();
  const roomType = input.roomType || null;
  const hash = createHash("sha256").update(stableStringify({ propertyId: input.propertyId, unitId: input.unitId, label, roomType })).digest("hex");
  // A replayed submit (same org, user, token and payload) maps to the same room id, so a retry after a lost response
  // finds the room it already wrote instead of adding a second one.
  const roomId = derivedId("mgt179-room", session.orgId, session.userId, input.submitToken, hash);

  try {
    return await createInTx(session, input, label, roomType, hash, roomId);
  } catch (error) {
    // The 戶 lock serializes this writer, so a duplicate name is normally answered above. Any other writer racing on the
    // unique (unit_id, label) key still reads 「此房號已在使用。」, never GS-02.
    const pg = error as { code?: string; constraint?: string };
    if (pg?.code === "23505" && pg.constraint === "rooms_unit_id_label_key") return { state: "invalid", errors: { label: "taken" } };
    throw error;
  }
}

async function createInTx(session: Session, input: Mgt179Input, label: string, roomType: string | null, hash: string, roomId: string): Promise<Mgt179Result> {
  return tx(session.userId, async (client) => withEffectiveAuthority(client, session, "props.edit", async (): Promise<Mgt179Result> => {
    await assertCustomAuthorityOn(client, session, "props.edit");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [idempotencyLockKey("mgt179-room", session.orgId, session.userId, input.submitToken)]);
    const prior = await maybe<{ id: string; label: string; property_id: string }>(
      client,
      `SELECT r.id::text, r.label, u.property_id::text FROM rooms r JOIN units u ON u.id = r.unit_id AND u.org_id = r.org_id
        WHERE r.org_id = $1 AND r.id = $2`,
      [session.orgId, roomId],
    );
    const claim = claimIdempotentSubmit(prior ? [{ id: prior.id, orgId: session.orgId, userId: session.userId, token: input.submitToken, hash }] : [],
      { orgId: session.orgId, userId: session.userId, token: input.submitToken, hash });
    if (claim.action === "replay" && prior) return { state: "created", propertyId: prior.property_id, roomId: prior.id, label: prior.label, replay: true };

    // No IDOR: the 戶 must be an active 分房 戶 of the property named in the form, in the session's org. Another org's
    // 戶, another property's 戶, a 整層 戶 or anything archived is a 404, before any read of its rooms.
    const ancestry = await admitActiveArchiveAncestry(client, session.orgId, { kind: "unit", id: input.unitId });
    if (ancestry.propertyId !== input.propertyId || ancestry.mode !== "by_room") throw new FlowError("errors.notFound");
    await assertCurrentArchiveCaller(client, session);
    // Locked while its rooms are counted and checked, so two submits cannot both take the 30th place or one name.
    const unit = await maybe<{ id: string; area_unit: string | null; country_code: string }>(
      client,
      `SELECT u.id::text, u.area_unit, p.country_code FROM units u JOIN properties p ON p.id = u.property_id AND p.org_id = u.org_id
        WHERE u.org_id = $1 AND u.id = $2 AND u.property_id = $3 AND u.rental_mode = 'by_room'
          AND u.archived_at IS NULL AND p.archived_at IS NULL
        FOR UPDATE OF u`,
      [session.orgId, input.unitId, input.propertyId],
    );
    if (!unit) throw new FlowError("errors.notFound");
    // MGT-80-AC2: at most 30 rooms per 戶. The entry is hidden then; a stale dialog gets the GS-02 failure.
    const active = await one<{ n: number }>(
      client,
      `SELECT count(*)::int AS n FROM rooms WHERE org_id = $1 AND unit_id = $2 AND archived_at IS NULL`,
      [session.orgId, unit.id],
    );
    if (active.n >= B042B_MAX_ROOMS) throw new FlowError("errors.generic", { field: "unit" });
    // MGT-178-AC4: 「此房號已在使用。」 when another room of this 戶 has the name, archived rooms included.
    const taken = await maybe<{ id: string }>(client, `SELECT id::text FROM rooms WHERE org_id = $1 AND unit_id = $2 AND label = $3`,
      [session.orgId, unit.id, label]);
    if (taken) return { state: "invalid", errors: { label: "taken" } };
    const areaUnit = unit.area_unit ?? (unit.country_code.trim() === "TW" ? "ping" : "sqft");
    const room = await insertB042bRoom(client, { id: roomId, orgId: session.orgId, unitId: unit.id, label, roomType, areaUnit });
    await assertCurrentArchiveCaller(client, session);
    return { state: "created", propertyId: input.propertyId, roomId: room.id, label, replay: false };
  }), requireOrgScope(session));
}
