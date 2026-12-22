// B-042b 新增物件 writer and reads (hub b042b-package-1214.md r2 §1–§3; MGT-79, MGT-80, MGT-81-AC1/AC3/AC4, MGT-82-AC9).
// Brand 3.0 only. The legacy wizard keeps createProperty (domain.ts) unchanged. Org and owner come from the session and
// are re-checked here; nothing the client sends names an org. Owner links reuse ensureOwner (same org, not archived).
import { createHash } from "node:crypto";
import type { Client } from "pg";
import { assertCustomAuthorityOn, customAuthorityAllowsOn, effectiveReadOptions, guardEffectiveSession, withEffectiveAuthority, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { b042bStepOneErrors, b042bUnitLabel, type B042bOwnerMode, type B042bRentalMode } from "./b042b-property-new-rules";
import { many, maybe, one, tx } from "./db";
import { markTryout, uniqueUnitLabel } from "./domain";
import { FlowError } from "./errors";
import { claimIdempotentSubmit, idempotencyLockKey, stableStringify } from "@/idempotency";
import { normalizePhone } from "./lease-rules";
import { loadOrgCountry } from "./org-country";
import { requireOrgScope } from "./org-guard";
import { ensureOwner } from "./portfolio";
import { hashInviteToken, lockPortalContact, newInviteToken, PORTAL_INVITE_DAYS, savePortalInviteSecret } from "./portal-invite";
import { admitActiveArchiveAncestry } from "./record-archive-admission";
import { assertCurrentArchiveCaller } from "./record-archive-caller";
import { isUuid } from "./repair-rules";
import { assertStaff, type Session } from "./types";
import { recordUsage, usageDedupeKey } from "./usage-events";

export type B042bOwnerChoice =
  | { mode: "existing"; id: string }
  | { mode: "new"; name: string; phone: string; email: string }
  | { mode: "skip" };
export type B042bInput = {
  name: string;
  existingPropertyId: string | null;
  unitLabel: string;
  rentalMode: B042bRentalMode | "";
  rooms: string[];
  owner: B042bOwnerChoice;
  submitToken: string;
};
export type B042bCreated = { propertyId: string; unitId: string; propertyName: string; replay: boolean };
export type B042bPropertyChoice = { id: string; name: string; ownerName: string | null };

const text = (value: unknown, max = 200) => typeof value === "string" ? value.slice(0, max) : "";

/** Server actions receive untrusted values: rebuild the input from known fields only. */
export function b042bInputFrom(raw: unknown): B042bInput {
  const value = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const owner = (value.owner && typeof value.owner === "object" ? value.owner : {}) as Record<string, unknown>;
  const mode = text(owner.mode) as B042bOwnerMode;
  const rentalMode = text(value.rentalMode);
  return {
    name: text(value.name),
    existingPropertyId: typeof value.existingPropertyId === "string" && value.existingPropertyId ? value.existingPropertyId : null,
    unitLabel: text(value.unitLabel, 80),
    rentalMode: rentalMode === "whole_unit" || rentalMode === "by_room" ? rentalMode : "",
    rooms: Array.isArray(value.rooms) ? value.rooms.slice(0, 31).map(room => text(room, 80)) : [],
    owner: mode === "existing" ? { mode, id: text(owner.id, 64) }
      : mode === "new" ? { mode, name: text(owner.name), phone: text(owner.phone, 40), email: text(owner.email) }
        : { mode: "skip" },
    submitToken: text(value.submitToken, 80).trim(),
  };
}

function cleanPhone(phone: string) {
  if (!phone.trim()) return null;
  const value = normalizePhone(phone);
  if (!value) throw new FlowError("errors.phone", { field: "ownerPhone" });
  return value;
}
function cleanEmail(email: string) {
  const value = email.trim().toLowerCase();
  if (!value) return null;
  if (!value.includes("@")) throw new FlowError("errors.email", { field: "ownerEmail" });
  return value;
}

/** A replayed submit (same org, user, token and payload) maps to the same ids, so a retry after a lost response
 * finds the rows it already wrote instead of creating a second property or 戶. MGT-179 uses it for an added room. */
export function derivedId(kind: string, orgId: string, userId: string, token: string, hash: string) {
  const hex = createHash("sha256").update(`b042b:${kind}:${orgId}:${userId}:${token}:${hash}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((parseInt(hex[16], 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function payloadHash(input: B042bInput) {
  return createHash("sha256").update(stableStringify({
    name: input.name.trim(), existingPropertyId: input.existingPropertyId, unitLabel: input.unitLabel.trim(), rentalMode: input.rentalMode,
    rooms: input.rentalMode === "by_room" ? input.rooms.map(room => room.trim()) : [],
    owner: input.owner.mode === "new" ? { mode: "new", name: input.owner.name.trim(), phone: input.owner.phone.trim(), email: input.owner.email.trim() } : input.owner,
  })).digest("hex");
}

/** The property's current primary owner (the same rule as R41's ownerReady). */
async function currentOwner(client: Client, orgId: string, propertyId: string) {
  return maybe<{ id: string; name: string }>(
    client,
    `SELECT c.id::text, c.display_name AS name FROM property_owners po
       JOIN contacts c ON c.id = po.owner_contact_id AND c.org_id = po.org_id
      WHERE po.org_id = $1 AND po.property_id = $2 AND po.is_primary AND c.archived_at IS NULL
        AND po.effective_from <= current_date AND (po.effective_to IS NULL OR po.effective_to >= current_date)
      ORDER BY po.created_at LIMIT 1`,
    [orgId, propertyId],
  );
}

/** Same management-agreement default as the legacy create (domain.ts createProperty). */
async function linkDefaultAgreement(client: Client, orgId: string, ownerId: string, propertyId: string, currency: string) {
  const rule = await maybe<{ id: string }>(
    client,
    `SELECT id FROM fee_rules
      WHERE org_id = $1 AND purpose = 'management_fee' AND currency = $2 AND archived_at IS NULL
      ORDER BY created_at LIMIT 1`,
    [orgId, currency],
  );
  if (!rule) return;
  const agreement = await maybe<{ id: string }>(
    client,
    `SELECT id FROM management_agreements
      WHERE org_id = $1 AND owner_contact_id = $2
        AND (property_id IS NULL OR property_id = $3)
        AND (effective_to IS NULL OR effective_to > current_date)
      LIMIT 1`,
    [orgId, ownerId, propertyId],
  );
  if (agreement) return;
  await client.query(
    `INSERT INTO management_agreements (org_id, owner_contact_id, property_id, fee_rule_id, effective_from)
     VALUES ($1,$2,$3,$4,current_date)`,
    [orgId, ownerId, propertyId, rule.id],
  );
}

/** Step 2: link an existing owner (ensureOwner: this org, not archived), create a name-only owner as the legacy
 * create does (contact + unsent portal invitation row), or skip (no link; R41 lists 補屋主). */
async function applyOwner(client: Client, session: Session, propertyId: string, currency: string, owner: B042bOwnerChoice,
  contact: { phone: string | null; email: string | null }) {
  if (owner.mode === "skip") return;
  let ownerId: string;
  if (owner.mode === "existing") {
    if (!isUuid(owner.id)) throw new FlowError("errors.required", { field: "owner" });
    ownerId = owner.id;
  } else {
    const created = await one<{ id: string }>(
      client,
      `INSERT INTO contacts (org_id, is_owner, display_name, email, phone_e164, locale, preferred_channel)
       VALUES ($1,true,$2,$3,$4,$5,'email') RETURNING id::text`,
      [session.orgId, owner.name.trim(), contact.email, contact.phone, session.locale],
    );
    ownerId = created.id;
    await lockPortalContact(client, ownerId);
    const token = newInviteToken();
    const invite = await one<{ id: string }>(
      client,
      `INSERT INTO invitations (org_id, kind, contact_id, email, phone_e164, code_hash, expires_at, invited_by)
       VALUES ($1,'owner',$2,$3,$4,$5, now() + make_interval(days => $6), $7)
       RETURNING id::text`,
      [session.orgId, ownerId, contact.email, contact.phone, hashInviteToken(token), PORTAL_INVITE_DAYS, session.userId],
    );
    await savePortalInviteSecret(client, invite.id, token);
  }
  await ensureOwner(client, session.orgId, propertyId, ownerId);
  await makePrimaryOwner(client, session.orgId, propertyId, ownerId);
  await linkDefaultAgreement(client, session.orgId, ownerId, propertyId, currency);
}

/** Step 2 runs only while the property has no current owner (currentOwner), so any primary link left is archived or
 * ended (the chosen owner's own ended link included): every primary is cleared, then the choice becomes the one
 * current primary owner and 「補屋主」 clears. Legacy ensureOwner is unchanged. */
async function makePrimaryOwner(client: Client, orgId: string, propertyId: string, ownerId: string) {
  await client.query(
    `UPDATE property_owners SET is_primary = false
      WHERE org_id = $1 AND property_id = $2 AND is_primary`,
    [orgId, propertyId],
  );
  const current = await client.query(
    `UPDATE property_owners SET is_primary = true
      WHERE org_id = $1 AND property_id = $2 AND owner_contact_id = $3
        AND effective_from <= current_date AND (effective_to IS NULL OR effective_to >= current_date)`,
    [orgId, propertyId, ownerId],
  );
  if (current.rowCount) return;
  // The only link to this owner has ended (or starts later): add a link that starts today.
  await client.query(
    `INSERT INTO property_owners (org_id, property_id, owner_contact_id, is_primary)
     VALUES ($1, $2, $3, true)
     ON CONFLICT (property_id, owner_contact_id, effective_from) DO UPDATE SET is_primary = true, effective_to = NULL`,
    [orgId, propertyId, ownerId],
  );
}

/** The room record create makes. MGT-80-AC3 / OQ-B042-08: with no 房型 it is stored as 'unspecified' (R41 lists 補房型).
 * MGT-179-AC4 (「新增房間」) writes through this too, so a room added later is the same kind of record; `id` lets it
 * replay a submit. */
export async function insertB042bRoom(client: Client, room: { orgId: string; unitId: string; label: string; roomType: string | null; areaUnit: string; id?: string }) {
  return one<{ id: string }>(
    client,
    `INSERT INTO rooms (id, org_id, unit_id, label, room_type, area_unit)
     VALUES (COALESCE($1::uuid, gen_random_uuid()),$2,$3,$4,COALESCE($5::room_type,'unspecified'::room_type),$6) RETURNING id::text`,
    [room.id ?? null, room.orgId, room.unitId, room.label.trim(), room.roomType || null, room.areaUnit],
  );
}

export async function createPropertyV3(session: Session, raw: B042bInput): Promise<B042bCreated> {
  session = await guardEffectiveSession(session, "props.edit");
  assertStaff(session, ["admin", "manager"], "props.edit");
  const input = b042bInputFrom(raw);
  const rentalMode = input.rentalMode;
  const errors = b042bStepOneErrors({ ...input, roomCount: input.rooms.length });
  const firstError = Object.keys(errors)[0];
  if (firstError || !rentalMode) throw new FlowError("errors.required", { field: firstError ?? "rentalMode" });
  if (input.existingPropertyId && !isUuid(input.existingPropertyId)) throw new FlowError("errors.notFound");
  if (!input.submitToken) throw new FlowError("errors.generic");
  if (input.owner.mode === "new" && !input.owner.name.trim()) throw new FlowError("errors.required", { field: "ownerName" });
  const contact = input.owner.mode === "new" ? { phone: cleanPhone(input.owner.phone), email: cleanEmail(input.owner.email) } : { phone: null, email: null };
  const hash = payloadHash(input);
  const unitId = derivedId("unit", session.orgId, session.userId, input.submitToken, hash);
  const newPropertyId = derivedId("property", session.orgId, session.userId, input.submitToken, hash);
  const country = await loadOrgCountry(session.orgId);
  const currency = country.currency === "USD" ? "USD" : "TWD";

  const created = await tx(session.userId, async (client) => withEffectiveAuthority(client, session, "props.edit", async () => {
    await assertCustomAuthorityOn(client, session, "props.edit");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [idempotencyLockKey("b042b-property", session.orgId, session.userId, input.submitToken)]);
    const prior = await maybe<{ id: string; property_id: string; name: string }>(
      client,
      `SELECT u.id::text, u.property_id::text, p.name FROM units u JOIN properties p ON p.id = u.property_id AND p.org_id = u.org_id
        WHERE u.org_id = $1 AND u.id = $2`,
      [session.orgId, unitId],
    );
    const claim = claimIdempotentSubmit(prior ? [{ id: prior.id, orgId: session.orgId, userId: session.userId, token: input.submitToken, hash }] : [],
      { orgId: session.orgId, userId: session.userId, token: input.submitToken, hash });
    if (claim.action === "replay" && prior) return { propertyId: prior.property_id, unitId: prior.id, propertyName: prior.name, replay: true };

    let propertyId: string, propertyName: string, propertyCurrency: string, areaUnit: string;
    if (input.existingPropertyId) {
      // A 戶 in a property picked from the autocomplete: this org, not archived, locked while its labels are read.
      await admitActiveArchiveAncestry(client, session.orgId, { kind: "property", id: input.existingPropertyId });
      await assertCurrentArchiveCaller(client, session);
      const property = await maybe<{ id: string; name: string; currency: string; country_code: string }>(
        client,
        `SELECT id::text, name, currency, country_code FROM properties WHERE id = $1 AND org_id = $2 AND archived_at IS NULL FOR UPDATE`,
        [input.existingPropertyId, session.orgId],
      );
      if (!property) throw new FlowError("errors.notFound");
      propertyId = property.id; propertyName = property.name; propertyCurrency = property.currency.trim();
      areaUnit = property.country_code.trim() === "TW" ? "ping" : "sqft";
      // Package r2 §2: the owner belongs to the property. With one, the new 戶 inherits it (step 2 was skipped);
      // without one, the step-2 choice becomes the property's owner for all its 戶.
      if (!await currentOwner(client, session.orgId, propertyId)) await applyOwner(client, session, propertyId, propertyCurrency, input.owner, contact);
    } else {
      const code = currency === "USD" ? "US" : "TW";
      const jurisdiction = await one<{ id: string }>(client, `SELECT id FROM jurisdictions WHERE code = $1`, [currency === "USD" ? "US-CA" : "TW"]);
      propertyName = input.name.trim();
      const property = await one<{ id: string }>(
        client,
        // No address at create (MGT-90-AC1): R41's 待補資料 lists 補地址／樓層 until u-addr fills it.
        `INSERT INTO properties (id, org_id, name, address, country_code, jurisdiction_id, currency, timezone, default_rental_mode)
         VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9) RETURNING id::text`,
        [newPropertyId, session.orgId, propertyName, JSON.stringify({ country: code }), code, jurisdiction.id, currency,
          code === "TW" ? "Asia/Taipei" : "America/Los_Angeles", rentalMode],
      );
      propertyId = property.id; propertyCurrency = currency; areaUnit = code === "TW" ? "ping" : "sqft";
      await applyOwner(client, session, propertyId, propertyCurrency, input.owner, contact);
    }

    const used = new Set((await many<{ label: string }>(client, `SELECT label FROM units WHERE property_id = $1 AND org_id = $2`, [propertyId, session.orgId])).map(row => row.label));
    const label = uniqueUnitLabel(b042bUnitLabel(input.unitLabel, rentalMode, propertyName), "", "", used);
    const unit = await one<{ id: string }>(
      client,
      `INSERT INTO units (id, org_id, property_id, label, rental_mode, area_unit) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id::text`,
      [unitId, session.orgId, propertyId, label, rentalMode, areaUnit],
    );
    await recordUsage(client, { orgId: session.orgId, dimension: "units", quantity: BigInt(1), occurredAt: new Date(),
      sourceTable: "units", sourceId: unit.id, dedupeKey: usageDedupeKey("units", "units", unit.id) });
    if (rentalMode === "by_room") {
      for (const room of input.rooms) await insertB042bRoom(client, { orgId: session.orgId, unitId: unit.id, label: room, roomType: null, areaUnit });
    }
    await assertCurrentArchiveCaller(client, session);
    return { propertyId, unitId: unit.id, propertyName, replay: false };
  }), requireOrgScope(session));

  if (!created.replay && rentalMode === "by_room" && input.rooms.length >= 3) await markTryout(session.orgId, "property");
  return created;
}

/** This org's owners for step 2, each with what tells two of the same name apart: the properties they own now (the primary
 * owner, as below), and the phone's last digits, left out for a role that may not see contact details. */
export async function listB042bOwners(session: Session) {
  session = await guardEffectiveSession(session, "props.edit");
  return tx(session.userId, async (client) => withEffectiveReadAuthority(client, session, "props.edit", async () => {
    const contact = await customAuthorityAllowsOn(client, session, "tenants.contact");
    const owners = await many<{ id: string; name: string; phoneTail?: string | null; properties: string[]; propertyCount: number }>(client,
    `SELECT c.id::text, c.display_name AS name, nullif(right(c.phone_e164, 3), '') AS "phoneTail",
            coalesce(owned.names[1:2], '{}') AS properties, coalesce(cardinality(owned.names), 0) AS "propertyCount"
       FROM contacts c
       CROSS JOIN LATERAL (
         SELECT array_agg(p.name ORDER BY p.name, p.id) AS names FROM properties p
          WHERE p.org_id = c.org_id AND p.archived_at IS NULL
            AND EXISTS (SELECT 1 FROM property_owners po WHERE po.org_id = p.org_id AND po.property_id = p.id AND po.owner_contact_id = c.id AND po.is_primary
              AND po.effective_from <= current_date AND (po.effective_to IS NULL OR po.effective_to > current_date))
       ) owned
      WHERE c.org_id = $1 AND c.is_owner AND c.archived_at IS NULL
      ORDER BY c.display_name, c.id`, [session.orgId]);
    if (!contact) for (const owner of owners) delete owner.phoneTail;
    return owners;
  }), requireOrgScope(session), effectiveReadOptions(session));
}

/** The 物件名稱 autocomplete: this org's active properties, with the owner a new 戶 would inherit. */
export async function listB042bPropertyChoices(session: Session): Promise<B042bPropertyChoice[]> {
  session = await guardEffectiveSession(session, "props.edit");
  return tx(session.userId, async (client) => withEffectiveReadAuthority(client, session, "props.edit", async () => many<B042bPropertyChoice>(
    client,
    `SELECT p.id::text, p.name,
            (SELECT c.display_name FROM property_owners po JOIN contacts c ON c.id = po.owner_contact_id AND c.org_id = po.org_id
              WHERE po.org_id = p.org_id AND po.property_id = p.id AND po.is_primary AND c.archived_at IS NULL
                AND po.effective_from <= current_date AND (po.effective_to IS NULL OR po.effective_to >= current_date)
              ORDER BY po.created_at LIMIT 1) AS "ownerName"
       FROM properties p
      WHERE p.org_id = $1 AND p.archived_at IS NULL
      ORDER BY p.name, p.id`,
    [session.orgId],
  ), true), requireOrgScope(session), effectiveReadOptions(session));
}
