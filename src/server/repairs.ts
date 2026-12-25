import { recordStoredFileUsage } from './usage-events';
import { guardEffectiveSession, withEffectiveAuthority } from "@/server/b017-custom-role-governance";
import { assertCustomAuthorityOn } from "./b017-custom-role-governance";
import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { brandV3ReadForOrg } from "./brand-v3";
import { maybe, one, svc, tx } from "./db";
import { FlowError } from "./errors";
import { taipeiToday } from "./money";
import { can, canTicketPhotos, assertPerm } from "./perms";
import { admitTicketArchiveAncestry } from "./record-archive-admission";
import { assertCurrentArchiveCaller } from "./record-archive-caller";
import {
  PHOTO_BUCKET,
  PHOTO_LIMIT,
  acceptPhotoObject,
  assertCostBearer,
  assertPhotoMeta,
  assertTicketStatus,
  cleanVendorName,
  completionDate,
  datesInOrder,
  expenseLinkPlan,
  liveExpenseId,
  REPAIR_EXPENSE_STATUS,
  isTicketPhotoPath,
  isUuid,
  parseOptionalDate,
  parseOptionalMoney,
  photoFileId,
  tenantCancelAllowed,
} from "./repair-rules";
import { BOOKED_STATUSES } from "./repair-cost-rules";
import { keepNewerRepairFields, oneLine, type RepairFields } from "./repair-seen-rules";
import type { Session } from "./types";
import { requireOrgScope } from "./org-guard";

export type RepairInput = {
  status: string;
  note: string;
  internal: boolean;
  vendorName?: string;
  estimated: string;
  finalCost: string;
  costBearer: string;
  scheduledOn: string;
  completedOn: string;
  postExpense: boolean;
  /** What the page showed. Without it every field counts as chosen. */
  seen?: Partial<RepairFields> | null;
};

type TicketRow = {
  id: string;
  org_id: string;
  property_id: string;
  unit_id: string | null;
  title: string;
  status: string;
  currency: string | null;
  property_currency: string;
  vendor_name: string | null;
  estimated_cost_minor: string | null;
  final_cost_minor: string | null;
  cost_bearer: string;
  scheduled_on: string | null;
  completed_on: string | null;
  expense_id: string | null;
  assigned_vendor_contact_id: string | null;
};

function assertTicketActor(session: Session) {
  if (session.kind === "staff") {
    assertPerm(session, "tickets.update");
    return;
  }
  if (session.kind !== "tenant") throw new FlowError("errors.forbidden");
}

type StoredFields = Pick<TicketRow, "status" | "vendor_name" | "estimated_cost_minor" | "final_cost_minor" | "cost_bearer" | "scheduled_on" | "completed_on">;
const minor = (value: string | null) => value === null ? null : Number(value);
const storedFields = (row: StoredFields): RepairFields => ({ status: row.status, vendorName: oneLine(row.vendor_name ?? ""), estimated: minor(row.estimated_cost_minor),
  finalCost: minor(row.final_cost_minor), costBearer: row.cost_bearer, scheduledOn: row.scheduled_on, completedOn: row.completed_on });

async function loadTicket(client: Client, ticketId: string, orgId: string) {
  if (!isUuid(ticketId)) return null;
  return maybe<TicketRow>(
    client,
    `SELECT t.id::text, t.org_id::text, t.property_id::text, t.unit_id::text, t.title, t.status::text,
            t.currency, p.currency AS property_currency, t.vendor_name,
            t.estimated_cost_minor::text, t.final_cost_minor::text, t.cost_bearer::text,
            t.scheduled_on::text, t.completed_on::text, t.expense_id::text,
            t.assigned_vendor_contact_id::text
       FROM maintenance_tickets t
       JOIN properties p ON p.id = t.property_id
      WHERE t.id = $1 AND t.org_id = $2
      FOR UPDATE OF t`,
    [ticketId, orgId],
  );
}

async function openDay(client: Client, orgId: string) {
  const closed = await maybe<{ m: string | null }>(
    client,
    `SELECT max(period_month)::text AS m FROM month_closes WHERE org_id = $1`,
    [orgId],
  );
  const today = taipeiToday();
  if (!closed?.m) return today;
  const closedMonth = closed.m.slice(0, 7);
  if (today.slice(0, 7) > closedMonth) return today;
  const [year, month] = closedMonth.split("-").map(Number);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return `${nextYear}-${String(nextMonth).padStart(2, "0")}-01`;
}

function incurredOn(preferred: string | null, firstOpen: string) {
  const day = preferred || firstOpen;
  return day.slice(0, 7) < firstOpen.slice(0, 7) ? firstOpen : day;
}

async function insertTimeline(
  client: Client,
  input: {
    orgId: string;
    ticketId: string;
    userId: string;
    body: string | null;
    internal: boolean;
    statusFrom: string | null;
    statusTo: string | null;
  },
) {
  if (!input.body && !input.statusTo) return;
  await client.query(
    `INSERT INTO ticket_comments (org_id, ticket_id, author_user_id, body, is_internal, status_from, status_to)
     VALUES ($1,$2,$3,$4,$5,$6::ticket_status,$7::ticket_status)`,
    [input.orgId, input.ticketId, input.userId, input.body, input.internal, input.statusFrom, input.statusTo],
  );
}

/** Saves the record. Returns the draft expense this save made, or null. */
export async function saveRepairRecord(session: Session, ticketId: string, input: RepairInput): Promise<string | null> {
  session = await guardEffectiveSession(session, "tickets.update");
  assertPerm(session, "tickets.update");
  assertTicketStatus(input.status);
  assertCostBearer(input.costBearer || "undecided");
  const typed: RepairFields = {
    status: input.status, vendorName: cleanVendorName(input.vendorName ?? ""), estimated: parseOptionalMoney(input.estimated), finalCost: parseOptionalMoney(input.finalCost),
    costBearer: input.costBearer || "undecided", scheduledOn: parseOptionalDate(input.scheduledOn), completedOn: parseOptionalDate(input.completedOn),
  };
  const seen = input.seen ?? null;
  if (!seen) datesInOrder(typed.scheduledOn, completionDate(typed.status, typed.completedOn, taipeiToday()));
  /** What this save stores on top of `row`. */
  const onTopOf = (row: StoredFields) => seen ? keepNewerRepairFields(typed, seen, storedFields(row)) : { fields: typed, touched: null, clash: false };
  const typedNote = input.note.trim() || null;
  if (input.postExpense && !can(session, "exp.add")) throw new FlowError("errors.forbidden");

  return tx(session.userId, async (client) => withEffectiveAuthority(client, session, "tickets.update", async () => {
    const prior = await maybe<StoredFields>(client,
      `SELECT status::text, scheduled_on::text, vendor_name, estimated_cost_minor::text, final_cost_minor::text, cost_bearer::text, completed_on::text FROM maintenance_tickets WHERE id=$1 AND org_id=$2`,[ticketId,session.orgId]);
    if (!prior) throw new FlowError("errors.notFound");
    const operative = (row:StoredFields) => {
      const { fields: { status, scheduledOn, vendorName }, touched } = onTopOf(row);
      return Boolean((status!==row.status && !["resolved","closed","cancelled"].includes(status)) || (scheduledOn && scheduledOn!==row.scheduled_on) || ((!touched || touched.has("vendorName")) && vendorName && vendorName!==(row.vendor_name ?? "")));
    };
    const admitted = operative(prior);
    if (admitted) await admitTicketArchiveAncestry(client,session.orgId,ticketId);
    if (admitted) await assertCurrentArchiveCaller(client,session);
    const ticket = await loadTicket(client, ticketId, session.orgId);
    await assertCustomAuthorityOn(client, session, "tickets.update");
    if (input.postExpense) await assertCustomAuthorityOn(client, session, "exp.add");
    if (admitted) await assertCurrentArchiveCaller(client,session);
    if (!ticket) throw new FlowError("errors.notFound");
    // Decided on the locked repair, whatever the page still showed.
    const { fields, touched, clash } = onTopOf(ticket), stored = storedFields(ticket);
    const changed = () => new FlowError("errors.repairChanged");
    if (clash) throw changed();
    // An expense is made only from the cost and the payer that stood on the page.
    if (seen && input.postExpense && (["finalCost", "costBearer"] as const).some(key => key in seen && stored[key] !== seen[key] && stored[key] !== typed[key])) throw changed();
    if (!admitted && operative(ticket)) throw new FlowError("errors.notFound");
    const { status, estimated, scheduledOn } = fields;
    const datesChosen = !touched || touched.has("status") || touched.has("completedOn");
    const completedOn = datesChosen ? completionDate(status, fields.completedOn, taipeiToday()) : fields.completedOn;
    if (seen && touched && (datesChosen || touched.has("scheduledOn")) && scheduledOn && completedOn && completedOn < scheduledOn) {
      if (stored.scheduledOn !== seen.scheduledOn || stored.completedOn !== seen.completedOn) throw changed();
      datesInOrder(scheduledOn, completedOn);
    }
    const linked = ticket.expense_id
      ? await maybe<{ id: string; status: string }>(
          client,
          `SELECT id::text, status::text FROM expenses WHERE id = $1 AND org_id = $2`,
          [ticket.expense_id, session.orgId],
        )
      : null;
    const existing = liveExpenseId(linked) ? linked
      : await maybe<{ id: string; status: string }>(
          client,
          `SELECT id::text, status::text FROM expenses
            WHERE org_id = $1 AND ticket_id = $2 AND status <> 'void'
            ORDER BY created_at
            LIMIT 1`,
          [session.orgId, ticket.id],
        );
    const existingExpense = existing?.id ?? null;
    // MGT-218-AC5: while the cost is booked, repair and expense say the same payer and cost, whatever the form sends.
    const booked = existing && BOOKED_STATUSES.includes(existing.status);
    // Booked since the page was opened: a cost or payer typed there is refused, not dropped without a word.
    if (booked && touched && (["finalCost", "costBearer"] as const).some(key => touched.has(key) && typed[key] !== stored[key])) throw changed();
    const finalCost = booked ? stored.finalCost : fields.finalCost;
    const link = expenseLinkPlan({
      post: input.postExpense,
      finalMinor: finalCost,
      expenseId: existingExpense,
      canPost: can(session, "exp.add"),
    });
    const bearer = booked ? ticket.cost_bearer : fields.costBearer;
    // Someone must pay it before it becomes an expense. Otherwise it would reach no report and no bill.
    if (link === "create" && bearer === "undecided") throw new FlowError("errors.expensePayer");

    // MGT-116 / MGT-150: v3 assignment belongs to dispatch. Only v2 assigns by display name.
    const brandV3 = await brandV3ReadForOrg(ticket.org_id, undefined, orgId =>
      one<{ v2: unknown; v3: unknown }>(client,
        `SELECT feature_flags -> 'brand_v2' AS v2, feature_flags -> 'brand_v3' AS v3
           FROM organizations WHERE id = $1`, [orgId]),
    );
    let vendorId = ticket.assigned_vendor_contact_id;
    const vendorName = touched && !touched.has("vendorName") ? ticket.vendor_name : fields.vendorName;
    if (!brandV3 && (!touched || touched.has("vendorName"))) {
      const matchedVendor = vendorName
        ? await maybe<{ id: string }>(
            client,
            `SELECT id::text FROM contacts
              WHERE org_id = $1 AND is_vendor AND NOT is_tenant AND NOT is_owner AND archived_at IS NULL AND display_name = $2
              ORDER BY created_at
              LIMIT 1`,
            [session.orgId, vendorName],
          )
        : null;
      vendorId = vendorName ? matchedVendor?.id ?? ticket.assigned_vendor_contact_id : null;
    }
    const currency = estimated !== null || finalCost !== null ? ticket.property_currency : ticket.currency;

    if (vendorId !== ticket.assigned_vendor_contact_id) {
      // Resolve lazily because vendor-repair also uses the photo helpers in this module.
      const { vendorLinkEnabledForOrg } = await import("./vendor-repair");
      const enhanced = await vendorLinkEnabledForOrg(session.orgId);
      await client.query(
        `SELECT set_config('app.vendor_link_reassignment', $1, true)`,
        [enhanced ? "on" : "off"],
      );
    }

    await client.query(
      `UPDATE maintenance_tickets
          SET status = $3::ticket_status,
              vendor_name = $4,
              assigned_vendor_contact_id = $5::uuid,
              estimated_cost_minor = $6,
              final_cost_minor = $7,
              currency = $8,
              cost_bearer = $9::cost_bearer,
              scheduled_on = $10::date,
              completed_on = $11::date,
              resolved_at = CASE
                WHEN $3::ticket_status IN ('resolved','closed') THEN coalesce(resolved_at, now())
                ELSE resolved_at END,
              closed_at = CASE
                WHEN $3::ticket_status = 'closed' THEN coalesce(closed_at, now())
                ELSE closed_at END
        WHERE id = $1 AND org_id = $2`,
      [
        ticket.id,
        session.orgId,
        status,
        brandV3 && input.vendorName === undefined ? ticket.vendor_name : vendorName,
        vendorId,
        estimated,
        finalCost,
        currency,
        bearer,
        scheduledOn,
        completedOn,
      ],
    );

    const statusChanged = status !== ticket.status;
    // A double tap saves the form twice: the same note by the same person stays one entry. The repair is locked, so the first is visible here.
    const again = typedNote && (input.internal || !statusChanged) && await maybe(client,
      `SELECT 1 FROM ticket_comments WHERE org_id=$1 AND ticket_id=$2 AND author_user_id=$3 AND body=$4 AND is_internal=$5
         AND created_at > clock_timestamp() - interval '1 minute' LIMIT 1`, [session.orgId, ticket.id, session.userId, typedNote, input.internal]);
    const note = again ? null : typedNote;
    if (statusChanged) {
      await insertTimeline(client, {
        orgId: session.orgId,
        ticketId: ticket.id,
        userId: session.userId,
        body: input.internal ? null : note,
        internal: false,
        statusFrom: ticket.status,
        statusTo: status,
      });
    }
    if (note && (input.internal || !statusChanged)) {
      await insertTimeline(client, {
        orgId: session.orgId,
        ticketId: ticket.id,
        userId: session.userId,
        body: note,
        internal: input.internal,
        statusFrom: null,
        statusTo: null,
      });
    }

    if (link === "skip") { if(admitted)await assertCurrentArchiveCaller(client,session); return null; }
    if (link === "keep") {
      if (existingExpense && existingExpense !== ticket.expense_id) {
        await client.query(`UPDATE maintenance_tickets SET expense_id = $2 WHERE id = $1 AND org_id = $3`, [
          ticket.id,
          existingExpense,
          session.orgId,
        ]);
      }
      if(admitted)await assertCurrentArchiveCaller(client,session);
      return null;
    }

    const day = incurredOn(completedOn || scheduledOn, await openDay(client, session.orgId));
    const expense = await one<{ id: string }>(
      client,
      `INSERT INTO expenses (
         org_id, property_id, unit_id, ticket_id, vendor_contact_id,
         category, description, currency, amount_minor, incurred_on,
         paid_by, bill_to, status, created_by
       ) VALUES (
         $1,$2,$3,$4,$5,
         'repair',$6,$7,$8,$9::date,
         'manager_firm',$10::cost_bearer,$11::expense_status,$12
       ) RETURNING id`,
      [
        session.orgId,
        ticket.property_id,
        ticket.unit_id,
        ticket.id,
        vendorId,
        ticket.title,
        currency || ticket.property_currency,
        finalCost,
        day,
        bearer,
        REPAIR_EXPENSE_STATUS,
        session.userId,
      ],
    );
    await client.query(`UPDATE maintenance_tickets SET expense_id = $2 WHERE id = $1 AND org_id = $3`, [
      ticket.id,
      expense.id,
      session.orgId,
    ]);
    if(admitted)await assertCurrentArchiveCaller(client,session);
    return expense.id;
  }), requireOrgScope(session));
}

export async function addTicketComment(session: Session, ticketId: string, body: string, internal: boolean) {
  session = await guardEffectiveSession(session, "tickets.update");
  const note = body.trim();
  if (!note) throw new FlowError("errors.required");
  if (internal && session.kind !== "staff") throw new FlowError("errors.forbidden");
  assertTicketActor(session);
  if (!isUuid(ticketId)) throw new FlowError("errors.notFound");
  await tx(session.userId, async (client) => withEffectiveAuthority(client, session, "tickets.update", async () => {
    await assertCustomAuthorityOn(client, session, "tickets.update");
    const ticket = await maybe<{ id: string; org_id: string }>(
      client,
      `SELECT id::text, org_id::text FROM maintenance_tickets WHERE id = $1 AND org_id = $2`,
      [ticketId, session.orgId],
    );
    if (!ticket) throw new FlowError("errors.notFound");
    await insertTimeline(client, {
      orgId: ticket.org_id,
      ticketId: ticket.id,
      userId: session.userId,
      body: note,
      internal: session.kind === "staff" && internal,
      statusFrom: null,
      statusTo: null,
    });
  }), requireOrgScope(session));
}

export async function findRepairPhoto(session: Session, ticketId: string, path: string) {
  session = await guardEffectiveSession(session, "tickets.update");
  assertTicketActor(session);
  if (session.customRole && session.kind === "staff" && !canTicketPhotos(session)) throw new FlowError("errors.forbidden");
  if (!isUuid(ticketId)) return null;
  return tx(session.userId, async (client) => withEffectiveAuthority(client, session, "tickets.update", async () => {
    await assertCustomAuthorityOn(client, session, "tickets.update", true);
    const ticket = await maybe<{ id: string; org_id: string }>(
      client,
      `SELECT id::text, org_id::text FROM maintenance_tickets WHERE id = $1 AND org_id = $2`,
      [ticketId, session.orgId],
    );
    if (!ticket || !isTicketPhotoPath(path, ticket.org_id, ticket.id)) return null;
    const existing = await maybe<{ id: string }>(
      client,
      `SELECT a.id::text
         FROM ticket_attachments a
         JOIN files f ON f.id = a.file_id
        WHERE a.ticket_id = $1 AND f.storage_path = $2 AND f.storage_bucket = $3`,
      [ticket.id, path, PHOTO_BUCKET],
    );
    return existing?.id ?? null;
  }), requireOrgScope(session));
}

export async function repairPhotoTarget(session: Session, ticketId: string) {
  session = await guardEffectiveSession(session, "tickets.update");
  assertTicketActor(session);
  if (session.customRole && session.kind === "staff" && !canTicketPhotos(session)) throw new FlowError("errors.forbidden");
  if (!isUuid(ticketId)) return null;
  return tx(session.userId, async (client) =>
    withEffectiveAuthority(client, session, "tickets.update", async () => { await assertCustomAuthorityOn(client, session, "tickets.update", true); return maybe<{ org_id: string; count: string }>(
      client,
      `SELECT t.org_id::text,
              (SELECT count(*)::text FROM ticket_attachments a WHERE a.ticket_id = t.id) AS count
         FROM maintenance_tickets t
        WHERE t.id = $1 AND t.org_id = $2`,
      [ticketId, session.orgId],
    ); }), requireOrgScope(session),
  );
}

/**
 * Inserts the files and ticket_attachments rows for an object that is already
 * in ticket-photos-private. The image stays in that bucket. This does not write
 * ticket_attachments.content.
 */
export async function attachRepairPhoto(
  session: Session,
  input: {
    ticketId: string;
    path: string;
    fileName: string;
    mime: string;
    storedMime: string;
    size: number;
    internal: boolean;
    header: Uint8Array;
  },
) {
  session = await guardEffectiveSession(session, "tickets.update");
  assertTicketActor(session);
  if (session.customRole && session.kind === "staff" && !canTicketPhotos(session)) throw new FlowError("errors.forbidden");
  if (input.internal && session.kind !== "staff") throw new FlowError("errors.forbidden");
  const meta = assertPhotoMeta(input);
  const accepted = acceptPhotoObject({ size: input.size, mime: input.storedMime, header: input.header }, meta.mime);
  if (!isUuid(input.ticketId)) throw new FlowError("errors.notFound");
  const fileId = photoFileId(input.path);
  if (!fileId) throw new FlowError("errors.forbidden");

  return tx(session.userId, async (client) => withEffectiveAuthority(client, session, "tickets.update", async () => {
    await assertCustomAuthorityOn(client, session, "tickets.update", true);
    const ticket = await maybe<{ id: string; org_id: string }>(
      client,
      `SELECT id::text, org_id::text FROM maintenance_tickets WHERE id = $1 AND org_id = $2`,
      [input.ticketId, session.orgId],
    );
    if (!ticket) throw new FlowError("errors.notFound");
    if (!isTicketPhotoPath(input.path, ticket.org_id, ticket.id)) throw new FlowError("errors.forbidden");

    const existing = await maybe<{ id: string }>(
      client,
      `SELECT a.id::text
         FROM ticket_attachments a
         JOIN files f ON f.id = a.file_id
        WHERE a.ticket_id = $1 AND f.storage_path = $2 AND f.storage_bucket = $3`,
      [ticket.id, input.path, PHOTO_BUCKET],
    );
    if (existing) return existing.id;

    const count = await one<{ n: string }>(
      client,
      `SELECT count(*)::text AS n FROM ticket_attachments WHERE ticket_id = $1`,
      [ticket.id],
    );
    if (Number(count.n) >= PHOTO_LIMIT) throw new FlowError("errors.photoLimit");

    await client.query(
      `INSERT INTO files (id, org_id, storage_bucket, storage_path, file_name, mime_type, size_bytes, uploaded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [fileId, ticket.org_id, PHOTO_BUCKET, input.path, meta.fileName, accepted.mime, accepted.size, session.userId],
    );
    const attachment = await one<{ id: string }>(
      client,
      `INSERT INTO ticket_attachments (org_id, ticket_id, file_id, is_internal)
       VALUES ($1,$2,$3,$4) RETURNING id::text`,
      [ticket.org_id, ticket.id, fileId, session.kind === "staff" && input.internal],
    );
    await recordStoredFileUsage(client, ticket.org_id, fileId);
    return attachment.id;
  }), requireOrgScope(session));
}

export function newPhotoFileId() {
  return randomUUID();
}

/**
 * A tenant cancels only while the ticket is still 新進.
 * Any later status tells them to contact the management company.
 */
export async function cancelTenantRepair(session: Session, ticketId: string) {
  session = await guardEffectiveSession(session, "tickets.update");
  if (session.kind !== "tenant") throw new FlowError("errors.forbidden");
  if (!isUuid(ticketId)) throw new FlowError("errors.notFound");
  const visible = await tx(session.userId, async (client) =>
    withEffectiveAuthority(client, session, "tickets.update", async () => { await assertCustomAuthorityOn(client, session, "tickets.update"); return maybe<{ status: string }>(
      client,
      `SELECT status::text FROM maintenance_tickets WHERE id = $1 AND org_id = $2`,
      [ticketId, session.orgId],
    ); }), requireOrgScope(session),
  );
  if (!visible) throw new FlowError("errors.notFound");
  if (!tenantCancelAllowed(visible.status)) throw new FlowError("errors.repairCancelLocked");
  await svc(session.userId, async (client) => withEffectiveAuthority(client, session, "tickets.update", async () => {
    await assertCustomAuthorityOn(client, session, "tickets.update");
    await client.query(
      `SELECT id FROM maintenance_tickets WHERE id = $1 AND org_id = $2 FOR UPDATE`,
      [ticketId, session.orgId],
    );
    const updated = await client.query(
      `UPDATE maintenance_tickets SET status = 'cancelled', updated_at = now()
        WHERE id = $1 AND org_id = $2 AND status = 'open'`,
      [ticketId, session.orgId],
    );
    if (updated.rowCount !== 1) throw new FlowError("errors.repairCancelLocked");
    await client.query(
      `INSERT INTO ticket_comments (org_id, ticket_id, author_user_id, status_from, status_to)
       VALUES ($1,$2,$3,'open'::ticket_status,'cancelled'::ticket_status)`,
      [session.orgId, ticketId, session.userId],
    );
  }));
}

/** The stored photo, if this session is allowed to see the attachment. */
export async function readRepairPhoto(session: Session, attachmentId: string) {
  session = await guardEffectiveSession(session, "tickets.update");
  assertTicketActor(session);
  if (session.customRole && session.kind === "staff" && !canTicketPhotos(session)) throw new FlowError("errors.forbidden");
  if (!isUuid(attachmentId)) return null;
  return tx(session.userId, async (client) =>
    withEffectiveAuthority(client, session, "tickets.update", async () => { await assertCustomAuthorityOn(client, session, "tickets.update", true); return maybe<{ name: string; mime: string | null; path: string; ticket_id: string }>(
      client,
      `SELECT f.file_name AS name, f.mime_type AS mime, f.storage_path AS path, a.ticket_id::text
         FROM ticket_attachments a
         JOIN files f ON f.id = a.file_id
        WHERE a.id = $1 AND a.org_id = $2`,
      [attachmentId, session.orgId],
    ); }), requireOrgScope(session),
  );
}
