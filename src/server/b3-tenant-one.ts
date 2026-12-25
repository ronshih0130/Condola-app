import { brandV3ReadForOrg } from "./brand-v3";
import { guardEffectiveSession, withEffectiveReadAuthority, customAuthorityAllowsOn } from "./b017-custom-role-governance";
import { B124_TENANT_MONTHS_SQL_FOR_TEST, moneyMonthStatus, TENANT_MONTHS_SQL_FOR_TEST, type MoneyMonthRowStatus } from "./b3-money-month";
import { leaseEndEnabledForOrg, leaseEndReadForOrg, type StopKind } from "./b124-lease-end";
import { TENANTS_ADMISSION_SQL } from "./b3-tenants";
import { svc, tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { assertPerm, can, type PermKey } from "./perms";
import { isUuid } from "./repair-rules";
import type { TenantPageInvite } from "./invite-card";
import type { Urgency } from "../components/v3/m/properties/overview-rules";
import type { Session } from "./types";
import type { TenantReminderEvidence } from "./b136-tenant-evidence";

export type TenantOneLease = { id: string; place: string; status: string; endDate: string | null };
export type TenantOneReady = {
  /** S0a / R12-ACC-TENANTS: absent for a native accountant (lineVisible false); admin and manager unchanged. */
  state: "ready"; id: string; name: string; lineLinked?: boolean; lineVisible?: false;
  canViewContact: boolean; mobileRequired: boolean; notificationOff?: boolean;
  phone?: string | null; email?: string | null;
  // OQ-066 fallback, not per-number verification or provenance facts.
  legacyPhoneNotice?: true;
  /** B-076a: 「查看改號紀錄」 for a native admin/manager with contact access while tenant_directory_edit is on. */
  phoneHistory?: true;
  leases: TenantOneLease[];
};
export type TenantOneResult = { state: "off" | "unavailable" | "not_found" } | TenantOneReady;
type Deps = { notificationOff?: typeof import("./contact-notification-state").readTenantContactNotificationOff; v3?: (orgId: string) => Promise<boolean>; transaction?: typeof tx };

export const TENANT_ONE_CONTACT_SQL = `SELECT c.id::text,c.display_name AS name,
 CASE WHEN $3::boolean THEN nullif(btrim(c.phone_e164),'') END AS phone,
 CASE WHEN $3::boolean THEN c.email::text END AS email,
 CASE WHEN app.has_role($1::uuid,'{accountant}'::org_role[]) THEN NULL ELSE EXISTS (SELECT 1 FROM line_account_links lk WHERE lk.org_id=$1 AND lk.contact_id=c.id
   AND lk.status='linked') END AS "lineLinked"
 FROM contacts c WHERE c.org_id=$1 AND c.id=$2::uuid AND c.is_tenant AND c.archived_at IS NULL`;

// Match the existing detail's primary parties, adding co-tenants only when
// tenant_directory_edit admits this org. A contact without leases is still visible.
export const TENANT_ONE_LEASES_SQL = `SELECT DISTINCT l.id::text,l.status::text,l.created_at,
 p.name || ' ' || u.label || coalesce(' ' || r.label,'') AS place,l.end_date::text AS "endDate"
 FROM lease_parties lp JOIN leases l ON l.id=lp.lease_id AND l.org_id=lp.org_id
 JOIN properties p ON p.id=l.property_id AND p.org_id=l.org_id
 JOIN units u ON u.id=l.unit_id AND u.org_id=l.org_id
 LEFT JOIN rooms r ON r.id=l.target_room_id AND r.org_id=l.org_id
 WHERE lp.org_id=$1 AND lp.contact_id=$2::uuid
 AND (lp.role='primary' OR ($3::boolean AND lp.role='co_tenant'))
 ORDER BY l.created_at DESC,id DESC`;

export async function brandTenantOne(session: Session, id: string, deps: Deps = {}): Promise<TenantOneResult> {
  try {
    if (!(await (deps.v3 ?? brandV3ReadForOrg)(session.orgId))) return { state: "off" };
    const admitted = await guardEffectiveSession(session, "props.view");
    assertPerm(admitted, "props.view");
    if (admitted.needsSandbox) throw new FlowError("errors.forbidden");
    if (!isUuid(id)) return { state: "not_found" };
    const result = await (deps.transaction ?? tx)(admitted.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return withEffectiveReadAuthority(client, admitted, "props.view", async () => {
        const context = (await client.query<{ role: string; directory: boolean; mobileRequired: boolean }>(TENANTS_ADMISSION_SQL,
          [admitted.orgId,admitted.sessionId,admitted.userId,admitted.environment,admitted.liveOrgId])).rows[0];
        if (!context) throw new FlowError("errors.forbidden");
        const canViewContact = ["admin","manager"].includes(context.role)
          && await customAuthorityAllowsOn(client, admitted, "tenants.contact");
        const mobileRequired = context.mobileRequired === true;
        const contact = (await client.query<{ id: string; name: string; phone: string | null; email: string | null; lineLinked: boolean }>(
          TENANT_ONE_CONTACT_SQL,[admitted.orgId,id,canViewContact])).rows[0];
        if (!contact) return { state: "not_found" as const };
        const leases = (await client.query<TenantOneLease>(TENANT_ONE_LEASES_SQL,[admitted.orgId,id,context.directory])).rows
          .map(({id,place,status,endDate}) => ({id,place,status,endDate}));
        const { name,lineLinked } = contact;
        // S0a / R12-ACC-TENANTS: a native accountant never receives the LINE status.
        const line = context.role === "accountant" ? { lineVisible:false as const } : { lineLinked: lineLinked === true };
        // Do not return private fields at all to accountant or contact-denied custom roles.
        // No verified-at/source/change-request schema or MGT-76 action exists here.
        // B-015 immediate contact editing is not a substitute for an OTP change.
        const phoneHistory = canViewContact && context.directory === true && ["admin","manager"].includes(context.role);
        return { state:"ready" as const,id,name,...line,canViewContact,mobileRequired,leases,
          ...(phoneHistory ? { phoneHistory:true as const } : {}),
          ...(canViewContact ? { phone:contact.phone,email:contact.email,
            ...(mobileRequired && contact.phone ? { legacyPhoneNotice:true as const } : {}) } : {}) };
      });
    },requireOrgScope(admitted),{ isolation:"repeatable read",readOnly:true });
    if (result.state === "ready" && result.canViewContact) {
      const read = deps.notificationOff ?? (await import("./contact-notification-state")).readTenantContactNotificationOff;
      if (await read(admitted, result.id)) return { ...result, notificationOff: true };
    }
    return result;
  } catch (error) {
    if (error instanceof FlowError && error.key==="errors.forbidden") throw error;
    logServerError("b3_tenant_one",error);
    return { state:"unavailable" };
  }
}

/* ------------------------------------------------------------------------------------------------------------------
 * B-079 S1 (BR3-DEP shared tenant reader): MGT-140-AC1, AC2, AC5, AC6 and MGT-145-AC1, AC6, per design note r2
 * (hub 20-build/receipts/b076-b079/design-note-r2.md, Codex r2 PASS) and Ron 2026-11-22 decision 2 (hub DECISIONS
 * a3872ee). One reader for the tenant overview (R6-TENANT) and the 訊息 context strip (R4-CONTEXT); no UI in this slice.
 * Behind brand_v3 + the default-OFF item flag tenant_overview. Authenticated RLS (pause-aware app.is_member), the
 * existing tenant-page admission plus app.is_member, and per-section keys (design note r2 Q12):
 *   contact details  native admin/manager + tenants.contact (the name is always shown)
 *   租約 (lease)      native admin/manager/accountant + props.view (Ron 2026-11-23 PR-063 QL = a: decision 2's
 *                    lease-history rule covers only a lease's 看紀錄; accountants keep read-only leases, B-057 Q17)
 *   繳款 (payments)   native admin/manager/accountant + stmt.view (decision 2: accountants read payment history)
 *   報修 (repairs)    native admin/manager + tickets.update
 *   訊息 (messages)   native admin/manager + messages.send
 * A section the viewer may not read is absent from the result (the server never returns it). Maintenance, owners,
 * tenants, vendors and other companies are forbidden. A section whose read fails is `unavailable` on its own (AC5).
 * ---------------------------------------------------------------------------------------------------------------- */
export const TENANT_OVERVIEW_FLAG = "tenant_overview";
export const OVERVIEW_REPAIRS_LIMIT = 20;
export type OverviewSection<T> = ({ state: "ready" } & T) | { state: "unavailable" };
export type OverviewLease = { id: string; place: string; status: string; startDate: string | null; endDate: string | null; rentMinor: string; currency: string; rentFrequency: string; roomLabel?: string; renewalStatus?: string | null; movedOutDate?: string | null };
export type OverviewMonth = { leaseId: string; month: string; status: MoneyMonthRowStatus; currency: string; dueDate: string; totalMinor: string; confirmedMinor: string; remainingMinor: string;
  /** MGT-157-AC15: every bill of the month was stopped, and confirmedMinor had been received before. The latest stop, as the money page names it. */ stopKind?: StopKind };
export type OverviewRepair = { id: string; number: number; title: string; status: string; leaseId: string | null };
export type OverviewMessage = { threadId: string; leaseId: string; at: string; localDate: string; localTime: string; today: string; fromTenant: boolean; preview: string | null };
export type TenantOverview =
  | { state: "off" | "forbidden" | "unavailable" | "not_found" }
  | { state: "ready"; id: string; name: string;
      invite?: TenantPageInvite; urgency?: Urgency; canCreateLease?: true;
      contact?: { phone: string | null; email: string | null; lineLinked: boolean; phoneHistory?: true; notificationOff?: boolean };
      lease?: OverviewSection<{ leases: OverviewLease[] }>;
      payments?: OverviewSection<{ currentMonth: string | null; months: OverviewMonth[] }>;
      /** `open` is the newest OVERVIEW_REPAIRS_LIMIT; `total` counts every open repair (Codex code r1 SHOULD). */
      repairs?: OverviewSection<{ open: OverviewRepair[]; total: number }>;
      messages?: OverviewSection<{ latest: OverviewMessage | null }> };
export type TenantContext =
  | { state: "off" | "forbidden" | "unavailable" | "not_found" }
  | { state: "ready"; leaseId: string;
      /** This month's rent when it is not 已繳 (MGT-145-AC1 chip 1); null when paid or no bill. Absent without stmt.view. */
      rent?: OverviewSection<{ month: OverviewMonth | null }>;
      /** Open repairs on this lease (chip 2). Absent without tickets.update. */
      repairs?: OverviewSection<{ open: number }> };
type OverviewDeps = { notificationOff?: typeof import("./contact-notification-state").readTenantContactNotificationOff; enabled?: (orgId: string) => Promise<boolean>; transaction?: typeof tx; now?: () => Date;
  /** B-124 item flag (lease_end_invoices), as moneyMonthBills reads it. A failed lookup fails the overview's 繳款 section; for tenantContext it is OFF. */
  leaseEnd?: (orgId: string) => Promise<boolean>;
  /** R42 page only; legacy shared overview result remains unchanged. */
  page174?: boolean;
  /** Loading skeleton only: called after admission and contact existence, with no private values. */
  onReach?: (reach: Readonly<OverviewReach>) => void };

/** brand_v3 org override + item org override + platform enabled + allowlist. Throws on failure. */
export async function tenantOverviewFlagOn(orgId: string): Promise<boolean> {
  if (!isUuid(orgId)) return false;
  return svc(null, async client => (await client.query<{ on: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='tenant_overview'
       WHERE o.id=$1 AND o.feature_flags->'brand_v3'='true'::jsonb AND o.feature_flags->'tenant_overview'='true'::jsonb
         AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array'
         AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) AS on`, [orgId])).rows[0]?.on === true);
}

/** Readers: effective brand_v3 (PR-008 a) and the item flag. Any lookup failure is OFF. */
export async function tenantOverviewEnabledForOrg(orgId: string | null | undefined, deps: {
  v3?: (orgId: string) => Promise<boolean>; item?: (orgId: string) => Promise<boolean>;
} = {}): Promise<boolean> {
  if (!orgId || !isUuid(orgId)) return false;
  try {
    return (await (deps.v3 ?? brandV3ReadForOrg)(orgId)) === true && (await (deps.item ?? tenantOverviewFlagOn)(orgId)) === true;
  } catch {
    return false;
  }
}

/** The tenant-page admission (TENANTS_ADMISSION_SQL) plus the pause-aware membership check, stated explicitly. */
export const OVERVIEW_ADMISSION_SQL = `${TENANTS_ADMISSION_SQL}
 AND app.is_member(o.id)`;
export const OVERVIEW_CONTACT_SQL = `SELECT c.id::text,c.display_name AS name,
 CASE WHEN $3::boolean THEN nullif(btrim(c.phone_e164),'') END AS phone,
 CASE WHEN $3::boolean THEN c.email::text END AS email,
 CASE WHEN $3::boolean THEN EXISTS (SELECT 1 FROM line_account_links lk WHERE lk.org_id=$1 AND lk.contact_id=c.id
   AND lk.status='linked') END AS "lineLinked"
 FROM contacts c WHERE c.org_id=$1 AND c.id=$2::uuid AND c.is_tenant AND c.archived_at IS NULL`;
/** The tenant's leases as on the tenant page: primary, plus co-tenant when tenant_directory_edit admits this org. */
export const OVERVIEW_LEASE_IDS_SQL = `SELECT DISTINCT l.id::text FROM lease_parties lp JOIN leases l ON l.id=lp.lease_id AND l.org_id=lp.org_id
 WHERE lp.org_id=$1 AND lp.contact_id=$2::uuid AND (lp.role='primary' OR ($3::boolean AND lp.role='co_tenant'))`;
export const OVERVIEW_LEASES_SQL = `SELECT l.id::text,p.name || ' ' || u.label || coalesce(' ' || r.label,'') AS place,l.status::text,
 l.start_date::text AS "startDate",l.end_date::text AS "endDate",l.rent_amount_minor::text AS "rentMinor",btrim(l.currency::text) AS currency, l.rent_frequency::text AS "rentFrequency"
 FROM leases l JOIN properties p ON p.id=l.property_id AND p.org_id=l.org_id JOIN units u ON u.id=l.unit_id AND u.org_id=l.org_id
 LEFT JOIN rooms r ON r.id=l.target_room_id AND r.org_id=l.org_id
 WHERE l.org_id=$1 AND l.id=ANY($2::uuid[]) AND l.status IN ('pending_signature','active')
 ORDER BY l.start_date DESC NULLS LAST,l.id`;
const MGT174_LEASES_SQL = `SELECT l.id::text,p.name || ' ' || u.label || coalesce(' ' || r.label,'') AS place,l.status::text,
 l.start_date::text AS "startDate",l.end_date::text AS "endDate",l.rent_amount_minor::text AS "rentMinor",btrim(l.currency::text) AS currency, l.rent_frequency::text AS "rentFrequency", coalesce(r.label,u.label) AS "roomLabel", l.renewal_status::text AS "renewalStatus",
 coalesce(l.moved_out_on,l.terminated_on,l.end_date)::text AS "movedOutDate"
 FROM leases l JOIN properties p ON p.id=l.property_id AND p.org_id=l.org_id JOIN units u ON u.id=l.unit_id AND u.org_id=l.org_id
 LEFT JOIN rooms r ON r.id=l.target_room_id AND r.org_id=l.org_id
 WHERE l.org_id=$1 AND l.id=ANY($2::uuid[]) AND l.status IN ('pending_signature','active','ended','terminated')
 ORDER BY l.start_date DESC NULLS LAST,l.id`;
export const OVERVIEW_REPAIRS_SQL = `SELECT t.id::text,t.ticket_number AS number,t.title,t.status::text,t.lease_id::text AS "leaseId"
 FROM maintenance_tickets t WHERE t.org_id=$1 AND t.status NOT IN ('resolved','closed','cancelled')
 AND (t.lease_id=ANY($2::uuid[]) OR ($3::uuid IS NOT NULL AND t.reported_by_contact_id=$3::uuid))
 ORDER BY t.created_at DESC,t.id LIMIT $4`;
export const OVERVIEW_REPAIRS_COUNT_SQL = `SELECT count(*)::int AS n
 FROM maintenance_tickets t WHERE t.org_id=$1 AND t.status NOT IN ('resolved','closed','cancelled')
 AND (t.lease_id=ANY($2::uuid[]) OR ($3::uuid IS NOT NULL AND t.reported_by_contact_id=$3::uuid))`;
export const OVERVIEW_MESSAGE_SQL = `SELECT t.id::text AS "threadId",t.lease_id::text AS "leaseId",m.created_at AS at,
 (m.sender_contact_id IS NOT NULL AND m.sender_contact_id=$3::uuid) AS "fromTenant",left(m.body,140) AS preview,
 to_char(m.created_at AT TIME ZONE o.timezone,'YYYY-MM-DD') AS "localDate",
 to_char(m.created_at AT TIME ZONE o.timezone,'HH24:MI') AS "localTime",
 to_char($4::timestamptz AT TIME ZONE o.timezone,'YYYY-MM-DD') AS today
 FROM messages m JOIN message_threads t ON t.id=m.thread_id AND t.org_id=m.org_id
 JOIN organizations o ON o.id=m.org_id
 WHERE m.org_id=$1 AND t.kind='lease' AND t.lease_id=ANY($2::uuid[]) AND m.deleted_at IS NULL
 ORDER BY m.created_at DESC,m.id DESC LIMIT 1`;

export type OverviewReach = { contact: boolean; lease: boolean; payments: boolean; repairs: boolean; messages: boolean };
/** Native role ceiling AND the effective (custom-role) key, revalidated in this snapshot. */
async function reachOf(client: import("pg").Client, admitted: Session, native: string): Promise<OverviewReach> {
  const allows = async (key: PermKey) => can(admitted, key) && await customAuthorityAllowsOn(client, admitted, key);
  const staff = native === "admin" || native === "manager";
  return {
    contact: staff && await allows("tenants.contact"),
    lease: (staff || native === "accountant") && await allows("props.view"),
    payments: (staff || native === "accountant") && await allows("stmt.view"),
    repairs: staff && await allows("tickets.update"),
    messages: staff && await allows("messages.send"),
  };
}
/** One section in its own savepoint: a failed read leaves the rest of the snapshot usable (MGT-140-AC5). */
async function section<T extends object>(client: import("pg").Client, name: string, read: () => Promise<T>): Promise<OverviewSection<T>> {
  await client.query(`SAVEPOINT b079_${name}`);
  try {
    const data = await read();
    await client.query(`RELEASE SAVEPOINT b079_${name}`);
    return { state: "ready", ...data };
  } catch (error) {
    await client.query(`ROLLBACK TO SAVEPOINT b079_${name}`);
    logServerError(`b079_${name}`, error);
    return { state: "unavailable" };
  }
}
/** The money month page status words for each month (moneyMonthStatus, the month page's own projection). */
async function monthsOf(client: import("pg").Client, orgId: string, leaseIds: string[], now: string, leaseEnd: boolean) {
  await client.query("SET LOCAL enable_seqscan = off");
  // The money month page's effective population: B-124 ON adds ended leases' collectible and stopped months.
  const rows = (await client.query<{ leaseId: string; month: string; currency: string; currency_count: number; dueDate: string; totalMinor: string;
    confirmedMinor: string; remainingMinor: string; propertyToday: string; has_pending_report: boolean; counted: boolean; stopKind?: StopKind | null; currentMonth: string }>(
    leaseEnd ? B124_TENANT_MONTHS_SQL_FOR_TEST : TENANT_MONTHS_SQL_FOR_TEST, [orgId, `${now.slice(0, 7)}-01`, now, leaseIds])).rows;
  const current = (await client.query<{ m: string }>(
    "SELECT to_char(date_trunc('month', ($2::timestamptz AT TIME ZONE o.timezone)::date), 'YYYY-MM') AS m FROM organizations o WHERE o.id=$1", [orgId, now])).rows[0]?.m ?? null;
  const months = rows.map((row): OverviewMonth => {
    if (row.currency_count !== 1 || !/^\d{4}-\d{2}-\d{2}$/.test(row.propertyToday)) throw new Error("Incomplete tenant month");
    return { leaseId: row.leaseId, month: row.month, currency: row.currency, dueDate: row.dueDate, totalMinor: row.totalMinor,
      confirmedMinor: row.confirmedMinor, remainingMinor: row.remainingMinor,
      status: row.counted ? moneyMonthStatus(row.totalMinor, row.confirmedMinor, row.has_pending_report, row.dueDate, row.propertyToday, row.remainingMinor) : "stopped",
      ...(!row.counted && row.stopKind && BigInt(row.confirmedMinor) > BigInt(0) ? { stopKind: row.stopKind } : {}) };
  });
  return { currentMonth: current, months };
}
async function repairsOf(client: import("pg").Client, orgId: string, leaseIds: string[], contactId: string | null) {
  return (await client.query<OverviewRepair>(OVERVIEW_REPAIRS_SQL, [orgId, leaseIds, contactId, OVERVIEW_REPAIRS_LIMIT])).rows
    .map(({ id, number, title, status, leaseId }) => ({ id, number, title, status, leaseId }));
}
/** Every open repair, independent of the list's page size. */
async function repairCount(client: import("pg").Client, orgId: string, leaseIds: string[], contactId: string | null) {
  return (await client.query<{ n: number }>(OVERVIEW_REPAIRS_COUNT_SQL, [orgId, leaseIds, contactId])).rows[0]?.n ?? 0;
}
function overviewAdmissible(session: Session) {
  return session.kind === "staff" && !session.needsSandbox && isUuid(session.orgId) && isUuid(session.liveOrgId)
    && isUuid(session.sessionId) && isUuid(session.userId) && ["live", "sandbox"].includes(session.environment);
}
type Admission = { role: string; directory: boolean };
async function admit(client: import("pg").Client, admitted: Session): Promise<Admission> {
  const context = (await client.query<Admission>(OVERVIEW_ADMISSION_SQL,
    [admitted.orgId, admitted.sessionId, admitted.userId, admitted.environment, admitted.liveOrgId])).rows[0];
  if (!context) throw new FlowError("errors.forbidden");
  return context;
}

/** MGT-140 tenant overview (R6-TENANT), every section the viewer may read, in one repeatable-read snapshot. */
export async function tenantOverview(session: Session, contactId: string, deps: OverviewDeps = {}): Promise<TenantOverview> {
  try {
    if (!(await (deps.enabled ?? tenantOverviewEnabledForOrg)(session.orgId))) return { state: "off" };
    const admitted = await guardEffectiveSession(session, "props.view");
    assertPerm(admitted, "props.view");
    if (!overviewAdmissible(admitted)) return { state: "forbidden" };
    if (!isUuid(contactId)) return { state: "not_found" };
    const now = (deps.now ?? (() => new Date()))().toISOString();
    // OFF leaves out an ended lease's months, so after a failed lookup the 繳款 section, and only that, is a failed read.
    const [leaseEnd] = await Promise.allSettled([(deps.leaseEnd ?? leaseEndReadForOrg)(admitted.orgId)]);
    const overview = await (deps.transaction ?? tx)(admitted.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return withEffectiveReadAuthority(client, admitted, "props.view", async (): Promise<TenantOverview> => {
        const context = await admit(client, admitted);
        // Supplemental R42 readers execute after this snapshot; require the
        // snapshot's native role to agree with the admitted session first.
        if (deps.page174 && context.role !== admitted.role) return {state:"forbidden"};
        const reach = await reachOf(client, admitted, context.role);
        const contact = (await client.query<{ id: string; name: string; phone: string | null; email: string | null; lineLinked: boolean | null }>(
          OVERVIEW_CONTACT_SQL, [admitted.orgId, contactId, reach.contact])).rows[0];
        if (!contact) return { state: "not_found" };
        deps.onReach?.({ ...reach });
        const leaseIds = (await client.query<{ id: string }>(OVERVIEW_LEASE_IDS_SQL, [admitted.orgId, contactId, context.directory])).rows.map(r => r.id);
        const out: Extract<TenantOverview, { state: "ready" }> = { state: "ready", id: contactId, name: contact.name };
        if (reach.contact) out.contact = { phone: contact.phone, email: contact.email, lineLinked: contact.lineLinked === true,
          ...(context.directory === true ? { phoneHistory: true as const } : {}) };
        if (reach.lease) out.lease = await section(client, "lease", async () => ({
          leases: (await client.query<OverviewLease>(deps.page174 ? MGT174_LEASES_SQL : OVERVIEW_LEASES_SQL, [admitted.orgId, leaseIds])).rows
            .map(({ id, place, status, startDate, endDate, rentMinor, currency, rentFrequency, roomLabel, renewalStatus, movedOutDate }) => ({ id, place, status, startDate, endDate, rentMinor, currency, rentFrequency, ...(deps.page174 ? {roomLabel, renewalStatus, movedOutDate} : {}) })) }));
        if (reach.payments) out.payments = await section(client, "payments", async () => {
          if (leaseEnd.status === "rejected") throw leaseEnd.reason;
          return monthsOf(client, admitted.orgId, leaseIds, now, leaseEnd.value === true);
        });
        if (reach.repairs) out.repairs = await section(client, "repairs", async () => ({
          open: await repairsOf(client, admitted.orgId, leaseIds, contactId), total: await repairCount(client, admitted.orgId, leaseIds, contactId) }));
        if (reach.messages) out.messages = await section(client, "messages", async () => {
          const m = (await client.query<{ threadId: string; leaseId: string; at: Date; localDate: string; localTime: string; today: string; fromTenant: boolean; preview: string | null }>(
            OVERVIEW_MESSAGE_SQL, [admitted.orgId, leaseIds, contactId, now])).rows[0];
          return { latest: m ? { threadId: m.threadId, leaseId: m.leaseId, at: new Date(m.at).toISOString(), localDate: m.localDate, localTime: m.localTime, today: m.today, fromTenant: m.fromTenant === true, preview: m.preview } : null };
        });
        return out;
      });
    }, requireOrgScope(admitted), { isolation: "repeatable read", readOnly: true });
    if (deps.page174 && overview.state === "ready" && overview.contact) {
      const read = deps.notificationOff ?? (await import("./contact-notification-state")).readTenantContactNotificationOff;
      if (await read(admitted, overview.id)) overview.contact.notificationOff = true;
    }
    return deps.page174 ? await (await import("../components/v3/m/tenants/overview-data")).readTenantPageOverview(admitted,overview,undefined,new Date(now)) : overview;
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") return { state: "forbidden" };
    logServerError("b079_tenant_overview", error);
    return { state: "unavailable" };
  }
}

/** MGT-181: reminder evidence for the requested tenant's unpaid invoices.
 * R6-TENANT uses the same admission and payment-section reach.
 */
export async function tenantReminderEvidence(session: Session | null | undefined, contactId: string): Promise<TenantReminderEvidence[]> {
  try {
    const admitted = await guardEffectiveSession(session, "stmt.view");
    if (!admitted || !overviewAdmissible(admitted) || !can(admitted, "stmt.view") || !can(admitted, "props.view")) return [];
    if (!isUuid(contactId)) return [];
    const { readOwnedReminderInvoicesOn, readTenantReminderEvidence } = await import("./b136-tenant-evidence");
    const owned = await tx(admitted.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return withEffectiveReadAuthority(client, admitted, "stmt.view", async () => {
        const context = await admit(client, admitted);
        const reach = await reachOf(client, admitted, context.role);
        if (!reach.lease || !reach.payments) return [];
        return readOwnedReminderInvoicesOn(client, admitted.orgId, contactId);
      });
    }, requireOrgScope(admitted), { isolation: "repeatable read", readOnly: true });
    return await readTenantReminderEvidence(admitted.userId, admitted.orgId, contactId, owned);
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") return [];
    throw error;
  }
}

/** MGT-145 訊息 context strip (R4-CONTEXT): the same section functions, for one lease. 訊息 roles only (P-ACC/P-MNT 403). */
export async function tenantContext(session: Session, leaseId: string, deps: OverviewDeps = {}): Promise<TenantContext> {
  try {
    if (!(await (deps.enabled ?? tenantOverviewEnabledForOrg)(session.orgId))) return { state: "off" };
    const admitted = await guardEffectiveSession(session, "messages.send");
    assertPerm(admitted, "messages.send");
    if (!overviewAdmissible(admitted)) return { state: "forbidden" };
    if (!isUuid(leaseId)) return { state: "not_found" };
    const now = (deps.now ?? (() => new Date()))().toISOString();
    const leaseEnd = await (deps.leaseEnd ?? leaseEndEnabledForOrg)(admitted.orgId).catch(() => false) === true;
    return await (deps.transaction ?? tx)(admitted.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return withEffectiveReadAuthority(client, admitted, "messages.send", async (): Promise<TenantContext> => {
        const context = await admit(client, admitted);
        const reach = await reachOf(client, admitted, context.role);
        if (!reach.messages) return { state: "forbidden" };
        const lease = (await client.query<{ id: string }>("SELECT l.id::text FROM leases l WHERE l.org_id=$1 AND l.id=$2::uuid", [admitted.orgId, leaseId])).rows[0];
        if (!lease) return { state: "not_found" };
        const out: Extract<TenantContext, { state: "ready" }> = { state: "ready", leaseId };
        if (reach.payments) out.rent = await section(client, "rent", async () => {
          const { currentMonth, months } = await monthsOf(client, admitted.orgId, [leaseId], now, leaseEnd);
          // Not 已繳 and still owed: a stopped month (R11-STOPPED-ROW) is not receivable, so it shows no chip.
          const month = months.find(m => m.month === currentMonth && m.status !== "paid" && m.status !== "settled" && m.status !== "stopped") ?? null;
          return { month };
        });
        if (reach.repairs) out.repairs = await section(client, "context_repairs", async () => ({ open: await repairCount(client, admitted.orgId, [leaseId], null) }));
        return out;
      });
    }, requireOrgScope(admitted), { isolation: "repeatable read", readOnly: true });
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") return { state: "forbidden" };
    logServerError("b079_tenant_context", error);
    return { state: "unavailable" };
  }
}
