import { publicSiteOrigin } from "./signup-gotrue";
import { query, svc } from "./db";
import { logServerError } from "./errors";
import { MAIL_RECIPIENT_REFUSED, mailReady, replyToAddress, sendMail, type MailMessage, type MailResult } from "./mail";
import {
  contactMethod,
  formatMailAmount,
  formatMailDate,
  formatMailMonth,
  leaseAdminMail,
  leaseTenantMail,
  overdueAdminMail,
  overdueTenantMail,
  spaceLabel,
} from "./mail-copy";
import { localReminderDate, reminderClock, type ReminderClock } from "./reminder-foundation";
import * as v3Copy from "./b129-reminder-copy";

export const LEASE_THRESHOLDS = [60, 30, 7] as const;
export const OVERDUE_ADMIN_THRESHOLDS = [1, 7] as const;

export type ReminderKind = "lease_expiry_admin" | "lease_expiry_tenant" | "rent_overdue_admin" | "rent_overdue_tenant";

export type ReminderPlan = {
  orgId: string;
  kind: ReminderKind;
  targetId: string;
  threshold: number;
  messages: (MailMessage & { contactId?: string })[];
};

export type Person = { name: string; email: string; contactId?: string };

export function taipeiToday(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function daysUntil(later: string, earlier: string) {
  const end = Date.parse(`${later.slice(0, 10)}T00:00:00Z`);
  const start = Date.parse(`${earlier.slice(0, 10)}T00:00:00Z`);
  return Math.round((end - start) / 86_400_000);
}

export function readMemberPrefs(value: unknown) {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    leaseExpiry: record.lease_expiry !== false && record.lease_expiry !== "false",
    rentOverdue: record.rent_overdue !== false && record.rent_overdue !== "false",
  };
}

export function readTenantToggles(settings: unknown) {
  const record = settings && typeof settings === "object" ? (settings as Record<string, unknown>) : {};
  return {
    leaseExpiry: record.email_tenant_lease_expiry !== false && record.email_tenant_lease_expiry !== "false",
    rentOverdue: record.email_tenant_rent_overdue !== false && record.email_tenant_rent_overdue !== "false",
  };
}

function people(value: unknown): Person[] {
  const rows = Array.isArray(value) ? value : [];
  const seen = new Set<string>();
  const out: Person[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const email = String((row as { email?: string }).email ?? "").trim();
    const key = email.toLowerCase();
    if (!email || seen.has(key)) continue;
    seen.add(key);
    const name = String((row as { name?: string }).name ?? "").trim() || "租客";
    const contactId = (row as { contactId?: string }).contactId;
    out.push({ name, email, ...(contactId ? { contactId } : {}) });
  }
  return out;
}

export type LeaseReminderInput = {
  /** Trusted effective flag, derived from the loader row's raw organization flags. */
  brandV3?: boolean;
  orgId: string;
  leaseId: string;
  environment: string;
  status: string;
  renewalStatus: string;
  startDate: string;
  endDate: string | null;
  rentMinor: number | string;
  orgName: string;
  contactEmail: string | null;
  contactPhone: string | null;
  settings: unknown;
  propertyName: string;
  address: string;
  unitLabel: string | null;
  roomLabel: string | null;
  ownerName: string | null;
  tenants: unknown;
  staff: { name: string; email: string; prefs: unknown }[];
  origin: string;
  /** Today in the organization's own time zone (QA B010 L3); `today` is only a fallback. */
  orgToday?: string | null;
};

export function planLeaseReminders(row: LeaseReminderInput, today: string): ReminderPlan[] {
  if (row.environment !== "live" || row.status !== "active" || row.renewalStatus === "renewed" || !row.endDate) return [];
  const days = daysUntil(row.endDate, row.orgToday || today);
  if (days !== 60 && days !== 30 && days !== 7) return [];
  const space = spaceLabel(row.unitLabel, row.roomLabel);
  const tenants = people(row.tenants);
  const tenantName = tenants[0]?.name || "租客";
  const owner = (row.ownerName ?? "").trim() || "屋主";
  const replyTo = replyToAddress(row.contactEmail);
  const plans: ReminderPlan[] = [];
  const adminMessages: MailMessage[] = [];
  for (const member of row.staff) {
    const email = member.email.trim();
    if (!email || !readMemberPrefs(member.prefs).leaseExpiry) continue;
    const rendered = (row.brandV3 ? v3Copy.leaseAdminMail : leaseAdminMail)({
      name: member.name.trim() || "管理員",
      days,
      property: row.propertyName,
      space,
      tenant: tenantName,
      owner,
      start: formatMailDate(row.startDate),
      end: formatMailDate(row.endDate),
      rent: formatMailAmount(row.rentMinor),
      url: `${row.origin}/m/leases/${row.leaseId}`,
    });
    adminMessages.push({ to: email, subject: rendered.subject, text: rendered.text, html: rendered.html, replyTo });
  }
  if (adminMessages.length) {
    plans.push({ orgId: row.orgId, kind: "lease_expiry_admin", targetId: row.leaseId, threshold: days, messages: adminMessages });
  }
  // B-129: the approved personal action switch + LINE/Email claim owner are not in
  // this checkout. Never send v3 tenant mail via the legacy company-only switch.
  // Pure tenant plans below are staged for the B-120/B-037 integration, not sent here.
  if (!row.brandV3 && days === 30 && readTenantToggles(row.settings).leaseExpiry) {
    const contact = contactMethod(row.contactEmail, row.contactPhone);
    const messages: MailMessage[] = tenants.map((tenant) => {
      const rendered = leaseTenantMail({
        name: tenant.name,
        address: row.address || row.propertyName,
        space,
        end: formatMailDate(row.endDate || ""),
        company: row.orgName,
        contact,
        url: `${row.origin}/t/lease`,
      });
      return { to: tenant.email, ...(tenant.contactId ? { contactId: tenant.contactId } : {}), subject: rendered.subject, text: rendered.text, html: rendered.html, replyTo };
    });
    if (messages.length) {
      plans.push({ orgId: row.orgId, kind: "lease_expiry_tenant", targetId: row.leaseId, threshold: 30, messages });
    }
  }
  return plans;
}

export type OverdueReminderInput = {
  /** Trusted effective flag, derived from the loader row's raw organization flags. */
  brandV3?: boolean;
  orgId: string;
  invoiceId: string;
  environment: string;
  dueDate: string;
  periodStart: string | null;
  balanceMinor: number | string;
  orgName: string;
  contactEmail: string | null;
  contactPhone: string | null;
  settings: unknown;
  propertyName: string;
  address: string;
  unitLabel: string | null;
  roomLabel: string | null;
  tenants: unknown;
  staff: { name: string; email: string; prefs: unknown }[];
  origin: string;
  /** The invoice's lease. Only an active, not-terminated lease gets overdue mail (QA B010 L3). */
  leaseStatus: string;
  leaseTerminatedOn?: string | null;
  /** B-124 MGT-157-AC6 (Ron 2026-11-22 Q4): reminded through the move-out day, stopped from the day after. */
  leaseMovedOutOn?: string | null;
  /** The organization's IANA time zone, for the planner's own fresh date. */
  orgTimeZone?: string | null;
  /** Today in the organization's own time zone (QA B010 L3); `today` is only a fallback. */
  orgToday?: string | null;
};

/**
 * B-124: the org-local date the overdue planner decides with. The later of the loader's date and
 * a fresh reading at `at` in the organization's time zone (a later date can only stop more).
 * Null when `at` is given and the time zone is unusable: a lease with a move-out date then stops.
 */
export function overdueDecisionDate(row: Pick<OverdueReminderInput, "orgToday" | "orgTimeZone">, today: string, at?: Date): string | null {
  const loaded = row.orgToday || today;
  if (!at) return loaded;
  try {
    const fresh = localReminderDate(at, row.orgTimeZone ?? "");
    return fresh > loaded ? fresh : loaded;
  } catch {
    return null;
  }
}

export function planOverdueReminders(row: OverdueReminderInput, today: string, at?: Date): ReminderPlan[] {
  if (row.environment !== "live" || row.leaseStatus !== "active" || row.leaseTerminatedOn) return [];
  if (row.leaseMovedOutOn) {
    const decision = overdueDecisionDate(row, today, at);
    if (decision === null || row.leaseMovedOutOn < decision) return [];
  }
  const days = daysUntil(row.orgToday || today, row.dueDate);
  if (days !== 1 && days !== 7) return [];
  const space = spaceLabel(row.unitLabel, row.roomLabel);
  const tenants = people(row.tenants);
  const tenantName = tenants[0]?.name || "租客";
  const replyTo = replyToAddress(row.contactEmail);
  const month = formatMailMonth(row.periodStart || row.dueDate);
  const amount = formatMailAmount(row.balanceMinor);
  const due = formatMailDate(row.dueDate);
  const plans: ReminderPlan[] = [];
  const adminMessages: MailMessage[] = [];
  for (const member of row.staff) {
    const email = member.email.trim();
    if (!email || !readMemberPrefs(member.prefs).rentOverdue) continue;
    const rendered = (row.brandV3 ? v3Copy.overdueAdminMail : overdueAdminMail)({
      name: member.name.trim() || "管理員",
      property: row.propertyName,
      space,
      tenant: tenantName,
      month: row.brandV3 ? String(Number((row.periodStart || row.dueDate).slice(5, 7))) : month,
      amount,
      due,
      days,
      // The money page buckets by period_start and excludes invoices without a period.
      url: row.brandV3 && row.periodStart ? `${row.origin}/m/rent?month=${encodeURIComponent(row.periodStart.slice(0, 7))}` : `${row.origin}/m/rent`,
    });
    adminMessages.push({ to: email, subject: rendered.subject, text: rendered.text, html: rendered.html, replyTo });
  }
  if (adminMessages.length) {
    plans.push({ orgId: row.orgId, kind: "rent_overdue_admin", targetId: row.invoiceId, threshold: days, messages: adminMessages });
  }
  if (!row.brandV3 && days === 1 && readTenantToggles(row.settings).rentOverdue) {
    const contact = contactMethod(row.contactEmail, row.contactPhone);
    const messages: MailMessage[] = tenants.map((tenant) => {
      const rendered = overdueTenantMail({
        name: tenant.name,
        address: row.address || row.propertyName,
        space,
        month,
        due,
        amount,
        company: row.orgName,
        contact,
        url: `${row.origin}/t/pay`,
      });
      return { to: tenant.email, ...(tenant.contactId ? { contactId: tenant.contactId } : {}), subject: rendered.subject, text: rendered.text, html: rendered.html, replyTo };
    });
    if (messages.length) {
      plans.push({ orgId: row.orgId, kind: "rent_overdue_tenant", targetId: row.invoiceId, threshold: 1, messages });
    }
  }
  return plans;
}

/** PLT-57-AC3 integration input, NOT a new preference store. The future B-120
 * reader must resolve current org-scoped recipients and their own action switch.
 * Missing facts suppress the intent; due_enabled is not an action-switch alias. */
export type V3ReminderRecipient = {
  contactId: string;
  name: string;
  email: string | null;
  actionRequired: boolean | null;
  lineLinked: boolean | null;
};
export type V3TenantReminderIntent = {
  orgId: string;
  targetId: string;
  contactId: string;
  kind: "lease_expiry_tenant" | "rent_due_tenant" | "rent_overdue_tenant";
  offset: -30 | -3 | 1;
  /** Stable across due-date edits and channel changes; NOT a durable claim. */
  occurrenceKey: string;
  /** One planned handoff per occurrence/channel, never a fallback or a durable claim. */
  dispatchKey: string;
  channel: "email" | "line";
  mail: ReturnType<typeof v3Copy.leaseTenantMail>;
  email: string | null;
  replyTo: string;
};

function tenantIntents(
  row: Pick<LeaseReminderInput, "orgId" | "contactEmail">,
  recipients: readonly V3ReminderRecipient[], targetId: string, kind: V3TenantReminderIntent["kind"],
  offset: V3TenantReminderIntent["offset"], render: (recipient: V3ReminderRecipient) => V3TenantReminderIntent["mail"],
  policy: "exclusive" | "all_available" = "exclusive",
): V3TenantReminderIntent[] {
  const seen = new Set<string>();
  return recipients.flatMap(recipient => {
    if (!recipient.contactId || seen.has(recipient.contactId) || recipient.actionRequired !== true
      || typeof recipient.lineLinked !== "boolean") return [];
    const email = recipient.email?.trim() || null;
    if (!recipient.lineLinked && !email) return [];
    seen.add(recipient.contactId);
    const occurrenceKey = `${row.orgId}:${targetId}:${recipient.contactId}:${kind}`;
    const channels: V3TenantReminderIntent["channel"][] = [];
    if (recipient.lineLinked) channels.push("line");
    if (email && (!recipient.lineLinked || policy === "all_available")) channels.push("email");
    const mail = render(recipient);
    return channels.map(channel => ({
      orgId: row.orgId, targetId, contactId: recipient.contactId, kind, offset, occurrenceKey,
      dispatchKey: `${occurrenceKey}:${channel}`, channel, mail, email: channel === "email" ? email : null,
      replyTo: replyToAddress(row.contactEmail),
    }));
  });
}

/** Planning only. Deliberately not accepted by legacyReminderStore/deliverReminders:
 * the durable B-037/B-120 bridge must own dispatch and recheck these facts. */
export function planV3TenantLeaseReminders(row: LeaseReminderInput, today: string, recipients: readonly V3ReminderRecipient[]) {
  if (row.brandV3 !== true || row.environment !== "live" || row.status !== "active" || row.renewalStatus === "renewed"
    || !row.endDate || daysUntil(row.endDate, row.orgToday || today) !== 30 || !readTenantToggles(row.settings).leaseExpiry) return [];
  return tenantIntents(row, recipients, row.leaseId, "lease_expiry_tenant", -30, recipient => v3Copy.leaseTenantMail({
    name: recipient.name.trim() || "租客", address: row.address || row.propertyName,
    space: spaceLabel(row.unitLabel, row.roomLabel), end: formatMailDate(row.endDate!), company: row.orgName,
    contact: contactMethod(row.contactEmail, row.contactPhone), url: `${row.origin}/t/lease`,
  }));
}

/** G4 / B-136: independent channel intents, never sequential fallback.
 * Planning only: no provider call, dispatch claim, or durable send evidence. */
export function planV3TenantRentReminders(row: OverdueReminderInput, today: string, recipients: readonly V3ReminderRecipient[], at?: Date) {
  if (row.brandV3 !== true || row.environment !== "live" || row.leaseStatus !== "active" || row.leaseTerminatedOn
    || !(Number(row.balanceMinor) > 0) || !readTenantToggles(row.settings).rentOverdue) return [];
  const decision = overdueDecisionDate(row, today, at);
  if (decision === null || (row.leaseMovedOutOn && row.leaseMovedOutOn < decision)) return [];
  const offset = daysUntil(decision, row.dueDate);
  if (offset !== -3 && offset !== 1) return [];
  return tenantIntents(row, recipients, row.invoiceId, offset === -3 ? "rent_due_tenant" : "rent_overdue_tenant", offset,
    recipient => (offset === -3 ? v3Copy.dueTenantMail : v3Copy.overdueTenantMail)({
      name: recipient.name.trim() || "租客", address: row.address || row.propertyName,
      space: spaceLabel(row.unitLabel, row.roomLabel), month: String(Number((row.periodStart || row.dueDate).slice(5, 7))),
      due: formatMailDate(row.dueDate), amount: formatMailAmount(row.balanceMinor), company: row.orgName,
      contact: contactMethod(row.contactEmail, row.contactPhone), url: `${row.origin}/t/pay`,
    }), "all_available");
}

/** Explicit-lookup compatibility helper, NOT used by the cron. Failed orgs are
 * omitted and logged; an entirely failed batch rejects. No default DB lookup.
 * The cron instead derives the same predicate from its existing loader rows. */
export async function reminderBrands(orgIds: string[], lookup: (orgId: string) => Promise<boolean>) {
  const ids = [...new Set(orgIds)];
  const results = await Promise.allSettled(ids.map(async orgId => [orgId, await lookup(orgId)] as const));
  const brands = new Map<string, boolean>();
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled") brands.set(...result.value);
    else console.warn(`reminders skipped: brand read failed for org ${ids[index]}`);
  }
  if (results.length && brands.size === 0) {
    const failed = results.find(result => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }
  return brands;
}

type ReminderBrandFlags = { brand_v2: unknown; brand_v3: unknown };

function effectiveReminderBrand(row: ReminderBrandFlags, env: { BRAND_V2?: string }) {
  return (env.BRAND_V2 === "true" || row.brand_v2 === true) && row.brand_v3 === true;
}

type ClaimStore = {
  claim(plan: ReminderPlan): Promise<string | null>;
  complete(id: string, messageId: string): Promise<void>;
  release(id: string): Promise<void>;
  send(message: MailMessage, kind: "reminder"): Promise<MailResult>;
  preferenceAllowed?(orgId: string, contactId: string): Promise<boolean>;
};

export async function deliverReminders(plans: ReminderPlan[], io: ClaimStore) {
  let sent = 0;
  for (const plan of plans) {
    if (plan.messages.length === 0) continue;
    const id = await io.claim(plan);
    if (!id) continue;
    const ids: string[] = [];
    let suppressed = false;
    let failed = false;
    for (const message of plan.messages) {
      try {
        if ((plan.kind === "lease_expiry_tenant" || plan.kind === "rent_overdue_tenant")
          && message.contactId && io.preferenceAllowed
          && !await io.preferenceAllowed(plan.orgId, message.contactId)) {
          suppressed = true;
          continue;
        }
      } catch (error) {
        logServerError("reminder_preference_read_failed", error);
        failed = true;
        break;
      }
      const { contactId: _contactId, ...mail } = message;
      try {
        const result = await io.send(mail, "reminder");
        if (!result.ok) {
          if (result.reason === MAIL_RECIPIENT_REFUSED) {
            suppressed = true;
            continue;
          }
          failed = true;
          break;
        }
        ids.push(result.messageId);
        sent += 1;
      } catch (error) {
        logServerError("reminder_send_failed", error);
        failed = true;
        break;
      }
    }
    // As on main, a claim that delivered to anyone is completed, so a later
    // run never re-sends to a recipient who already got it. Release only
    // when nothing was sent and either a send/read failed (retry) or nothing
    // was suppressed; an all-suppressed cycle keeps its claim (PLT-55).
    if (ids.length) await io.complete(id, ids.join(","));
    else if (failed || !suppressed) await io.release(id);
  }
  return sent;
}

type LeaseSqlRow = ReminderBrandFlags & {
  lease_id: string;
  org_id: string;
  environment: string;
  org_today: string;
  status: string;
  renewal_status: string;
  start_date: string;
  end_date: string;
  rent_minor: string;
  org_name: string;
  contact_email: string | null;
  contact_phone: string | null;
  settings: unknown;
  property_name: string;
  address: string;
  unit_label: string | null;
  room_label: string | null;
  owner_name: string | null;
  tenants: unknown;
};

type InvoiceSqlRow = ReminderBrandFlags & {
  invoice_id: string;
  org_id: string;
  environment: string;
  org_today: string;
  lease_status: string;
  lease_terminated_on: string | null;
  lease_moved_out_on: string | null;
  org_timezone: string;
  due_date: string;
  period_start: string | null;
  balance_minor: string;
  org_name: string;
  contact_email: string | null;
  contact_phone: string | null;
  settings: unknown;
  property_name: string;
  address: string;
  unit_label: string | null;
  room_label: string | null;
  tenants: unknown;
};

type StaffSqlRow = { org_id: string; name: string | null; email: string | null; email_prefs: unknown };

const TENANTS_SQL = `
  SELECT coalesce(json_agg(json_build_object('name', c.display_name, 'email', c.email::text, 'contactId', c.id::text)), '[]'::json)
    FROM lease_parties lp
    JOIN contacts c ON c.id = lp.contact_id AND c.org_id = lp.org_id
   WHERE lp.lease_id = l.id AND lp.org_id = l.org_id
     AND c.email IS NOT NULL
     AND btrim(c.email::text) <> ''
     AND (c.is_tenant OR lp.role IN ('primary', 'co_tenant'))`;

async function loadStaff(orgIds: string[]) {
  const grouped = new Map<string, { name: string; email: string; prefs: unknown }[]>();
  if (orgIds.length === 0) return grouped;
  const rows = await query<StaffSqlRow>(
    `SELECT m.org_id::text AS org_id,
            coalesce(nullif(btrim(p.display_name), ''), u.email::text) AS name,
            coalesce(nullif(btrim(u.email::text), ''), nullif(btrim(p.email::text), '')) AS email,
            m.email_prefs
       FROM org_members m
       JOIN auth.users u ON u.id = m.user_id
       LEFT JOIN profiles p ON p.id = m.user_id
      WHERE m.org_id = ANY($1::uuid[])
        AND m.status = 'active'
        AND m.role IN ('admin', 'manager')`,
    [orgIds],
  );
  for (const row of rows.rows) {
    const list = grouped.get(row.org_id) ?? [];
    list.push({ name: row.name ?? "", email: row.email ?? "", prefs: row.email_prefs });
    grouped.set(row.org_id, list);
  }
  return grouped;
}

// Both legacy loaders take one instant and evaluate "today" in each
// organization's own time zone (organizations.timezone), never a fixed
// Asia/Taipei. An organization whose time zone PostgreSQL does not know is
// skipped (no mail) rather than failing the whole run.
export async function loadLegacyLeaseRows(now: Date = new Date(), execute: typeof query = query) {
  const rows = await execute<LeaseSqlRow>(
    `SELECT l.id::text AS lease_id, l.org_id::text AS org_id, o.environment::text AS environment,
            o.feature_flags -> 'brand_v2' AS brand_v2, o.feature_flags -> 'brand_v3' AS brand_v3,
            tz.org_today::text AS org_today,
            l.status::text AS status, l.renewal_status::text AS renewal_status,
            l.start_date::text AS start_date, l.end_date::text AS end_date, l.rent_amount_minor::text AS rent_minor,
            o.name AS org_name, o.contact_email::text AS contact_email, o.contact_phone,
            o.settings, p.name AS property_name,
            coalesce(nullif(p.address_display, ''), p.name) AS address,
            u.label AS unit_label, r.label AS room_label, owner.display_name AS owner_name,
            (${TENANTS_SQL}) AS tenants
       FROM leases l
       JOIN organizations o ON o.id = l.org_id
       JOIN LATERAL (
         -- AT TIME ZONE only ever sees a name PostgreSQL knows: an unknown
         -- organizations.timezone drops the row here instead of failing the run.
         SELECT ($1::timestamptz AT TIME ZONE z.name)::date AS org_today
           FROM pg_timezone_names z
          WHERE z.name = o.timezone
          LIMIT 1
       ) tz ON true
       JOIN properties p ON p.id = l.property_id
       JOIN units u ON u.id = l.unit_id
       LEFT JOIN rooms r ON r.id = l.target_room_id
       LEFT JOIN LATERAL (
         SELECT c.display_name
           FROM property_owners po
           JOIN contacts c ON c.id = po.owner_contact_id
          WHERE po.property_id = p.id
            AND (po.effective_to IS NULL OR po.effective_to >= tz.org_today)
          ORDER BY po.is_primary DESC, po.created_at
          LIMIT 1
       ) owner ON true
      WHERE o.environment = 'live'
        AND l.status = 'active'
        AND l.renewal_status IS DISTINCT FROM 'renewed'
        AND l.end_date IS NOT NULL
        AND (l.end_date - tz.org_today) IN (60, 30, 7)`,
    [now.toISOString()],
  );
  return rows.rows;
}

export async function loadLegacyOverdueRows(now: Date = new Date(), execute: typeof query = query) {
  const rows = await execute<InvoiceSqlRow>(
    `SELECT i.id::text AS invoice_id, i.org_id::text AS org_id, o.environment::text AS environment,
            o.feature_flags -> 'brand_v2' AS brand_v2, o.feature_flags -> 'brand_v3' AS brand_v3,
            tz.org_today::text AS org_today,
            l.status::text AS lease_status, l.terminated_on::text AS lease_terminated_on,
            l.moved_out_on::text AS lease_moved_out_on, o.timezone AS org_timezone,
            i.due_date::text AS due_date, i.period_start::text AS period_start,
            i.balance_minor::text AS balance_minor, o.name AS org_name,
            o.contact_email::text AS contact_email, o.contact_phone, o.settings,
            p.name AS property_name, coalesce(nullif(p.address_display, ''), p.name) AS address,
            u.label AS unit_label, r.label AS room_label,
            (${TENANTS_SQL}) AS tenants
       FROM invoices i
       JOIN organizations o ON o.id = i.org_id
       JOIN LATERAL (
         -- AT TIME ZONE only ever sees a name PostgreSQL knows: an unknown
         -- organizations.timezone drops the row here instead of failing the run.
         SELECT ($1::timestamptz AT TIME ZONE z.name)::date AS org_today
           FROM pg_timezone_names z
          WHERE z.name = o.timezone
          LIMIT 1
       ) tz ON true
       JOIN leases l ON l.id = i.lease_id
       JOIN properties p ON p.id = i.property_id
       JOIN units u ON u.id = l.unit_id
       LEFT JOIN rooms r ON r.id = l.target_room_id
      WHERE o.environment = 'live'
        AND l.status = 'active'
        AND l.terminated_on IS NULL
        -- B-124 MGT-157-AC6 (Ron 2026-11-22 Q4): still dunned on the move-out day, not after it.
        AND (l.moved_out_on IS NULL OR l.moved_out_on >= tz.org_today)
        AND i.status IN ('open', 'partially_paid')
        AND i.balance_minor > 0
        AND (tz.org_today - i.due_date) IN (1, 7)
        AND (
          EXISTS (
            SELECT 1 FROM invoice_lines il
             WHERE il.invoice_id = i.id AND il.charge_type = 'rent' AND il.amount_minor > 0
          )
          OR (
            i.source = 'recurring'
            AND NOT EXISTS (
              SELECT 1 FROM invoice_lines il
               WHERE il.invoice_id = i.id AND il.charge_type <> 'rent'
            )
          )
        )`,
    [now.toISOString()],
  );
  return rows.rows;
}

export function isLegacyReminderClaimFenced(error: unknown): boolean {
  const e=error as {code?:string;message?:string} | null;
  return Boolean(e && ((e.code === "42501" && e.message === "Legacy reminder claim unavailable") || e.code === "55P03"));
}

/** Inject only database execution and transport; claim/fence SQL stays shared
 * with the cron so disposable integration tests exercise the real store. */
export function legacyReminderStore(execute: typeof query = query, send: ClaimStore["send"] = sendMail): ClaimStore {
  return {
    async claim(plan) {
      try {
        const row = await execute<{ id: string }>(
          `INSERT INTO email_log (org_id, kind, target_id, threshold)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (org_id, kind, target_id, threshold) WHERE kind <> 'password_reset'
           DO NOTHING
           RETURNING id::text AS id`,
          [plan.orgId, plan.kind, plan.targetId, plan.threshold],
        );
        return row.rows[0]?.id ?? null;
      } catch (error) {
        // A new owner or concurrent switch suppresses this occurrence without
        // stopping other organizations in the legacy cron. No send was attempted.
        if (isLegacyReminderClaimFenced(error)) return null;
        throw error;
      }
    },
    async complete(id, messageId) {
      await execute(`UPDATE email_log SET message_id = $2, sent_at = now() WHERE id = $1`, [id, messageId]);
    },
    async release(id) {
      await execute(`DELETE FROM email_log WHERE id = $1 AND message_id IS NULL`, [id]);
    },
    async preferenceAllowed(orgId, contactId) {
      const sql = "SELECT app.b120_category_allowed($1,'tenant',$2,'handoff_action') AS allowed";
      const params = [orgId, contactId];
      // Injected executors use the integration test's transaction and role.
      const result = execute === query
        ? await svc(null, client => client.query<{ allowed: boolean }>(sql, params))
        : await execute<{ allowed: boolean }>(sql, params);
      return result.rows[0]?.allowed === true;
    },
    send,
  };
}

type ReminderRunDependencies = {
  ready: typeof mailReady;
  origin: () => string;
  loadLeases: typeof loadLegacyLeaseRows;
  loadInvoices: typeof loadLegacyOverdueRows;
  loadStaff: typeof loadStaff;
  env: { BRAND_V2?: string };
  store: ClaimStore;
};

export async function runDueReminders(at: ReminderClock = () => new Date(), overrides: Partial<ReminderRunDependencies> = {}) {
  const deps: ReminderRunDependencies = {
    ready: mailReady, origin: () => publicSiteOrigin(""), loadLeases: loadLegacyLeaseRows,
    loadInvoices: loadLegacyOverdueRows, loadStaff, env: { BRAND_V2: process.env.BRAND_V2 }, store: legacyReminderStore(), ...overrides,
  };
  // B-124: a fixed Date keeps one instant (tests); the default clock is read again at every decision.
  const now = reminderClock(at);
  now();
  const ready = await deps.ready();
  if (!ready.ok) {
    console.warn(`reminders skipped: ${ready.reason}`);
    return { sent: 0, skipped: ready.reason };
  }
  // Fallback only: every row carries its organization's own date (org_today).
  const today = taipeiToday(now());
  const origin = deps.origin();
  const [leases, invoices] = await Promise.all([deps.loadLeases(now()), deps.loadInvoices(now())]);
  const orgIds = [...new Set([...leases.map((row) => row.org_id), ...invoices.map((row) => row.org_id)])];
  const staff = await deps.loadStaff(orgIds);
  const plans: ReminderPlan[] = [];
  for (const row of leases) {
    plans.push(
      ...planLeaseReminders(
        {
          orgId: row.org_id,
          brandV3: effectiveReminderBrand(row, deps.env),
          leaseId: row.lease_id,
          environment: row.environment,
          status: row.status,
          renewalStatus: row.renewal_status,
          startDate: row.start_date,
          endDate: row.end_date,
          rentMinor: row.rent_minor,
          orgName: row.org_name,
          contactEmail: row.contact_email,
          contactPhone: row.contact_phone,
          settings: row.settings,
          propertyName: row.property_name,
          address: row.address,
          unitLabel: row.unit_label,
          roomLabel: row.room_label,
          ownerName: row.owner_name,
          tenants: row.tenants,
          staff: staff.get(row.org_id) ?? [],
          origin,
          orgToday: row.org_today,
        },
        today,
      ),
    );
  }
  for (const row of invoices) {
    plans.push(
      ...planOverdueReminders(
        {
          orgId: row.org_id,
          brandV3: effectiveReminderBrand(row, deps.env),
          invoiceId: row.invoice_id,
          environment: row.environment,
          dueDate: row.due_date,
          periodStart: row.period_start ?? "",
          balanceMinor: row.balance_minor,
          orgName: row.org_name,
          contactEmail: row.contact_email,
          contactPhone: row.contact_phone,
          settings: row.settings,
          propertyName: row.property_name,
          address: row.address,
          unitLabel: row.unit_label,
          roomLabel: row.room_label,
          tenants: row.tenants,
          staff: staff.get(row.org_id) ?? [],
          origin,
          leaseStatus: row.lease_status,
          leaseTerminatedOn: row.lease_terminated_on,
          leaseMovedOutOn: row.lease_moved_out_on,
          orgTimeZone: row.org_timezone,
          orgToday: row.org_today,
        },
        today,
        now(),
      ),
    );
  }
  const sent = await deliverReminders(plans, deps.store);
  return { sent, skipped: null as string | null };
}
