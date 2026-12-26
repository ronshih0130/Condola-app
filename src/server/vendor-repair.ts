import { recordVendorDispatchUsage, recordStoredFileUsage } from './usage-events';
import { guardEffectiveSession, withEffectiveAuthority } from "@/server/b017-custom-role-governance";
import { assertCustomAuthorityOn } from "./b017-custom-role-governance";
import type { Client } from "pg";
import { brandV3EnabledForOrg } from "./brand-v3";
import { writeAudit } from "./audit";
import { repairApprovalsEnabled } from "./repair-approval";
import { assertIdentifiers } from "./repair-approval-rules";
import { maybe, svc, tx } from "./db";
import { insertPostedRepairExpense } from "./expenses";
import { lockOwnerMonths } from "./owner-open-month";
import { FlowError, mapDbError } from "./errors";
import { loadOrgCountry } from "./org-country";
import { assertPerm, can, canTicketPhotos } from "./perms";
import { admitTicketArchiveAncestry } from "./record-archive-admission";
import { portalInviteOrigin } from "./portal-invite";
import { scheduleLineSend } from "./line/send-now";
import { vendorLineMessageOn, vendorPageHrefOn, type VendorLineMessage } from "./line/vendor-staff";
import { taipeiToday } from "./money";
import {
  PHOTO_BUCKET,
  PHOTO_LIMIT,
  acceptPhotoObject,
  assertPhotoMeta,
  isTicketPhotoPath,
  cleanVendorTrade,
  isUuid,
  photoFileId,
  sniffPhotoMime,
  ticketPhotoPath,
} from "./repair-rules";
import { newPhotoFileId } from "./repairs";
import {
  downloadRepairObject,
  inspectRepairObject,
  issueVendorUploadGrant,
  removeRepairObject,
  signRepairUpload,
  vendorUploadGrantMatches,
} from "./ticket-photos";
import { BOOKED_STATUSES, repairCostBooking } from "./repair-cost-rules";
import type { Session } from "./types";

async function currentDispatchActor(client:Client,session:Session) {
  await assertCustomAuthorityOn(client, session, "tickets.update", true);
  if(session.kind!=='staff'||session.needsSandbox||!can(session,'tickets.update')||![session.userId,session.sessionId,session.orgId,session.liveOrgId].every(isUuid))throw new FlowError('errors.forbidden');
  const result=await client.query(`SELECT 1 FROM organizations o JOIN org_members m ON m.org_id=$2 AND m.user_id=$3 AND m.status='active' AND m.role::text=$4 JOIN auth_sessions a ON a.id=$5 AND a.user_id=$3 WHERE o.id=$1 AND o.environment::text=$6 AND ((o.environment='live' AND o.id=$2 AND o.live_org_id IS NULL) OR (o.environment='sandbox' AND o.live_org_id=$2)) AND a.revoked_at IS NULL AND a.expires_at>clock_timestamp()`,[session.orgId,session.liveOrgId,session.userId,session.role,session.sessionId,session.environment]);
  if(result.rowCount!==1)throw new FlowError('errors.forbidden');
}
import {
  VENDOR_LINK_DAYS,
  cleanContactWindow,
  dispatchableTicket,
  displayVendorPhone,
  vendorListName,
  hashVendorToken,
  newVendorToken,
  COST_CHECKED_SQL,
  REPAIR_HAS_EXPENSE_SQL,
  reportedCostStands,
  type ReportedCost,
  confirmableTicket,
  openAgainAfterReport,
  reportableTicket,
  vendorCompletedOn,
  vendorCostMinor,
  vendorDispatchEnabled,
  vendorJobPath,
  vendorName,
  vendorPhone,
  vendorCategory,
  vendorTokenAcceptable,
} from "./vendor-repair-rules";

import {
  renderableTypeFields,
  vendorLinkCapability,
  vendorLinkGlobalOn,
  vendorLinkOn,
  vendorLinkSafeView,
  type VendorLinkCapability,
} from "./vendor-link-rules";
import { VENDOR_LAST_ON_SQL } from "./vendor-line";
import { resolveVendorIdentity } from "./vendor-identity";
import { planVendorAttribution } from "./vendor-attribution";
import { requireOrgScope } from "./org-guard";
import { recordVendorDispatchEvent } from "./line/dispatch-events";
import { assertVendorPhotosOpen, discardVendorUpload, refuseVendorUpload, refuseVendorUploadOn, vendorPhotosOverOn } from "./b097-vendor-photos";

let vendorLinkTestOverride: boolean | null = null;

/**
 * Test override of the platform gate (name kept: 15 test files use it).
 * true = treat platform_settings as satisfied (org flag still required);
 * false = force OFF; null = read platform_settings (production behaviour).
 */
export function __setVendorLinkKillSwitchForTests(on: boolean | null) {
  vendorLinkTestOverride = on;
}

/** Resolves the per-org two-gate decision honouring the test override. */
function vendorLinkDecision(global: unknown, flags: unknown, orgId: string): boolean {
  if (vendorLinkTestOverride === false) return false;
  if (vendorLinkTestOverride === true) {
    return vendorLinkOn({ enabled: true, allowed_org_ids: [orgId] }, flags, orgId);
  }
  return vendorLinkOn(global, flags, orgId);
}

export type OpenJob = {
  job_id: string;
  org_id: string;
  ticket_id: string;
  vendor_name: string;
  contact_window: string;
  expires_at: string;
  reported_at: string | null;
  reported_cost_minor: string | null;
};

type TicketRow = {
  id: string;
  status: string;
  title: string;
  property_id: string;
  unit_id: string | null;
  scheduled_on: string | null;
  completed_on: string | null;
  currency: string | null;
  property_currency: string;
  expense_id: string | null;
  assigned_vendor_contact_id: string | null;
  final_cost_minor: string | null;
  cost_bearer: string;
};

export type VendorChoice = {
  id: string;
  name: string;
  trade: string;
  phone: string;
  /** YYYY-MM-DD of the latest repair for this vendor, computed from tickets. */
  lastOn: string | null;
};

export type VendorDispatchView = {
  jobId: string;
  notificationOff?: boolean;
  vendorName: string;
  phone: string;
  window: string;
  expiresAt: string;
  link: string;
  linkOpen: boolean;
  /** An open job whose vendor reads nothing and gets no message, because the company's vendor_link is not in effect. No link is given. */
  unreachable?: boolean;
  reported: boolean;
  reportedCost: string | null;
  /** Whether the reported cost still waits for 「核對費用」. */
  cost: ReportedCost;
  savedPayer: string;
  savedCost: string | null;
  confirmed: boolean;
  revoked: boolean;
  /** What the button booked, while it still counts. Voiding takes the expense off the repair. */
  expenseId: string | null;
  /** description: what staff last shared with a vendor about this repair, never the tenant's own words. */
  sharing?: { approved: boolean; photos: { id: string; name: string }[]; description?: string };
  /** VEN-33-AC5: what became of the LINE message about this job. Absent: nothing to say. */
  lineMessage?: VendorLineMessage;
  /** VEN-33-AC7: the vendor's own page, for whoever may open it. */
  vendorHref?: string;
};

export type VendorJobPage = {
  title: string;
  description: string;
  address: string;
  place: string;
  window: string;
  currency: string;
  reported: boolean;
  /** MGT-218-AC9: the vendor has reported the cost: to whom, and whether that company has checked it. */
  costSent?: { company: string; checked: boolean };
  issuePhotos: { id: string; name: string }[];
  donePhotos: { id: string; name: string }[];
  /** VEN-29-AC4a: how many photos of the finished work go along with the step that finishes the job. Absent when there is none. */
  unsentPhotos?: number;
  /** VEN-29-AC4a: no step is left that would send a photo, so none can be added. The company to ask instead. */
  photosOver?: string;
  vendorLink?: {
    capability: VendorLinkCapability;
    sharingApproved: boolean;
    typeFields: Array<{ key: string; label: string; value: string }>;
  };
};

export function vendorJobUrl(origin: string, token: string) {
  return `${portalInviteOrigin(origin)}${vendorJobPath(token)}`;
}

/** `held`: the caller's open transaction. A second connection beside it can wait forever; a failed read is reported as `svc` reports it. */
export async function orgVendorDispatchPolicy(orgId: string, held?: Client) {
  const read = (client: Client) =>
    maybe<{ environment: string; plan_tier: string; feature_flags: unknown; vendor_link: unknown }>(
      client,
      `SELECT environment::text, plan_tier::text, feature_flags,
              (SELECT value FROM platform_settings WHERE key = 'vendor_link') AS vendor_link
         FROM organizations WHERE id = $1`,
      [orgId],
    );
  const row = await (held ? read(held).catch((error) => { throw mapDbError(error); }) : svc(null, read));
  return {
    dispatch: Boolean(row && vendorDispatchEnabled({
      environment: row.environment, planTier: row.plan_tier, featureFlags: row.feature_flags,
    })),
    enhanced: vendorLinkDecision(row?.vendor_link ?? null, row?.feature_flags, orgId),
  };
}

export async function orgVendorDispatchEnabled(orgId: string, held?: Client) {
  return (await orgVendorDispatchPolicy(orgId, held)).dispatch;
}

export async function currentRepairVersionId(client: Client, orgId: string, ticketId: string) {
  assertIdentifiers(orgId, ticketId);
  const row = await maybe<{ version_id: string | null }>(client,
    "SELECT app.b104_current_repair_version($1::uuid,$2::uuid)::text AS version_id",
    [orgId, ticketId],
  );
  if (row?.version_id) assertIdentifiers(row.version_id);
  return row?.version_id ?? null;
}

export async function repairDispatchAllowed(client: Client, orgId: string, versionId: string) {
  const row = await maybe<{ r: boolean }>(client,
    "SELECT app.b013_dispatch_allowed($1::uuid,$2::uuid) AS r",
    [orgId, versionId],
  );
  return row?.r === true;
}

export async function vendorLinkEnabledOn(client: Client, orgId: string) {
  const row = await maybe<{ feature_flags: unknown; vendor_link: unknown }>(
    client,
    `SELECT feature_flags,
            (SELECT value FROM platform_settings WHERE key = 'vendor_link') AS vendor_link
       FROM organizations WHERE id = $1`,
    [orgId],
  );
  return vendorLinkDecision(row?.vendor_link ?? null, row?.feature_flags, orgId);
}

export async function vendorLinkEnabledForOrg(orgId: string) {
  return svc(null, (client) => vendorLinkEnabledOn(client, orgId));
}

type LinkState = { active: boolean; revoked_at: string | null; expires_at: string };

/** Always lock the ticket before the assignment, then revalidate both flags and state. */
export async function lockTicketThenJobs(client: Client, orgId: string, ticketId: string) {
  const ticket = await maybe<{ id: string }>(
    client,
    `SELECT id::text FROM maintenance_tickets WHERE id = $1 AND org_id = $2 FOR UPDATE`,
    [ticketId, orgId],
  );
  if (!ticket) throw new FlowError("errors.notFound");
  await client.query(
    `SELECT id FROM repair_vendor_jobs
      WHERE ticket_id = $1 AND org_id = $2 ORDER BY id FOR UPDATE`,
    [ticketId, orgId],
  );
}

async function lockedVendorLink(client: Client, job: Pick<OpenJob, "job_id" | "org_id" | "ticket_id">, hash: string) {
  await lockTicketThenJobs(client, job.org_id, job.ticket_id);
  const ticket = await loadTicket(client, job.ticket_id, job.org_id);
  const state = await maybe<LinkState & {
    dispatch_enabled: boolean;
    sharing_approved_at: string | null;
    vendor_contact_id: string | null;
  }>(
    client,
    `SELECT active, revoked_at::text, expires_at::text, sharing_approved_at::text,
            vendor_contact_id::text,
            app.vendor_dispatch_enabled(org_id) AS dispatch_enabled
       FROM repair_vendor_jobs
      WHERE id = $1 AND ticket_id = $2 AND org_id = $3 AND token_hash = $4
        AND scope = 'case_collaboration'
      FOR UPDATE`,
    [job.job_id, job.ticket_id, job.org_id, hash],
  );
  if (!ticket || !state || !state.dispatch_enabled ||
      !state.vendor_contact_id || state.vendor_contact_id !== ticket.assigned_vendor_contact_id ||
      !(await vendorLinkEnabledOn(client, job.org_id))) {
    throw new FlowError("errors.notFound");
  }
  // Wall time matters after waiting for locks; SQL now() is transaction-start time.
  const capability = vendorLinkCapability({
    ticketStatus: ticket.status,
    active: state.active,
    revokedAt: state.revoked_at,
    expiresAt: state.expires_at,
    now: new Date(),
  });
  if (capability !== "write" || !state.sharing_approved_at) throw new FlowError("errors.notFound");
  return ticket;
}

/** Caller reuses its existing dispatch-policy read; OFF never adds a query. */
export async function assertEnhancedVendorMutation(
  client: Client, orgId: string, jobId: string, tokenHash: string,
  enhanced: boolean, requestId?: string,
) {
  if (!enhanced) return;
  const job = await maybe<Pick<OpenJob, "job_id" | "org_id" | "ticket_id"> & { actor_id: string }>(client,
    `SELECT id::text AS job_id, org_id::text, ticket_id::text, coalesce(created_by,id)::text AS actor_id
       FROM repair_vendor_jobs WHERE id = $1 AND org_id = $2 AND token_hash = $3`, [jobId, orgId, tokenHash]);
  if (!job) throw new FlowError("errors.notFound");
  // Match b013_replay exactly, before acquiring any ticket/job row lock.
  if (requestId !== undefined) await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('b013/approval/request/' || $1::text || '/' || $2::text, 0))",
    [job.actor_id, requestId],
  );
  await lockedVendorLink(client, job, tokenHash);
}

/** Same-transaction ticket lock fences closure through notification marking. */
/** Platform gate for the notification gateway (override-aware; one tiny query). */
export async function vendorLinkGlobalEnabledOn(client: Client): Promise<boolean> {
  if (vendorLinkTestOverride === true) return true;
  if (vendorLinkTestOverride === false) return false;
  const row = await maybe<{ vendor_link: unknown }>(
    client,
    `SELECT value AS vendor_link FROM platform_settings WHERE key = 'vendor_link'`,
    [],
  );
  return vendorLinkGlobalOn(row?.vendor_link ?? null);
}

async function assertDispatchFlag(client: Client, orgId: string) {
  const row = await maybe<{ ok: boolean }>(client, `SELECT app.vendor_dispatch_enabled($1::uuid) AS ok`, [orgId]);
  if (!row?.ok) throw new FlowError("errors.forbidden");
}

function assertStaff(session: Session) {
  if (session.kind !== "staff") throw new FlowError("errors.forbidden");
}

async function forgetClosedSecret(client: Client, hash: string) {
  await client.query(
    `DELETE FROM repair_vendor_secrets s
      USING repair_vendor_jobs j
      WHERE s.job_id = j.id
        AND j.token_hash = $1
        AND (j.revoked_at IS NOT NULL OR NOT j.active OR j.expires_at <= now())`,
    [hash],
  );
}

async function openJob(token: string) {
  if (!vendorTokenAcceptable(token)) return null;
  const hash = hashVendorToken(token);
  return svc(null, async (client) => {
    await forgetClosedSecret(client, hash);
    return maybe<OpenJob>(
      client,
      `SELECT job_id::text, org_id::text, ticket_id::text, vendor_name, contact_window,
              expires_at::text, reported_at::text, reported_cost_minor::text
         FROM app.open_vendor_job($1)`,
      [hash],
    );
  });
}

async function loadTicket(client: Client, ticketId: string, orgId: string) {
  if (!isUuid(ticketId)) return null;
  return maybe<TicketRow>(
    client,
    `SELECT t.id::text, t.status::text, t.title, t.property_id::text, t.unit_id::text,
            t.scheduled_on::text, t.completed_on::text, t.currency, p.currency AS property_currency, t.expense_id::text,
            t.assigned_vendor_contact_id::text, t.final_cost_minor::text, t.cost_bearer::text
       FROM maintenance_tickets t
       JOIN properties p ON p.id = t.property_id
      WHERE t.id = $1 AND t.org_id = $2
      FOR UPDATE OF t`,
    [ticketId, orgId],
  );
}

/** The same name with another phone is another vendor: only the name and the phone together find a saved one. The only vendor of that name,
 * saved without a phone as an expense leaves it, never given a job and not connected to LINE, gets the phone. */
async function vendorContact(client: Client, orgId: string, name: string, phone: string, trade: string) {
  // Two at once: the second waits, and finds what the first one saved.
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`vendor-contact:${orgId}:${name}`]);
  const existing = await maybe<{ id: string }>(
    client,
    `SELECT id::text FROM contacts
      WHERE org_id = $1 AND is_vendor AND NOT is_tenant AND NOT is_owner AND archived_at IS NULL AND display_name = $2
        AND (phone_e164 = $3 OR (phone_e164 IS NULL
          AND NOT EXISTS (SELECT 1 FROM contacts o WHERE o.org_id = $1 AND o.is_vendor AND o.archived_at IS NULL AND o.display_name = $2 AND o.id <> contacts.id)
          AND NOT EXISTS (SELECT 1 FROM repair_vendor_jobs j WHERE j.vendor_contact_id = contacts.id)
          AND NOT EXISTS (SELECT 1 FROM line_account_links l WHERE l.contact_id = contacts.id)))
      ORDER BY created_at
      LIMIT 1 FOR NO KEY UPDATE`,
    [orgId, name, phone],
  );
  if (existing) {
    await client.query(
      `UPDATE contacts SET phone_e164 = $2, vendor_trade = $3, updated_at = now() WHERE id = $1 AND org_id = $4 AND NOT is_tenant AND NOT is_owner`,
      [existing.id, phone, trade, orgId],
    );
    return existing.id;
  }
  const created = await maybe<{ id: string }>(
    client,
    `INSERT INTO contacts (org_id, is_vendor, display_name, phone_e164, vendor_trade)
     VALUES ($1, true, $2, $3, $4) RETURNING id::text`,
    [orgId, name, phone, trade],
  );
  return created?.id ?? null;
}

async function vendorById(client: Client, orgId: string, vendorId: string) {
  return maybe<{ name: string; phone: string }>(
    client,
    `SELECT display_name AS name, phone_e164 AS phone
       FROM contacts
      WHERE id = $1 AND org_id = $2 AND is_vendor AND archived_at IS NULL`,
    [vendorId, orgId],
  );
}

async function noteStatus(client: Client, orgId: string, ticketId: string, userId: string | null, from: string, to: string) {
  if (from === to) return;
  await client.query(
    `INSERT INTO ticket_comments (org_id, ticket_id, author_user_id, status_from, status_to)
     VALUES ($1,$2,$3,$4::ticket_status,$5::ticket_status)`,
    [orgId, ticketId, userId, from, to],
  );
}

/** M04b. Saves name, category, and phone only. It does not dispatch a job. */
export async function addVendor(
  session: Session,
  ticketId: string,
  input: { name: string; phone: string; trade: string },
) {
  session = await guardEffectiveSession(session, "tickets.update");
  assertStaff(session);
  assertPerm(session, "tickets.update");
  if (!isUuid(ticketId)) throw new FlowError("errors.notFound");
  if (!(await orgVendorDispatchEnabled(session.orgId))) throw new FlowError("errors.forbidden");
  const country = await loadOrgCountry(session.orgId);
  const name = vendorName(input.name);
  const phone = vendorPhone(input.phone, country.callingCode);
  const trade = vendorCategory(input.trade);
  const visible = await tx(session.userId, (client) =>
    maybe<{ id: string }>(client, `SELECT id::text FROM maintenance_tickets WHERE id = $1 AND org_id = $2`, [
      ticketId,
      session.orgId,
    ]), requireOrgScope(session),
  );
  if (!visible) throw new FlowError("errors.notFound");
  const contactId = await svc(session.userId, async (client) => withEffectiveAuthority(client, session, "tickets.update", async () => {
    await assertDispatchFlag(client, session.orgId);
    return vendorContact(client, session.orgId, name, phone, trade);
  }));
  if (!contactId) throw new FlowError("errors.generic");
  return contactId;
}

export async function dispatchVendor(
  session: Session,
  ticketId: string,
  input: { vendorId?: string; vendorName: string; vendorPhone: string; vendorTrade?: string; contactWindow: string },
  origin: string,
) {
  session = await guardEffectiveSession(session, "tickets.update");
  assertStaff(session);
  assertPerm(session, "tickets.update");
  if (session.customRole && !canTicketPhotos(session)) throw new FlowError("errors.forbidden");
  if (!isUuid(ticketId)) throw new FlowError("errors.notFound");
  if (!(await orgVendorDispatchEnabled(session.orgId))) throw new FlowError("errors.forbidden");
  const country = await loadOrgCountry(session.orgId);
  const rawName = input.vendorName.trim();
  const vendorId = (input.vendorId ?? "").trim();
  const name = rawName ? vendorName(rawName) : "";
  const phone = rawName ? vendorPhone(input.vendorPhone, country.callingCode) : "";
  if (!rawName && !isUuid(vendorId)) throw new FlowError("errors.required");
  const window = cleanContactWindow(input.contactWindow);
  const token = newVendorToken();
  const hash = hashVendorToken(token);

  const visible = await tx(session.userId, (client) =>
    maybe<{ id: string }>(client, `SELECT id::text FROM maintenance_tickets WHERE id = $1 AND org_id = $2`, [
      ticketId,
      session.orgId,
    ]), requireOrgScope(session),
  );
  if (!visible) throw new FlowError("errors.notFound");

  const jobId = await svc(session.userId, async (client) => withEffectiveAuthority(client, session, "tickets.update", async () => {
    await currentDispatchActor(client,session);
    await assertDispatchFlag(client, session.orgId);
    await admitTicketArchiveAncestry(client, session.orgId, ticketId);
    await currentDispatchActor(client,session);
    await assertDispatchFlag(client,session.orgId);
    const enhanced = await vendorLinkEnabledOn(client, session.orgId);
    if (enhanced) await lockTicketThenJobs(client, session.orgId, ticketId);
    const ticket = await loadTicket(client, ticketId, session.orgId);
    await currentDispatchActor(client,session);
    await assertDispatchFlag(client,session.orgId);
    if (!ticket) throw new FlowError("errors.notFound");
    const current = await maybe<{
      id: string;
      reported: boolean;
      confirmed: boolean;
      revoked: boolean;
      expired: boolean;
    }>(
      client,
      `SELECT id::text,
              reported_at IS NOT NULL AS reported,
              confirmed_at IS NOT NULL AS confirmed,
              revoked_at IS NOT NULL AS revoked,
              expires_at <= now() AS expired
         FROM repair_vendor_jobs
        WHERE ticket_id = $1 AND org_id = $2 AND active
        FOR UPDATE`,
      [ticket.id, session.orgId],
    );
    if (current?.confirmed || current?.reported) throw new FlowError("errors.expenseState");
    if (!dispatchableTicket(ticket.status)) throw new FlowError("errors.notFound");
    if (current && !current.revoked && !current.expired && !enhanced) throw new FlowError("errors.forbidden");
    if (current) {
      await client.query(enhanced
        ? `UPDATE repair_vendor_jobs
              SET active = false, revoked_at = coalesce(revoked_at, clock_timestamp()),
                  sharing_approved_at = NULL, sharing_approved_by = NULL, shared_description = NULL
            WHERE id = $1 AND org_id = $2`
        : `UPDATE repair_vendor_jobs SET active = false WHERE id = $1 AND org_id = $2`, [
        current.id,
        session.orgId,
      ]);
      if (enhanced) {
        await client.query(
          `DELETE FROM repair_vendor_job_shared_photos WHERE job_id = $1 AND org_id = $2`,
          [current.id, session.orgId],
        );
      }
    }
    let vendorNameSaved = name;
    let vendorPhoneSaved = phone;
    let contactId: string | null;
    if (rawName) {
      const trade = cleanVendorTrade(input.vendorTrade ?? "");
      contactId = await vendorContact(client, session.orgId, name, phone, trade);
    } else {
      const saved = await vendorById(client, session.orgId, vendorId);
      if (!saved?.phone) throw new FlowError("errors.required");
      vendorNameSaved = saved.name;
      vendorPhoneSaved = saved.phone;
      contactId = vendorId;
    }
    if (!contactId) throw new FlowError("errors.generic");
    // Use the insertion clock for reopen ordering after waiting on the ticket lock.
    const job = await maybe<{ id: string }>(
      client,
      `INSERT INTO repair_vendor_jobs (
         org_id, ticket_id, vendor_name, vendor_phone, contact_window, token_hash, expires_at, created_by,
         vendor_contact_id, created_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6, now() + make_interval(days => $7), $8,$9, clock_timestamp()
       ) RETURNING id::text`,
      [session.orgId, ticket.id, vendorNameSaved, vendorPhoneSaved, window, hash, VENDOR_LINK_DAYS, session.userId, contactId],
    );
    if (!job) throw new FlowError("errors.generic");
    await client.query(`INSERT INTO repair_vendor_secrets (job_id, token) VALUES ($1,$2)`, [job.id, token]);
    const nextStatus = ticket.status === "open" || ticket.status === "triaged" ? "assigned" : ticket.status;
    await client.query(
      `SELECT set_config('app.vendor_link_reassignment', $1, true)`,
      [enhanced ? "on" : "off"],
    );
    await client.query(
      `UPDATE maintenance_tickets
          SET vendor_name = $3,
              assigned_vendor_contact_id = $4::uuid,
              status = $5::ticket_status
        WHERE id = $1 AND org_id = $2`,
      [ticket.id, session.orgId, vendorNameSaved, contactId, nextStatus],
    );
    await noteStatus(client, session.orgId, ticket.id, session.userId, ticket.status, nextStatus);
    await writeAudit(session.orgId, session.userId, "repair_dispatch", { ticketId: ticket.id, jobId: job.id, vendorName: vendorNameSaved }, client);
    await currentDispatchActor(client,session);
    await assertDispatchFlag(client,session.orgId);
    await recordVendorDispatchUsage(client, session.orgId, job.id);
    return job.id;
  }));

  return { jobId, url: vendorJobUrl(origin, token) };
}

export async function revokeVendorJob(session: Session, ticketId: string, jobId: string) {
  session = await guardEffectiveSession(session, "tickets.update");
  assertStaff(session);
  assertPerm(session, "tickets.update");
  if (!isUuid(ticketId) || !isUuid(jobId)) throw new FlowError("errors.notFound");
  if (!(await orgVendorDispatchEnabled(session.orgId))) throw new FlowError("errors.forbidden");
  await svc(session.userId, async (client) => withEffectiveAuthority(client, session, "tickets.update", async () => {
    await assertDispatchFlag(client, session.orgId);
    if (await vendorLinkEnabledOn(client, session.orgId)) {
      await lockTicketThenJobs(client, session.orgId, ticketId);
    }
    await assertCustomAuthorityOn(client, session, "tickets.update");
    const updated = await client.query(
      `UPDATE repair_vendor_jobs
          SET revoked_at = now(), active = false
        WHERE id = $1 AND ticket_id = $2 AND org_id = $3
          AND active AND revoked_at IS NULL AND confirmed_at IS NULL`,
      [jobId, ticketId, session.orgId],
    );
    if (updated.rowCount !== 1) throw new FlowError("errors.notFound");
    await writeAudit(session.orgId, session.userId, "repair_dispatch_revoke", { ticketId, jobId }, client);
    await recordVendorDispatchEvent(client, session.orgId, ticketId, jobId, "revoked");
  }));
}

export async function approveVendorSharing(
  session: Session,
  ticketId: string,
  jobId: string,
  input: { description: string; attachmentIds: string[] },
) {
  session = await guardEffectiveSession(session, "tickets.update");
  assertStaff(session);
  assertPerm(session, "tickets.update");
  if (session.customRole && !canTicketPhotos(session)) throw new FlowError("errors.forbidden");
  if (!isUuid(ticketId) || !isUuid(jobId)) throw new FlowError("errors.notFound");
  if (typeof input.description !== "string" || input.description.length > 10000 ||
      !Array.isArray(input.attachmentIds) || input.attachmentIds.length > PHOTO_LIMIT ||
      !input.attachmentIds.every((id) => typeof id === "string" && isUuid(id))) {
    throw new FlowError("errors.required");
  }
  const ids = [...new Set(input.attachmentIds)];
  await svc(session.userId, async (client) => withEffectiveAuthority(client, session, "tickets.update", async () => {
    await assertDispatchFlag(client, session.orgId);
    if (!(await vendorLinkEnabledOn(client, session.orgId))) throw new FlowError("errors.forbidden");
    await lockTicketThenJobs(client, session.orgId, ticketId);
    const job = await maybe<{ id: string }>(
      client,
      `SELECT id::text FROM repair_vendor_jobs j
        WHERE id = $1 AND ticket_id = $2 AND org_id = $3
          AND scope = 'case_collaboration' AND active AND revoked_at IS NULL
          AND expires_at > clock_timestamp()
          AND EXISTS (
            SELECT 1 FROM maintenance_tickets t
             WHERE t.id = j.ticket_id AND t.org_id = j.org_id
               AND j.vendor_contact_id = t.assigned_vendor_contact_id)`,
      [jobId, ticketId, session.orgId],
    );
    if (!job) throw new FlowError("errors.notFound");
    const photos = await client.query<{ id: string }>(
      `SELECT id::text FROM ticket_attachments
        WHERE org_id = $1 AND ticket_id = $2 AND id = ANY($3::uuid[])
          AND NOT is_internal AND (vendor_job_id IS NULL OR vendor_job_id = $4) AND app.b097_photo_shown(id, vendor_job_id, phase)
        ORDER BY id FOR UPDATE`,
      [session.orgId, ticketId, ids, jobId],
    );
    if (photos.rows.length !== ids.length) throw new FlowError("errors.notFound");
    await assertCustomAuthorityOn(client, session, "tickets.update", true);
    await client.query(
      "DELETE FROM repair_vendor_job_shared_photos WHERE org_id = $1 AND job_id = $2",
      [session.orgId, jobId],
    );
    await client.query(
      `INSERT INTO repair_vendor_job_shared_photos
         (org_id, job_id, attachment_id, approved_by, approved_at)
       SELECT $1, $2, id, $4, statement_timestamp() FROM unnest($3::uuid[]) AS selected(id)`,
      [session.orgId, jobId, ids, session.userId],
    );
    await client.query(
      `UPDATE repair_vendor_jobs SET shared_description = $4,
              sharing_approved_at = statement_timestamp(), sharing_approved_by = $5
        WHERE org_id = $1 AND ticket_id = $2 AND id = $3`,
      [session.orgId, ticketId, jobId, input.description.trim(), session.userId],
    );
    await writeAudit(session.orgId, session.userId, "repair_vendor_sharing_approve",
      { ticketId, jobId, attachmentIds: ids }, client);
    await recordVendorDispatchEvent(client, session.orgId, ticketId, jobId, "shared");
  }));
  scheduleLineSend("vendor_job", jobId, session);
}

export async function loadVendorDispatch(session: Session, ticketId: string, origin: string) {
  session = await guardEffectiveSession(session, "tickets.update");
  assertStaff(session);
  if (!isUuid(ticketId)) return null;
  if (!(await orgVendorDispatchEnabled(session.orgId))) return null;
  const job = await tx(session.userId, (client) =>
    maybe<{
      id: string;
      vendor_contact_id: string | null;
      vendor_name: string;
      vendor_phone: string;
      contact_window: string;
      expires_at: string;
      link_open: boolean;
      reported: boolean;
      reported_cost: string | null;
      status: string;
      saved_cost: string | null;
      saved_payer: string;
      has_expense: boolean;
      confirmed: boolean;
      revoked: boolean;
      expense_id: string | null;
    }>(
      client,
      `SELECT j.id::text, j.vendor_contact_id::text, j.vendor_name, j.vendor_phone, j.contact_window, j.expires_at::text,
              (j.active AND j.revoked_at IS NULL AND j.expires_at > now()) AS link_open,
              j.reported_at IS NOT NULL AS reported,
              j.reported_cost_minor::text AS reported_cost,
              t.status::text, t.final_cost_minor::text AS saved_cost, t.cost_bearer::text AS saved_payer,
              ${REPAIR_HAS_EXPENSE_SQL} AS has_expense,
              j.confirmed_at IS NOT NULL AS confirmed,
              j.revoked_at IS NOT NULL AS revoked,
              (SELECT x.id::text FROM expenses x WHERE x.id = j.expense_id AND x.org_id = j.org_id AND x.ticket_id = j.ticket_id) AS expense_id
         FROM repair_vendor_jobs j
         JOIN maintenance_tickets t ON t.id = j.ticket_id AND t.org_id = j.org_id
        WHERE j.ticket_id = $1 AND j.org_id = $2
        ORDER BY j.created_at DESC
        LIMIT 1`,
      [ticketId, session.orgId],
    ), requireOrgScope(session),
  );
  const vendors = await tx(session.userId, (client) =>
    client.query<{ id: string; name: string; trade: string | null; phone: string | null; last_on: string | null }>(
      `SELECT c.id::text, c.display_name AS name, c.vendor_trade AS trade, c.phone_e164 AS phone,
              ${VENDOR_LAST_ON_SQL} AS last_on
         FROM contacts c
        WHERE c.org_id = $1 AND c.is_vendor AND c.archived_at IS NULL
        ORDER BY c.display_name`,
      [session.orgId],
    ), requireOrgScope(session),
  );
  const choices: VendorChoice[] = vendors.rows.map((row) => ({
    id: row.id,
    name: vendorListName(row, vendors.rows),
    trade: row.trade ?? "",
    phone: row.phone ? displayVendorPhone(row.phone) : "",
    lastOn: row.last_on,
  }));
  if (!job) return { job: null as VendorDispatchView | null, vendors: choices };
  const notificationOff = job.vendor_contact_id && choices.some(choice => choice.id === job.vendor_contact_id)
    ? await (await import("./contact-notification-state")).readVendorContactNotificationOff(session, job.vendor_contact_id)
    : false;
  const unreachable = job.link_open && !(await vendorLinkEnabledForOrg(session.orgId));
  let link = "";
  if (canTicketPhotos(session) && job.link_open) {
    const secret = await svc(session.userId, (client) =>
      maybe<{ token: string }>(
        client,
        `SELECT s.token
           FROM repair_vendor_secrets s
           JOIN repair_vendor_jobs j ON j.id = s.job_id
          WHERE s.job_id = $1 AND j.org_id = $2 AND j.ticket_id = $3
            AND j.active AND j.revoked_at IS NULL AND j.expires_at > now()`,
        [job.id, session.orgId, ticketId],
      ),
    );
    if (secret?.token) link = vendorJobUrl(origin, secret.token);
  }
  const brandV3 = await brandV3EnabledForOrg(session.orgId);
  const { vendorHref, sharing } = can(session, "tickets.update")
    ? await svc(session.userId, async (client) => withEffectiveAuthority(client, session, "tickets.update", async () => {
      const vendorHref = brandV3 && job.vendor_contact_id ? await vendorPageHrefOn(client, session.orgId, session.userId, job.vendor_contact_id, ticketId) : undefined;
      if (!canTicketPhotos(session) || !(await vendorLinkEnabledOn(client, session.orgId))) return { vendorHref };
      const state = await maybe<{ approved: boolean; before: string | null }>(client,
        `SELECT sharing_approved_at IS NOT NULL AS approved,
                (SELECT h.reviewed_text FROM repair_vendor_sharing_history h WHERE h.ticket_id = $2 AND h.org_id = $3
                    AND h.event_type = 'approval' ORDER BY h.reviewed_at DESC, h.id DESC LIMIT 1) AS before
           FROM repair_vendor_jobs
          WHERE id = $1 AND ticket_id = $2 AND org_id = $3`,
        [job.id, ticketId, session.orgId]);
      const photos = await client.query<{ id: string; name: string }>(
        `SELECT a.id::text, f.file_name AS name FROM ticket_attachments a
           JOIN files f ON f.id = a.file_id AND f.org_id = a.org_id
          WHERE a.ticket_id = $1 AND a.org_id = $2 AND NOT a.is_internal
            AND (a.vendor_job_id IS NULL OR a.vendor_job_id = $3) AND app.b097_photo_shown(a.id, a.vendor_job_id, a.phase)
          ORDER BY a.created_at`, [ticketId, session.orgId, job.id]);
      return { vendorHref, sharing: { approved: Boolean(state?.approved), photos: photos.rows, description: brandV3 && state?.before || undefined,
        lineMessage: state?.approved && job.link_open ? await vendorLineMessageOn(client, session.orgId, job.id) : undefined } };
    }))
    : {};
  return {
    job: {
      jobId: job.id,
      ...(notificationOff ? { notificationOff: true } : {}),
      ...(sharing ? { sharing: { approved: sharing.approved, photos: sharing.photos, ...(sharing.description ? { description: sharing.description } : {}) } } : {}),
      ...(sharing?.lineMessage ? { lineMessage: sharing.lineMessage } : {}),
      ...(vendorHref ? { vendorHref } : {}),
      vendorName: job.vendor_name,
      phone: displayVendorPhone(job.vendor_phone),
      window: job.contact_window,
      expiresAt: job.expires_at,
      link: unreachable ? "" : link,
      linkOpen: job.link_open && link !== "",
      ...(unreachable ? { unreachable: true } : {}),
      reported: job.reported,
      reportedCost: job.reported_cost,
      cost: reportedCostStands({ status: job.status, cost: job.saved_cost, hasExpense: job.has_expense }, job.reported_cost),
      savedPayer: job.saved_payer,
      savedCost: job.saved_cost,
      confirmed: job.confirmed,
      revoked: job.revoked,
      expenseId: job.expense_id,
    },
    vendors: choices,
  };
}

export async function loadVendorJob(token: string): Promise<VendorJobPage | null> {
  const job = await openJob(token);
  if (!job) return null;
  return svc(null, client => loadVendorJobOn(client, token, job));
}

/** The open link of a repair of which nothing is shared: whether the job can still be answered, and no word of the repair. */
async function waitingVendorJob(client: Client, job: OpenJob): Promise<VendorJobPage | null> {
  const ticket = await maybe<{ status: string; currency: string }>(
    client,
    `SELECT t.status::text, btrim(p.currency) AS currency FROM maintenance_tickets t
       JOIN properties p ON p.id = t.property_id AND p.org_id = t.org_id WHERE t.id = $1 AND t.org_id = $2`,
    [job.ticket_id, job.org_id],
  );
  if (!ticket) return null;
  const capability = vendorLinkCapability({ ticketStatus: ticket.status, active: true, revokedAt: null, expiresAt: job.expires_at, now: new Date() });
  if (capability === "invalid") return null;
  return {
    title: "", description: "", address: "", place: "", window: "", issuePhotos: [], donePhotos: [],
    currency: ticket.currency,
    reported: Boolean(job.reported_at),
    vendorLink: { capability, sharingApproved: false, typeFields: [] },
  };
}

/**
 * Internal: caller owns the transaction and admitted token lookup. No secret cleanup. A vendor reads what staff shared through
 * vendor_link, and nothing else of the repair: while the switch is not in effect, every open link is the waiting page.
 */
export async function loadVendorJobOn(client: Client, token: string, job: OpenJob): Promise<VendorJobPage | null> {
    const enhanced = await vendorLinkEnabledOn(client, job.org_id);
    if (enhanced) await lockTicketThenJobs(client, job.org_id, job.ticket_id);
    const still = await maybe<{ job_id: string }>(client, `SELECT job_id::text FROM app.open_vendor_job($1)`, [
      hashVendorToken(token),
    ]);
    if (!still || still.job_id !== job.job_id) return null;
    if (!enhanced) return waitingVendorJob(client, job);
    const resolution = await resolveVendorIdentity({
      query: <T extends Record<string, unknown>>(query: string, params?: unknown[]) =>
        client.query<T>(query, params),
    }, { token, now: new Date(), linkedUserId: null });
    if (!resolution ||
        resolution.jobId !== job.job_id || resolution.orgId !== job.org_id ||
        resolution.ticketId !== job.ticket_id) return null;
    const ticket = await maybe<{
      address: string;
      place: string;
      currency: string;
    }>(
      client,
      `SELECT coalesce(nullif(btrim(p.address_display), ''), p.name) AS address,
              btrim(coalesce(u.label, '') || ' ' || coalesce(r.label, '')) AS place,
              btrim(p.currency) AS currency
         FROM maintenance_tickets t
         JOIN properties p ON p.id = t.property_id AND p.org_id = t.org_id
         LEFT JOIN units u ON u.id = t.unit_id
         LEFT JOIN rooms r ON r.id = t.room_id
        WHERE t.id = $1 AND t.org_id = $2`,
      [job.ticket_id, job.org_id],
    );
    if (!ticket) return null;
    // While the job is theirs (app.b097_photos_open): their own photos and the ones staff shared. None after a decline or on a closed repair.
    const photos = await client.query<{ id: string; name: string; vendor_job_id: string | null; unsent: boolean }>(
      `SELECT a.id::text, f.file_name AS name, a.vendor_job_id::text, NOT app.b097_photo_shown(a.id, a.vendor_job_id, a.phase) AS unsent
         FROM ticket_attachments a
         JOIN files f ON f.id = a.file_id AND f.org_id = a.org_id
        WHERE a.ticket_id = $1 AND a.org_id = $2 AND NOT a.is_internal
          AND (a.vendor_job_id IS NULL OR a.vendor_job_id = $3)
          AND app.b097_photos_open($3) AND (a.vendor_job_id = $3 OR EXISTS (
            SELECT 1 FROM repair_vendor_job_shared_photos s
             WHERE s.org_id = a.org_id AND s.job_id = $3 AND s.attachment_id = a.id))
        ORDER BY a.created_at`,
      [job.ticket_id, job.org_id, job.job_id],
    );
    const issuePhotos = photos.rows.filter((row) => !row.vendor_job_id).map((row) => ({ id: row.id, name: row.name }));
    const donePhotos = photos.rows.filter((row) => row.vendor_job_id === job.job_id).map((row) => ({ id: row.id, name: row.name }));
    const unsent = photos.rows.filter((row) => row.unsent).length;
    const state = await maybe<LinkState & { status: string; sharing_approved_at: string | null; shared_description: string | null; company: string; checked: boolean }>(
      client,
      `SELECT t.status::text, j.active, j.revoked_at::text, j.expires_at::text,
              j.sharing_approved_at::text, j.shared_description,
              (SELECT o.name FROM organizations o WHERE o.id = j.org_id) AS company, ${COST_CHECKED_SQL} AS checked
         FROM maintenance_tickets t
         JOIN repair_vendor_jobs j ON j.ticket_id = t.id AND j.org_id = t.org_id
        WHERE t.id = $1 AND t.org_id = $2 AND j.id = $3 AND j.token_hash = $4
          AND j.vendor_contact_id = t.assigned_vendor_contact_id
          AND j.scope = 'case_collaboration' AND app.vendor_dispatch_enabled(j.org_id)`,
      [job.ticket_id, job.org_id, job.job_id, hashVendorToken(token)],
    );
    if (!state) return null;
    const capability = vendorLinkCapability({
      ticketStatus: state.status,
      active: state.active,
      revokedAt: state.revoked_at,
      expiresAt: state.expires_at,
      now: new Date(),
    });
    if (capability === "invalid") return null;
    const photosOver = capability === "write" ? await vendorPhotosOverOn(client, hashVendorToken(token)) : null;
    // PROP-10 r2 / V-13 ordering: plan attribution only after the post-state capability
    // recompute succeeds, so expiry during the read yields no plan. Still inert (void; no writes).
    void planVendorAttribution(resolution, null, new Date(), true);
    const sharingApproved = Boolean(state.sharing_approved_at);
    const safe = vendorLinkSafeView({
      title: "",
      description: sharingApproved ? state.shared_description ?? "" : "",
      address: sharingApproved ? (ticket.place ? `${ticket.address} ${ticket.place}` : ticket.address) : "",
      place: sharingApproved ? ticket.place : "",
      window: sharingApproved ? job.contact_window : "",
      status: state.status,
      expiresAt: state.expires_at,
      issuePhotos: sharingApproved ? issuePhotos : [],
      donePhotos: sharingApproved ? donePhotos : [],
    });
    return {
      ...safe,
      currency: ticket.currency,
      reported: Boolean(job.reported_at),
      ...(sharingApproved && job.reported_at ? { costSent: { company: state.company, checked: state.checked } } : {}),
      ...(sharingApproved && unsent ? { unsentPhotos: unsent } : {}),
      ...(sharingApproved && photosOver !== null ? { photosOver } : {}),
      vendorLink: { capability, sharingApproved, typeFields: renderableTypeFields(null, null) },
    };
}

export async function submitVendorReport(token: string, input: { done: boolean; cost: string }) {
  const opened = await openJob(token);
  if (!opened) throw new FlowError("errors.notFound");
  const enhanced = await vendorLinkEnabledForOrg(opened.org_id);
  if (opened.reported_at && !enhanced) return;
  await svc(null, client => submitVendorReportOn(client, opened, hashVendorToken(token), input, enhanced));
}

/** Transaction-aware writer; callers must first authorize the original job capability. */
export async function submitVendorReportOn(client: Client, opened: OpenJob, tokenHash: string,
 input: { done: boolean; cost: string }, enhanced = false) {
  if (!input.done) throw new FlowError("errors.required");
  const cost = vendorCostMinor(input.cost);
  const today = taipeiToday();
    const lockedTicket = enhanced || await vendorLinkEnabledOn(client, opened.org_id)
      ? await lockedVendorLink(client, opened, tokenHash)
      : null;
    const job = await maybe<OpenJob>(
      client,
      `SELECT job_id::text, org_id::text, ticket_id::text, vendor_name, contact_window,
              expires_at::text, reported_at::text, reported_cost_minor::text
         FROM app.open_vendor_job($1)`,
      [tokenHash],
    );
    if (!job || job.job_id !== opened.job_id) throw new FlowError("errors.notFound");
    if (job.reported_at) return;
    const ticket = lockedTicket ?? await loadTicket(client, job.ticket_id, job.org_id);
    if (!ticket || !reportableTicket(ticket.status)) throw new FlowError("errors.notFound");
    if (await orgVendorDispatchEnabled(job.org_id, client) && await repairApprovalsEnabled(job.org_id, client)) {
      const versionId = await currentRepairVersionId(client, job.org_id, job.ticket_id);
      if (!versionId || !(await repairDispatchAllowed(client, job.org_id, versionId))) {
        throw new FlowError("errors.forbidden");
      }
    }
    const completed = vendorCompletedOn(ticket.scheduled_on, today);
    const currency = (ticket.currency || ticket.property_currency).trim();
    const updated = await client.query(
      `UPDATE repair_vendor_jobs
          SET reported_at = now(), reported_cost_minor = $2
        WHERE id = $1 AND org_id = $3
          AND active AND revoked_at IS NULL AND expires_at > now() AND reported_at IS NULL
          AND app.vendor_dispatch_enabled(org_id)`,
      [job.job_id, cost, job.org_id],
    );
    if (updated.rowCount !== 1) throw new FlowError("errors.notFound");
    await client.query(
      `UPDATE maintenance_tickets
          SET status = 'resolved'::ticket_status,
              final_cost_minor = CASE WHEN EXISTS (SELECT 1 FROM expenses x WHERE x.org_id = $2 AND x.ticket_id = $1 AND x.status::text = ANY($6))
                THEN final_cost_minor ELSE $3 END,
              currency = $4,
              completed_on = $5::date,
              resolved_at = coalesce(resolved_at, now())
        WHERE id = $1 AND org_id = $2`,
      // A cost that staff have booked stays (MGT-218-AC5).
      [ticket.id, job.org_id, cost, currency, completed, BOOKED_STATUSES],
    );
    await noteStatus(client, job.org_id, ticket.id, null, ticket.status, "resolved");
    await writeAudit(
      job.org_id,
      null,
      "repair_vendor_report",
      { ticketId: ticket.id, jobId: job.job_id, costMinor: cost },
      client,
    );
}

/**
 * Confirming a cost normally closes the repair, and the database (app.b026_work_guard) refuses that while the vendor's
 * current estimate isn't approved. A repair that stays open never changes status, so the same check is asked here by
 * closing it inside a savepoint that is always rolled back. A refusal reads the same as for a repair that closes.
 */
async function assertEstimateLetsClose(client: Client, orgId: string, ticketId: string) {
  await client.query("SAVEPOINT vendor_cost_estimate");
  try {
    await client.query("UPDATE maintenance_tickets SET status = 'closed'::ticket_status WHERE id = $1 AND org_id = $2", [ticketId, orgId]);
  } finally { await client.query("ROLLBACK TO SAVEPOINT vendor_cost_estimate"); }
}

export type CostChoice = {
  payer: string;
  /** Form text, read only for a split cost. */
  ownerPart?: string;
  /** What was saved when the page was opened: the payer, and the amount beside the button in minor units. */
  seenPayer: string;
  seenCost: string;
};

/**
 * MGT-218-AC1 to AC3: books the cost saved on the repair (what the vendor reported, unless staff changed it), once, for the payer
 * chosen beside the button. Refused when somebody changed the payer or the amount after the page was opened.
 */
export async function confirmVendorCost(session: Session, ticketId: string, jobId: string, choice: CostChoice) {
  session = await guardEffectiveSession(session, "tickets.update");
  assertStaff(session);
  assertPerm(session, "tickets.update");
  assertPerm(session, "exp.add");
  if (!isUuid(ticketId) || !isUuid(jobId)) throw new FlowError("errors.notFound");
  if (!(await orgVendorDispatchEnabled(session.orgId))) throw new FlowError("errors.forbidden");
  await svc(session.userId, async (client) => withEffectiveAuthority(client, session, "tickets.update", async () => {
    // The owner's month before the repair (lock order: owner-open-month.ts). Booking the cost takes it again.
    await lockOwnerMonths(client, session.orgId);
    await assertDispatchFlag(client, session.orgId);
    if (await vendorLinkEnabledOn(client, session.orgId)) {
      await lockTicketThenJobs(client, session.orgId, ticketId);
    }
    const job = await maybe<{
      id: string;
      vendor_name: string;
      vendor_contact_id: string | null;
      reported_cost: string | null;
      reported: boolean;
      /** The day of the vendor's report in Taipei. */
      reported_on: string;
    }>(
      client,
      `SELECT id::text, vendor_name, vendor_contact_id::text, reported_cost_minor::text AS reported_cost, reported_at IS NOT NULL AS reported,
              (reported_at AT TIME ZONE 'Asia/Taipei')::date::text AS reported_on
         FROM repair_vendor_jobs
        WHERE id = $1 AND ticket_id = $2 AND org_id = $3 AND active AND revoked_at IS NULL
        FOR UPDATE`,
      [jobId, ticketId, session.orgId],
    );
    if (!job || !job.reported || !job.reported_cost) throw new FlowError("errors.notFound");
    const ticket = await loadTicket(client, ticketId, session.orgId);
    // MGT-218-AC4: a reported cost can be confirmed until it is booked, also after the repair was closed. Never on a cancelled one.
    if (!ticket || !confirmableTicket(ticket.status)) throw new FlowError("errors.notFound");
    const existing = await maybe<{ id: string }>(
      client,
      `SELECT id::text FROM expenses
        WHERE org_id = $1 AND ticket_id = $2 AND status <> 'void'
        LIMIT 1`,
      [session.orgId, ticket.id],
    );
    if (existing) throw new FlowError("errors.expenseState");
    // Compared with the locked repair, whatever the page still showed.
    if (choice.seenPayer !== ticket.cost_bearer) throw new FlowError("errors.expensePayerChanged");
    const cost = ticket.final_cost_minor ?? job.reported_cost;
    if (choice.seenCost !== cost) throw new FlowError("errors.joinChanged");
    const amount = Number(cost), booking = repairCostBooking(choice.payer, amount, choice.ownerPart ?? "");
    // A repair that staff took up again stays open: only the cost is booked, its status and dates are left alone.
    const openAgain = openAgainAfterReport(ticket.status), nextStatus = openAgain ? ticket.status : "closed";
    if (openAgain) await assertEstimateLetsClose(client, session.orgId, ticket.id);
    const today = taipeiToday();
    // MGT-218-AC5: the cost keeps its real day. The report may have written an appointment still ahead into completed_on (vendorCompletedOn), so the earlier day counts.
    const incurredOn = ticket.completed_on && ticket.completed_on < job.reported_on ? ticket.completed_on : job.reported_on;
    const currency = (ticket.currency || ticket.property_currency).trim();
    const posted = await insertPostedRepairExpense(client, session, {
      propertyId: ticket.property_id,
      unitId: ticket.unit_id,
      ticketId: ticket.id,
      vendorName: job.vendor_name,
      vendorId: job.vendor_contact_id,
      description: ticket.title,
      currency,
      amountCents: booking.amount,
      incurredOn,
      billTo: booking.billTo,
    });
    await client.query(
      `UPDATE maintenance_tickets
          SET expense_id = $3::uuid,
              final_cost_minor = $4,
              currency = $5,
              cost_bearer = $9::cost_bearer,
              status = $6::ticket_status,
              completed_on = CASE WHEN $8 THEN completed_on ELSE COALESCE(completed_on, $7::date) END,
              resolved_at = CASE WHEN $8 THEN resolved_at ELSE coalesce(resolved_at, now()) END,
              closed_at = CASE WHEN $8 THEN closed_at ELSE coalesce(closed_at, now()) END
        WHERE id = $1 AND org_id = $2`,
      [ticket.id, session.orgId, posted.expenseId, amount, currency, nextStatus, vendorCompletedOn(ticket.scheduled_on, today), openAgain, choice.payer],
    );
    await client.query(
      `UPDATE repair_vendor_jobs
          SET confirmed_at = now(), confirmed_by = $4, expense_id = $3::uuid
        WHERE id = $1 AND org_id = $2`,
      [job.id, session.orgId, posted.expenseId, session.userId],
    );
    await noteStatus(client, session.orgId, ticket.id, session.userId, ticket.status, nextStatus);
    await writeAudit(
      session.orgId,
      session.userId,
      "repair_cost_confirm",
      { ticketId: ticket.id, jobId: job.id, expenseId: posted.expenseId, costMinor: amount, payer: choice.payer, bookedMinor: booking.amount },
      client,
    );
  }));
}

async function photoCount(ticketId: string, orgId: string) {
  const row = await svc(null, (client) =>
    maybe<{ n: string }>(client, `SELECT count(*)::text AS n FROM ticket_attachments WHERE ticket_id = $1 AND org_id = $2`, [
      ticketId,
      orgId,
    ]),
  );
  return Number(row?.n ?? 0);
}

export async function prepareVendorPhoto(
  token: string,
  input: { fileName: string; mime: string; size: number },
) {
  const job = await openJob(token);
  if (!job) throw new FlowError("errors.notFound");
  await assertVendorPhotosOpen(token);
  if (await vendorLinkEnabledForOrg(job.org_id)) {
    return svc(null, async (client) => {
      await lockedVendorLink(client, job, hashVendorToken(token));
      const meta = assertPhotoMeta(input);
      const count = await maybe<{ n: string }>(
        client,
        `SELECT count(*)::text AS n FROM ticket_attachments WHERE ticket_id = $1 AND org_id = $2`,
        [job.ticket_id, job.org_id],
      );
      if (Number(count?.n ?? 0) >= PHOTO_LIMIT) throw new FlowError("errors.photoLimit");
      const path = ticketPhotoPath(job.org_id, job.ticket_id, newPhotoFileId(), meta.mime);
      const signed = await signRepairUpload(path);
      return {
        path,
        token: signed.token,
        uploadUrl: signed.uploadUrl,
        uploadToken: issueVendorUploadGrant(hashVendorToken(token), job.ticket_id, path),
      };
    });
  }
  const meta = assertPhotoMeta(input);
  if ((await photoCount(job.ticket_id, job.org_id)) >= PHOTO_LIMIT) throw new FlowError("errors.photoLimit");
  const path = ticketPhotoPath(job.org_id, job.ticket_id, newPhotoFileId(), meta.mime);
  const signed = await signRepairUpload(path);
  return {
    path,
    token: signed.token,
    uploadUrl: signed.uploadUrl,
    uploadToken: issueVendorUploadGrant(hashVendorToken(token), job.ticket_id, path),
  };
}

async function lockVendorPhotoTicket(client: Client, job: OpenJob) {
  const ticket = await maybe<{ id: string }>(
    client,
    `SELECT id::text FROM maintenance_tickets WHERE id = $1 AND org_id = $2 FOR UPDATE`,
    [job.ticket_id, job.org_id],
  );
  if (!ticket) throw new FlowError("errors.notFound");
}

async function attachVendorPhoto(
  job: OpenJob,
  hash: string,
  input: { path: string; fileName: string; mime: string; size: number },
  enhanced: boolean,
) {
  const fileId = photoFileId(input.path);
  if (!fileId) throw new FlowError("errors.forbidden");
  return svc(null, async (client): Promise<string | { over: string }> => {
    await lockVendorPhotoTicket(client, job);
    const over = await refuseVendorUploadOn(client, hash, input.path);
    if (over !== null) return { over };
    if (enhanced || await vendorLinkEnabledOn(client, job.org_id)) {
      await lockedVendorLink(client, job, hash);
    }
    const still = await maybe<{ job_id: string }>(client, `SELECT job_id::text FROM app.open_vendor_job($1)`, [hash]);
    if (!still || still.job_id !== job.job_id) throw new FlowError("errors.notFound");
    const existing = await maybe<{ id: string }>(
      client,
      `SELECT a.id::text
         FROM ticket_attachments a
         JOIN files f ON f.id = a.file_id
        WHERE a.ticket_id = $1 AND a.org_id = $2 AND f.storage_path = $3`,
      [job.ticket_id, job.org_id, input.path],
    );
    if (existing) return existing.id;
    const count = await maybe<{ n: string }>(
      client,
      `SELECT count(*)::text AS n FROM ticket_attachments WHERE ticket_id = $1`,
      [job.ticket_id],
    );
    if (Number(count?.n ?? 0) >= PHOTO_LIMIT) throw new FlowError("errors.photoLimit");
    await client.query(
      `INSERT INTO files (id, org_id, storage_bucket, storage_path, file_name, mime_type, size_bytes)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [fileId, job.org_id, PHOTO_BUCKET, input.path, input.fileName, input.mime, input.size],
    );
    const attachment = await maybe<{ id: string }>(
      client,
      `INSERT INTO ticket_attachments (org_id, ticket_id, file_id, is_internal, vendor_job_id)
       VALUES ($1,$2,$3,false,$4) RETURNING id::text`,
      [job.org_id, job.ticket_id, fileId, job.job_id],
    );
    if (!attachment) throw new FlowError("errors.generic");
    await recordStoredFileUsage(client, job.org_id, fileId);
    return attachment.id;
  });
}

const DISCARD = new Set(["errors.photoLimit", "errors.photoType", "errors.photoSize", "errors.photoStorage", "errors.photoHeic"]);

export async function confirmVendorPhoto(
  token: string,
  input: { path: string; fileName: string; mime: string; size: number; uploadToken: string },
  deps?: { remove?: typeof removeRepairObject },
) {
  const job = await openJob(token);
  if (!job) throw new FlowError("errors.notFound");
  const enhanced = await vendorLinkEnabledForOrg(job.org_id);
  const hash = hashVendorToken(token);
  // VEN-29-AC4a: reported from another page meanwhile. This page then says so; nothing of the file is kept.
  if (isTicketPhotoPath(input.path, job.org_id, job.ticket_id) && vendorUploadGrantMatches(hash, job.ticket_id, input.path, input.uploadToken ?? "")) {
    await refuseVendorUpload(hash, input.path);
  }
  if (enhanced) {
    await svc(null, (client) => lockedVendorLink(client, job, hash));
  }
  if (!isTicketPhotoPath(input.path, job.org_id, job.ticket_id)) throw new FlowError("errors.forbidden");
  if (!vendorUploadGrantMatches(hash, job.ticket_id, input.path, input.uploadToken ?? "")) {
    throw new FlowError("errors.forbidden");
  }
  try {
    const meta = assertPhotoMeta({ fileName: input.fileName, mime: input.mime, size: input.size });
    const stored = await inspectRepairObject(input.path);
    const accepted = acceptPhotoObject({ size: stored.size, mime: stored.mime, header: stored.header }, meta.mime);
    const attached = await attachVendorPhoto(job, hash, {
      path: input.path,
      fileName: meta.fileName,
      mime: accepted.mime,
      size: accepted.size,
    }, enhanced);
    return typeof attached === "string" ? attached : await discardVendorUpload(attached.over, input.path);
  } catch (error) {
    if (error instanceof FlowError && DISCARD.has(error.key)) {
      if (vendorUploadGrantMatches(hash, job.ticket_id, input.path, input.uploadToken ?? "")) {
        const existingId = await svc(null, async (client) => {
          await lockVendorPhotoTicket(client, job);
          if (enhanced || await vendorLinkEnabledOn(client, job.org_id)) {
            await lockedVendorLink(client, job, hash);
          }
          const reference = await maybe<{ id: string | null }>(
            client,
            `SELECT a.id::text
               FROM files f
               LEFT JOIN ticket_attachments a ON a.file_id = f.id
              WHERE f.storage_path = $1
              ORDER BY a.id NULLS LAST
              LIMIT 1`,
            [input.path],
          );
          if (reference) return reference.id;
          await (deps?.remove ?? removeRepairObject)(input.path);
          return null;
        });
        if (existingId) return existingId;
      }
    }
    throw error;
  }
}

/** Authorize and deliver private bytes in one transaction; never issue a storage URL. */
export async function streamVendorPhoto(token: string, attachmentId: string) {
  try {
    if (!isUuid(attachmentId)) return null;
    const job = await openJob(token);
    if (!job) return null;
    return await svc(null, async (client) => {
      if (!(await vendorLinkEnabledOn(client, job.org_id))) return null;
      await lockTicketThenJobs(client, job.org_id, job.ticket_id);
      const row = await maybe<LinkState & { status: string; path: string }>(
        client,
        `SELECT j.active, j.revoked_at::text, j.expires_at::text, t.status::text,
                f.storage_path AS path
           FROM repair_vendor_jobs j
           JOIN maintenance_tickets t ON t.id = j.ticket_id AND t.org_id = j.org_id
           JOIN ticket_attachments a ON a.ticket_id = t.id AND a.org_id = t.org_id
           JOIN files f ON f.id = a.file_id AND f.org_id = a.org_id
          WHERE j.id = $1 AND j.org_id = $2 AND j.ticket_id = $3 AND j.token_hash = $4
            AND j.vendor_contact_id = t.assigned_vendor_contact_id
            AND a.id = $5 AND NOT a.is_internal
            AND j.scope = 'case_collaboration' AND j.sharing_approved_at IS NOT NULL
            AND app.b097_photos_open(j.id) AND (a.vendor_job_id = j.id OR EXISTS (
              SELECT 1 FROM repair_vendor_job_shared_photos s
               WHERE s.org_id = a.org_id AND s.job_id = j.id AND s.attachment_id = a.id))
            AND (a.vendor_job_id IS NULL OR a.vendor_job_id = j.id)
            AND f.storage_bucket = $6 AND app.vendor_dispatch_enabled(j.org_id)`,
        [job.job_id, job.org_id, job.ticket_id, hashVendorToken(token), attachmentId, PHOTO_BUCKET],
      );
      if (!row || !isTicketPhotoPath(row.path, job.org_id, job.ticket_id)) return null;
      const valid = () => vendorLinkCapability({
        ticketStatus: row.status, active: row.active, revokedAt: row.revoked_at,
        expiresAt: row.expires_at, now: new Date(),
      }) !== "invalid";
      if (!valid()) return null;
      const bytes = await downloadRepairObject(row.path);
      const contentType = sniffPhotoMime(bytes);
      if (!contentType || !valid()) return null;
      return { bytes, contentType };
    });
  } catch {
    return null;
  }
}

export const openVendorPhoto = streamVendorPhoto;
