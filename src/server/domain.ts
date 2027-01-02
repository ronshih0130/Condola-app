import { isOwnerPaymentPersona, lockOwnerDecision, pendingReportsOn, reportPreview, rejectionVersion, ownerPaymentsEnabled } from "./b062-owner-payment-context";
import { ALLOCATION_BILLS_SQL, planPaymentAllocation, type AllocationInvoice, type PaymentAllocation } from "./payment-allocation";
import { confirmPlanOn } from "./mgt195-confirm-plan";
import { confirmPlanValue } from "../lib/confirm-plan";
import { depositShownValue, ownerDepositPart } from "../lib/owner-deposit-part";
import { reportDepositOn } from "./b074-record-money";
import { lockRepairAssignment } from "./b073-offboarding";
import { renewalHandoffId, renewalLeaseInput } from './b071-renewal-context';
import { reportRowSql } from "./b3-money-month";
import { leaseEndEnabledForOrg } from "./b124-lease-end";
import { readRenewalPrefill } from './b071-renewal';
import { prepareRenewalSave, recordRenewalCreated } from './b071-renewal-save';
import { scheduleOwnerReportKick } from "./line/owner-report-kick";
import { scheduleLineSend } from "./line/send-now";
import { submitScreenshotReport } from "./b086-screenshots";
import { REPAIR_CATEGORY_TICKET_CATEGORY } from "../lib/repair-category";
import { parseRepairCategory } from "./b128-repair-category";
import { brandV3EnabledForOrg, brandV3ReadForOrg } from "./brand-v3";
import { recordUsage, recordStoredFileUsage, recordPaperSignatureUsage, usageDedupeKey } from './usage-events';
import { guardEffectiveSession, withEffectiveAuthority } from "@/server/b017-custom-role-governance";
import { assertCustomAuthorityOn } from "./b017-custom-role-governance";
import { createHash, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { writeAudit } from "./audit";
import { assertMonthCloseReadyOn, effectiveBrand, monthCloseError } from "./b3-month-close";
import { confirmedReports, earlierReportForIssue, statementCheckOn } from "./owner-report-check";
import { currentOwnerTransferStaff, lockOwnerTransferPeriod } from "./owner-transfer-period-lock";
import { lockOwnerMonths } from "./owner-open-month";
import { recordedForMatch } from "./bank-match-rows";
import { assertOtherPayment, assertReportsShown, lockLeaseReports } from "./one-transfer";
import { CURRENT_PRIMARY_OWNER_SQL } from "./property-occupancy";
import { assertPaidOn, companyDaySql, companyTodaySql } from "./paid-date";
import { latePaymentOwnerSql, paymentMonthDaySql, paymentReportMonthSql, placeLateCost, reportStartSql } from "./payment-report-month";
import { maybe, many, one, svc, tx } from "./db";
import { decidePaidFirstBillDeposits } from "./j32-c-deposit";
import { leaseLastDaySql } from "./lease-last-day";
import { lockFreshLeaseTarget } from "./lease-target";
import { validateWizardSigning, WIZARD_TENANT } from "./esign/send-preflight";
import { holdWizardNotices3 } from "./esign/wizard-mail";
import { mailLimited, releaseMail, type MailHold } from "./mail";
import { signingTermsOn, TERMS_CORRECTED } from "./esign/lease-terms";
import { runLeaseCreateSigning, validateLeaseCreateSigning, leaseCreateSigningDigest, type LeaseCreateSigningInput } from "./esign/create-signing";
import { createSigningReceiptOn, type CreateSigningResult } from "./esign/create-signing-state";
import { handOverRoomInviteOn, roomInviteEnabledForOrg } from "./room-invite";
import { lockRoomInviteFlagOn, lockPortalCotenantFlagOn } from "./portal-tenant-gate";
import { admitActiveArchiveAncestry, admitFreshLeaseAncestry, admitLeaseArchiveAncestry, admitTicketArchiveAncestry } from "./record-archive-admission";
import { assertCurrentArchiveCaller } from "./record-archive-caller";
import { FlowError, isDbTimeout, logServerError } from "./errors";
import { assertWithinUnreported, b087Enabled } from "./b087-report-guard";
import { readTenantLeaseDue } from "./tenant-lease-due";
import { endedLeaseSigner } from "./ended-lease-signer";
import { brandV2Enabled } from "./brand-v2";
import { assertRecordLast5, assertRecordMethodAllowed, parseRecordMethod, recordDigestPayload, resolveRecordMethod, type RecordMethod } from "./b078-record-method";
import { deliveryPlan, outboundNote, SANDBOX_NOT_SENT } from "./outbound";
import {
  inclusiveDays,
  monthBounds,
  round3,
  scoreMatch,
  splitWeighted,
  taipeiToday,
  toMinor,
} from "./money";
import { depositAmountMinor, depositMonthsOnHalfStep, twdRentIsWhole } from "@/lease-confirm";
import { claimIdempotentSubmit, idempotencyLockKey, stableStringify } from "@/idempotency";
import { typedAddressDisplay } from "@/property-address";
import { calculateStatement } from "./statement-calculation";
import { appendStatementDetail, buildStatementDetail } from "./statement-version-detail";
import { ensureThread, issueMoveInInvoice, validateFirstPeriodSource, type FirstPeriodLeaseSource } from "./move-in-invoice";
import { billingPreviewsEnabled } from "./billing-preview-rules";
import { authorizeOwnerPaymentConfirm, emitPaymentResult, emitQuietPaymentRejection, lockOwnerPaymentResultContext, lockPaymentResultContext, ownerElevated } from "./payment-result-events";
import { decideConfirmation } from "./b010-proxy-confirm-rules";
import { beginPaymentCenter, finalizePaymentCenter, producePaymentResultEvent } from "./payment-center-events";
import { syncVacantOwnerExpense } from "./utility-expense";
import { helperWindow } from "./line/helper/config";
import { depositMinorForFrequency, depositPolicyState, resolveDepositPolicy, type DepositPolicy } from "./deposit-rules";
import { depositCapSaveAllowed, depositReasonOk, depositWarnFlag, isSignedPdf, leaseTermsEditable, normalizeIdempotencyKey, normalizeLineId, normalizePhone, signedPdfName } from "./lease-rules";
import { addressKey } from "./owner-import";
import { assertPerm } from "./perms";
import { leaseIdentityReady } from "./id-docs";
import { identityRequiredForSigning } from "./id-sign-gate";
import { recordInitialVisitOn, recordStaffReporterOn, type StaffReporter } from "./b088-visit";
import type { VisitInput } from "./b088-visit-rules";
import { authEmailTaken, mintPortalLoginEmail, portalLoginEmail } from "./portal-login";
import { leaseTermsFactsOn } from "./lease-terms";
import { asService } from "./b109b-run-split";
import { lockLeaseBrandOn, lockLeaseSigningOn, voidLeaseSigningOn } from "./lease-signing-void";
import { requireEsign, requireEsignOrganization } from "./esign/access";
import { reinviteClosedOn } from "./join-records";
import { hashInviteToken, lockPortalContact, newInviteToken, PORTAL_INVITE_DAYS, savePortalInviteSecret } from "./portal-invite";
import { assertTicketStatus, isUuid } from "./repair-rules";
import { assertTeamInvitesAllowed } from "./team-invites";
import { assertStaff, type OrgRole, type Session } from "./types";
import { requireOrgScope } from "./org-guard";

async function leaseWrite<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    if (isDbTimeout(error) || isDbTimeout(cause)) throw new FlowError("errors.busy");
    throw error;
  }
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}


function cleanPhone(phone: string, where?: { field: string; step: number }) {
  if (!phone.trim()) return null;
  const value = normalizePhone(phone);
  if (!value) throw new FlowError("errors.phone", where);
  return value;
}

function cleanEmail(email: string, where?: { field: string; step: number }) {
  const value = email.trim().toLowerCase();
  if (!value) return null;
  if (!value.includes("@")) throw new FlowError("errors.email", where);
  return value;
}

function assertLeaseMoney(currency: string, rentMajor: number, depositMonths: number) {
  if (!depositMonthsOnHalfStep(depositMonths)) throw new FlowError("errors.depositStep");
  if (!twdRentIsWhole(currency, rentMajor)) throw new FlowError("errors.amount", { field: "i_base_rent" });
}

/** Insert the portal user on the caller's transaction so a later failure rolls it back. */
async function insertPortalUser(client: Client, input: { name: string; email: string | null; phone: string | null }) {
  const email = input.email ?? mintPortalLoginEmail();
  await client.query(`SET LOCAL ROLE service_role`);
  try {
    const user = await one<{ id: string }>(
      client,
      `SELECT app.provision_portal_user($1, $2, $3) AS id`,
      [email, input.name, input.phone],
    );
    return user.id;
  } finally {
    await client.query(`SET LOCAL ROLE authenticated`);
  }
}

export async function markTryout(orgId: string, key: "property" | "lease" | "statement" | "repair") {
  try {
    await svc(null, async (client) => {
      await client.query(
        `UPDATE organizations
            SET settings = jsonb_set(
              coalesce(settings, '{}'::jsonb), '{tryout}',
              (CASE WHEN jsonb_typeof(settings->'tryout') = 'object'
                    THEN settings->'tryout' ELSE '{}'::jsonb END)
                || jsonb_build_object($2::text, true), true)
          WHERE id = $1`,
        [orgId, key],
      );
    });
  } catch (error) {
    console.error("tryout flag", error);
  }
}

export type PropertyInput = {
  name: string;
  city: string;
  district: string;
  street: string;
  currency: "TWD" | "USD";
  ownerMode: "new" | string;
  ownerName: string;
  ownerPhone: string;
  ownerEmail: string;
  canViewTenantPhone: boolean;
  unitLabel: string;
  floor: string;
  doorSupplement?: string;
  rentalMode: "whole_unit" | "by_room";
  rooms: { label: string; roomType: string; baseRentMajor: number }[];
  extraUnits?: { label: string; floor: string; door: string; rooms: { label: string; roomType: string; baseRentMajor: number }[] }[];
  electric?: {
    split: "even" | "sub" | "owner" | "reading" | "days";
    rateMajor: number | null;
    openings: (number | null)[];
  } | null;
  submitToken?: string;
};

const PROPERTY_ROOM_TYPES = new Set(["whole_home", "studio", "suite", "shared_bath"]);

const ROOM_TYPE_LABELS: Record<string, string> = {
  套房: "suite",
  雅房: "shared_bath",
  獨立套房: "studio",
};

function storedRoomType(raw: string) {
  const value = raw.trim();
  if (PROPERTY_ROOM_TYPES.has(value)) return value;
  return ROOM_TYPE_LABELS[value] ?? value;
}

function withStoredRoomTypes<T extends { roomType: string }>(rooms: T[]) {
  return rooms.map((room) => ({ ...room, roomType: storedRoomType(room.roomType) }));
}

function assertPropertyRoomTypes(rooms: { roomType: string }[]) {
  if (rooms.some((room) => !PROPERTY_ROOM_TYPES.has(room.roomType))) {
    throw new FlowError("errors.required", { field: "i_room_type", step: 3 });
  }
}

export function uniqueUnitLabel(label: string, floor: string, door: string, used: Set<string>) {
  const base = label.trim() || [floor.trim(), door.trim()].filter(Boolean).join(" ") || "1";
  let next = base;
  let suffix = 2;
  while (used.has(next)) {
    next = `${base}-${suffix}`;
    suffix += 1;
  }
  used.add(next);
  return next;
}

async function insertPropertyUnit(
  client: Client,
  input: {
    orgId: string;
    propertyId: string;
    label: string;
    floor: string | null;
    door: string;
    rentalMode: "whole_unit" | "by_room";
    areaUnit: string;
    baseRentMinor: number | null;
    importAddressKey: string;
    rooms: { label: string; roomType: string; baseRentMajor: number }[];
  },
) {
  const door = input.door.trim();
  const addressKeyValue = input.importAddressKey || null;
  const unit = door
    ? await one<{ id: string }>(
        client,
        `INSERT INTO units (org_id, property_id, label, floor, door_supplement, rental_mode, area_unit, base_rent_minor, import_address_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [input.orgId, input.propertyId, input.label, input.floor, door, input.rentalMode, input.areaUnit, input.baseRentMinor, addressKeyValue],
      )
    : await one<{ id: string }>(
        client,
        `INSERT INTO units (org_id, property_id, label, floor, rental_mode, area_unit, base_rent_minor, import_address_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [input.orgId, input.propertyId, input.label, input.floor, input.rentalMode, input.areaUnit, input.baseRentMinor, addressKeyValue],
      );
  await recordUsage(client, { orgId: input.orgId, dimension: 'units', quantity: BigInt(1), occurredAt: new Date(),
    sourceTable: 'units', sourceId: unit.id, dedupeKey: usageDedupeKey('units', 'units', unit.id) });
  const roomIds: string[] = [];
  for (const room of input.rooms) {
    const inserted = await one<{ id: string }>(
      client,
      `INSERT INTO rooms (org_id, unit_id, label, room_type, base_rent_minor, area_unit)
       VALUES ($1,$2,$3,$4::room_type,$5,$6) RETURNING id`,
      [input.orgId, unit.id, room.label.trim(), room.roomType, toMinor(room.baseRentMajor || 0), input.areaUnit],
    );
    roomIds.push(inserted.id);
  }
  return { unitId: unit.id, roomIds };
}

async function insertPropertyElectric(
  client: Client,
  session: Session,
  propertyId: string,
  unitId: string,
  roomIds: string[],
  electric: NonNullable<PropertyInput["electric"]>,
) {
  const rateMinor = electric.rateMajor == null ? null : toMinor(electric.rateMajor);
  const ownerPays = electric.split === "owner";
  const payer = ownerPays ? "owner" : "tenant";
  const choice =
    electric.split === "even"
      ? { meterSplit: "even", method: "even" }
      : electric.split === "sub"
        ? { meterSplit: "sub_meter", method: "submeter" }
        : electric.split === "reading"
          ? { meterSplit: "none", method: "by_reading" }
          : electric.split === "days"
            ? { meterSplit: "days_occupied", method: "by_reading" }
            : { meterSplit: "none", method: "shared" };
  const rateSource = ownerPays && rateMinor == null ? "fixed_rate" : rateMinor == null ? "bill_average" : "fixed_rate";
  const meter = await one<{ id: string }>(
    client,
    `INSERT INTO meters (
       org_id, property_id, unit_id, utility, usage_unit, label, payer, split_method, rate_source, rate_minor_per_unit
     ) VALUES ($1,$2,$3,'electricity','kWh','main',$4,$5::split_method,$6::rate_source,$7) RETURNING id`,
    [session.orgId, propertyId, unitId, payer, choice.meterSplit, rateSource, rateMinor],
  );
  const appliedRate = ownerPays ? null : electric.rateMajor;
  await client.query(
    `UPDATE units SET electricity_method = $2, rate_per_kwh = $3, updated_at = now() WHERE id = $1`,
    [unitId, choice.method, appliedRate],
  );
  await client.query(
    `UPDATE rooms SET electricity_method = $2, rate_per_kwh = $3, updated_at = now() WHERE unit_id = $1 AND archived_at IS NULL`,
    [unitId, choice.method, appliedRate],
  );
  if (electric.split !== "sub") return;
  for (let index = 0; index < roomIds.length; index += 1) {
    const opening = electric.openings[index];
    if (opening == null || !Number.isFinite(opening)) continue;
    const sub = await one<{ id: string }>(
      client,
      `INSERT INTO meters (
         org_id, property_id, unit_id, room_id, parent_meter_id, utility, usage_unit, label,
         payer, split_method, rate_source, rate_minor_per_unit
       ) VALUES ($1,$2,$3,$4,$5,'electricity','kWh',$6,'tenant','none'::split_method,$7::rate_source,$8) RETURNING id`,
      [session.orgId, propertyId, unitId, roomIds[index], meter.id, `sub-${index + 1}`, rateSource, rateMinor],
    );
    await client.query(
      `INSERT INTO meter_readings (org_id, meter_id, read_on, value, read_by) VALUES ($1,$2,$3,$4,$5)`,
      [session.orgId, sub.id, taipeiToday(), opening, session.userId],
    );
  }
}

function propertySubmitPayload(input: PropertyInput) {
  return {
    name: input.name.trim(),
    city: input.city.trim(),
    district: input.district.trim(),
    street: input.street.trim(),
    currency: input.currency,
    ownerMode: input.ownerMode,
    ownerName: input.ownerName.trim(),
    ownerPhone: input.ownerPhone.trim(),
    ownerEmail: input.ownerEmail.trim(),
    canViewTenantPhone: input.canViewTenantPhone,
    unitLabel: input.unitLabel.trim(),
    floor: input.floor.trim(),
    door: (input.doorSupplement ?? "").trim(),
    rentalMode: input.rentalMode,
    rooms: input.rooms.map((room) => ({
      label: room.label.trim(),
      roomType: room.roomType,
      baseRentMajor: room.baseRentMajor,
    })),
    extraUnits: (input.extraUnits ?? []).map((unit) => ({
      label: unit.label.trim(),
      floor: unit.floor.trim(),
      door: unit.door.trim(),
      rooms: unit.rooms.map((room) => ({
        label: room.label.trim(),
        roomType: room.roomType,
        baseRentMajor: room.baseRentMajor,
      })),
    })),
    electric: input.electric ?? null,
  };
}

export async function createProperty(session: Session, input: PropertyInput) {
  session = await guardEffectiveSession(session, "props.edit");
  assertStaff(session, ["admin", "manager"], "props.edit");
  if (!input.name.trim()) throw new FlowError("errors.required", { field: "i_property_name", step: 1 });
  if (!input.city.trim()) throw new FlowError("errors.required", { field: "i_city", step: 1 });
  if (!input.street.trim()) throw new FlowError("errors.required", { field: "i_address", step: 1 });
  if (!input.unitLabel.trim() && !input.floor.trim()) throw new FlowError("errors.required", { field: "i_floor", step: 3 });
  const wholeUnit = input.rentalMode === "whole_unit";
  const posted = wholeUnit ? input.rooms.slice(0, 1) : input.rooms;
  const rooms = withStoredRoomTypes(posted.filter((room) => room.label.trim() || room.baseRentMajor > 0));
  if (rooms.some((room) => !room.label.trim())) throw new FlowError("errors.required", { field: "s_8569bc8", step: 3 });
  if (wholeUnit && rooms.length !== 1) throw new FlowError("errors.required", { field: "s_8569bc8", step: 3 });
  if (input.rentalMode === "by_room" && rooms.length < 1) throw new FlowError("errors.required", { field: "s_8569bc8", step: 3 });
  if (input.rentalMode === "by_room") assertPropertyRoomTypes(rooms);
  if (rooms.some((room) => room.roomType === "whole_home") && rooms.length !== 1) {
    throw new FlowError("errors.required", { field: "s_8569bc8", step: 3 });
  }
  for (const extra of input.rentalMode === "by_room" ? (input.extraUnits ?? []) : []) {
    const extraRooms = withStoredRoomTypes(extra.rooms.filter((room) => room.label.trim() || room.baseRentMajor > 0));
    if (!extra.floor.trim() && !extra.label.trim() && extraRooms.length === 0) continue;
    assertPropertyRoomTypes(extraRooms);
  }
  if (input.electric?.rateMajor != null && (!Number.isFinite(input.electric.rateMajor) || input.electric.rateMajor < 0)) {
    throw new FlowError("errors.amount", { field: "i_rate", step: 4 });
  }

  const ownerPhone = cleanPhone(input.ownerPhone, { field: "i_phone_label", step: 1 });
  const ownerEmail = cleanEmail(input.ownerEmail, { field: "i_email_label", step: 1 });
  if (input.ownerMode === "new" && !input.ownerName.trim()) throw new FlowError("errors.required", { field: "s_0c5acea", step: 1 });

  const created = await tx(session.userId, async (client) => withEffectiveAuthority(client, session, "props.edit", async () => {
    await assertCustomAuthorityOn(client, session, "props.edit");
    const submitToken = (input.submitToken || "").trim().slice(0, 80);
    const submitHash = submitToken ? sha256(stableStringify(propertySubmitPayload(input))) : "";
    if (submitToken) {
      // One indexed lookup, not a scan under RLS. Permissive property policies
      // call tenant/owner functions per row, and that scan is what stretched
      // a create from about two seconds into the tens. service_role skips
      // those policies; org_id keeps the read inside this firm.
      await client.query(`SET LOCAL ROLE service_role`);
      let prior: { id: string } | null = null;
      try {
        prior = await maybe<{ id: string }>(
          client,
          `WITH locked AS (
             SELECT pg_advisory_xact_lock(hashtext($1))
           )
           SELECT id::text
             FROM properties, locked
            WHERE org_id = $2
              AND address->>'submitUser' = $3
              AND address->>'submitToken' = $4
              AND address->>'submitHash' = $5
            ORDER BY created_at DESC
            LIMIT 1`,
          [
            idempotencyLockKey("property", session.orgId, session.userId, submitToken),
            session.orgId,
            session.userId,
            submitToken,
            submitHash,
          ],
        );
      } finally {
        await client.query(`SET LOCAL ROLE authenticated`);
      }
      const claim = claimIdempotentSubmit(
        prior ? [{ id: prior.id, orgId: session.orgId, userId: session.userId, token: submitToken, hash: submitHash }] : [],
        { orgId: session.orgId, userId: session.userId, token: submitToken, hash: submitHash },
      );
      if (claim.action === "replay") {
        return { propertyId: claim.id, ownerContactId: "", roomIds: [] as string[], inviteCode: null as string | null };
      }
    } else {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`property:${session.userId}:${input.name.trim()}`]);
      const recent = await maybe<{ id: string }>(
        client,
        `SELECT id FROM properties
          WHERE org_id = $1 AND name = $2 AND created_at > now() - interval '20 seconds'
          ORDER BY created_at DESC LIMIT 1`,
        [session.orgId, input.name.trim()],
      );
      if (recent) return { propertyId: recent.id, ownerContactId: "", roomIds: [] as string[], inviteCode: null as string | null };
    }
    const country = input.currency === "USD" ? "US" : "TW";
    const jurisdiction = await one<{ id: string }>(
      client,
      `SELECT id FROM jurisdictions WHERE code = $1`,
      [input.currency === "USD" ? "US-CA" : "TW"],
    );
    const address = {
      country,
      city: input.city.trim(),
      district: input.district.trim(),
      street: input.street.trim(),
      ...(submitToken ? { submitToken, submitUser: session.userId, submitHash } : {}),
    };
    const display =
      country === "TW"
        ? typedAddressDisplay(address.city, address.district, address.street)
        : [address.street, address.city, address.district].filter(Boolean).join(", ");
    const property = await one<{ id: string }>(
      client,
      `INSERT INTO properties (org_id, name, address, address_display, address_key, country_code, jurisdiction_id, currency, timezone, default_rental_mode)
       VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [
        session.orgId,
        input.name.trim(),
        JSON.stringify(address),
        display,
        addressKey(display),
        country,
        jurisdiction.id,
        input.currency,
        country === "TW" ? "Asia/Taipei" : "America/Los_Angeles",
        input.rentalMode,
      ],
    );

    let ownerContactId = input.ownerMode === "new" ? "" : input.ownerMode;
    if (input.ownerMode === "new") {
      const contact = await one<{ id: string }>(
        client,
        `INSERT INTO contacts (org_id, is_owner, display_name, email, phone_e164, locale, preferred_channel)
         VALUES ($1,true,$2,$3,$4,$5,'email') RETURNING id`,
        [session.orgId, input.ownerName.trim(), ownerEmail, ownerPhone, session.locale],
      );
      ownerContactId = contact.id;
      await lockPortalContact(client, ownerContactId);
      const token = newInviteToken();
      const invite = await one<{ id: string }>(
        client,
        `INSERT INTO invitations (org_id, kind, contact_id, email, phone_e164, code_hash, expires_at, invited_by)
         VALUES ($1,'owner',$2,$3,$4,$5, now() + make_interval(days => $6), $7)
         RETURNING id::text`,
        [session.orgId, ownerContactId, ownerEmail, ownerPhone, hashInviteToken(token), PORTAL_INVITE_DAYS, session.userId],
      );
      await savePortalInviteSecret(client, invite.id, token);
    }
    if (!ownerContactId) throw new FlowError("errors.required");

    await client.query(
      `INSERT INTO property_owners (org_id, property_id, owner_contact_id, is_primary, can_view_tenant_phone, effective_from)
       VALUES ($1,$2,$3,true,$4,${companyTodaySql("$1")})`,
      [session.orgId, property.id, ownerContactId, input.canViewTenantPhone],
    );

    // MGT-197-AC1: 2.0 links the company's first rule as before. Under 3.0 an administrator chooses; nothing is guessed.
    const rule = await effectiveBrand(client, session.orgId) ? null : await maybe<{ id: string }>(
      client,
      `SELECT id FROM fee_rules
        WHERE org_id = $1 AND purpose = 'management_fee' AND currency = $2 AND archived_at IS NULL
        ORDER BY created_at LIMIT 1`,
      [session.orgId, input.currency],
    );
    if (rule) {
      const agreement = await maybe<{ id: string }>(
        client,
        `SELECT id FROM management_agreements
          WHERE org_id = $1 AND owner_contact_id = $2
            AND (property_id IS NULL OR property_id = $3)
            AND (effective_to IS NULL OR effective_to > ${companyTodaySql("$1")})
          LIMIT 1`,
        [session.orgId, ownerContactId, property.id],
      );
      if (!agreement) {
        await client.query(
          `INSERT INTO management_agreements (org_id, owner_contact_id, property_id, fee_rule_id, effective_from)
           VALUES ($1,$2,$3,$4,${companyTodaySql("$1")})`,
          [session.orgId, ownerContactId, property.id, rule.id],
        );
      }
    }

    const areaUnit = country === "TW" ? "ping" : "sqft";
    const usedLabels = new Set<string>();
    const importAddressKey = addressKey(display);
    const roomIds: string[] = [];
    const first = await insertPropertyUnit(client, {
      orgId: session.orgId,
      propertyId: property.id,
      label: uniqueUnitLabel(wholeUnit ? rooms[0].label : input.unitLabel, input.floor, input.doorSupplement ?? "", usedLabels),
      floor: input.floor.trim() || null,
      door: input.doorSupplement ?? "",
      rentalMode: input.rentalMode,
      areaUnit,
      baseRentMinor: wholeUnit ? toMinor(rooms[0]?.baseRentMajor || 0) : null,
      importAddressKey,
      rooms: wholeUnit ? [] : rooms,
    });
    roomIds.push(...first.roomIds);
    for (const extra of wholeUnit ? [] : (input.extraUnits ?? [])) {
      const extraRooms = withStoredRoomTypes(extra.rooms.filter((room) => room.label.trim() || room.baseRentMajor > 0));
      if (!extra.floor.trim() && !extra.label.trim() && extraRooms.length === 0) continue;
      if (!extra.floor.trim() && !extra.label.trim()) throw new FlowError("errors.required", { field: "i_floor", step: 3 });
      if (extraRooms.some((room) => room.roomType === "whole_home") && extraRooms.length !== 1) {
        throw new FlowError("errors.required", { field: "s_8569bc8", step: 3 });
      }
      const inserted = await insertPropertyUnit(client, {
        orgId: session.orgId,
        propertyId: property.id,
        label: uniqueUnitLabel(extra.label, extra.floor, extra.door, usedLabels),
        floor: extra.floor.trim() || null,
        door: extra.door,
        rentalMode: "by_room",
        areaUnit,
        baseRentMinor: null,
        importAddressKey,
        rooms: extraRooms,
      });
      roomIds.push(...inserted.roomIds);
    }
    if (input.electric?.split) {
      const openings =
        input.rentalMode === "whole_unit"
          ? []
          : input.rooms.flatMap((room, index) =>
              room.label.trim() || room.baseRentMajor > 0 ? [input.electric?.openings[index] ?? null] : [],
            );
      await insertPropertyElectric(client, session, property.id, first.unitId, first.roomIds, {
        ...input.electric,
        openings,
      });
    }
    return { propertyId: property.id, ownerContactId, roomIds, inviteCode: null as string | null };
  }), { orgId: session.orgId, environment: session.environment });

  if (input.rentalMode === "by_room" && created.roomIds.length >= 3) await markTryout(session.orgId, "property");
  return created;
}

export async function setMeterSerial(session: Session, propertyId: string, serial: string) {
  session = await guardEffectiveSession(session, "props.edit");
  assertStaff(session, ["admin", "manager"], "props.edit");
  const value = serial.trim();
  if (!value) throw new FlowError("errors.required");
  await tx(session.userId, async (client) => withEffectiveAuthority(client, session, "props.edit", async () => {
    await assertCustomAuthorityOn(client, session, "props.edit");
    await admitActiveArchiveAncestry(client, session.orgId, {kind:"property",id:propertyId});
    await assertCurrentArchiveCaller(client, session);
    const unit = await maybe<{ id: string }>(
      client,
      `SELECT id FROM units WHERE property_id = $1 AND org_id = $2 AND archived_at IS NULL ORDER BY created_at LIMIT 1`,
      [propertyId, session.orgId],
    );
    if (!unit) throw new FlowError("errors.notFound");
    await admitActiveArchiveAncestry(client, session.orgId, {kind:"unit",id:unit.id});
    await assertCurrentArchiveCaller(client, session);
    const meter = await maybe<{ id: string }>(
      client,
      `SELECT id FROM meters
        WHERE property_id = $1 AND utility = 'electricity' AND room_id IS NULL AND archived_at IS NULL
        ORDER BY created_at LIMIT 1`,
      [propertyId],
    );
    if (meter) {
      await client.query(`UPDATE meters SET serial_number = $2 WHERE id = $1 AND org_id = $3`, [meter.id, value, session.orgId]);
      await assertCurrentArchiveCaller(client,session);
      return;
    }
    await client.query(
      `INSERT INTO meters (
         org_id, property_id, unit_id, utility, usage_unit, label, serial_number, payer, split_method, rate_source
       ) VALUES ($1,$2,$3,'electricity','kWh','main',$4,'tenant','none','bill_average')
       ON CONFLICT (unit_id) WHERE utility = 'electricity' AND room_id IS NULL AND archived_at IS NULL
       DO UPDATE SET serial_number = EXCLUDED.serial_number`,
      [session.orgId, propertyId, unit.id, value],
    );
    await assertCurrentArchiveCaller(client,session);
  }), requireOrgScope(session));
}

export async function setOwnerPhoneVisibility(session: Session, propertyOwnerId: string, canView: boolean) {
  session = await guardEffectiveSession(session, "settings.edit");
  assertPerm(session, "settings.edit");
  await tx(session.userId, async (client) => withEffectiveAuthority(client, session, "settings.edit", async () => {
    await assertCustomAuthorityOn(client, session, "settings.edit");
    const updated = await client.query(
      `UPDATE property_owners po SET can_view_tenant_phone = $2
         FROM contacts c
        WHERE po.id = $1 AND po.org_id = $3
          AND c.org_id = po.org_id AND c.id = po.owner_contact_id
          AND ${CURRENT_PRIMARY_OWNER_SQL}`,
      [propertyOwnerId, canView, session.orgId],
    );
    if (updated.rowCount !== 1) throw new FlowError("errors.notFound");
  }), requireOrgScope(session));
}

export type LeaseInput = {
  roomId: string;
  tenantName: string;
  tenantPhone: string;
  tenantEmail: string;
  /** Empty or "new" creates a contact. A contact id reuses that 租客 in this firm. */
  tenantContactId?: string;
  lineUserId: string;
  startDate: string;
  endDate: string;
  rentMajor: number | string | null;
  depositMonths: number | string | null;
  depositReason: string;
  dueDay: number | null;
  splitMethod: "even" | "days_occupied" | "sub_meter";
  periodStart: string;
  periodEnd: string;
  billTotalMajor: number | null;
  usageKwh: number | null;
  rateMajor: number | null;
  rateSource: "fixed_rate" | "bill_average";
  overrideReason: string;
  subUsages: { roomId: string; kwh: number }[];
  /** Client UUID for this create attempt. A retry with the same key returns the first lease. */
  idempotencyKey?: string | null;
  /** Absent for legacy clients; an explicit choice opts into the captured basis. */
  firstPeriodProrate?: boolean;
  /** MGT-172 UI round: the reviewed B001-S3a document and signer choices. */
  signing?: LeaseCreateSigningInput;
};

async function captureFirstPeriod(client: Client, leaseId: string, choice: boolean) {
  // Only the trusted server login can invoke the private capture function.
  // The enclosing action has already required current consent; the database
  // rechecks membership, scope, flags and signature evidence under locks.
  await client.query("RESET ROLE");
  await client.query("SELECT app.b008_capture_first_period($1, $2)", [leaseId, choice]);
  await client.query("SET LOCAL ROLE authenticated");
}

function finiteNumber(value: number | null): value is number {
  return value != null && Number.isFinite(value);
}

/** JSON bodies may send "3" rather than 3. Blank stays empty; anything else must be numeric. */
function coerceNumber(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    return Number(trimmed);
  }
  return Number.NaN;
}

/** Never write an empty app.change_reason. A blank setting would be stored as an empty audit reason. */
async function noteChange(client: Client, reason: string | null) {
  const trimmed = reason?.trim() ?? "";
  if (!trimmed) return;
  await client.query(`SELECT set_config('app.change_reason', $1, true)`, [trimmed]);
}

function leaseDepositOverride(
  policy: DepositPolicy,
  depositMonths: number,
  reason: string,
  userId: string,
  rentMinor: number,
  existing?: { reason: string | null; by: string | null; at: Date | string | null; months: string | number | null; rent_minor: string | number },
) {
  const trimmed = reason.trim();
  const state = depositPolicyState(policy, depositMonths);
  if (state === "block" || (state === "reason" && !trimmed)) throw new FlowError("errors.depositCap");
  if (state === "reason") {
    if (existing?.reason === trimmed && existing.by && existing.at && Number(existing.months) === depositMonths && Number(existing.rent_minor) === rentMinor) {
      return { reason: existing.reason, by: existing.by, at: existing.at, kept: true };
    }
    return { reason: trimmed, by: userId, at: new Date() as Date | string | null, kept: false };
  }
  if (existing?.reason?.trim() && existing.by && existing.at) {
    return { reason: existing.reason, by: existing.by, at: existing.at, kept: true };
  }
  return { reason: null, by: null, at: null as Date | string | null, kept: false };
}

async function savedDepositWarn(client: Client, leaseId: string, depositMonths: number, reasonOk: boolean, policy: DepositPolicy) {
  const depositCheck = await maybe<{ outcome: string }>(
    client,
    `SELECT c.outcome::text
       FROM rule_check_results c
       JOIN jurisdiction_rules r ON r.id = c.rule_id
      WHERE c.entity_table = 'leases'
        AND c.entity_id = $1
        AND r.rule_key = 'deposit.max_months'
      ORDER BY c.checked_at DESC
      LIMIT 1`,
    [leaseId],
  );
  const outcome = depositCheck?.outcome ?? null;
  if (policy.regionalEnabled) return outcome === "warn";
  if (!depositCapSaveAllowed(depositMonths, outcome, reasonOk)) throw new FlowError("errors.depositCap");
  return depositWarnFlag(depositMonths, outcome);
}

/** Blank electricity is optional. A partial bill still needs a positive usage; a missing rate uses the bill average. */
function readElectricity(input: LeaseInput) {
  const bill = input.billTotalMajor;
  const usage = input.usageKwh;
  const rate = input.rateMajor;
  const billOk = finiteNumber(bill);
  const usageOk = finiteNumber(usage);
  const rateOk = finiteNumber(rate);
  if (!billOk && !usageOk && !rateOk) return null;
  if (billOk && usageOk && rateOk && bill === 0 && usage === 0 && rate === 0) return null;
  if ((bill != null && !Number.isFinite(bill)) || (usage != null && !Number.isFinite(usage)) || (rate != null && !Number.isFinite(rate))) {
    const field = bill != null && !Number.isFinite(bill) ? "i_bill_total" : usage != null && !Number.isFinite(usage) ? "i_usage" : "i_rate";
    throw new FlowError("errors.amount", { field });
  }
  if (!billOk || bill < 0) throw new FlowError("errors.amount", { field: "i_bill_total" });
  if (!usageOk || usage <= 0) throw new FlowError("errors.amount", { field: "i_usage" });
  if (rateOk && rate < 0) throw new FlowError("errors.amount", { field: "i_rate" });
  return { billMajor: bill, usageKwh: usage, rateMajor: rateOk ? rate : null };
}

function isIdempotencyConflict(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const row = error as { code?: string; constraint?: string; message?: string };
  if (row.code !== "23505") return false;
  return row.constraint === "leases_org_idempotency_key_uidx" || (row.message ?? "").includes("leases_org_idempotency_key_uidx");
}

async function leaseForIdempotencyKey(client: Client, orgId: string, key: string) {
  // An empty id is a contact without a login (PLT-77-AC9): the lease exists, so the key still replays.
  return maybe<{ id: string; tenantUserId: string }>(
    client,
    `SELECT l.id::text, coalesce(c.user_id::text,'') AS "tenantUserId"
       FROM leases l
       JOIN lease_parties lp ON lp.lease_id = l.id AND lp.role = 'primary'
       JOIN contacts c ON c.id = lp.contact_id
      WHERE l.org_id = $1 AND l.idempotency_key = $2
      LIMIT 1`,
    [orgId, key],
  );
}

const CONTACT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function existingTenantId(value: string | undefined) {
  const id = (value ?? "").trim();
  if (!id || id === "new") return "";
  if (!CONTACT_ID.test(id)) throw new FlowError("errors.notFound");
  return id;
}

type TenantContactRow = {
  id: string;
  user_id: string | null;
  display_name: string;
  email: string | null;
  phone_e164: string | null;
};

/**
 * Reuse a 租客 already in this firm, or insert one.
 * The lookup is org-scoped in SQL and runs as the signed-in member, so RLS
 * (app.is_member) hides every other firm's contacts. A miss is notFound.
 */
async function linkTenant(
  client: Client,
  session: Session,
  input: {
    tenantContactId: string;
    name: string;
    email: string | null;
    phone: string | null;
    lineId: string | null;
  },
) {
  if (input.tenantContactId) {
    const found = await maybe<TenantContactRow>(
      client,
      `SELECT id::text, user_id::text AS user_id, display_name, email::text AS email, phone_e164
         FROM contacts
        WHERE id = $1 AND org_id = $2 AND is_tenant AND archived_at IS NULL
        FOR UPDATE`,
      [input.tenantContactId, session.orgId],
    );
    if (!found) throw new FlowError("errors.notFound");
    const tenantUserId = found.user_id ?? (await attachPortalUser(client, session, found));
    return { contactId: found.id, tenantUserId };
  }
  if (input.email) {
    const duplicate = await maybe<{ id: string }>(
      client,
      `SELECT id::text FROM contacts
        WHERE org_id = $1 AND is_tenant AND archived_at IS NULL AND email = $2
        LIMIT 1`,
      [session.orgId, input.email],
    );
    if (duplicate) throw new FlowError("errors.tenantExists");
  }
  const tenantUserId = input.email
    ? await insertPortalUserUnlessEmailTaken(client, { name: input.name, email: input.email, phone: input.phone })
    : await insertPortalUser(client, { name: input.name, email: null, phone: input.phone });
  const contact = await one<{ id: string }>(
    client,
    `INSERT INTO contacts (org_id, user_id, is_tenant, display_name, email, phone_e164, line_user_id, locale, preferred_channel)
     VALUES ($1,$2,true,$3,$4,$5,$6,$7,'line') RETURNING id`,
    [session.orgId, tenantUserId, input.name, input.email, input.phone, input.lineId, session.locale],
  );
  return { contactId: contact.id, tenantUserId };
}

/** MGT-204-AC3: the same for somebody who is added to a lease that already exists. */
export async function linkLeaseTenant(client: Client, session: Session, input: Parameters<typeof linkTenant>[2]) {
  await assertCustomAuthorityOn(client, session, "leases.edit");
  return linkTenant(client, session, input);
}

/**
 * A 租客 row with no portal login yet keeps that row and gains a new user.
 * Sandbox firms, and any email that already has a login, get a synthetic
 * portal address. This never looks up auth.users by email and never attaches
 * that existing login.
 */
async function attachPortalUser(client: Client, session: Session, contact: TenantContactRow) {
  // PLT-77-AC9: the lease can be written, but no login may be attached while inviting again is closed.
  if (await asService(client, () => reinviteClosedOn(client, session.orgId, contact.id))) return "";
  const loginEmail = portalLoginEmail({
    environment: session.environment,
    contactEmail: contact.email,
    emailTaken: false,
  });
  const tenantUserId = loginEmail
    ? await insertPortalUserUnlessEmailTaken(client, {
        name: contact.display_name,
        email: loginEmail,
        phone: contact.phone_e164,
      })
    : await insertPortalUser(client, {
        name: contact.display_name,
        email: null,
        phone: contact.phone_e164,
      });
  const updated = await maybe<{ id: string }>(
    client,
    `UPDATE contacts SET user_id = $2, updated_at = now()
      WHERE id = $1 AND org_id = $3 AND user_id IS NULL
      RETURNING id::text`,
    [contact.id, tenantUserId, session.orgId],
  );
  if (updated) return tenantUserId;
  const again = await one<{ user_id: string }>(
    client,
    `SELECT user_id::text AS user_id FROM contacts WHERE id = $1 AND org_id = $2 AND user_id IS NOT NULL`,
    [contact.id, session.orgId],
  );
  return again.user_id;
}

/**
 * Try the contact email. On a taken auth email, roll back only that insert and
 * mint a new login. The first statement in the catch must be the savepoint
 * rollback: the transaction is aborted, so a role change cannot run before it.
 */
async function insertPortalUserUnlessEmailTaken(
  client: Client,
  input: { name: string; email: string; phone: string | null },
) {
  await client.query(`SAVEPOINT attach_portal_login`);
  try {
    await client.query(`SET LOCAL ROLE service_role`);
    const user = await one<{ id: string }>(
      client,
      `SELECT app.provision_portal_user($1, $2, $3) AS id`,
      [input.email, input.name, input.phone],
    );
    await client.query(`RELEASE SAVEPOINT attach_portal_login`);
    await client.query(`SET LOCAL ROLE authenticated`);
    return user.id;
  } catch (error) {
    await client.query(`ROLLBACK TO SAVEPOINT attach_portal_login`);
    if (!authEmailTaken(error)) throw error;
    return insertPortalUser(client, { name: input.name, email: null, phone: input.phone });
  }
}

export async function createLease(session: Session, input: LeaseInput, handoffId?: string, wizardCreate = false) {
  session = await guardEffectiveSession(session, "leases.edit");
  assertStaff(session, ["admin", "manager"], "leases.edit");
  const renewal = handoffId === undefined ? undefined : await readRenewalPrefill(session,()=>({handoffId:renewalHandoffId(handoffId)}));
  if (renewal) input = renewalLeaseInput(input,renewal);
  if (input.firstPeriodProrate !== undefined && typeof input.firstPeriodProrate !== "boolean") throw new FlowError("errors.required");
  if (!input.roomId || !input.startDate || !input.endDate) throw new FlowError("errors.required", { field: "s_8569bc8" });
  const tenantContactId = existingTenantId(input.tenantContactId);
  if (!tenantContactId && !input.tenantName.trim()) throw new FlowError("errors.required", { field: "s_0c5acea" });
  const dueDay = input.dueDay;
  if (!finiteNumber(dueDay) || dueDay < 1 || dueDay > 31 || Math.floor(dueDay) !== dueDay) {
    throw new FlowError("errors.required", { field: "s_aa47e23" });
  }
  const rentMajor = coerceNumber(input.rentMajor);
  const depositMonths = coerceNumber(input.depositMonths);
  if (!finiteNumber(rentMajor) || rentMajor < 0) throw new FlowError("errors.amount", { field: "i_base_rent" });
  if (!finiteNumber(depositMonths) || depositMonths < 0) throw new FlowError("errors.amount", { field: "s_8ed103e" });
  if (input.periodEnd <= input.periodStart || input.endDate < input.startDate) throw new FlowError("errors.required");
  const lineId = normalizeLineId(input.lineUserId ?? "");
  if (!lineId.ok) throw new FlowError("errors.lineId");
  const phone = tenantContactId ? null : cleanPhone(input.tenantPhone);
  if (!tenantContactId && !phone) throw new FlowError("errors.required", { field: "s_522cf12" });
  const email = tenantContactId ? null : cleanEmail(input.tenantEmail);
  const electricity = readElectricity(input);
  const billMinor = electricity ? toMinor(electricity.billMajor) : 0;
  const average = electricity ? Math.round((billMinor / electricity.usageKwh) * 1e6) / 1e6 : 0;
  const rateSource = !electricity || electricity.rateMajor == null ? "bill_average" : input.rateSource;
  const rateMinor = !electricity
    ? 0
    : rateSource === "bill_average"
      ? average
      : Math.round(electricity.rateMajor! * 100 * 1e6) / 1e6;
  if (electricity && (!Number.isFinite(billMinor) || !Number.isFinite(rateMinor))) {
    throw new FlowError("errors.amount", { field: "i_bill_total" });
  }
  const exceeds = Boolean(electricity) && rateSource === "fixed_rate" && rateMinor > average + 1e-9;
  if (exceeds && !input.overrideReason.trim()) throw new FlowError("errors.capReason");
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
  if (!idempotencyKey.ok) throw new FlowError("errors.leaseFailed");
  const roomInvite = !renewal && await roomInviteEnabledForOrg(session.orgId);
  const signing = roomInvite ? input.signing : undefined;
  let preparedTerms: string | undefined;
  let mappedSigningForeign: readonly string[] | undefined;
  let signingMail: MailHold | undefined;
  let result;
  try {
    result = await leaseWrite(() => tx(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
    await assertCustomAuthorityOn(client, session, "leases.edit");
    // Electricity can write an owner's cost at the end; a renewal locks the old lease before that, and a payment takes these two in this order.
    if (electricity) await lockOwnerMonths(client, session.orgId);
    if (idempotencyKey.value) {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`lease-key:${session.orgId}:${idempotencyKey.value}`]);
    }
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`lease:${input.roomId}`]);
    if (renewal) {
      // MGT-130 AC6: archive/advisory ancestry precedes old-lease/contact locks.
      await assertCurrentArchiveCaller(client, session);
      await admitFreshLeaseAncestry(client, session.orgId, input.roomId);
      const prepared = await prepareRenewalSave(client,session,renewal,input);
      if (prepared.status === 'saved') return {...prepared,reused:true};
    }
    const replay = !renewal && idempotencyKey.value ? await leaseForIdempotencyKey(client, session.orgId, idempotencyKey.value) : null;
    if (replay) {
      return {
        leaseId: replay.id,
        tenantUserId: replay.tenantUserId,
        depositWarn: false,
        exceeds,
        average,
        tenantAmount: 0,
        reused: true,
      };
    }
    // Spec-Change: MGT-172 — a keyed replay returns before signing validation.
    // No signing input is a legacy create, even when room invitations are enabled.
    if (signing !== undefined) {
      await validateLeaseCreateSigning(signing, wizardCreate && !tenantContactId);
      if (!idempotencyKey.value) throw new FlowError("errors.required");
    }
    const coTenants = signing ? [...new Set((signing.coTenantContactIds ?? []).map(id=>id.toLowerCase()))].sort() : [];
    const already = idempotencyKey.value
      ? null
      : await maybe<{ id: string; tenantUserId: string }>(
      client,
      `SELECT l.id::text, c.user_id::text AS "tenantUserId"
         FROM leases l
         JOIN lease_parties lp ON lp.lease_id = l.id AND lp.role = 'primary'
         JOIN contacts c ON c.id = lp.contact_id
        WHERE (l.target_room_id = $1 OR l.target_unit_id = $1) AND l.org_id = $2
          AND l.status = 'pending_signature'
          AND l.created_at > now() - interval '2 minutes'
          AND daterange(l.start_date, coalesce(l.end_date, l.start_date), '[]') && daterange($3::date, $4::date, '[]')
        ORDER BY l.created_at DESC
        LIMIT 1`,
      [input.roomId, session.orgId, input.startDate, input.endDate],
    );
    if (already?.tenantUserId) {
      return {
        leaseId: already.id,
        tenantUserId: already.tenantUserId,
        depositWarn: false,
        exceeds,
        average,
        tenantAmount: 0,
        reused: true,
        utilityKept: false,
        billKept: false,
      };
    }
    await assertCurrentArchiveCaller(client, session);
    const admitted = await admitFreshLeaseAncestry(client, session.orgId, input.roomId);
    await assertCurrentArchiveCaller(client, session);
    const space = await lockFreshLeaseTarget(client, session.orgId, input.roomId);
    await assertCurrentArchiveCaller(client, session);
    if ((space.kind === "room" ? "room" : "unit") !== admitted.kind || space.property_id !== admitted.ancestry.propertyId || space.unit_id !== admitted.ancestry.unitId) throw new FlowError("errors.notFound");
    assertLeaseMoney(space.currency, rentMajor, depositMonths);
    const depositPolicy = await resolveDepositPolicy(client, session.orgId, space.property_id, input.startDate);
    const override = leaseDepositOverride(depositPolicy, depositMonths, input.depositReason ?? "", session.userId, toMinor(rentMajor));
    const clash = await maybe<{ start_date: string; end_date: string }>(
      client,
      `SELECT l.start_date::text AS start_date, coalesce(${leaseLastDaySql("l")}, l.start_date)::text AS end_date
         FROM leases l
        WHERE l.org_id = $1
          AND l.status IN ('pending_signature','active')
          AND daterange(l.start_date, CASE WHEN $7::boolean THEN ${leaseLastDaySql("l")} ELSE coalesce(${leaseLastDaySql("l")}, l.start_date) END, '[]') && daterange($2::date, $3::date, '[]')
          AND (
            ($4 = 'room' AND (l.target_room_id = $5::uuid OR l.target_unit_id = $6::uuid))
            OR ($4 = 'whole_unit' AND (l.target_unit_id = $5::uuid OR (l.unit_id = $6::uuid AND l.target_room_id IS NOT NULL)))
          )
        ORDER BY l.start_date, l.id
        LIMIT 1`,
      [session.orgId, input.startDate, input.endDate, space.kind, space.id, space.unit_id, Boolean(renewal)],
    );
    if (clash) throw new FlowError("errors.roomLease", { start: clash.start_date, end: clash.end_date });
    // MGT-202: a recorded move-out day also takes the days after the end date, and those of a lease that has ended. The trigger on leases
    // (app.mgt202_space_guard) has the last word; here the sentence can name the days.
    const taken = await maybe<{ start_date: string; end_date: string }>(
      client,
      `SELECT l.start_date::text AS start_date, l.moved_out_on::text AS end_date
         FROM leases l
        WHERE l.org_id = $1 AND l.unit_id = $5::uuid AND l.status IN ('pending_signature','active','ended','terminated')
          AND ($4::uuid IS NULL OR l.target_unit_id IS NOT NULL OR l.target_room_id = $4::uuid)
          AND l.moved_out_on >= greatest($2::date, CASE WHEN l.status IN ('ended','terminated') THEN l.start_date ELSE l.end_date + 1 END)
          AND coalesce($3::date, 'infinity'::date) >= CASE WHEN l.status IN ('ended','terminated') THEN l.start_date ELSE l.end_date + 1 END
        ORDER BY l.start_date, l.id
        LIMIT 1`,
      [session.orgId, input.startDate, input.endDate, space.kind === "room" ? space.id : null, space.unit_id],
    );
    if (taken) throw new FlowError("errors.roomLease", { start: taken.start_date, end: taken.end_date });
    let carryRoomInvite = false;
    // Test environments only: with too few of today's Emails left for this signing, nothing below is written.
    const mailTarget = {propertyId: space.property_id, tenantContactId, coTenants, newTenantEmail: email};
    if (roomInvite) {
      await client.query("SET LOCAL ROLE service_role");
      carryRoomInvite = await lockRoomInviteFlagOn(client,session.orgId);
      if (carryRoomInvite && signing && !coTenants.length) await validateWizardSigning(client, session, signing, {propertyId: space.property_id, tenantContactId, coTenants, targetId: space.id, targetKind: space.kind === "room" ? "room" : "whole_unit"});
      if (carryRoomInvite && signing && !coTenants.length && mailLimited()) signingMail = await holdWizardNotices3(client, session, signing, mailTarget);
      await client.query("SET LOCAL ROLE authenticated");
      if (!carryRoomInvite && signing) throw new FlowError("errors.required");
    }
    if (carryRoomInvite) {
      // Do not admit a co-tenant through MGT-172 while the existing #324 gate is OFF.
      if (coTenants.length) {
        await client.query("SET LOCAL ROLE service_role");
        const coTenantAllowed = await lockPortalCotenantFlagOn(client, session.orgId);
        if (coTenantAllowed && signing && !(tenantContactId && coTenants.includes(tenantContactId.toLowerCase())))
          await validateWizardSigning(client, session, signing, {propertyId: space.property_id, tenantContactId, coTenants, targetId: space.id, targetKind: space.kind === "room" ? "room" : "whole_unit"});
        if (coTenantAllowed && signing && !(tenantContactId && coTenants.includes(tenantContactId.toLowerCase())) && mailLimited())
          signingMail = await holdWizardNotices3(client, session, signing, mailTarget);
        await client.query("SET LOCAL ROLE authenticated");
        if (!coTenantAllowed || (tenantContactId && coTenants.includes(tenantContactId.toLowerCase()))) throw new FlowError("errors.portalMismatch");
      }
      for (const id of [...new Set([...(tenantContactId ? [tenantContactId.toLowerCase()] : []),...coTenants])].sort())
        await lockPortalContact(client,id);
    }
    const linked = renewal ? await one<{tenantUserId:string;contactId:string}>(client,
      `SELECT ct.user_id::text AS "tenantUserId",ct.id::text AS "contactId" FROM public.contacts ct
       JOIN public.lease_parties lp ON lp.org_id=ct.org_id AND lp.contact_id=ct.id
       WHERE ct.org_id=$1 AND ct.id=$2 AND ct.user_id=$3 AND ct.is_tenant AND ct.archived_at IS NULL
       AND lp.lease_id=$4 AND lp.role='primary' FOR SHARE OF ct,lp`,
      [session.orgId,renewal.tenantContactId,renewal.tenantUserId,renewal.leaseId]) : await linkTenant(client, session, {
      tenantContactId,
      name: input.tenantName.trim(),
      email,
      phone,
      lineId: lineId.value,
    });
    const tenantUserId = linked.tenantUserId;
    const contact = { id: linked.contactId };
    mappedSigningForeign = signing?.foreign.map(id => id === WIZARD_TENANT ? contact.id : id.toLowerCase());
    const rentMinor = toMinor(rentMajor);
    const depositMinor = depositAmountMinor(space.currency, rentMajor, depositMonths);
    const documentHash = sha256(
      JSON.stringify({
        room: space.id,
        rentMinor,
        depositMinor,
        start: input.startDate,
        end: input.endDate,
      }),
    );
    await noteChange(client, override.reason);
    if (!renewal) await client.query("SAVEPOINT lease_idempotency");
    let lease: { id: string };
    try {
      lease = await one<{ id: string }>(
        client,
        `INSERT INTO leases (
           org_id, unit_id, target_unit_id, target_room_id, status, esign_status, start_date, end_date, currency,
           rent_amount_minor, due_day, prorate_first_period, deposit_amount_minor, deposit_months,
           deposit_override_reason, deposit_overridden_by, deposit_overridden_at,
           document_sha256, idempotency_key, created_by, previous_lease_id
         ) VALUES (
           $1,$2,$3,$4,'pending_signature','sent',$5,$6,$7,$8,$9,false,$10,$11,$12,$13,$14,$15,$16,$17,$18
         ) RETURNING id`,
        [
          session.orgId,
          space.unit_id,
          space.kind === "whole_unit" ? space.id : null,
          space.kind === "room" ? space.id : null,
          input.startDate,
          input.endDate,
          space.currency,
          rentMinor,
          dueDay,
          depositMinor,
          depositMonths,
          override.reason,
          override.by,
          override.at,
          documentHash,
          idempotencyKey.value,
          session.userId,
          renewal?.leaseId ?? null,
        ],
      );
      if (!renewal) await client.query("RELEASE SAVEPOINT lease_idempotency");
    } catch (error) {
      if (renewal) throw error;
      await client.query("ROLLBACK TO SAVEPOINT lease_idempotency");
      if (!isIdempotencyConflict(error) || !idempotencyKey.value) throw error;
      const existing = await leaseForIdempotencyKey(client, session.orgId, idempotencyKey.value);
      if (!existing) throw error;
      return {
        leaseId: existing.id,
        tenantUserId: existing.tenantUserId,
        depositWarn: false,
        exceeds,
        average,
        tenantAmount: 0,
        reused: true,
      };
    }
    if (input.firstPeriodProrate !== undefined) await captureFirstPeriod(client, lease.id, input.firstPeriodProrate);
    await client.query(
      `INSERT INTO lease_parties (org_id, lease_id, contact_id, role) VALUES ($1,$2,$3,'primary')`,
      [session.orgId, lease.id, contact.id],
    );
    if (carryRoomInvite) {
      if (coTenants.length) {
        const added = await client.query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role)
          SELECT org_id,$2,id,'co_tenant' FROM contacts
          WHERE org_id=$1 AND id=ANY($3::uuid[]) AND is_tenant AND archived_at IS NULL AND id<>$4`,
          [session.orgId,lease.id,coTenants,contact.id]);
        if (added.rowCount !== coTenants.length) throw new FlowError("errors.portalMismatch");
      }
      for (const id of [contact.id,...coTenants])
        await handOverRoomInviteOn(client, session.orgId, lease.id, id);
    }
    if (carryRoomInvite && signing && idempotencyKey.value) {
      await client.query("SET LOCAL ROLE service_role");
      // Spec-Change: MGT-172 — reserve the sole attempt in the same lease-key transaction.
      preparedTerms = await signingTermsOn(client, session.orgId, lease.id);
      await createSigningReceiptOn(client,session.orgId,lease.id,idempotencyKey.value,leaseCreateSigningDigest(signing));
      await client.query("SET LOCAL ROLE authenticated");
    }
    const member = await one<{ id: string }>(
      client,
      `SELECT id FROM org_members WHERE org_id = $1 AND user_id = $2 AND status = 'active'`,
      [session.orgId, session.userId],
    );
    const tenantSig = await one<{ id: string }>(
      client,
      `INSERT INTO lease_signatures (org_id, lease_id, signer_role, contact_id, status, signing_order, consent_text_key)
       VALUES ($1,$2,'tenant',$3,'pending',1,'lease.consent') RETURNING id`,
      [session.orgId, lease.id, contact.id],
    );
    const managerSig = await one<{ id: string }>(
      client,
      `INSERT INTO lease_signatures (org_id, lease_id, signer_role, member_id, status, signing_order, consent_text_key)
       VALUES ($1,$2,'manager',$3,'pending',2,'lease.consent') RETURNING id`,
      [session.orgId, lease.id, member.id],
    );
    await client.query(
      `INSERT INTO lease_signature_events (org_id, signature_id, event, actor_user_id, document_sha256)
       VALUES ($1,$2,'sent',$3,$4), ($1,$5,'sent',$3,$4)`,
      [session.orgId, tenantSig.id, session.userId, documentHash, managerSig.id],
    );

    let tenantAmount = 0;
    let utilityKept = false;
    let billKept = false;
    if (electricity) {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`, [
      session.orgId,
      `${space.unit_id}|${input.periodStart}|${input.periodEnd}`,
    ]);
    let meter = await maybe<{ id: string }>(
      client,
      `SELECT id FROM meters WHERE unit_id = $1 AND utility = 'electricity' AND room_id IS NULL AND archived_at IS NULL LIMIT 1`,
      [space.unit_id],
    );
    if (!meter) {
      meter = await one<{ id: string }>(
        client,
        `INSERT INTO meters (
           org_id, property_id, unit_id, utility, usage_unit, label, payer, split_method, rate_source, rate_minor_per_unit, billing_cycle_months
         ) VALUES ($1,$2,$3,'electricity','kWh','main','tenant',$4::split_method,$5::rate_source,$6,2)
         ON CONFLICT (unit_id) WHERE utility = 'electricity' AND room_id IS NULL AND archived_at IS NULL
         DO UPDATE SET label = COALESCE(meters.label, EXCLUDED.label)
         RETURNING id`,
        [session.orgId, space.property_id, space.unit_id, input.splitMethod, rateSource, rateMinor],
      );
    }

    const insertedBill = await maybe<{ id: string; avg: string }>(
      client,
      `INSERT INTO utility_bills (
         org_id, meter_id, provider, period_start, period_end, currency, total_amount_minor, total_usage, entered_by
       ) VALUES ($1,$2,'Taipower',$3,$4,$5,$6,$7,$8)
       ON CONFLICT (meter_id, period_start, period_end) DO NOTHING
       RETURNING id, avg_price_minor_per_unit::text AS avg`,
      [session.orgId, meter.id, input.periodStart, input.periodEnd, space.currency, billMinor, electricity.usageKwh, session.userId],
    );
    let bill: { id: string; avg: string };
    if (insertedBill) {
      bill = insertedBill;
    } else {
      const existingBill = await one<{ id: string; avg: string; amount: string; usage: string }>(
        client,
        `SELECT id, avg_price_minor_per_unit::text AS avg,
                total_amount_minor::text AS amount, total_usage::text AS usage
           FROM utility_bills
          WHERE meter_id = $1 AND period_start = $2 AND period_end = $3`,
        [meter.id, input.periodStart, input.periodEnd],
      );
      bill = existingBill;
      billKept = Number(existingBill.amount) !== billMinor || Math.abs(Number(existingBill.usage) - electricity.usageKwh) > 0.001;
    }

    const unitRooms = await many<{ id: string; label: string }>(
      client,
      `SELECT r.id, r.label FROM rooms r
         JOIN units u ON u.id = r.unit_id
        WHERE r.unit_id = $1 AND r.archived_at IS NULL AND u.rental_mode = 'by_room'
        ORDER BY r.label`,
      [space.unit_id],
    );
    const others = await many<{ id: string; target_room_id: string; start_date: string; end_date: string }>(
      client,
      `SELECT id::text, target_room_id::text, start_date::text, end_date::text
         FROM leases
        WHERE unit_id = $1 AND id <> $2 AND status = 'active'
          AND daterange(start_date, coalesce(end_date, start_date), '[]') && daterange($3::date, $4::date, '[]')`,
      [space.unit_id, lease.id, input.periodStart, input.periodEnd],
    );

    const usageByRoom = new Map(input.subUsages.map((row) => [row.roomId, row.kwh]));
    const subTotal = unitRooms.reduce((sum, item) => sum + (usageByRoom.get(item.id) ?? 0), 0);
    if (input.splitMethod === "sub_meter" && subTotal - electricity.usageKwh > 0.001) throw new FlowError("errors.meter");
    const common = input.splitMethod === "sub_meter" ? round3(Math.max(0, electricity.usageKwh - subTotal)) : 0;
    const parts = unitRooms.map((item) => {
      // This lease is still pending_signature, so its room is vacant until both parties sign.
      const linked = others.find((row) => row.target_room_id === item.id);
      const days = linked
        ? inclusiveDays(linked.start_date, linked.end_date, input.periodStart, input.periodEnd)
        : 0;
      const sub = usageByRoom.get(item.id) ?? 0;
      const weight =
        input.splitMethod === "days_occupied"
          ? days
          : input.splitMethod === "sub_meter"
            ? sub + common / unitRooms.length
            : 1;
      return { key: item.id, roomId: item.id as string | null, label: item.label, leaseId: linked?.id ?? null, weight, days, sub };
    });
    if (parts.length === 0) {
      const days = inclusiveDays(input.startDate, input.endDate, input.periodStart, input.periodEnd);
      parts.push({
        key: space.id,
        roomId: null,
        label: space.label,
        leaseId: null,
        weight: input.splitMethod === "days_occupied" ? days : input.splitMethod === "sub_meter" ? electricity.usageKwh : 1,
        days,
        sub: input.splitMethod === "sub_meter" ? electricity.usageKwh : 0,
      });
    }
    const totalAmount = Math.round(electricity.usageKwh * rateMinor);
    const shares = splitWeighted(electricity.usageKwh, totalAmount, parts);

    if (exceeds) await noteChange(client, input.overrideReason);
    const openRunSql = `SELECT id, status::text
         FROM utility_allocation_runs
        WHERE meter_id = $1 AND period_start = $2::date AND period_end = $3::date AND status <> 'void'
        ORDER BY computed_at DESC
        LIMIT 1`;
    const existingRun = await maybe<{ id: string; status: string }>(client, `${openRunSql} FOR UPDATE`, [
      meter.id,
      input.periodStart,
      input.periodEnd,
    ]);
    const runInputs = JSON.stringify({ rooms: parts.map((part) => ({ room: part.label, days: part.days, sub: part.sub })) });
    const replaceDraft = async (runId: string) => {
      await client.query(`SELECT id FROM utility_allocation_runs WHERE id = $1 AND status = 'draft' FOR UPDATE`, [runId]);
      await client.query(
        `UPDATE utility_allocation_runs SET
           utility_bill_id = $2, split_method = $3::split_method, rate_source = $4::rate_source, currency = $5,
           total_usage = $6, common_area_usage = $7, rate_minor_per_unit = $8,
           cap_override_reason = $9, cap_overridden_by = $10, total_amount_minor = $11, inputs = $12::jsonb,
           computed_by = $13, computed_at = now(), unit_id = $14
         WHERE id = $1 AND status = 'draft'`,
        [
          runId,
          bill.id,
          input.splitMethod,
          rateSource,
          space.currency,
          electricity.usageKwh,
          common,
          rateMinor,
          exceeds ? input.overrideReason.trim() : null,
          exceeds ? session.userId : null,
          totalAmount,
          runInputs,
          session.userId,
          space.unit_id,
        ],
      );
      await client.query(
        `DELETE FROM utility_allocation_lines WHERE run_id = $1 AND posted_ledger_transaction_id IS NULL`,
        [runId],
      );
    };
    let runId: string | null = null;
    if (existingRun && existingRun.status !== "draft") {
      utilityKept = true;
    } else if (existingRun) {
      runId = existingRun.id;
      await replaceDraft(runId);
    } else {
      const inserted = await maybe<{ id: string }>(
        client,
        `INSERT INTO utility_allocation_runs (
           org_id, meter_id, utility_bill_id, period_start, period_end, split_method, rate_source, currency,
           total_usage, common_area_usage, common_area_policy, rate_minor_per_unit,
           cap_override_reason, cap_overridden_by, total_amount_minor, inputs, status, computed_by, unit_id
         ) VALUES (
           $1,$2,$3,$4,$5,$6::split_method,$7::rate_source,$8,$9,$10,'split_evenly',$11,$12,$13,$14,$15::jsonb,'draft',$16,$17
         )
         ON CONFLICT (meter_id, period_start, period_end) WHERE status <> 'void' DO NOTHING
         RETURNING id`,
        [
          session.orgId,
          meter.id,
          bill.id,
          input.periodStart,
          input.periodEnd,
          input.splitMethod,
          rateSource,
          space.currency,
          electricity.usageKwh,
          common,
          rateMinor,
          exceeds ? input.overrideReason.trim() : null,
          exceeds ? session.userId : null,
          totalAmount,
          runInputs,
          session.userId,
          space.unit_id,
        ],
      );
      if (inserted) {
        runId = inserted.id;
      } else {
        const raced = await maybe<{ id: string; status: string }>(client, `${openRunSql} FOR UPDATE`, [
          meter.id,
          input.periodStart,
          input.periodEnd,
        ]);
        if (!raced || raced.status !== "draft") {
          utilityKept = true;
        } else {
          runId = raced.id;
          await replaceDraft(runId);
        }
      }
    }
    if (runId) {
      const run = { id: runId };
      for (let index = 0; index < shares.length; index += 1) {
        const share = shares[index];
        const part = parts[index];
        await client.query(
          `INSERT INTO utility_allocation_lines (
             org_id, run_id, lease_id, room_id, days_occupied, sub_meter_usage, share_ratio,
             allocated_usage, amount_minor, bearer, explanation
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::utility_payer,$11::jsonb)`,
          [
            session.orgId,
            run.id,
            part.leaseId,
            part.roomId,
            part.days,
            input.splitMethod === "sub_meter" ? part.sub : null,
            share.ratio,
            Math.max(0, share.usage),
            Math.max(0, share.amount),
            part.leaseId ? "tenant" : "owner",
            JSON.stringify({ kwh: share.usage, rate_minor_per_unit: rateMinor, method: input.splitMethod, room: part.label }),
          ],
        );
      }
      const ownerMinor = shares.reduce((sum, share, index) => {
        if (parts[index]?.leaseId) return sum;
        return sum + Math.max(0, share.amount);
      }, 0);
      await syncVacantOwnerExpense(client, session, {
        runId: run.id,
        propertyId: space.property_id,
        unitId: space.unit_id,
        currency: space.currency,
        incurredOn: input.periodEnd,
        amountMinor: ownerMinor,
        reportMonth: ownerMinor ? await placeLateCost(client, { orgId: session.orgId, propertyId: space.property_id, currency: space.currency, day: input.periodEnd }) : null,
      });
      tenantAmount = shares.find((share) => parts[shares.indexOf(share)]?.leaseId === lease.id)?.amount ?? 0;
    }
    }

    await assertCurrentArchiveCaller(client, session);
    const saved = {
      leaseId: lease.id,
      tenantUserId,
      depositWarn: await savedDepositWarn(client, lease.id, depositMonths, depositReasonOk(depositMonths, override.reason ?? ""), depositPolicy),
      exceeds,
      average,
      tenantAmount,
      reused: false,
      utilityKept,
      billKept,
    };
    if (renewal) await recordRenewalCreated(client,session,renewal,input,saved);
    return saved;
  }), { orgId: session.orgId, environment: session.environment }));
  } catch (error) {
    await releaseMail(signingMail);
    if (error instanceof FlowError && error.key === "errors.generic") throw new FlowError("errors.leaseFailed");
    throw error;
  }

  // AC7/AC10: the lease is durable before invitation/version work starts.
  // A provider failure never changes the lease create result; no duplicate
  // signing version or delivery is created by a request-id replay.
  if (signing && idempotencyKey.value) {
    let signingResult: CreateSigningResult;
    try {
      signingResult = await runLeaseCreateSigning(session,result.leaseId,idempotencyKey.value,{ ...signing, preparedTerms },result.reused,{held: signingMail}, mappedSigningForeign);
    } catch {
      // No provider details, recipient addresses or bearer links in logs.
      signingResult = { state: "unavailable" };
    } finally {
      await releaseMail(signingMail);
    }
    return { ...result, signing: signingResult };
  }
  if (!renewal && !result.reused) {
    // The lease transaction has committed; a demo notice failure cannot undo it.
    await svc(session.userId, (client) => queueDemoNotice(client, result.leaseId, "lease_to_sign")).catch(error => logServerError("lease_to_sign_notice", error));
  }
  return result;
}

/**
 * MGT-188. Void all affected unfinished signings in the edit transaction.
 * The document hash binds the target, rent, deposit and dates. Completed and
 * legacy signatures are final. Voided versions retain their original evidence.
 * Over two months of rent still needs a typed reason. Dropping back to two months
 * or less keeps that reason, who, and when.
 */
export async function updateLease(
  session: Session,
  input: {
    leaseId: string;
    rentMajor: number | string | null;
    depositMonths: number | string | null;
    depositReason: string;
    updatedAt: string;
    firstPeriodProrate?: boolean;
    voidAndSave?: { reason: string; signing: string; idempotencyKey: string };
  },
) {
  session = await guardEffectiveSession(session, "leases.edit");
  assertStaff(session, ["admin", "manager"], "leases.edit");
  const correction = input.voidAndSave;
  const reason = typeof correction?.reason === "string" ? correction.reason.trim() : "";
  if (correction !== undefined) {
    if (session.role !== "admin" || (session.customRole && session.customRole.assigned !== false)) {
      throw new FlowError("errors.leaseSigningOpenAskAdmin");
    }
    if (!reason || reason.length > 2000 || typeof correction.idempotencyKey !== "string" ||
        !isUuid(correction.idempotencyKey)) throw new FlowError("errors.required");
    if (typeof correction.signing !== "string" || !/^[0-9a-f]{64}$/.test(correction.signing)) throw new FlowError("errors.staleLease");
    requireEsign(session);
  }
  if (input.firstPeriodProrate !== undefined && typeof input.firstPeriodProrate !== "boolean") throw new FlowError("errors.required");
  if (!input.leaseId) throw new FlowError("errors.required");
  const rentMajor = coerceNumber(input.rentMajor);
  const depositMonths = coerceNumber(input.depositMonths);
  if (!finiteNumber(rentMajor) || rentMajor < 0) throw new FlowError("errors.amount", { field: "i_base_rent" });
  if (!finiteNumber(depositMonths) || depositMonths < 0) throw new FlowError("errors.amount", { field: "s_8ed103e" });
  if (typeof input.updatedAt !== "string" || !input.updatedAt.trim()) throw new FlowError("errors.required");
  // AC7: 3.0 extends the form revision with signatures. Older callers send only the timestamp.
  const [updatedAt, signatures] = input.updatedAt.split("|");
  if (correction && (!updatedAt || !signatures || input.updatedAt !== `${updatedAt}|${signatures}`)) throw new FlowError("errors.staleLease");
  const key = correction && `mgt188:${correction.idempotencyKey}:`;
  const request = correction && key + sha256(JSON.stringify([input.updatedAt, correction.signing,
    rentMajor, depositMonths, input.depositReason, input.firstPeriodProrate]));
  // The 3.0 form shows amounts, so it also needs the money permission. The older page is unchanged.
  if (signatures !== undefined) assertPerm(session, "stmt.view");
  return leaseWrite(() => tx(
    session.userId,
    async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
      await assertCustomAuthorityOn(client, session, "leases.edit");
      if (signatures !== undefined) await assertCustomAuthorityOn(client, session, "stmt.view");
      await assertCurrentArchiveCaller(client, session);
      if (correction) {
        await lockLeaseBrandOn(client, session.orgId);
        await asService(client, () => requireEsignOrganization(client, session, true));
      }
      const archiveTarget = await admitLeaseArchiveAncestry(client, session.orgId, input.leaseId);
      await assertCurrentArchiveCaller(client, session);
      const existing = await maybe<{
        id: string;
        status: string;
        esign: string;
        signed_at: string | null;
        target_room_id: string | null;
        target_unit_id: string | null;
        start_date: string;
        end_date: string | null;
        currency: string;
        rent_frequency: "monthly" | "quarterly" | "yearly";
        property_id: string;
        unit_id: string;
        months: string | null;
        rent_minor: string;
        deposit_minor: string;
        reason: string | null;
        by: string | null;
        at: string | null;
        same_version: boolean;
        first_period_basis: unknown;
        prorate_first_period: boolean;
      }>(
        client,
        `SELECT l.id::text, l.status::text, l.esign_status::text AS esign, l.signed_at::text,
                l.target_room_id::text, l.target_unit_id::text, l.start_date::text, l.end_date::text, l.currency,
                l.property_id::text, l.unit_id::text, l.deposit_months::text AS months, l.rent_amount_minor::text AS rent_minor,
                l.deposit_amount_minor::text AS deposit_minor, l.rent_frequency::text,
                l.first_period_basis, l.prorate_first_period,
                l.deposit_override_reason AS reason, l.deposit_overridden_by::text AS by, l.deposit_overridden_at::text AS at,
                (l.updated_at = $3::timestamptz) AS same_version
           FROM leases l
          WHERE l.id = $1 AND l.org_id = $2
          FOR UPDATE`,
        [input.leaseId, session.orgId, updatedAt],
      );
      if (!existing) throw new FlowError("errors.notFound");
      await assertCurrentArchiveCaller(client, session);
      if (existing.property_id !== archiveTarget.property_id || existing.unit_id !== archiveTarget.unit_id || existing.target_room_id !== archiveTarget.target_room_id) throw new FlowError("errors.notFound");
      if (correction) {
        await lockLeaseSigningOn(client, session, input.leaseId);
        await assertCustomAuthorityOn(client, session, null);
        await assertCustomAuthorityOn(client, session, "stmt.view");
        const replay = await asService(client, async () => (await client.query<{ request_id: string; reason: string }>(
          `SELECT request_id, reason FROM audit_log
           WHERE org_id=$1 AND table_name='leases' AND row_id=$2 AND actor_user_id=$3
             AND request_id LIKE $4 AND action='update' ORDER BY id DESC LIMIT 1`,
          [session.orgId, input.leaseId, session.userId, key + "%"])).rows[0]);
        if (replay) {
          if (replay.reason !== reason || (replay.request_id !== request && replay.request_id !== request + ":warn")) {
            throw new FlowError("errors.staleLease");
          }
          return { leaseId: input.leaseId, depositWarn: replay.request_id.endsWith(":warn") };
        }
      }
      // Legacy rows can be signed directly. Read them after the lease wait and
      // fence updates even when there is no captured basis to lock them later.
      const legacy = await client.query<{ status: string }>(`SELECT status FROM lease_signatures
        WHERE org_id=$1 AND lease_id=$2 ORDER BY id FOR UPDATE`, [session.orgId, input.leaseId]);
      const signed = Boolean(existing.signed_at) || legacy.rows.some(row => row.status === "signed");
      let facts = await leaseTermsFactsOn(client, session.orgId, input.leaseId);
      if (signatures !== undefined && (!existing.same_version || signatures !== String(facts.signatures)
        || signed || existing.esign === "fully_signed" || (correction && facts.offer?.signing !== correction.signing))) {
        throw new FlowError("errors.staleLease");
      }
      if (facts.locked || !leaseTermsEditable({ status: existing.status, esign: existing.esign, signed })) {
        throw new FlowError("errors.leaseLocked");
      }
      if (!correction && (signatures === undefined ? facts.open : facts.offer)) {
        if (session.role !== "admin") throw new FlowError("errors.leaseSigningOpenAskAdmin");
        throw new FlowError(signatures === undefined ? "errors.leaseSigningOpen" : "errors.staleLease");
      }
      if (!existing.same_version) throw new FlowError("errors.staleLease");
      assertLeaseMoney(existing.currency, rentMajor, depositMonths);
      const depositPolicy = await resolveDepositPolicy(client, session.orgId, existing.property_id, existing.start_date);
      const override = leaseDepositOverride(depositPolicy, depositMonths, input.depositReason ?? "", session.userId, toMinor(rentMajor), existing);
      const rentMinor = toMinor(rentMajor);
      const depositMinor = depositMinorForFrequency(existing.currency, rentMinor, depositMonths, existing.rent_frequency);
      const documentHash = sha256(
        JSON.stringify({
          room: existing.target_room_id ?? existing.target_unit_id,
          rentMinor,
          depositMinor,
          start: existing.start_date,
          end: existing.end_date,
        }),
      );
      if (correction) {
        // fn_audit skips timestamp-only writes. Never invalidate signatures
        // without a real correction and its corresponding lease audit.
        const changeBasis = input.firstPeriodProrate !== undefined && (existing.first_period_basis === null ||
          input.firstPeriodProrate !== existing.prorate_first_period);
        if (!changeBasis && rentMinor === Number(existing.rent_minor) && depositMinor === Number(existing.deposit_minor)
          && depositMonths === Number(existing.months)) throw new FlowError("errors.required");
        await voidLeaseSigningOn(client, session, facts.versions, TERMS_CORRECTED);
        facts = await leaseTermsFactsOn(client, session.orgId, input.leaseId);
        if (facts.locked || facts.offer || facts.signedBefore) throw new FlowError("errors.staleLease");
        const warn = depositPolicyState(depositPolicy, depositMonths) === "warn";
        await client.query("SELECT set_config('app.request_id',$1,true)", [warn ? request + ":warn" : request]);
      }
      // The older form can edit after expiry or a halt unless a captured
      // calculation has to be replaced. A new capture still has its own DB guard.
      if (facts.signedBefore && existing.first_period_basis !== null) throw new FlowError("errors.leasePreviouslySigned");
      await noteChange(client, correction ? reason : override.reason);
      // A captured basis protects its source columns from ordinary SQL writes.
      // The trusted gateway rechecks all signature fences before commit below.
      if (existing.first_period_basis !== null) await client.query("RESET ROLE");
      const updated = await client.query(
        `UPDATE leases
            SET rent_amount_minor = $2,
                deposit_amount_minor = $3,
                deposit_months = $4,
                deposit_override_reason = $5,
                deposit_overridden_by = $6,
                deposit_overridden_at = $7,
                document_sha256 = $8,
                updated_at = now()
          WHERE id = $1 AND org_id = $9 AND updated_at = $10::timestamptz`,
        [
          input.leaseId,
          rentMinor,
          depositMinor,
          depositMonths,
          override.reason,
          override.by,
          override.at,
          documentHash,
          session.orgId,
          updatedAt,
        ],
      );
      if (existing.first_period_basis !== null) await client.query("SET LOCAL ROLE authenticated");
      if (updated.rowCount !== 1) throw new FlowError("errors.staleLease");
      const choice = input.firstPeriodProrate ?? (existing.first_period_basis !== null ? existing.prorate_first_period : undefined);
      if (choice !== undefined) {
        await captureFirstPeriod(client, input.leaseId, choice).catch((error: { code?: string; message?: string }) => {
          // B-008 can also refuse a disposal tombstone with no evidence of a signature.
          if (error.code === "23514" && error.message === "Billing source is locked") {
            throw new FlowError("errors.leaseLocked");
          }
          throw error;
        });
      }
      await assertCurrentArchiveCaller(client, session);
      return {
        leaseId: input.leaseId,
        depositWarn: await savedDepositWarn(
          client,
          input.leaseId,
          depositMonths,
          depositReasonOk(depositMonths, override.reason ?? ""),
          depositPolicy,
        ),
      };
    }),
    { orgId: session.orgId, environment: session.environment },
  ));
}

async function queueDemoNotice(client: Client, leaseId: string, eventType: string) {
  const contact = await maybe<{ id: string; user_id: string | null; locale: string; org_id: string }>(
    client,
    `SELECT c.id, c.user_id, c.locale, l.org_id
       FROM leases l
       JOIN lease_parties lp ON lp.lease_id = l.id AND lp.role = 'primary'
       JOIN contacts c ON c.id = lp.contact_id
      WHERE l.id = $1
      LIMIT 1`,
    [leaseId],
  );
  if (!contact) return;
  const dedupe = `${eventType}:${leaseId}:${randomUUID()}`;
  const org = await maybe<{ environment: string }>(
    client,
    `SELECT environment::text AS environment FROM organizations WHERE id = $1`,
    [contact.org_id],
  );
  const plan = deliveryPlan(org?.environment === "sandbox" ? "sandbox" : "live");
  const notice = await one<{ id: string }>(
    client,
    `INSERT INTO notifications (
       org_id, event_type, template_key, recipient_contact_id, recipient_user_id, lease_id, locale, payload, dedupe_key, status
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'{"demo":true}'::jsonb,$8,'queued')
     RETURNING id`,
    [contact.org_id, eventType, `notifications.${eventType}`, contact.id, contact.user_id, leaseId, contact.locale || "zh-TW", dedupe],
  );
  await client.query(
    `INSERT INTO deliveries (org_id, notification_id, channel, recipient_contact_id, recipient_user_id, status, provider, counts_toward_quota, error)
     VALUES ($1,$2,'line',$3,$4,$5,$6,false,$7)`,
    [contact.org_id, notice.id, contact.id, contact.user_id, plan.status, plan.provider, plan.error],
  );
  if (plan.error === SANDBOX_NOT_SENT) {
    await writeAudit(contact.org_id, contact.user_id, "notice_not_sent", {
      channel: "line",
      leaseId,
      note: plan.error,
    }, client);
  }
}

export async function recordLeaseNotice(leaseId: string, eventType: string) {
  await svc(null, (client) => queueDemoNotice(client, leaseId, eventType));
}

type SignLeaseInput = { leaseId: string; signedName: string; consent: boolean };

async function signLeaseOn(client: Client, session: Session, input: SignLeaseInput, simulation?: { contactId: string; signatureId: string; archiveTarget:{property_id:string;unit_id:string;target_room_id:string|null} }) {
    const permitted = await maybe<{ ok: boolean }>(client, `SELECT EXISTS(SELECT 1 FROM leases l WHERE l.id=$1 AND l.org_id=$2 AND (
      ($3::text='tenant' AND EXISTS(SELECT 1 FROM lease_parties lp JOIN contacts c ON c.id=lp.contact_id AND c.org_id=lp.org_id WHERE lp.lease_id=l.id AND c.user_id=$4)) OR
      (EXISTS(SELECT 1 FROM org_members m WHERE m.org_id=$2 AND m.user_id=$4 AND m.status='active' AND m.role IN ('admin','manager')))
    )) AS ok`,[input.leaseId,session.orgId,session.kind,session.userId]);
    if (!permitted?.ok) throw new FlowError("errors.forbidden");
    const target = simulation?.archiveTarget ?? await admitLeaseArchiveAncestry(client, session.orgId, input.leaseId);
    await assertCurrentArchiveCaller(client, session);
    const lease = await maybe<{ id: string; document_sha256: string; org_id: string; status: string; brand_v3: boolean; esign: string; property_id:string; unit_id:string; target_room_id:string|null } & FirstPeriodLeaseSource>(
      client,
      `SELECT id, document_sha256, org_id, status::text, app.org_brand_v3_effective(org_id) AS brand_v3, property_id::text, unit_id::text, target_room_id::text, esign_status::text AS esign, first_period_basis, rent_amount_minor::text, currency,
              start_date::text, end_date::text, rent_frequency::text, prorate_first_period FROM leases WHERE id = $1 FOR UPDATE`,
      [input.leaseId],
    );
    if (!lease || lease.org_id !== session.orgId) throw new FlowError("errors.notFound");
    await assertCurrentArchiveCaller(client, session);
    if(lease.property_id!==target.property_id||lease.unit_id!==target.unit_id||lease.target_room_id!==target.target_room_id)throw new FlowError("errors.notFound");
    // AC25 / B1: applies to both the real and sandbox simulation caller, before any signature/invoice/delivery write.
    if (lease.brand_v3 || !["draft", "pending_signature"].includes(lease.status) || lease.esign === "imported") throw new FlowError("errors.forbidden");
    const contact = await maybe<{ id: string }>(
      client,
      `SELECT c.id FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id
        WHERE lp.lease_id = $1 AND c.user_id = $2 LIMIT 1`,
      [input.leaseId, session.userId],
    );
    const member = await maybe<{ id: string; role: OrgRole }>(
      client,
      `SELECT id, role::text FROM org_members WHERE org_id = $1 AND user_id = $2 AND status = 'active'`,
      [session.orgId, session.userId],
    );
    const asTenant = simulation ? true : Boolean(contact) && session.kind === "tenant";
    const asManager = Boolean(member) && (member?.role === "admin" || member?.role === "manager") && !asTenant;
    if (!asTenant && !asManager) throw new FlowError("errors.forbidden");
    validateFirstPeriodSource(lease, true);
    if (!simulation && await identityRequiredForSigning(client, session.orgId) && !(await leaseIdentityReady(client, input.leaseId))) throw new FlowError("errors.idDocRequired");
    const role = asTenant ? "tenant" : "manager";
    const signature = await maybe<{ id: string }>(
      client,
      `SELECT s.id FROM lease_signatures s
        WHERE s.lease_id = $1 AND s.signer_role = $2::signer_role AND s.status <> 'signed'
          AND ($3::uuid IS NULL OR (s.contact_id = $3::uuid AND s.id = $4::uuid AND s.status IN ('pending','viewed')))
          AND (s.signer_role <> 'tenant' OR $3::uuid IS NOT NULL OR (
            s.status IN ('pending','viewed') AND EXISTS (
              SELECT 1 FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id AND c.org_id = lp.org_id
               WHERE lp.lease_id = s.lease_id AND lp.org_id = s.org_id AND lp.contact_id = s.contact_id
                 AND c.user_id = auth.uid() AND c.archived_at IS NULL
            )
          ))
        ORDER BY s.signing_order LIMIT 1`,
      [input.leaseId, role, simulation?.contactId ?? null, simulation?.signatureId ?? null],
    );
    if (!signature) throw new FlowError("errors.alreadySigned");
    await client.query(
      `UPDATE lease_signatures
          SET status = 'signed', signed_name = $2, document_sha256 = $3, consent_text_key = CASE WHEN $4::boolean THEN NULL ELSE 'lease.consent' END,
              signed_at = now(), ip_address = '127.0.0.1', user_agent = CASE WHEN $4::boolean THEN 'condola-sandbox-simulation' ELSE 'condola-demo' END
        WHERE id = $1`,
      [signature.id, input.signedName.trim(), lease.document_sha256, Boolean(simulation)],
    );
    if (simulation) {
      await client.query(
        `INSERT INTO lease_signature_events (org_id, signature_id, event, actor_user_id, user_agent, document_sha256, details)
         VALUES ($1,$2,'signed',$3,'condola-sandbox-simulation',$4,
                 jsonb_build_object('origin','sandbox_simulation','subject_contact_id',$5::text))`,
        [session.orgId, signature.id, session.userId, lease.document_sha256, simulation.contactId],
      );
      await writeAudit(session.orgId, session.userId, "tenant_signature_simulated", { origin: "sandbox_simulation", leaseId: input.leaseId }, client);
    } else {
      await client.query(
        `INSERT INTO lease_signature_events (org_id, signature_id, event, actor_user_id, ip_address, user_agent, document_sha256)
         VALUES ($1,$2,'viewed_document',$3,'127.0.0.1','condola-demo',$4),
                ($1,$2,'consented',$3,'127.0.0.1','condola-demo',$4),
                ($1,$2,'signed',$3,'127.0.0.1','condola-demo',$4)`,
        [session.orgId, signature.id, session.userId, lease.document_sha256],
      );
    }
    const remaining = await one<{ n: string }>(
      client,
      `SELECT count(*)::text AS n FROM lease_signatures WHERE lease_id = $1 AND status <> 'signed'`,
      [input.leaseId],
    );
    if (Number(remaining.n) > 0) {
      await client.query(`UPDATE leases SET esign_status = 'partially_signed' WHERE id = $1`, [input.leaseId]);
      await assertCurrentArchiveCaller(client,session);
      return { esign: "partially_signed" as const, invoiceId: null as string | null };
    }
    await client.query(
      `UPDATE leases SET status = 'active', esign_status = 'fully_signed', signed_at = now() WHERE id = $1`,
      [input.leaseId],
    );
    await ensureThread(client, input.leaseId);
    const invoiceId = await issueMoveInInvoice(client, input.leaseId);
    if (invoiceId) await queueDemoNotice(client, input.leaseId, "rent_due");
    await assertCurrentArchiveCaller(client,session);
    return { esign: "fully_signed" as const, invoiceId };
}

export async function signLease(session: Session, input: SignLeaseInput) {
  session = await guardEffectiveSession(session, null);
  if (!input.consent) throw new FlowError("errors.consentRequired");
  if (!input.signedName.trim()) throw new FlowError("errors.required");
  const result = await leaseWrite(() => svc(session.userId, (client) => signLeaseOn(client, session, input)));
  if (result.esign === "fully_signed") await markTryout(session.orgId, "lease");
  return result;
}

/** Paper pilot: store the signed PDF in private per-firm storage and mark the lease executed. */
export async function uploadSignedLeasePdf(
  session: Session,
  leaseId: string,
  file: { bytes: Uint8Array; fileName: string; replaceReason?: unknown },
) {
  session = await guardEffectiveSession(session, "leases.edit");
  assertStaff(session, ["admin", "manager"], "leases.edit");
  // B001-S3b (S3-R12, MGT-158-AC7): on a 3.0 org the 3.0 paper path is the only paper writer; a failed read counts as 3.0.
  // The DB trigger b001s3b_v3_paper_closed refuses the insert too. Other orgs are unchanged.
  if (await brandV3ReadForOrg(session.orgId).catch(() => true)) throw new FlowError("errors.notFound");
  if (!isSignedPdf(file.bytes)) throw new FlowError("errors.pdf");
  const fileName = signedPdfName(file.fileName);
  const hash = createHash("sha256").update(file.bytes).digest("hex");
  const result = await tx(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
    await assertCustomAuthorityOn(client, session, "leases.edit");
    const prior = await maybe<{status:string;esign:string}>(client,`SELECT status::text,esign_status::text AS esign FROM leases WHERE id=$1 AND org_id=$2`,[leaseId,session.orgId]);
    if(!prior)throw new FlowError("errors.notFound");
    const needsAdmission=(row:{status:string;esign:string})=>row.esign!=='imported' && ['draft','pending_signature'].includes(row.status);
    const target=needsAdmission(prior)?await admitLeaseArchiveAncestry(client,session.orgId,leaseId):null;
    if (target) await assertCurrentArchiveCaller(client, session);
    const lease = await maybe<{ id: string; status: string; esign: string; property_id:string;unit_id:string;target_room_id:string|null } & FirstPeriodLeaseSource>(
      client,
      `SELECT id::text, status::text, esign_status::text AS esign, property_id::text,unit_id::text,target_room_id::text,first_period_basis, rent_amount_minor::text, currency,
              start_date::text, end_date::text, rent_frequency::text, prorate_first_period FROM leases WHERE id = $1 AND org_id = $2 FOR UPDATE`,
      [leaseId, session.orgId],
    );
    if (!lease) throw new FlowError("errors.notFound");
    const archived = await maybe<{ archived: boolean }>(
      client,
      `SELECT (p.archived_at IS NOT NULL OR u.archived_at IS NOT NULL OR r.archived_at IS NOT NULL) AS archived
         FROM leases l
         JOIN properties p ON p.org_id = l.org_id AND p.id = l.property_id
         JOIN units u ON u.org_id = l.org_id AND u.id = l.unit_id
         LEFT JOIN rooms r ON r.org_id = l.org_id AND r.id = l.target_room_id
        WHERE l.org_id = $1 AND l.id = $2`,
      [session.orgId, leaseId],
    );
    if (archived?.archived || lease.status === "cancelled") throw new FlowError("errors.notFound");
    if (target) await assertCurrentArchiveCaller(client, session);
    if((needsAdmission(lease)&&!target)||(target&&(target.property_id!==lease.property_id||target.unit_id!==lease.unit_id||target.target_room_id!==lease.target_room_id)))throw new FlowError("errors.notFound");
    if (lease.status === "draft" || lease.status === "pending_signature") validateFirstPeriodSource(lease, true);
    const versions = await import("./paper-lease-versions");
    const paperVersion = await versions.preparePaperLeaseVersion(client, session, leaseId, file.replaceReason);
    const imported = lease.esign === "imported";
    if (!imported && await identityRequiredForSigning(client, session.orgId) && !(await leaseIdentityReady(client, leaseId))) throw new FlowError("errors.idDocRequired");
    const path = `${session.orgId}/${leaseId}/${randomUUID()}.pdf`;
    const stored = await one<{ id: string }>(
      client,
      `INSERT INTO files (org_id, storage_bucket, storage_path, file_name, mime_type, size_bytes, sha256, uploaded_by)
       VALUES ($1,'lease-documents-private',$2,$3,'application/pdf',$4,$5,$6) RETURNING id`,
      [session.orgId, path, fileName, file.bytes.length, hash, session.userId],
    );
    if (paperVersion.enabled) {
      await versions.insertPaperLeaseVersion(client, session, {
        leaseId,
        fileId: stored.id,
        path,
        content: file.bytes,
        version: paperVersion,
      });
    } else {
      await client.query(
        `INSERT INTO lease_signed_pdfs (org_id, lease_id, file_id, bucket, object_path, content)
       VALUES ($1,$2,$3,'lease-documents-private',$4,$5)`,
        [session.orgId, leaseId, stored.id, path, Buffer.from(file.bytes)],
      );
    }
    if (!imported) {
      await client.query(
        `UPDATE lease_signatures
            SET status = 'signed', signed_name = coalesce(signed_name, 'paper'), document_sha256 = $2,
                consent_text_key = 'lease.paper', signed_at = coalesce(signed_at, now())
          WHERE lease_id = $1 AND status <> 'signed'`,
        [leaseId, hash],
      );
      await client.query(
        `INSERT INTO lease_signature_events (org_id, signature_id, event, actor_user_id, document_sha256, details)
         SELECT org_id, id, 'signed', $2, $3, '{"medium":"paper"}'::jsonb
           FROM lease_signatures
          WHERE lease_id = $1 AND document_sha256 = $3 AND signed_at IS NOT NULL`,
        [leaseId, session.userId, hash],
      );
    }
    const activated = !imported && (lease.status === "draft" || lease.status === "pending_signature");
    await client.query(
      `UPDATE leases
          SET document_file_id = $2, document_sha256 = $3,
              esign_status = CASE WHEN esign_status = 'imported' THEN esign_status ELSE 'fully_signed'::esign_status END,
              status = CASE
                WHEN esign_status = 'imported' THEN status
                WHEN status IN ('draft','pending_signature') THEN 'active'::lease_status
                ELSE status
              END,
              signed_at = CASE WHEN esign_status = 'imported' THEN signed_at ELSE coalesce(signed_at, now()) END
        WHERE id = $1 AND org_id = $4`,
      [leaseId, stored.id, hash, session.orgId],
    );
    await recordStoredFileUsage(client, session.orgId, stored.id);
    await recordPaperSignatureUsage(client, session.orgId, leaseId, hash);
    if (activated) {
      await ensureThread(client, leaseId);
      const invoiceId = await issueMoveInInvoice(client, leaseId);
      if(target)await assertCurrentArchiveCaller(client,session);
      return { activated: true, invoiceId };
    }
    if(target)await assertCurrentArchiveCaller(client,session);
    return { activated: false, invoiceId: null as string | null };
  }), requireOrgScope(session));
  if (result.activated) {
    if (result.invoiceId) await svc(session.userId, (client) => queueDemoNotice(client, leaseId, "rent_due"));
    await markTryout(session.orgId, "lease");
  }
  return result;
}

// The sandbox shortcut uses bounded cohorts; exceeding a cap is a denial,
// never permission to select an arbitrary first party or signature.
const SIMULATION_COHORT_CAP = 50;

async function simulationContextValid(client: Client, session: Session) {
  const row = await maybe<{ ok: boolean }>(client, `SELECT EXISTS (
    SELECT 1 FROM organizations selected
    JOIN organizations live ON live.id=$3::uuid AND live.environment='live' AND live.live_org_id IS NULL
    JOIN org_members m ON m.org_id=live.id AND m.user_id=$1::uuid AND m.status='active'
      AND m.role::text=$6 AND m.role IN ('admin','manager')
    JOIN auth_sessions a ON a.id=$2::uuid AND a.user_id=$1::uuid AND a.revoked_at IS NULL AND a.expires_at>clock_timestamp()
    WHERE selected.id=$4::uuid AND selected.environment::text=$5
      AND (($5='live' AND selected.id=live.id) OR ($5='sandbox' AND selected.live_org_id=live.id))
  ) AS ok`, [session.userId, session.sessionId, session.liveOrgId, session.orgId, session.environment, session.role]);
  return row?.ok === true && !session.needsSandbox;
}

async function pinSimulationContext(client: Client, session: Session) {
  await client.query(`SET LOCAL lock_timeout = '2s'`);
  await client.query(`SET LOCAL statement_timeout = '10s'`);
  if (!(await simulationContextValid(client, session))) throw new FlowError("errors.notFound");
  await client.query(`LOCK TABLE platform_settings IN SHARE MODE`);
  await client.query(`SELECT id FROM organizations WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE NOWAIT`, [[session.orgId, session.liveOrgId]]);
  await client.query(`SELECT id FROM auth_sessions WHERE id=$1::uuid FOR SHARE NOWAIT`, [session.sessionId]);
  await client.query(`SELECT id FROM org_members WHERE org_id=$1::uuid AND user_id=$2::uuid FOR SHARE NOWAIT`, [session.liveOrgId, session.userId]);
  if (!(await simulationContextValid(client, session))) throw new FlowError("errors.notFound");
}

async function pinSimulationSubject(client: Client, session: Session, leaseId: string) {
  const lease = await maybe<{ id: string; document_sha256: string }>(client, `SELECT id, document_sha256 FROM leases WHERE id=$1 AND org_id=$2 FOR UPDATE NOWAIT`, [leaseId, session.orgId]);
  if (!lease) throw new FlowError("errors.notFound");
  const parties = await many<{ id: string; contact_id: string; role: string }>(client,
    `SELECT id::text, contact_id::text, role::text FROM lease_parties WHERE org_id=$1 AND lease_id=$2 ORDER BY id LIMIT 51 FOR SHARE NOWAIT`, [session.orgId, leaseId]);
  const signatures = await many<{ id: string; contact_id: string | null; signer_role: string; status: string }>(client,
    `SELECT id::text, contact_id::text, signer_role::text, status::text FROM lease_signatures WHERE org_id=$1 AND lease_id=$2 ORDER BY id LIMIT 51 FOR SHARE NOWAIT`, [session.orgId, leaseId]);
  if (parties.length > SIMULATION_COHORT_CAP || signatures.length > SIMULATION_COHORT_CAP) throw new FlowError("errors.forbidden");
  const primary = parties.filter(p => p.role === "primary");
  if (primary.length !== 1) throw new FlowError("errors.forbidden");
  const tenantSignatures = signatures.filter(v => v.signer_role === "tenant" && (v.status === "pending" || v.status === "viewed"));
  if (tenantSignatures.length !== 1 || tenantSignatures[0].contact_id !== primary[0].contact_id) throw new FlowError("errors.forbidden");
  const contact = await maybe<{ id: string; display_name: string; user_id: string | null }>(client,
    `SELECT id::text, display_name, user_id::text FROM contacts WHERE id=$1 AND org_id=$2 FOR SHARE NOWAIT`, [primary[0].contact_id, session.orgId]);
  if (!contact?.user_id || !contact.display_name.trim()) throw new FlowError("errors.notFound");
  const documents = await many<{ id: string; doc_type: string }>(client,
    `SELECT id::text, doc_type::text FROM identity_documents WHERE org_id=$1 AND contact_id=$2
      AND deleted_at IS NULL AND review_status IN ('pending_review','checked') AND (lease_id=$3 OR lease_id IS NULL)
      ORDER BY id LIMIT 51 FOR SHARE NOWAIT`, [session.orgId, contact.id, leaseId]);
  if (documents.length > SIMULATION_COHORT_CAP) throw new FlowError("errors.idDocRequired");
  let witness: { documentId: string; docType: string; photoIds: string[] } | null = null;
  for (const doc of documents) {
    const photos = await many<{ id: string; slot: string }>(client,
      `SELECT id::text, slot FROM identity_document_photos WHERE org_id=$1 AND document_id=$2 ORDER BY id LIMIT 4 FOR SHARE NOWAIT`, [session.orgId, doc.id]);
    const slots = new Set(photos.map(p => p.slot));
    if (!witness && slots.has("front") && slots.has("selfie") && (doc.doc_type === "passport" || slots.has("back"))) witness = { documentId: doc.id, docType: doc.doc_type, photoIds: photos.map(p => p.id) };
  }
  if (!witness) throw new FlowError("errors.idDocRequired");
  return { contact, partyId: primary[0].id, signatureId: tenantSignatures[0].id, documentHash: lease.document_sha256, ...witness };
}

async function checkSimulationWitness(client: Client, session: Session, leaseId: string,
  witness: { contact: { id: string; user_id: string | null; display_name: string }; partyId: string; signatureId: string; documentId: string; docType: string; documentHash: string; photoIds: string[] }, expectedEsign: string) {
  const valid = await maybe<{ ok: boolean }>(client, `SELECT EXISTS (
    SELECT 1 FROM leases l
    JOIN lease_parties lp ON lp.id=$8 AND lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role='primary' AND lp.contact_id=$3
    JOIN contacts c ON c.id=lp.contact_id AND c.org_id=l.org_id AND c.user_id=$9 AND c.display_name=$10
    JOIN lease_signatures sig ON sig.id=$4 AND sig.org_id=l.org_id AND sig.lease_id=l.id
      AND sig.contact_id=c.id AND sig.signer_role='tenant' AND sig.status='signed' AND sig.user_agent='condola-sandbox-simulation'
      AND sig.signed_name=$13 AND sig.document_sha256=$11 AND sig.consent_text_key IS NULL
    JOIN identity_documents d ON d.id=$5 AND d.org_id=l.org_id AND d.contact_id=c.id
      AND d.deleted_at IS NULL AND d.review_status IN ('pending_review','checked') AND d.doc_type::text=$12 AND (d.lease_id=l.id OR d.lease_id IS NULL)
    WHERE l.id=$1 AND l.org_id=$2 AND l.esign_status::text=$7 AND l.document_sha256=$11
      AND ($7 <> 'fully_signed' OR (l.status='active' AND NOT EXISTS (SELECT 1 FROM lease_signatures pending WHERE pending.lease_id=l.id AND pending.status <> 'signed')))
      AND (SELECT count(*) FROM lease_parties p WHERE p.org_id=l.org_id AND p.lease_id=l.id AND p.role='primary')=1
      AND (SELECT count(*) FROM identity_document_photos p WHERE p.org_id=l.org_id AND p.document_id=d.id AND p.id=ANY($6::uuid[]))=cardinality($6::uuid[])
      AND EXISTS (SELECT 1 FROM identity_document_photos p WHERE p.document_id=d.id AND p.id=ANY($6::uuid[]) AND p.slot='front')
      AND EXISTS (SELECT 1 FROM identity_document_photos p WHERE p.document_id=d.id AND p.id=ANY($6::uuid[]) AND p.slot='selfie')
      AND (d.doc_type='passport' OR EXISTS (SELECT 1 FROM identity_document_photos p WHERE p.document_id=d.id AND p.id=ANY($6::uuid[]) AND p.slot='back'))
  ) AS ok`, [leaseId, session.orgId, witness.contact.id, witness.signatureId, witness.documentId, witness.photoIds, expectedEsign, witness.partyId, witness.contact.user_id, witness.contact.display_name, witness.documentHash, witness.docType, witness.contact.display_name.trim()]);
  if (!valid?.ok) throw new FlowError("errors.notFound");
}

async function finalSimulationClock(client: Client, session: Session) {
  const valid = await maybe<{ ok: boolean }>(client,
    `SELECT EXISTS(SELECT 1 FROM auth_sessions WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL AND expires_at>clock_timestamp()) AS ok`,
    [session.sessionId, session.userId]);
  if (!valid?.ok) throw new FlowError("errors.notFound");
}

/** Sandbox-only shortcut. The authenticated staff member remains the actor. */
export async function simulateTenantSignature(session: Session, leaseId: string) {
  session = await guardEffectiveSession(session, "leases.edit");
  assertStaff(session, ["admin", "manager"], "leases.edit");
  if (!isUuid(leaseId)) throw new FlowError("errors.notFound");
  const outcome = await svc(session.userId, async client => withEffectiveAuthority(client, session, "leases.edit", async () => {
    await assertCustomAuthorityOn(client, session, "leases.edit");
    await pinSimulationContext(client, session);
    if (session.environment !== "sandbox") {
      const lease = await maybe<{ id: string }>(client, `SELECT id FROM leases WHERE id=$1 AND org_id=$2 FOR SHARE NOWAIT`, [leaseId, session.orgId]);
      if (!lease) throw new FlowError("errors.notFound");
      await writeAudit(session.orgId, session.userId, "tenant_signature_simulation_denied", { reason: "formal_organization" }, client);
      await client.query(`SET CONSTRAINTS ALL IMMEDIATE`);
      if (!(await simulationContextValid(client, session))) throw new FlowError("errors.notFound");
      await finalSimulationClock(client, session);
      return { denied: true as const };
    }
    const archiveTarget = await admitLeaseArchiveAncestry(client, session.orgId, leaseId);
    const legacy = await maybe<{ allowed: boolean }>(client,
      `SELECT status IN ('draft','pending_signature') AND esign_status <> 'imported'
          AND NOT app.org_brand_v3_effective(org_id) AS allowed
         FROM leases WHERE id=$1 AND org_id=$2 FOR UPDATE NOWAIT`, [leaseId, session.orgId]);
    if (!legacy?.allowed) throw new FlowError("errors.forbidden");
    const witness = await pinSimulationSubject(client, session, leaseId);
    if (!(await simulationContextValid(client, session))) throw new FlowError("errors.notFound");
    const result = await signLeaseOn(client, session, { leaseId, signedName: witness.contact.display_name, consent: true }, { contactId: witness.contact.id, signatureId: witness.signatureId, archiveTarget });
    await client.query(`SET CONSTRAINTS ALL IMMEDIATE`);
    await checkSimulationWitness(client, session, leaseId, witness, result.esign);
    if (!(await simulationContextValid(client, session))) throw new FlowError("errors.notFound");
    await finalSimulationClock(client, session);
    return { denied: false as const, result };
  }));
  if (outcome.denied) throw new FlowError("errors.forbidden");
  if (outcome.result.esign === "fully_signed") await markTryout(session.orgId, "lease");
  return outcome.result;
}


export async function openBalance(client: Client, leaseId: string, orgId: string) {
  return (await readTenantLeaseDue(client, orgId, leaseId)).balanceMinor;
}

type LockedInvoice = AllocationInvoice;
// Keep safe integer query parameters identical to the pre-OWN-38 writer;
// pg accepts exact decimal strings when the integer exceeds JS safe range.
function pgMinor(amount: string | bigint): number | string {
  const integer=BigInt(amount);
  const n=Number(integer);
  return Number.isSafeInteger(n) ? n : integer.toString();
}
export async function lockAllocationInvoices(client: Client, orgId: string, leaseId: string, includePeriodStart = false, forConfirmation = false): Promise<LockedInvoice[]> {
  const locked = await many<{id:string}>(client, `SELECT id::text FROM invoices WHERE org_id=$1 AND lease_id=$2 AND status IN ('open','partially_paid') ORDER BY id FOR UPDATE`, [orgId,leaseId]);
  if (!locked.length) return [];
  // MGT-143-AC4: legacy writers keep the exact two-column query; only the
  // OWN-38 preview witness also needs the locked invoice's billing period.
  return many<LockedInvoice>(client, `SELECT id::text,balance_minor::text${includePeriodStart ? ",period_start::text" : ""}${forConfirmation ? ",has_sent_deduction" : ""} FROM invoices WHERE org_id=$1 AND lease_id=$2 AND id=ANY($3::uuid[]) AND ${ALLOCATION_BILLS_SQL}`, [orgId,leaseId,locked.map((row) => row.id)]);
}

export async function allocateAndLedger(
  client: Client,
  payment: { id: string; org_id: string; property_id: string; lease_id: string; currency: string; amount_minor: string; payer_contact_id: string | null },
  userId: string,
  invoices: LockedInvoice[],
  actorRole: string,
  plan = planPaymentAllocation(payment.amount_minor, invoices),
) {
  const paidInvoiceIds: string[] = [];
  for (const allocation of plan) {
    await client.query(
      `INSERT INTO payment_allocations (org_id, payment_id, invoice_id, amount_minor, created_by)
       VALUES ($1,$2,$3,$4,$5)`,
      [payment.org_id, payment.id, allocation.invoiceId, pgMinor(allocation.amountMinor), userId],
    );
    if (allocation.status === "paid") paidInvoiceIds.push(allocation.invoiceId);
  }
  const applied = BigInt(payment.amount_minor);
  // Booked on the day it is where the company is, not the database's (UTC).
  const txn = await one<{ id: string }>(
    client,
    `INSERT INTO ledger_transactions (org_id, property_id, lease_id, kind, currency, effective_date, description, source_table, source_id, created_by)
     VALUES ($1,$2,$3,'payment',$4,(SELECT ${companyDaySql("now()")} FROM organizations WHERE id = $1),'payment','payments',$5,$6) RETURNING id`,
    [payment.org_id, payment.property_id, payment.lease_id, payment.currency, payment.id, userId],
  );
  await client.query(
    `INSERT INTO ledger_entries (org_id, transaction_id, account, amount_minor, currency, contact_id, property_id, lease_id, memo)
     VALUES ($1,$2,'cash_clearing',$3,$4,$5,$6,$7,'payment'),
            ($1,$2,'tenant_receivable',$8,$4,$5,$6,$7,'payment')`,
    [
      payment.org_id,
      txn.id,
      pgMinor(applied),
      payment.currency,
      payment.payer_contact_id,
      payment.property_id,
      payment.lease_id,
      pgMinor(-applied),
    ],
  );
  await client.query(`UPDATE payments SET ledger_transaction_id = $2 WHERE id = $1`, [payment.id, txn.id]);
  await decidePaidFirstBillDeposits(client, payment.org_id, payment.id, paidInvoiceIds, userId, actorRole);
}

async function assertConfirmationAudit(client: Client, session: Session, paymentId: string,
  decision: Extract<ReturnType<typeof decideConfirmation>, { ok: true }>) {
  const audit = await maybe<{confirmed_via:string;on_behalf_of_owner_contact_id:string|null}>(client,
    "SELECT confirmed_via,on_behalf_of_owner_contact_id::text FROM app.b010_confirmation_audit($1,$2,$3)",
    [paymentId,session.orgId,session.environment]);
  if (audit?.confirmed_via !== decision.confirmedVia || audit.on_behalf_of_owner_contact_id !== decision.onBehalfOfOwnerContactId) {
    throw new FlowError("errors.proxyCollectorChanged");
  }
}

type RecordPaymentInput = { leaseId: string; amountMajor: number; paidOn: string; last5: string; reference: string; requestId?: string; method?: RecordMethod; screenshotIntentId?: string;
  proxyOwnerConfirmed?: boolean; proxyOwnerContactId?: string; proxyPayeeBankAccountId?: string;
  /** MGT-226-AC2: the ids of the waiting reports the form showed. */ reportsShown?: unknown;
  /** MGT-226-AC10: which confirmed reports the person said are another payment (recordedValue). */ recordedShown?: unknown };

export async function recordPayment(
  session: Session,
  input: RecordPaymentInput,
) {
  session = await guardEffectiveSession(session, "pay.record");
  const amount = toMinor(input.amountMajor);
  if (!(amount > 0) || !input.paidOn) throw new FlowError("errors.amount");
  // B-078 MGT-143-AC4: a method is staff only; an absent method keeps the legacy path byte for byte.
  if (session.kind === "tenant" && input.method !== undefined) throw new FlowError("errors.forbidden");
  const proxy = input.proxyOwnerConfirmed === true;
  const hasPayee = input.proxyOwnerContactId !== undefined || input.proxyPayeeBankAccountId !== undefined;
  if (input.proxyOwnerConfirmed !== undefined || hasPayee) {
    if (session.kind !== "staff" || input.screenshotIntentId !== undefined) throw new FlowError("errors.forbidden");
    if (!proxy && (hasPayee || input.proxyOwnerConfirmed !== false)) throw new FlowError("errors.proxyOwnerConfirmRequired");
  }
  const method = parseRecordMethod(input.method);
  if (input.screenshotIntentId !== undefined) return submitScreenshotReport(session, { ...input, screenshotIntentId: input.screenshotIntentId, amountMinor: amount });

  if (session.kind === "tenant") {
    const paymentId = await tx(session.userId, async (client) => withEffectiveAuthority(client, session, "pay.record", async () => {
    await assertCustomAuthorityOn(client, session, "pay.record");
      const lease = await one<{ property_id: string; currency: string; org_id: string; status: string; signs: boolean }>(
        client,
        `SELECT property_id::text, currency, org_id::text, status::text, ${endedLeaseSigner("leases", "$2")} AS signs FROM leases WHERE id = $1`,
        [input.leaseId, session.userId],
      );
      // TEN-59-AC1, TEN-64: as for a report with a screenshot (app.tenant_lease_reportable). After the end only somebody who
      // signed reports, and this is decided before anything about a bill is read; the open bill is checked below.
      if (!(["ended", "terminated"].includes(lease.status) ? lease.signs : ["active", "pending_signature"].includes(lease.status))) throw new FlowError("errors.forbidden");
      if (lease.currency === "TWD" && !/^\d{5}$/.test(input.last5)) throw new FlowError("errors.last5");
      const balance = await openBalance(client, input.leaseId, lease.org_id);
      if (balance <= 0) throw new FlowError("errors.noInvoice");
      if (amount > balance) throw new FlowError("errors.amountTooHigh");
      // MGT-226-AC2: every report waits for this lock, so that recording by hand can't miss one.
      await lockLeaseReports(client, lease.org_id, input.leaseId);
      // B-087 TEN-DUP: under effective brand_v3, only the part pending reports do not cover can be reported.
      // TEN-59-AC1: on an ended lease this holds for every company.
      if (lease.status === "ended" || lease.status === "terminated" || await b087Enabled(client, lease.org_id)) await assertWithinUnreported(client, lease.org_id, input.leaseId, amount);
      const contact = await maybe<{ id: string }>(
        client,
        `SELECT c.id FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id
          WHERE lp.lease_id = $1 AND c.user_id = $2 LIMIT 1`,
        [input.leaseId, session.userId],
      );
      if (!contact) throw new FlowError("errors.forbidden");
      const payment = await one<{ id: string }>(
        client,
        `INSERT INTO payments (
           org_id, property_id, lease_id, payer_contact_id, currency, amount_minor, paid_on, method,
           payer_account_last5, reference, status, source, submitted_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::payment_method,$9,$10,'submitted','tenant_portal',$11)
         RETURNING id`,
        [
          lease.org_id,
          lease.property_id,
          input.leaseId,
          contact.id,
          lease.currency,
          amount,
          input.paidOn,
          lease.currency === "USD" ? "zelle" : "bank_transfer",
          input.last5 || null,
          input.reference || null,
          session.userId,
        ],
      );
      await assertPaidOn(client, lease.org_id, input.paidOn);
      // B-117 (PR-058 a): the capture trigger decides from database facts only. Where only the server's BRAND_V2 makes
      // Brand 3 effective, the server captures the report itself, in this transaction, through the service-only function.
      if (brandV2Enabled()) {
        await client.query("SET LOCAL ROLE service_role");
        await client.query("SELECT app.b117_capture_report($1::uuid, $2::uuid, true)", [lease.org_id, payment.id]);
        await client.query("SET LOCAL ROLE authenticated");
      }
      return payment.id;
    }), requireOrgScope(session));
    scheduleOwnerReportKick(session, paymentId);
    return { paymentId, status: "submitted" as const };
  }

  assertStaff(session, ["admin", "manager", "accountant"], "pay.record");
  const result = await tx(session.userId, async (client) => withEffectiveAuthority(client, session, "pay.record",
    () => recordStaffPaymentOn(client, session, input, { amount, method, proxy })), requireOrgScope(session));
  if (!result.enabled) await svc(session.userId, async (client) => withEffectiveAuthority(client, session, "pay.record", async () => queueDemoNotice(client, input.leaseId, "payment_confirmed")));
  scheduleLineSend("payment", result.paymentId, session);
  return { paymentId:result.paymentId, status: "confirmed" as const, reportMonth:result.reportMonth, reportStart:result.reportMonth ? result.reportStart : null };
}

/** What recordPayment does for staff, inside the caller's transaction. The caller has checked the person and the amount. */
export async function recordStaffPaymentOn(client: Client, session: Session, input: RecordPaymentInput,
  { amount, method, proxy }: { amount: number; method: RecordMethod | undefined; proxy: boolean }) {
  await assertCustomAuthorityOn(client, session, "pay.record");
  // MGT-200: before any payment or invoice row is locked, so that no report or closing misses this payment.
  await lockOwnerMonths(client, session.orgId);
  // MGT-226-AC2: before any lease, payment or invoice row, as every tenant report takes it.
  await lockLeaseReports(client, session.orgId, input.leaseId);
  await assertRecordMethodAllowed(client, session.orgId, method);
  let lease = await one<{ property_id: string; currency: string }>(
    client,
    `SELECT property_id::text, currency FROM leases WHERE id = $1 AND org_id = $2`,
    [input.leaseId, session.orgId],
  );
  // MGT-244: only an acknowledged owner transfer may omit the digits.
  const ownerTransfer = proxy && method !== "cash";
  if (ownerTransfer && input.last5 !== "" && input.last5 !== undefined
    && (typeof input.last5 !== "string" || !/^\d{5}$/.test(input.last5))) throw new FlowError("errors.last5");
  if (!ownerTransfer) assertRecordLast5(lease.currency, method, input.last5);
  const enabled=await lockPaymentResultContext(client,session,input.leaseId);
  if (enabled) {
    lease=await one<{property_id:string;currency:string}>(client,`SELECT property_id::text,currency FROM leases WHERE id=$1 AND org_id=$2`,[input.leaseId,session.orgId]);
    if (!ownerTransfer) assertRecordLast5(lease.currency, method, input.last5);
  } else if (proxy) throw new FlowError("errors.proxyCollectorChanged");
  let digest:string | null=null;
  if (enabled) {
    if (!input.requestId || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(input.requestId)) throw new FlowError("errors.generic");
    digest=sha256(stableStringify(recordDigestPayload(input,amount,lease.currency,method)));
    const prior=await one<{id:string | null}>(client,`SELECT app.b010_payment_command_lookup($1,$2,$3,$4,$5,$6,$7,$8)::text AS id`,[session.orgId,session.liveOrgId,session.environment,session.sessionId,input.leaseId,session.role,input.requestId,digest]);
    if (prior.id) {
      const saved=await one<{month:string | null;start:string | null}>(client,`SELECT to_char(report_month,'YYYY-MM') AS month, ${reportStartSql("org_id", "property_id", "currency", "paid_on")} AS start FROM payments WHERE id=$1 AND org_id=$2`,[prior.id,session.orgId]);
      return {paymentId:prior.id,enabled,reportMonth:saved.month,reportStart:saved.start};
    }
  }
  // MGT-244-AC7: check the dialog under the B-010 lease lock, after replay and before asking about reports.
  if (proxy) {
    const owner = await maybe<{ owner_contact_id: string; payee_bank_account_id: string }>(client,
      "SELECT owner_contact_id,payee_bank_account_id FROM app.b074_record_owner($1,$2)", [session.orgId, input.leaseId]);
    if (!owner || owner.owner_contact_id !== input.proxyOwnerContactId || owner.payee_bank_account_id !== input.proxyPayeeBankAccountId) {
      throw new FlowError("errors.proxyCollectorChanged");
    }
  }
  // MGT-226-AC2: after the lookup above, so that a retry of a save that succeeded is still answered with that payment.
  await assertReportsShown(client, session.orgId, input.leaseId, input.reportsShown);
  const newPaymentId=randomUUID();
  const center=await beginPaymentCenter(client,session,{leaseId:input.leaseId,paymentId:newPaymentId,action:"record"});
  const invoices = await lockAllocationInvoices(client,session.orgId,input.leaseId);
  if (enabled && !await lockPaymentResultContext(client,session,input.leaseId)) throw new FlowError("errors.generic");
  if (!proxy && !(await one<{ ok: boolean }>(client, "SELECT app.b074_can_record_money($1,$2) AS ok", [session.orgId, input.leaseId])).ok) throw new FlowError("errors.proxyOwnerConfirmRequired");
  // MGT-226-AC10: a report of the same money may already be confirmed.
  await assertOtherPayment(client, session.orgId, { leaseId: input.leaseId, currency: lease.currency, amount_minor: String(amount), paidOn: input.paidOn }, invoices, input.recordedShown);
  const balance = invoices.reduce((sum, invoice) => sum + Number(invoice.balance_minor), 0);
  if (amount > balance) throw new FlowError("errors.amountTooHigh");
  const party = await one<{ contact_id: string }>(
    client,
    `SELECT contact_id FROM lease_parties WHERE lease_id = $1 AND role = 'primary' LIMIT 1`,
    [input.leaseId],
  );
  const payment = await one<{
    id: string;
    org_id: string;
    property_id: string;
    lease_id: string;
    currency: string;
    amount_minor: string;
    payer_contact_id: string | null;
    report_month: string | null;
    report_start: string | null;
  }>(
    client,
    `INSERT INTO payments (
         id, org_id, property_id, lease_id, payer_contact_id, currency, amount_minor, paid_on, method,
         payer_account_last5, reference, status, source, submitted_by, confirmed_by, confirmed_at, report_month
       ) VALUES (
         $12,$1,$2,$3,$4,$5,$6,$7,$8::payment_method,$9,$10,'confirmed','manager_entry',$11,$11,now(),${paymentReportMonthSql("$1::uuid", "$2::uuid", "$5::bpchar", "$7::date")}
       ) RETURNING id, org_id::text, property_id::text, lease_id::text, currency, amount_minor::text, payer_contact_id::text, to_char(report_month, 'YYYY-MM') AS report_month, ${reportStartSql("org_id", "property_id", "currency", "paid_on")} AS report_start`,
    [
      session.orgId,
      lease.property_id,
      input.leaseId,
      party.contact_id,
      lease.currency,
      amount,
      input.paidOn,
      resolveRecordMethod(lease.currency, method),
      input.last5 || null,
      input.reference || null,
      session.userId,
      newPaymentId,
    ],
  );
  await assertPaidOn(client, session.orgId, input.paidOn);
  let decision: ReturnType<typeof decideConfirmation> | undefined;
  if (proxy) {
    const collector = await maybe<{ collector: string; owner_contact_id: string | null }>(client,
      "SELECT collector,owner_contact_id FROM app.b010_payment_collector($1)", [payment.id]);
    if (collector?.collector !== "owner" || !collector.owner_contact_id || collector.owner_contact_id !== input.proxyOwnerContactId) {
      throw new FlowError("errors.proxyCollectorChanged");
    }
    decision = decideConfirmation({ newEntry: true, collector: collector.collector, ownerContactId: collector.owner_contact_id,
      actor: { kind: "staff", role: session.role, userId: session.userId }, proxyOwnerConfirmed: proxy });
    if (!decision.ok) throw new FlowError("errors.forbidden");
  } else if (enabled) {
    const collector = await maybe<{collector:string}>(client,`SELECT collector FROM app.b010_payment_collector($1)`,[payment.id]);
    if (!collector || collector.collector !== "management") throw new FlowError("errors.proxyOwnerConfirmRequired");
  }
  await allocateAndLedger(client, payment, session.userId, invoices, session.role ?? session.kind);
  if (decision?.ok) {
    await client.query("SELECT app.b010_record_confirmation($1,true,'staff_ui')", [payment.id]);
    await assertConfirmationAudit(client, session, payment.id, decision);
  }
  const source=enabled ? await emitPaymentResult(client,payment.id,"payment_confirmed") : null;
  await finalizePaymentCenter(client,center,source);
  await producePaymentResultEvent(client,session,payment.id);
  if (enabled) {
    await client.query(`SELECT app.b010_payment_command_store($1,$2,$3,$4)`,[session.orgId,input.requestId,digest,payment.id]);
  }
  return {paymentId:payment.id,enabled,reportMonth:payment.report_month,reportStart:payment.report_start};
}

/** B-117 (TEN-53-AC8): statuses a tenant change leaves behind; staff writers refuse them with the approved race line. */
export const TENANT_CHANGED_STATUSES: readonly string[] = ["withdrawn", "replaced"];
const tenantChanged = (status: string | null | undefined) => typeof status === "string" && TENANT_CHANGED_STATUSES.includes(status);

/** SQLSTATE kept on a mapped error's cause (mapDbError) or on a raw/b009 error (dbCode). */
export function dbCodeOf(error: unknown): string | undefined {
  const e = error as { code?: unknown; dbCode?: unknown; cause?: { code?: unknown } } | null;
  const code = e?.cause?.code ?? e?.dbCode ?? e?.code;
  return typeof code === "string" ? code : undefined;
}

/**
 * B-117 design note r3 §3.4: with notification_center_v2 ON, beginPaymentCenter locks the payment FOR UPDATE NOWAIT, so a
 * staff write meeting a tenant edit/withdraw in flight fails with 55P03 before its status check. Re-run the WHOLE
 * transaction (each attempt rolled back; nothing outbound inside it) at most 3 times so the outcome is known and the
 * approved message can be returned. Lock order is unchanged. Still busy after the budget: the original error.
 */
export async function retryPaymentRowBusy<T>(fn: () => Promise<T>, waits: readonly number[] = [50, 150]): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (dbCodeOf(error) !== "55P03" || attempt >= waits.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, waits[attempt]));
    }
  }
}

export async function confirmPayment(session: Session, paymentId: string, options: {proxyOwnerConfirmed?: boolean; source?: string; confirmPanel?: boolean; confirmPlan?: string; proxyOwnerContactId?: string; depositShown?: string; ownerPreviewVersion?: string; recordedShown?: string} = {}) {
  session = await guardEffectiveSession(session, "pay.record");
  if (session.kind === "staff") {
    assertStaff(session, ["admin", "manager", "accountant"], "pay.record");
  } else if (session.kind !== "owner") {
    throw new FlowError("errors.forbidden");
  }

  const ownerPreview = options.ownerPreviewVersion;
  if (ownerPreview !== undefined && (!isOwnerPaymentPersona(session) || !(await ownerPaymentsEnabled(session)))) {
    throw new FlowError("errors.forbidden");
  }

  async function body(
    c: Parameters<typeof lockPaymentResultContext>[0],
    enabled: boolean | undefined,
    lockContext: typeof lockPaymentResultContext,
  ) {
    const initial=await maybe<{lease_id:string}>(c,`SELECT lease_id::text FROM payments WHERE id=$1 AND org_id=$2`,[paymentId,session.orgId]);
    if (!initial) throw new FlowError("errors.notFound");
    const contextEnabled=await lockContext(c,session,initial.lease_id);
    if (enabled === undefined) enabled=contextEnabled;
    if (session.kind === "owner" && !contextEnabled) throw new FlowError("errors.forbidden");
    const center=await beginPaymentCenter(c,session,{leaseId:initial.lease_id,paymentId:paymentId,action:"confirm"});
    const payment = await maybe<{id:string;org_id:string;property_id:string;lease_id:string;currency:string;amount_minor:string;payer_contact_id:string|null;status:string;confirmed_by?:string|null}>(c,
      `SELECT id,org_id::text,property_id::text,lease_id::text,currency,amount_minor::text,payer_contact_id::text,status::text${ownerPreview !== undefined ? ",confirmed_by::text" : ""} FROM payments WHERE id=$1 AND org_id=$2 FOR UPDATE`,[paymentId,session.orgId]);
    if (!payment || payment.lease_id !== initial.lease_id) throw new FlowError("errors.notFound");
    if (enabled && !await lockContext(c,session,payment.lease_id)) throw new FlowError("errors.generic");
    if (payment.status === "confirmed") {
      if (ownerPreview !== undefined) throw new FlowError(payment.confirmed_by === session.userId
        ? "errors.paymentState" : "errors.paymentChangedByTenant");
      if (options.confirmPanel && options.proxyOwnerConfirmed) throw new FlowError("errors.proxyAlreadyConfirmed");
      if (options.confirmPanel && enabled) {
        const collector = await maybe<{collector:string}>(c, "SELECT collector FROM app.b010_payment_collector($1)", [payment.id]);
        if (collector?.collector === "owner") throw new FlowError("errors.proxyAlreadyConfirmed");
      }
      return {leaseId:payment.lease_id,enabled,proxied:false};
    }
    if (options.confirmPanel && options.proxyOwnerConfirmed && !enabled) throw new FlowError("errors.proxyCollectorChanged");
    if (tenantChanged(payment.status)) throw new FlowError("errors.paymentChangedByTenant");
    if (payment.status !== "submitted") throw new FlowError(ownerPreview !== undefined ? "errors.paymentChangedByTenant" : "errors.paymentState");
    if (ownerPreview !== undefined && !center) throw new FlowError("errors.paymentChangedByTenant");
    const invoices=await lockAllocationInvoices(c,session.orgId,payment.lease_id,ownerPreview !== undefined || options.confirmPlan !== undefined, options.confirmPlan !== undefined);
    if (enabled && !await lockContext(c,session,payment.lease_id)) throw new FlowError("errors.generic");
    let decision: ReturnType<typeof decideConfirmation> | null = null;
    if (enabled) {
      const collector = await maybe<{collector:"management"|"owner";owner_contact_id:string|null}>(
        c,
        `SELECT collector,owner_contact_id FROM app.b010_payment_collector($1)`,
        [payment.id],
      );
      if (!collector) throw new FlowError("errors.forbidden");
      // AC11: the displayed owner is only a stale-panel guard; attribution always comes from the current SQL collector.
      if (options.confirmPanel && options.proxyOwnerConfirmed && (collector.collector !== "owner"
        || !collector.owner_contact_id || options.proxyOwnerContactId !== collector.owner_contact_id)) {
        throw new FlowError("errors.proxyCollectorChanged");
      }
      decision = decideConfirmation({
        collector: collector.collector,
        ownerContactId: collector.owner_contact_id,
        actor: session.kind === "owner"
          ? {kind:"owner",userId:session.userId,ownerContactId:collector.owner_contact_id}
          : {kind:"staff",role:session.role,userId:session.userId},
        proxyOwnerConfirmed: options.proxyOwnerConfirmed === true,
        paymentStatus: payment.status,
      });
      if (!decision.ok) {
        throw new FlowError(decision.code === "proxy_confirmation_required" ? "errors.proxyOwnerConfirmRequired" : "errors.forbidden");
      }
    }
    let ownerPlan: PaymentAllocation[] | undefined;
    if (ownerPreview !== undefined) {
      const snapshot = (await pendingReportsOn(c,session,payment.id))[0];
      if (!snapshot) throw new FlowError("errors.paymentChangedByTenant");
      try {
        // Use the locked invoice inputs, and ensure the reader did not find an
        // invoice that was not part of the lock set.
        if (JSON.stringify(snapshot.invoices.map(i => [i.id,i.balance_minor,i.period_start]))
          !== JSON.stringify(invoices.map(i => [i.id,i.balance_minor,i.period_start]))) throw new Error("changed");
        const preview = reportPreview(snapshot);
        if (preview.version !== ownerPreview) throw new Error("changed");
        ownerPlan = preview.plan;
      } catch {
        // MGT-226-AC8: money recorded meanwhile is the reason to ask about, also when the open bills can't take the report any more.
        await assertOtherPayment(c,session.orgId,payment,invoices,options.recordedShown);
        throw new FlowError("errors.paymentChangedByTenant");
      }
      await c.query("SELECT app.b062_prepare_confirm($1,$2,$3,$4,$5)",[session.orgId,session.liveOrgId,session.environment,session.sessionId,payment.id]);
    } else {
      // MGT-195-AC1: the bills are locked. If they are no longer what the panel showed, or it showed none and there are some now, nothing is saved.
      if (options.confirmPlan !== undefined && confirmPlanValue(await confirmPlanOn(c,session.orgId,payment,invoices)) !== options.confirmPlan) {
        throw new FlowError("errors.paymentPlanChanged");
      }
      // MGT-120-AC13: nor if the dialog for the owner said something else about the deposit: another holder, or an entry made meanwhile.
      if (options.confirmPanel && options.proxyOwnerConfirmed && options.depositShown !== undefined) {
        const facts = await reportDepositOn(c, session.orgId, payment.id);
        if (depositShownValue(facts && ownerDepositPart(facts, Number(payment.amount_minor))) !== options.depositShown) throw new FlowError("errors.paymentPlanChanged");
      }
    }
    // MGT-226-AC3a, AC7, AC8: the panel, the direct buttons, the API, for the owner and the owner's own page.
    await assertOtherPayment(c,session.orgId,payment,invoices,options.recordedShown);
    if (Number(payment.amount_minor)>invoices.reduce((sum,invoice)=>sum+Number(invoice.balance_minor),0)) throw new FlowError("errors.amountTooHigh");
    await c.query(`UPDATE payments SET status='confirmed',confirmed_by=$2,confirmed_at=now(),report_month=${paymentReportMonthSql("org_id","property_id","currency","paid_on")} WHERE id=$1`,[payment.id,session.userId]);
    await allocateAndLedger(c,payment,session.userId,invoices, session.role ?? session.kind, ownerPlan);
    if (decision?.ok) {
      await c.query(
        `SELECT app.b010_record_confirmation($1,$2,$3)`,
        [payment.id,options.proxyOwnerConfirmed === true,options.source ?? (session.kind === "owner" ? "owner_portal" : "staff_ui")],
      );
      if (options.confirmPanel) await assertConfirmationAudit(c, session, payment.id, decision);
    }
    const source=ownerPreview !== undefined
      ? (await one<{id:string}>(c,"SELECT app.b062_emit_quiet_confirmation($1,$2)::text AS id",[session.orgId,payment.id])).id
      : enabled ? await emitPaymentResult(c,payment.id,"payment_confirmed") : null;
    await finalizePaymentCenter(c,center,source);
    if (ownerPreview === undefined) await producePaymentResultEvent(c,session,payment.id);
    return {leaseId:payment.lease_id,enabled,proxied:decision?.ok === true && decision.confirmedVia === "staff_proxy"};
  }

  const result = await retryPaymentRowBusy(() => tx(session.userId, async (client) => {
    if (session.kind === "owner") {
      // MGT-200: first, as for staff below. The owner's own role can't take the company's lock.
      await ownerElevated(client, session, c => lockOwnerMonths(c, session.orgId));
      const ownerDecisionLease = ownerPreview !== undefined ? await lockOwnerDecision(client,session,paymentId) : undefined;
      const auth=await authorizeOwnerPaymentConfirm(client,session,paymentId);
      if (auth.state === "off" || auth.state === "forbidden") throw new FlowError("errors.forbidden");
      if (auth.state === "notFound") throw new FlowError("errors.notFound");
      if (ownerDecisionLease !== undefined && auth.leaseId !== ownerDecisionLease) throw new FlowError("errors.paymentChangedByTenant");
      return ownerElevated(client,session,async c => {
        return body(c,true,lockOwnerPaymentResultContext);
      });
    }
    return withEffectiveAuthority(client, session, "pay.record", async () => {
      await assertCustomAuthorityOn(client, session, "pay.record");
      await lockOwnerMonths(client, session.orgId);
      return body(client,undefined,lockPaymentResultContext);
    });
  }, requireOrgScope(session)));
  if (!result.enabled) await svc(session.userId, async (client) => withEffectiveAuthority(client, session, "pay.record", async () => queueDemoNotice(client,result.leaseId,"payment_confirmed")));
  scheduleLineSend("payment", paymentId, session);
  return {paymentId,status:"confirmed" as const,...(options.confirmPanel && result.proxied ? {proxied:true as const} : {})};
}

/** OWN-38-AC9 and MGT-169-AC3: identical submitted-only mutation and fixed history row. */
async function mutateQuietPaymentRejection(client: Client, session: Session, paymentId: string, reason: string, leaseEnd: boolean) {
  const now = new Date().toISOString();
  const row=await maybe<{invoice_id:string}>(client,reportRowSql(leaseEnd),[session.orgId,`${now.slice(0,7)}-01`,now,paymentId]);
  // OWN-38 AC9: like staff, reject a submitted report even if no eligible
  // management row remains (e.g. bills already paid). Keep the pin null.
  return client.query(`UPDATE payments SET status='rejected',rejected_reason=$2,rejected_row_invoice_id=$4 WHERE id=$1 AND org_id=$3 AND status='submitted'`,[paymentId,reason.trim(),session.orgId,row?.invoice_id ?? null]);
}

/**
 * options.quiet (MGT-169, the 3.0 「確認不通過」 only; P56): the rejection changes the payment. It
 * never calls the B-028 notification-event producer, whatever
 * notification_center_v2 or notification_events_v2 say, and it caps the reason at 500 characters. Without options.bell
 * it also never opens the B-028 center ticket. options.bell (MGT-169 J3 bell, TEN-53-AC7; Ron 2026-11-30 「B」) opens
 * that ticket as well, so a notification_center_v2 organization also gets the payer's in-app bell row
 * (app.b017_occurrences → app.b028_center_events → app.b028_center_recipients, read only by the bell readers).
 * Ron 2026-12-13 「一起推」 allows the payer’s B-120 result delivery with payment_results_v2; without one bill month its sentence names none.
 * Under payment_results_v2 the database
 * requires a B-010 result source event for every rejection. The quiet emitter marks that source in-app-only
 * in the same transaction; B-037 ignores it in both discovery and claim. Every other caller omits the option
 * and keeps today's behaviour.
 */
export async function rejectPayment(session: Session, paymentId: string, reason: string, options: { quiet?: boolean; bell?: boolean } = {}) {
  session = await guardEffectiveSession(session, "pay.record");
  assertStaff(session, ["admin", "manager", "accountant"], "pay.record");
  if (!reason.trim()) throw new FlowError("errors.required");
  // MGT-169-AC2 (3.0 path only): at most 500 characters, as people count them. Other callers keep today's rule.
  if (options.quiet && Array.from(reason.trim()).length > 500) throw new FlowError("errors.reasonTooLong");
  // The month page's one lease_end_invoices decision (a failed lookup is OFF), so the stored row is the page's row.
  const leaseEnd = options.quiet ? await leaseEndEnabledForOrg(session.orgId).catch(() => false) === true : false;
  await retryPaymentRowBusy(() => tx(session.userId, async (client) => withEffectiveAuthority(client, session, "pay.record", async () => {
    await assertCustomAuthorityOn(client, session, "pay.record");
    const initial=await maybe<{lease_id:string}>(client,`SELECT lease_id::text FROM payments WHERE id=$1 AND org_id=$2`,[paymentId,session.orgId]);
    if (!initial) throw new FlowError("errors.paymentState");
    const enabled=await lockPaymentResultContext(client,session,initial.lease_id);
    // Quiet: hold the payment row before reading its month row, so the row read and the rejection see the same state.
    if (options.quiet) await client.query(`SELECT 1 FROM payments WHERE id=$1 AND org_id=$2 FOR UPDATE`,[paymentId,session.orgId]);
    const center=options.quiet && !options.bell ? null : await beginPaymentCenter(client,session,{leaseId:initial.lease_id,paymentId:paymentId,action:"reject"});
    if (enabled) {
      const locked=await maybe<{lease_id:string}>(client,`SELECT lease_id::text FROM payments WHERE id=$1 AND org_id=$2 FOR UPDATE`,[paymentId,session.orgId]);
      if (!locked || locked.lease_id !== initial.lease_id || !await lockPaymentResultContext(client,session,initial.lease_id)) throw new FlowError("errors.paymentState");
      // PLT-55-AC1: the tenant gets this result also when the report stands on no bill any more. A report that is closed as the
      // same payment (same-payment.ts) isn't refused: it doesn't say this, so it sends nothing.
      await client.query("SELECT set_config('app.payment_refused',$1,true)",[paymentId]);
    }
    const updated=options.quiet
      ? await mutateQuietPaymentRejection(client,session,paymentId,reason,leaseEnd)
      : await client.query(`UPDATE payments SET status='rejected',rejected_reason=$2 WHERE id=$1 AND org_id=$3 AND status='submitted'`,[paymentId,reason.trim(),session.orgId]);
    if (updated.rowCount !== 1) {
      // B-117: the row lock was waited on above; a tenant change that committed first leaves a terminal status.
      const now=await maybe<{status:string}>(client,`SELECT status::text FROM payments WHERE id=$1 AND org_id=$2`,[paymentId,session.orgId]);
      throw new FlowError(tenantChanged(now?.status) ? "errors.paymentChangedByTenant" : "errors.paymentState");
    }
    const source=enabled ? (options.quiet ? await emitQuietPaymentRejection(client,session.orgId,paymentId) : await emitPaymentResult(client,paymentId,"payment_rejected")) : null;
    await finalizePaymentCenter(client,center,source);
    if (!options.quiet) await producePaymentResultEvent(client,session,paymentId);
  }), requireOrgScope(session)));
  scheduleLineSend("payment", paymentId, session);
}

/** OWN-38-AC9: a separate owner-persona entry. Always quiet, always bell.
 * No client-controlled delivery policy; only the existing submitted mutation. */
export async function rejectOwnerPayment(session: Session, paymentId: string, reason: string, witness?: string) {
  session = await guardEffectiveSession(session, null);
  if (!isOwnerPaymentPersona(session) || !(await ownerPaymentsEnabled(session))) throw new FlowError("errors.forbidden");
  const trimmed = reason.trim();
  if (!trimmed) throw new FlowError("errors.required");
  if (Array.from(trimmed).length > 500) throw new FlowError("errors.reasonTooLong");
  const leaseEnd = await leaseEndEnabledForOrg(session.orgId).catch(() => false) === true;
  await retryPaymentRowBusy(() => tx(session.userId, async client => {
    const leaseId = await lockOwnerDecision(client,session,paymentId);
    const center = await beginPaymentCenter(client,session,{leaseId,paymentId,action:"reject"});
    if (!center) throw new FlowError("errors.paymentChangedByTenant");
    await ownerElevated(client,session,async c => {
      const payment = await maybe<{status:string;lease_id:string}>(c,
        `SELECT status::text,lease_id::text FROM payments WHERE id=$1 AND org_id=$2 FOR UPDATE`,[paymentId,session.orgId]);
      if (!payment || payment.lease_id !== leaseId || payment.status !== "submitted"
        || !await lockOwnerPaymentResultContext(c,session,leaseId)) throw new FlowError("errors.paymentChangedByTenant");
      const snapshot = (await pendingReportsOn(c,session,paymentId))[0];
      if (!snapshot || (witness !== undefined && rejectionVersion(snapshot) !== witness)) throw new FlowError("errors.paymentChangedByTenant");
      // As for staff in rejectPayment: the tenant gets this result also when the report stands on no bill any more.
      await c.query("SELECT set_config('app.payment_refused',$1,true)",[paymentId]);
      const updated = await mutateQuietPaymentRejection(c,session,paymentId,trimmed,leaseEnd);
      if (updated.rowCount !== 1) throw new FlowError("errors.paymentChangedByTenant");
    });
    // Q508 gateway is authenticated-only. The elevation is over but the
    // transaction, actor claim, source requirement and ticket are the same.
    const source = await emitQuietPaymentRejection(client,session.orgId,paymentId);
    await finalizePaymentCenter(client,center,source);
  }, requireOrgScope(session)));
  scheduleLineSend("payment", paymentId, session);
}

// Property and owner spreadsheets are parsed in the browser and committed by
// src/server/import-batch.ts. Column aliases, including the legacy headers, live in
// src/server/owner-import.ts. Bank CSV below is a separate importer.
export function parseCsv(text: string) {
  const lines = text.trim().split(/\r?\n/).filter((line) => line.trim());
  if (lines.length < 2) return [];
  const headers = splitCsv(lines[0]).map(normalizeHeader);
  return lines.slice(1).map((line) => {
    const cells = splitCsv(line);
    const row: Record<string, string> = {};
    headers.forEach((header, index) => {
      if (header) row[header] = cells[index]?.trim() ?? "";
    });
    return row;
  });
}

function splitCsv(line: string) {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (const char of line) {
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (char === "," && !quoted) {
      cells.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  cells.push(current);
  return cells;
}

function normalizeHeader(header: string) {
  const aliases: Record<string, string> = {
    date: "date",
    交易日期: "date",
    amount: "amount",
    存入金額: "amount",
    last5: "last5",
    帳號末五碼: "last5",
    memo: "memo",
    備註: "memo",
  };
  return aliases[header.trim()] ?? header.trim();
}

export function sampleCsv(payment: { paidOn: string; amountMinor: number; last5: string; currency: string }) {
  const major = Number(payment.amountMinor) / 100;
  const amount = payment.currency === "TWD" ? String(Math.round(major)) : major.toFixed(2);
  const decoy = payment.currency === "TWD" ? "1000" : "25.00";
  return `date,amount,last5,memo\n${payment.paidOn},${amount},${payment.last5},rent\n${payment.paidOn},${decoy},11111,other`;
}

export async function importBankCsv(session: Session, csv: string) {
  session = await guardEffectiveSession(session, "bank.reconcile");
  assertPerm(session, "bank.reconcile");
  const rows = parseCsv(csv).filter((row) => row.date && row.amount);
  if (rows.length === 0) throw new FlowError("errors.csv");
  return tx(session.userId, async (client) => withEffectiveAuthority(client, session, "bank.reconcile", async () => {
    await assertCustomAuthorityOn(client, session, "bank.reconcile");
    const account = await one<{ id: string; currency: string }>(
      client,
      `SELECT id, currency FROM bank_accounts WHERE org_id = $1 AND archived_at IS NULL ORDER BY created_at LIMIT 1`,
      [session.orgId],
    );
    const file = await one<{ id: string }>(
      client,
      `INSERT INTO files (org_id, storage_bucket, storage_path, file_name, mime_type, size_bytes, uploaded_by)
       VALUES ($1,'bank-imports',$2,'statement.csv','text/csv',$3,$4) RETURNING id`,
      [session.orgId, `demo/${randomUUID()}.csv`, Buffer.byteLength(csv), session.userId],
    );
    await recordStoredFileUsage(client, session.orgId, file.id);
    let mapping = await maybe<{ id: string }>(
      client,
      `SELECT id FROM bank_csv_mappings WHERE bank_account_id = $1 LIMIT 1`,
      [account.id],
    );
    if (!mapping) {
      mapping = await one<{ id: string }>(
        client,
        `INSERT INTO bank_csv_mappings (org_id, bank_account_id, name, column_map)
         VALUES ($1,$2,'demo','{"date":"date","amount":"amount","last5":"last5","memo":"memo"}'::jsonb)
         RETURNING id`,
        [session.orgId, account.id],
      );
    }
    const imported = await one<{ id: string }>(
      client,
      `INSERT INTO bank_statement_imports (org_id, bank_account_id, mapping_id, file_id, status, uploaded_by)
       VALUES ($1,$2,$3,$4,'parsed',$5) RETURNING id`,
      [session.orgId, account.id, mapping.id, file.id, session.userId],
    );
    let suggestions = 0;
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      const major = Number(String(row.amount).replace(/,/g, ""));
      if (!Number.isFinite(major)) throw new FlowError("errors.csv");
      const minor = toMinor(major);
      const last5 = /^\d{5}$/.test(row.last5 ?? "") ? row.last5 : null;
      const hash = sha256([account.id, row.date, minor, row.memo ?? "", index].join("|"));
      const txn = await one<{ id: string }>(
        client,
        `INSERT INTO bank_transactions (
           org_id, bank_account_id, import_id, row_number, posted_on, amount_minor, currency,
           description, counterparty_account_last5, raw, dedupe_hash, status
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,'unmatched') RETURNING id`,
        [session.orgId, account.id, imported.id, index + 1, row.date, minor, account.currency, row.memo || null, last5, JSON.stringify(row), hash],
      );
      if (minor > 0) {
        suggestions += await suggestMatches(client, session.orgId, txn.id, { minor, last5, date: row.date, currency: account.currency });
      }
    }
    await client.query(
      `UPDATE bank_statement_imports SET row_count = $2, status = 'completed' WHERE id = $1`,
      [imported.id, rows.length],
    );
    return { importId: imported.id, rows: rows.length, suggestions };
  }), requireOrgScope(session));
}

async function suggestMatches(
  client: Client,
  orgId: string,
  bankTransactionId: string,
  bank: { minor: number; last5: string | null; date: string; currency: string },
) {
  const payments = await many<{ id: string; amount_minor: string; payer_account_last5: string | null; paid_on: string }>(
    client,
    `SELECT id, amount_minor::text, payer_account_last5, paid_on::text
       FROM payments
      WHERE org_id = $1 AND currency = $2 AND bank_transaction_id IS NULL AND status IN ('submitted','confirmed')
        AND method IS DISTINCT FROM 'cash'`,
    [orgId, bank.currency],
  );
  let count = 0;
  for (const payment of payments) {
    const scored = scoreMatch({
      payAmount: Number(payment.amount_minor),
      bankAmount: bank.minor,
      payLast5: payment.payer_account_last5,
      bankLast5: bank.last5,
      payDate: payment.paid_on,
      bankDate: bank.date,
    });
    if (scored.score < 0.5) continue;
    await client.query(
      `INSERT INTO bank_match_suggestions (org_id, bank_transaction_id, payment_id, score, reasons, status)
       VALUES ($1,$2,$3,$4,$5::jsonb,'suggested')`,
      [orgId, bankTransactionId, payment.id, scored.score, JSON.stringify(scored.reasons)],
    );
    count += 1;
  }
  if (count > 0) {
    await client.query(`UPDATE bank_transactions SET status = 'suggested' WHERE id = $1`, [bankTransactionId]);
  }
  return count;
}

export async function approveMatch(session: Session, suggestionId: string, options: { recordedShown?: string } = {}) {
  session = await guardEffectiveSession(session, "bank.reconcile");
  assertPerm(session, "bank.reconcile");
  const matched = await retryPaymentRowBusy(() => tx(session.userId, async (client) => withEffectiveAuthority(client, session, "bank.reconcile", async () => {
    await assertCustomAuthorityOn(client, session, "bank.reconcile");
    const suggestion = await maybe<{
      id: string;
      bank_transaction_id: string;
      payment_id: string | null;
      status: string;
    }>(
      client,
      `SELECT id, bank_transaction_id::text, payment_id::text, status::text
         FROM bank_match_suggestions WHERE id = $1 AND org_id = $2`,
      [suggestionId, session.orgId],
    );
    if (!suggestion || suggestion.status !== "suggested" || !suggestion.payment_id) {
      throw new FlowError("errors.matchState");
    }
    // After 「是同一筆」 the suggestion stands for the payment that was recorded before the report came.
    const recorded = await recordedForMatch(client, session.orgId, suggestion.id), paymentId = recorded ?? suggestion.payment_id;
    const initialPayment=await maybe<{lease_id:string}>(client,`SELECT lease_id::text FROM payments WHERE id=$1 AND org_id=$2`,[paymentId,session.orgId]);
    if (!initialPayment) throw new FlowError("errors.matchState");
    await lockOwnerMonths(client, session.orgId);
    const enabled=await lockPaymentResultContext(client,session,initialPayment.lease_id);
    const center=await beginPaymentCenter(client,session,{leaseId:initialPayment.lease_id,paymentId,action:"legacy_match"});
    const line = await maybe<{ status: string }>(client,
      `SELECT status::text FROM bank_transactions WHERE id=$1 AND org_id=$2 FOR UPDATE`,
      [suggestion.bank_transaction_id, session.orgId]);
    const lockedSuggestion = await maybe<{ status: string; bank_transaction_id: string; payment_id: string | null }>(client,
      `SELECT status::text,bank_transaction_id::text,payment_id::text FROM bank_match_suggestions WHERE id=$1 AND org_id=$2 FOR UPDATE`,
      [suggestion.id, session.orgId]);
    if (!line || !["unmatched", "suggested"].includes(line.status) || lockedSuggestion?.status !== "suggested" ||
        lockedSuggestion.bank_transaction_id !== suggestion.bank_transaction_id || lockedSuggestion.payment_id !== suggestion.payment_id) throw new FlowError("errors.matchState");
    const lockedPayment = await maybe<{ status: string; bank_transaction_id: string | null; lease_id: string; amount_minor: string; method: string }>(client,
      `SELECT status::text,bank_transaction_id::text,lease_id::text,amount_minor::text,method::text FROM payments WHERE id=$1 AND org_id=$2 FOR UPDATE`,
      [paymentId, session.orgId]);
    if (await recordedForMatch(client, session.orgId, suggestion.id) !== recorded) throw new FlowError("errors.matchState");
    if (lockedPayment && lockedPayment.lease_id === initialPayment.lease_id && tenantChanged(lockedPayment.status)) throw new FlowError("errors.paymentChangedByTenant");
    // B-078 (CEO 2026-11-21): a cash payment is never approvable as a bank match.
    if (!lockedPayment || lockedPayment.method === "cash" || lockedPayment.lease_id !== initialPayment.lease_id || lockedPayment.bank_transaction_id || !["submitted", "confirmed"].includes(lockedPayment.status)) throw new FlowError("errors.matchState");
    let invoices: LockedInvoice[] = [];
    if (lockedPayment.status === "submitted") {
      invoices = await lockAllocationInvoices(client,session.orgId,lockedPayment.lease_id);
    }
    if (enabled && !await lockPaymentResultContext(client,session,initialPayment.lease_id)) throw new FlowError("errors.generic");
    if (enabled) {
      // B-010 CAP-M-35: legacy suggestion approval follows the same rule as
      // bank matching: owner-collected payments need the proxy confirmation flow.
      const collector = await maybe<{collector:string}>(client,`SELECT collector FROM app.b010_payment_collector($1)`,[paymentId]);
      if (!collector || collector.collector !== "management") throw new FlowError("errors.proxyOwnerConfirmRequired");
    }
    await client.query(
      `UPDATE bank_match_suggestions SET status = 'approved', payment_id = $3, decided_by = $2, decided_at = now() WHERE id = $1`,
      [suggestion.id, session.userId, paymentId],
    );
    await client.query(
      `UPDATE bank_match_suggestions
          SET status = 'superseded', decided_by = $2, decided_at = now()
        WHERE bank_transaction_id = $1 AND id <> $3 AND status = 'suggested'`,
      [suggestion.bank_transaction_id, session.userId, suggestion.id],
    );
    await client.query(`UPDATE bank_transactions SET status = 'matched' WHERE id = $1`, [suggestion.bank_transaction_id]);
    const payment = await one<{
      id: string;
      org_id: string;
      property_id: string;
      lease_id: string;
      currency: string;
      amount_minor: string;
      payer_contact_id: string | null;
      status: string;
    }>(
      client,
      `SELECT id, org_id::text, property_id::text, lease_id::text, currency, amount_minor::text, payer_contact_id::text, status::text
         FROM payments WHERE id = $1 FOR UPDATE`,
      [paymentId],
    );
    if (payment.status === "submitted") {
      await assertOtherPayment(client, session.orgId, payment, invoices, options.recordedShown); // MGT-226-AC7
      if (Number(payment.amount_minor) > invoices.reduce((sum, invoice) => sum + Number(invoice.balance_minor), 0)) throw new FlowError("errors.amountTooHigh");
      await client.query(
        `UPDATE payments SET status = 'confirmed', confirmed_by = $2, confirmed_at = now(), bank_transaction_id = $3,
                report_month = ${paymentReportMonthSql("org_id", "property_id", "currency", "paid_on")} WHERE id = $1`,
        [payment.id, session.userId, suggestion.bank_transaction_id],
      );
      await allocateAndLedger(client, payment, session.userId, invoices, session.role ?? session.kind);
      if (enabled) await client.query(`SELECT app.b010_record_confirmation($1,false,'legacy_match')`,[payment.id]);
      const source=enabled ? await emitPaymentResult(client,payment.id,"payment_confirmed") : null;
      await finalizePaymentCenter(client,center,source);
      await producePaymentResultEvent(client,session,payment.id);
    } else if (payment.status === "confirmed") {
      await client.query(`UPDATE payments SET bank_transaction_id = $2 WHERE id = $1`, [payment.id, suggestion.bank_transaction_id]);
    } else {
      throw new FlowError("errors.paymentState");
    }
    return { leaseId: payment.lease_id, paymentId: payment.id };
  }), requireOrgScope(session)));
  scheduleLineSend("payment", matched.paymentId, session);
  return { leaseId: matched.leaseId };
}

/**
 * Which report a bill of these homes stands on: the latest issued one of an owner of the home with a confirmed payment of the bill in its month.
 * All their bills, also older ones: a payment can have been moved or reversed, or a report withdrawn, since the last time.
 * Each table is read once, by what the step before found, and only then joined. Row security asks a function for every row it looks at, so
 * joined in one go the plan could ask it for each pair of a payment and a report: seconds for one report while the tables' statistics are old.
 */
export const STATEMENT_OF_BILL_SQL = `
  WITH bills AS MATERIALIZED (SELECT id, lease_id FROM invoices WHERE org_id = $1 AND property_id = ANY($2::uuid[])),
  parts AS MATERIALIZED (SELECT invoice_id, payment_id FROM payment_allocations WHERE invoice_id = ANY(ARRAY(SELECT id FROM bills))),
  paid AS MATERIALIZED (SELECT pay.id, ${paymentMonthDaySql("pay")} AS day FROM payments pay
    WHERE pay.id = ANY(ARRAY(SELECT payment_id FROM parts)) AND pay.status = 'confirmed'),
  homes AS MATERIALIZED (SELECT id, property_id FROM leases WHERE id = ANY(ARRAY(SELECT lease_id FROM bills))),
  owners AS MATERIALIZED (SELECT property_id, owner_contact_id FROM property_owners WHERE property_id = ANY(ARRAY(SELECT property_id FROM homes))),
  reports AS MATERIALIZED (SELECT id, owner_contact_id, period_start, period_end FROM owner_statements
    WHERE org_id = $1 AND status = 'issued' AND owner_contact_id = ANY(ARRAY(SELECT owner_contact_id FROM owners)))
  SELECT DISTINCT ON (bills.id) bills.id AS invoice_id, reports.id AS statement_id
    FROM bills JOIN parts ON parts.invoice_id = bills.id JOIN paid ON paid.id = parts.payment_id
    JOIN homes ON homes.id = bills.lease_id JOIN owners ON owners.property_id = homes.property_id
    JOIN reports ON reports.owner_contact_id = owners.owner_contact_id AND paid.day BETWEEN reports.period_start AND reports.period_end
   ORDER BY bills.id, reports.period_end DESC, reports.id DESC`;

/** Point each paid invoice at the latest issued statement that includes its payment. The ledger pointer is not involved. */
async function linkStatementInvoices(client: Client, orgId: string, propertyIds: string[]) {
  if (propertyIds.length === 0) return;
  await client.query(
    `UPDATE invoices i
        SET owner_statement_id = picked.statement_id
       FROM (${STATEMENT_OF_BILL_SQL}) picked
      WHERE i.id = picked.invoice_id
        AND i.owner_statement_id IS DISTINCT FROM picked.statement_id`,
    [orgId, propertyIds],
  );
}

export async function generateStatement(session: Session, input: { ownerContactId: string; month: string; previewFingerprint?: string }) {
  session = await guardEffectiveSession(session, "stmt.generate");
  assertPerm(session, "stmt.generate");
  if (!/^\d{4}-\d{2}$/.test(input.month)) throw new FlowError("errors.required");
  const bounds = monthBounds(input.month);
  const issue = () => tx(session.userId, async (client) => withEffectiveAuthority(client, session, "stmt.generate", async () => {
    await assertCustomAuthorityOn(client, session, "stmt.generate");
    // Before anything is read: an item placed in this month meanwhile must be in the report (owner-open-month.ts).
    await lockOwnerMonths(client, session.orgId);
    const previewEnabled = await billingPreviewsEnabled(client, session.orgId);
    if (previewEnabled && !input.previewFingerprint) throw new FlowError("errors.statementPreviewChanged");
    const properties = await many<{ property_id: string; currency: string; name: string }>(
      client,
      `SELECT po.property_id::text, p.currency, p.name
         FROM property_owners po JOIN properties p ON p.id = po.property_id
        WHERE po.org_id = $1 AND po.owner_contact_id = $2
          AND (po.effective_to IS NULL OR po.effective_to > $3::date OR ${latePaymentOwnerSql("po", "$3::date")})`,
      [session.orgId, input.ownerContactId, bounds.start],
    );
    if (properties.length === 0) throw new FlowError("errors.notFound");
    const currencies = [...new Set(properties.map((property) => property.currency))];
    if (currencies.length !== 1) throw new FlowError("errors.currency");
    const currency = currencies[0];
    const propertyIds = properties.map((property) => property.property_id);
    const existing = await maybe<{ id: string }>(
      client,
      `SELECT id FROM owner_statements
        WHERE owner_contact_id = $1 AND currency = $2 AND period_start = $3 AND status <> 'void'`,
      [input.ownerContactId, currency, bounds.start],
    );
    if (existing) {
      await linkStatementInvoices(client, session.orgId, propertyIds);
      const row = await one<{ rent: string; other: string }>(
        client,
        `SELECT rent_received_minor::text AS rent, other_income_minor::text AS other FROM owner_statements WHERE id = $1`,
        [existing.id],
      );
      return { id: existing.id, earned: BigInt(row.rent) + BigInt(row.other) > BigInt(0) };
    }

    // MGT-182-AC6: this report starts from the closing balance of the one before, so one that is missing or unreadable comes first.
    if (await effectiveBrand(client, session.orgId) && await statementCheckOn(client, session.orgId)
      && await earlierReportForIssue(client, session, input.ownerContactId, input.month)) throw new FlowError("errors.earlierReportMissing");
    const calculation = await calculateStatement(client, session.orgId, input.ownerContactId, input.month);
    if ((previewEnabled || input.previewFingerprint) && (!input.previewFingerprint || input.previewFingerprint !== calculation.fingerprint)) {
      throw new FlowError("errors.statementPreviewChanged");
    }
    // MGT-197-AC5: a report can't be taken back, so one without a fee setting is refused. Only 3.0 has the page that sets it.
    if (!calculation.rule && await effectiveBrand(client, session.orgId)) throw new FlowError("errors.ownerFeeMissing");
    const { rent, other, fee, expenseTotal, opening, closing } = calculation;
    const rule = calculation.rule ? {
      kind: calculation.rule.kind, hybrid_mode: calculation.rule.hybrid_mode,
      percent_bp: calculation.rule.percent_bp, fixed_amount_minor: calculation.rule.fixed_amount_minor,
      minimum_minor: calculation.rule.minimum_minor, name: calculation.rule.name, rounding: calculation.rule.rounding,
    } : null;
    const statement = await one<{ id: string }>(
      client,
      `INSERT INTO owner_statements (
         org_id, owner_contact_id, currency, period_start, period_end, status,
         opening_balance_minor, rent_received_minor, other_income_minor, management_fee_minor,
         expenses_minor, payouts_minor, closing_balance_minor, fee_rule_snapshot, locale,
         einvoice_status, issued_at, issued_by, direct_rent_minor
       ) VALUES (
         $1,$2,$3,$4,$5,'issued',$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,'not_applicable',now(),$15,$16
       ) RETURNING id`,
      [
        session.orgId,
        input.ownerContactId,
        currency,
        bounds.start,
        bounds.end,
        opening,
        rent.toString(),
        other.toString(),
        fee.toString(),
        expenseTotal.toString(),
        calculation.payouts.toString(),
        closing,
        JSON.stringify({ ...(rule ?? { name: null, rounding: calculation.noRuleRounding }), calculation_policy: calculation.calculationPolicy }),
        session.locale,
        session.userId,
        calculation.directRent.toString(),
      ],
    );
    await appendStatementDetail(client, statement.id, null, calculation, buildStatementDetail(statement.id, calculation));
    await linkStatementInvoices(client, session.orgId, propertyIds);
    return { id: statement.id, earned: rent + other > BigInt(0) };
  }), { orgId: session.orgId, environment: session.environment }, input.previewFingerprint ? { isolation: "serializable" } : undefined);
  // Another report or item of the same company went first. Calculate again: only a different amount means a changed preview.
  let statementId: Awaited<ReturnType<typeof issue>>;
  for (let attempt = 1; ; attempt++) {
    try { statementId = await issue(); break; } catch (error) {
      const code = error instanceof Error ? (error.cause as { code?: string } | undefined)?.code : undefined;
      if (code === "55P03") throw new FlowError("errors.monthCloseRetry");
      if (code !== "40001" || !input.previewFingerprint) throw error;
      if (attempt === 3) throw new FlowError("errors.monthCloseRetry");
    }
  }
  if (statementId.earned) await markTryout(session.orgId, "statement");
  return { statementId: statementId.id };
}

/** On the caller's own connection: a second one waits for a free place in the pool while this transaction keeps its first,
 * and enough reports at once would all wait for each other. A tenant sees only their own repairs, so the read runs as the service role. */
async function nextTicketNumber(client: Client, orgId: string) {
  const row = await asService(client, () => one<{ n: string }>(
    client,
    `SELECT (coalesce(max(ticket_number), 1000) + 1)::text AS n FROM maintenance_tickets WHERE org_id = $1`,
    [orgId],
  ));
  return Number(row.n);
}

export async function createTicket(
  session: Session,
  input: { leaseId: string; category: string; title: string; description: string; priority?: string; repairCategory?: unknown; helperDraft?: string },
  visit?: VisitInput & { requestId: string },
  receipt?: { requestId: string; digest: string },
  reporter?: StaffReporter,
) {
  // B-088 (TEN-56-AC1): only the tenant 3.0 form passes a visit choice; without one, every statement below is unchanged.
  if (visit && session.kind !== "tenant") throw new FlowError("errors.forbidden");
  // B-074 A3 (MGT-143-AC3): only the staff photo-first repair passes a request receipt; without one, nothing changes.
  if (receipt && session.kind !== "staff") throw new FlowError("errors.forbidden");
  // MGT-205 (AC1, AC5): only the staff 3.0 forms say whose repair it is and when that tenant is home; without it, nothing changes.
  if (reporter && session.kind !== "staff") throw new FlowError("errors.forbidden");
  session = await guardEffectiveSession(session, "tickets.update");
  const repairCategory = parseRepairCategory(input.repairCategory);
  if (repairCategory !== undefined && (session.kind !== "tenant" || !(await brandV3EnabledForOrg(session.orgId)))) throw new FlowError("errors.notFound");
  if (!input.title.trim()) throw new FlowError("errors.required");
  const result = await tx(session.userId, async (client) => withEffectiveAuthority(client, session, "tickets.update", async () => {
    await assertCustomAuthorityOn(client, session, "tickets.update");
    const lease = await one<{ property_id: string; unit_id: string; target_room_id: string | null; org_id: string }>(
      client,
      `SELECT property_id::text, unit_id::text, target_room_id::text, org_id::text FROM leases WHERE id = $1`,
      [input.leaseId],
    );
    if (session.kind === "tenant") {
      const contact = await maybe<{ id: string }>(
        client,
        `SELECT c.id FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id
          WHERE lp.lease_id = $1 AND c.user_id = $2`,
        [input.leaseId, session.userId],
      );
      if (!contact) throw new FlowError("errors.forbidden");
      // Somebody who has moved out reports nothing new; the insert policy says the same. First: after a terminated lease they can't read the home either.
      if (!(await one<{ ok: boolean }>(client, `SELECT app.tenant_lives_there($1) AS ok`, [input.leaseId])).ok) {
        // A guarantor never lived there, so the sentence about moving out isn't theirs.
        const { lived } = await one<{ lived: boolean }>(client, `SELECT EXISTS (SELECT 1 FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id
          WHERE lp.lease_id = $1 AND c.user_id = $2 AND lp.role IN ('primary','co_tenant','occupant')) AS lived`, [input.leaseId, session.userId]);
        throw new FlowError(lived ? "errors.repairMovedOut" : "errors.repairNotLiving");
      }
      const target = await admitLeaseArchiveAncestry(client, lease.org_id, input.leaseId);
      await assertCurrentArchiveCaller(client, session);
      if (target.property_id !== lease.property_id || target.unit_id !== lease.unit_id || target.target_room_id !== lease.target_room_id) throw new FlowError("errors.notFound");
      const stillAuthorized = await maybe<{ id: string }>(client, `SELECT c.id FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id WHERE lp.lease_id = $1 AND c.user_id = $2`, [input.leaseId, session.userId]);
      if (!stillAuthorized || stillAuthorized.id !== contact.id) throw new FlowError("errors.forbidden");
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`tickets:${lease.org_id}`]);
      await assertCurrentArchiveCaller(client, session);
      // PLT-60 (staging test): the form ends this tenant's open LINE group draft, so 「確認」 cannot make a second repair. A form
      // opened from a draft is refused when that draft was already confirmed or closed.
      if (input.helperDraft !== undefined && !isUuid(input.helperDraft)) throw new FlowError("errors.notFound");
      if (input.helperDraft !== undefined || helperWindow(process.env, new Date())) {
        const { open } = await one<{ open: boolean }>(client, "SELECT app.helper_form_sent($1,$2) AS open", [input.leaseId, input.helperDraft ?? null]);
        if (!open) throw new FlowError("errors.helperDraftChanged");
      }
      const ticketNumber = await nextTicketNumber(client, lease.org_id);
      await client.query(
        `INSERT INTO maintenance_tickets (
           org_id, ticket_number, property_id, unit_id, room_id, lease_id, category, priority, status,
           title, description, reported_by_user, reported_by_contact_id${repairCategory === undefined ? "" : ", repair_category"}
         ) VALUES ($1,$2,$3,$4,$5,$6,$7::ticket_category,$8::ticket_priority,'open',$9,$10,$11,$12${repairCategory === undefined ? "" : ",$13"})`,
        [
          lease.org_id,
          ticketNumber,
          lease.property_id,
          lease.unit_id,
          lease.target_room_id,
          input.leaseId,
          repairCategory ? REPAIR_CATEGORY_TICKET_CATEGORY[repairCategory] : (input.category || "other"),
          input.priority || "normal",
          input.title.trim(),
          input.description.trim(),
          session.userId,
          contact.id,
          ...(repairCategory === undefined ? [] : [repairCategory]),
        ],
      );
      // RETURNING is checked against SELECT policies before the new row is visible
      // to can_see_ticket(), so a tenant insert must be read back in a second statement.
      const ticket = await one<{ id: string }>(
        client,
        `SELECT id FROM maintenance_tickets WHERE org_id = $1 AND ticket_number = $2`,
        [lease.org_id, ticketNumber],
      );
      // MGT-204-AC10: the insert waits while staff take this person off the lease. Whoever reported a repair can open it, so ask again.
      if (!(await one<{ ok: boolean }>(client, `SELECT app.is_lease_tenant($1) AS ok`, [input.leaseId])).ok) throw new FlowError("errors.forbidden");
      await client.query(`SELECT app.note_ticket_opened($1::uuid)`, [ticket.id]);
      if (visit) await recordInitialVisitOn(client, session, ticket.id, visit);
      await assertCurrentArchiveCaller(client,session);
      return { ticketId: ticket.id, tryoutOrgId: lease.org_id };
    }
    assertPerm(session, "tickets.update");
    if (lease.org_id !== session.orgId) throw new FlowError("errors.notFound");
    const target = await admitLeaseArchiveAncestry(client, lease.org_id, input.leaseId);
    await assertCurrentArchiveCaller(client, session);
    if (target.property_id !== lease.property_id || target.unit_id !== lease.unit_id || target.target_room_id !== lease.target_room_id) throw new FlowError("errors.notFound");
    if (receipt) {
      // One request key per attempt: a retry after a lost answer returns the repair the first attempt created.
      const prior = await one<{ id: string | null }>(client, `SELECT app.b074_photo_repair_lookup($1,$2,$3)::text AS id`, [session.orgId, receipt.requestId, receipt.digest]);
      if (prior.id) return { ticketId: prior.id, tryoutOrgId: null };
    }
    // The tenant's form and the helper wait at this lock too: without it, two repairs saved at the same moment read the same number and the later one is refused.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`tickets:${session.orgId}`]);
    const number = await one<{ n: string }>(
      client,
      `SELECT (coalesce(max(ticket_number), 1000) + 1)::text AS n FROM maintenance_tickets WHERE org_id = $1`,
      [session.orgId],
    );
    const ticket = await one<{ id: string }>(
      client,
      `INSERT INTO maintenance_tickets (
         org_id, ticket_number, property_id, unit_id, room_id, lease_id, category, priority, status, title, description, reported_by_user
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::ticket_category,$8::ticket_priority,'open',$9,$10,$11) RETURNING id`,
      [
        session.orgId,
        Number(number.n),
        lease.property_id,
        lease.unit_id,
        lease.target_room_id,
        input.leaseId,
        input.category || "other",
        input.priority || "normal",
        input.title.trim(),
        input.description.trim(),
        session.userId,
      ],
    );
    await client.query(`SELECT app.note_ticket_opened($1::uuid)`, [ticket.id]);
    if (receipt) await client.query(`SELECT app.b074_photo_repair_store($1,$2,$3,$4)`, [session.orgId, receipt.requestId, receipt.digest, ticket.id]);
    if (reporter) await recordStaffReporterOn(client, session, ticket.id, reporter);
    await assertCurrentArchiveCaller(client,session);
    return { ticketId: ticket.id, tryoutOrgId: null };
  }), requireOrgScope(session));
  if (result.tryoutOrgId) await markTryout(result.tryoutOrgId, "repair");
  return result.ticketId;
}

export async function updateTicket(
  session: Session,
  ticketId: string,
  patch: { status?: string; assigneeMemberId?: string; note?: string },
) {
  session = await guardEffectiveSession(session, "tickets.update");
  assertPerm(session, "tickets.update");
  if (patch.status) assertTicketStatus(patch.status);
  await tx(session.userId, async (client) => withEffectiveAuthority(client, session, "tickets.update", async () => {
    await assertCustomAuthorityOn(client, session, "tickets.update");
    if (patch.assigneeMemberId) {
      await lockRepairAssignment(client, session.orgId, patch.assigneeMemberId);
      const member = await maybe<{ id: string }>(client, "SELECT id::text FROM org_members WHERE org_id=$1 AND id=$2 AND status='active'", [session.orgId, patch.assigneeMemberId]);
      if (!member) throw new FlowError("errors.notFound");
    }
    const initial = await maybe<{status:string;assigned_member_id:string|null}>(client,`SELECT status::text,assigned_member_id::text FROM maintenance_tickets WHERE id=$1 AND org_id=$2`,[ticketId,session.orgId]);
    if (!initial) throw new FlowError("errors.notFound");
    const requiresAdmission = (row:{status:string;assigned_member_id:string|null}) => Boolean((patch.status && patch.status!==row.status && !["resolved","closed","cancelled"].includes(patch.status)) || (patch.assigneeMemberId && patch.assigneeMemberId!==row.assigned_member_id));
    const admitted = requiresAdmission(initial);
    if (admitted) await admitTicketArchiveAncestry(client, session.orgId, ticketId);
    if (admitted) await assertCurrentArchiveCaller(client, session);
    const current = await maybe<{ status: string; assigned_member_id:string|null }>(
      client,
      `SELECT status::text,assigned_member_id::text FROM maintenance_tickets WHERE id = $1 AND org_id = $2 FOR UPDATE`,
      [ticketId, session.orgId],
    );
    if (!current) throw new FlowError("errors.notFound");
    if (admitted) await assertCurrentArchiveCaller(client, session);
    if (!admitted && requiresAdmission(current)) throw new FlowError("errors.notFound");
    const statusChanged = Boolean(patch.status && patch.status !== current.status);
    if (statusChanged || patch.assigneeMemberId) {
      await client.query(
        `UPDATE maintenance_tickets
            SET status = coalesce($2::ticket_status, status),
                assigned_member_id = coalesce($3::uuid, assigned_member_id),
                resolved_at = CASE
                  WHEN $2::ticket_status IN ('resolved','closed') THEN coalesce(resolved_at, now())
                  ELSE resolved_at END,
                closed_at = CASE
                  WHEN $2::ticket_status = 'closed' THEN coalesce(closed_at, now())
                  ELSE closed_at END,
                completed_on = CASE
                  WHEN $2::ticket_status IN ('resolved','closed') THEN coalesce(completed_on, (timezone('Asia/Taipei', now()))::date)
                  ELSE completed_on END
          WHERE id = $1 AND org_id = $4`,
        [ticketId, statusChanged ? patch.status : null, patch.assigneeMemberId || null, session.orgId],
      );
    }
    const note = patch.note?.trim() || null;
    if (note || statusChanged) {
      await client.query(
        `INSERT INTO ticket_comments (org_id, ticket_id, author_user_id, body, status_from, status_to)
         VALUES ($1,$2,$3,$4,$5::ticket_status,$6::ticket_status)`,
        [session.orgId, ticketId, session.userId, note, statusChanged ? current.status : null, statusChanged ? patch.status : null],
      );
    }
    if (admitted) await assertCurrentArchiveCaller(client,session);
  }), requireOrgScope(session));
}

export async function postMessage(session: Session, threadId: string, body: string) {
  session = await guardEffectiveSession(session, "messages.send");
  if (!body.trim()) throw new FlowError("errors.required");
  await tx(session.userId, async (client) => withEffectiveAuthority(client, session, "messages.send", async () => {
    await assertCustomAuthorityOn(client, session, "messages.send");
    if (session.kind === "tenant") {
      const contact = await maybe<{ id: string; org_id: string }>(
        client,
        `SELECT c.id, c.org_id::text
           FROM thread_participants tp
           JOIN contacts c ON c.id = tp.contact_id
          WHERE tp.thread_id = $1 AND c.user_id = $2 AND tp.left_at IS NULL
          LIMIT 1`,
        [threadId, session.userId],
      );
      if (!contact) throw new FlowError("errors.forbidden");
      await client.query(
        `INSERT INTO messages (org_id, thread_id, sender_user_id, sender_contact_id, body, inbound_channel)
         VALUES ($1,$2,$3,$4,$5,'in_app')`,
        [contact.org_id, threadId, session.userId, contact.id, body.trim()],
      );
      return;
    }
    assertPerm(session, "messages.send");
    const member = await one<{ id: string }>(
      client,
      `SELECT id FROM org_members WHERE org_id = $1 AND user_id = $2 AND status = 'active'`,
      [session.orgId, session.userId],
    );
    await client.query(
      `INSERT INTO messages (org_id, thread_id, sender_user_id, sender_member_id, body, inbound_channel)
       VALUES ($1,$2,$3,$4,$5,'in_app')`,
      [session.orgId, threadId, session.userId, member.id, body.trim()],
    );
    await client.query(`UPDATE message_threads SET last_message_at = now() WHERE id = $1 AND org_id = $2`, [threadId, session.orgId]);
  }), requireOrgScope(session));
}

export async function inviteTeammate(session: Session, input: { email: string; role: OrgRole }) {
  session = await guardEffectiveSession(session, "team.manage");
  assertStaff(session, ["admin"], "team.manage");
  assertTeamInvitesAllowed(session.orgId);
  const email = cleanEmail(input.email);
  if (!email) throw new FlowError("errors.required");
  const code = `CND-${randomUUID().slice(0, 8).toUpperCase()}`;
  await tx(session.userId, async (client) => withEffectiveAuthority(client, session, "team.manage", async () => {
    await assertCustomAuthorityOn(client, session, "team.manage");
    await client.query(
      `INSERT INTO invitations (org_id, kind, role, email, code_hash, expires_at, invited_by)
       VALUES ($1,'team_member',$2::org_role,$3,$4, now() + interval '7 days', $5)`,
      [session.orgId, input.role, email, sha256(code), session.userId],
    );
  }), requireOrgScope(session));
  const note = outboundNote(session.environment);
  if (note) await writeAudit(session.orgId, session.userId, "invite", { email, role: input.role, note });
  return { code };
}

export { addExpense } from "./expenses";

export async function reversePayment(session: Session, paymentId: string, reason: string) {
  session = await guardEffectiveSession(session, "pay.reverse");
  assertPerm(session, "pay.reverse");
  const note=reason.trim();
  if (!note) throw new FlowError("errors.required");
  // The row may be held for a moment by somebody who says that a report is this same payment. Everything is written in this transaction.
  await retryPaymentRowBusy(() => tx(session.userId,async (client) => withEffectiveAuthority(client, session, "pay.reverse", async () => {
    await assertCustomAuthorityOn(client, session, "pay.reverse");
    const initial=await maybe<{id:string;lease_id:string;status:string;ledger_transaction_id:string|null}>(client,
      `SELECT id::text,lease_id::text,status::text,ledger_transaction_id::text FROM payments WHERE id=$1 AND org_id=$2`,[paymentId,session.orgId]);
    if (!initial || initial.status !== "confirmed" || !initial.ledger_transaction_id) throw new FlowError("errors.paymentState");
    const enabled=await lockPaymentResultContext(client,session,initial.lease_id);
    const center=await beginPaymentCenter(client,session,{leaseId:initial.lease_id,paymentId:paymentId,action:"reverse"});
    let payment=initial;
    if (enabled) {
      const locked=await maybe<typeof initial>(client,`SELECT id::text,lease_id::text,status::text,ledger_transaction_id::text FROM payments WHERE id=$1 AND org_id=$2 FOR UPDATE`,[paymentId,session.orgId]);
      if (!locked || locked.status !== "confirmed" || locked.lease_id !== initial.lease_id || locked.ledger_transaction_id !== initial.ledger_transaction_id) throw new FlowError("errors.paymentState");
      payment=locked;
      await client.query(`SELECT id FROM invoices WHERE org_id=$1 AND id IN (
        SELECT invoice_id FROM payment_allocations WHERE org_id=$1 AND payment_id=$2
        UNION SELECT invoice_id FROM ledger_entries WHERE org_id=$1 AND transaction_id=$3 AND invoice_id IS NOT NULL
      ) ORDER BY id FOR UPDATE`,[session.orgId,payment.id,payment.ledger_transaction_id]);
      if (!await lockPaymentResultContext(client,session,payment.lease_id)) throw new FlowError("errors.generic");
    }
    await client.query(`SELECT post_reversal($1::uuid,$2)`,[payment.ledger_transaction_id,note]);
    await client.query(`UPDATE payments SET status='reversed' WHERE id=$1 AND org_id=$2`,[payment.id,session.orgId]);
    const source=enabled ? await emitPaymentResult(client,payment.id,"payment_reversed") : null;
    await finalizePaymentCenter(client,center,source);
    await producePaymentResultEvent(client,session,payment.id);
  }),{orgId:session.orgId,environment:session.environment}));
}

/** `confirmed`: the owner reports named beside the ticked boxes (MGT-182). They are kept with the close. */
export async function closeMonth(session: Session, month: string, note: string, confirmed: readonly string[] = []) {
  session = await guardEffectiveSession(session, "month.close");
  assertPerm(session, "month.close");
  if (!/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new FlowError("errors.required");
  let checked: boolean | undefined;
  return tx(session.userId, async (client) => withEffectiveAuthority(client, session, "month.close", async () => {
    await assertCustomAuthorityOn(client, session, "month.close");
    if (!await currentOwnerTransferStaff(client, session)) throw new FlowError("errors.forbidden");
    await lockOwnerTransferPeriod(client, session.orgId);
    await lockOwnerMonths(client, session.orgId);
    const existing = await maybe<{ closed_by: string }>(
      client,
      `SELECT closed_by::text FROM month_closes WHERE org_id = $1 AND period_month = $2::date`,
      [session.orgId, `${month}-01`],
    );
    if (existing) {
      if (!await currentOwnerTransferStaff(client, session)) throw new FlowError("errors.forbidden");
      throw new FlowError(existing.closed_by === session.userId ? "errors.paymentState" : "errors.monthClosedFirst");
    }
    const checks = await assertMonthCloseReadyOn(client, session, month);
    checked = checks !== null;
    const { unread, missing } = confirmedReports(checks?.reportProblems ?? [], confirmed);
    await client.query(
      `INSERT INTO month_closes (org_id, period_month, closed_by, note, unread_reports, missing_reports) VALUES ($1, $2::date, $3, $4, $5::jsonb, $6::jsonb)`,
      [session.orgId, `${month}-01`, session.userId, note.trim() || null, unread, missing],
    );
    if (!await currentOwnerTransferStaff(client, session)) throw new FlowError("errors.forbidden");
    return checked;
  }), { orgId: session.orgId, environment: session.environment }).catch(async error => {
    // The period lock precedes the brand check. Only change v3 error handling.
    const mapped = monthCloseError(error);
    if (mapped !== error && (checked ?? await brandV3EnabledForOrg(session.orgId))) throw mapped;
    throw error;
  });
}
