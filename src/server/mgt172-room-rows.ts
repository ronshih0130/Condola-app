import type { Session } from "./types";
import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { requireOrgScope } from "./org-guard";
import { tx } from "./db";
import { propertyTargetsSql, propertyLeaseStatusSql, formerOwedSql, type FormerOwed } from "./property-occupancy";
import { can } from "./perms";
import { roomInviteEnabledForOrg, readFreeRoomInvites, readLeftRoomInvites } from "./room-invite";
import { loadOrgCountry } from "./org-country";
import { rentRoll, type propertyDetail } from "./queries";
import { moneyMonthBills, moneyMonthReports, type MoneyMonthRowStatus } from "./b3-money-month";
import { readMoneyPage, moneyBillMatchesTab } from "./money-page";
import { tenantOverviewEnabledForOrg } from "./b3-tenant-one";
import { brandLeasePanels, type LeasePanel } from "./b3-lease-panel";
import type { PropertyReady } from "./b3-property";
import type { Mgt172Rooms, Mgt172Room } from "../components/v3/m/properties/room-rows";

// Same rules as room-row-rules.ts (mgt172ListPrice / mgt172RoomPlace), kept local: this reader's
// tests load it with every module import mocked. PLT-58-AC7: an unpriced room is 「—」, never NT$0.
const listPrice = (value: string | null | undefined) => value === null || value === undefined || value === "" || Number(value) === 0 ? undefined : value;
// MGT-172-AC2 「邀請租客・{物件} {房間}」: a whole unit's label is its 戶 label; never print it twice.
const roomPlace = (...parts: (string | null | undefined)[]) =>
  parts.filter((part): part is string => !!part).filter((part, index, all) => index === 0 || part !== all[index - 1]).join(" ");

// Existing rent roll uses stmt.view; do not independently broaden the role set.
export function mgt172MoneyAllowed(session: Session) {
  return session.kind === "staff" && can(session, "stmt.view");
}
/** $1 org, $2 lease ids. The rent of a draft as the lease's own page reads it: only with its home and its main tenant. */
const DRAFT_RENTS_SQL = `SELECT l.id::text, l.rent_amount_minor::text AS rent, l.currency FROM leases l
  JOIN properties p ON p.id = l.property_id JOIN units u ON u.id = l.unit_id
  JOIN lease_parties lp ON lp.lease_id = l.id AND lp.role = 'primary' JOIN contacts c ON c.id = lp.contact_id
  WHERE l.org_id = $1 AND l.id = ANY($2::uuid[])`;
/** MGT-172 AC1 / MGT-174 AC5: one destination for the actual row scope. */
export function mgt172TenantHref(leaseId: string | null, lease: LeasePanel | null,
  invite: Mgt172Room["invite"], tenantPageReady: boolean) {
  return lease?.state==="ready" && lease.parties.length>1 ? `/m/leases/${leaseId}#tenant-invite`
    : lease?.state==="ready" && lease.parties[0] ? `/m/tenants/${lease.parties[0].contactId}`
    : (invite?.state==="joined" || (invite && tenantPageReady)) ? `/m/tenants/${invite.contactId}` : undefined;
}
export async function readMgt172RoomRows(session: Session, data: PropertyReady, detail: NonNullable<Awaited<ReturnType<typeof propertyDetail>>>, includeOverviewFacts = false): Promise<Mgt172Rooms | undefined> {
  if (data.archived || !await roomInviteEnabledForOrg(session.orgId)) return undefined;
  session=await guardEffectiveSession(session,"props.view");
  const manage = session.kind === "staff" && ["admin","manager"].includes(session.role ?? "") && can(session,"leases.edit") && data.canInvite;
  const tenantPageReady=manage && session.locale==="zh-TW" && await tenantOverviewEnabledForOrg(session.orgId);
  const country=manage ? await loadOrgCountry(session.orgId) : undefined;
  // Reuse the property's exact lease precedence independently of money permission.
  // This is the link target only, not another rent-roll calculation; with it, for those who may see bills, what a tenant who has left still owes or has reported:
  // of the rooms without a present or next lease, whether or not the nightly job has ended that former lease yet.
  const formerByRoom = new Map<string,FormerOwed>(), free = data.rows.filter(row=>row.tenantLeft || !row.leaseStatus).map(row=>row.id);
  const leaseIdsByRoom = (manage || mgt172MoneyAllowed(session)) ? await tx(session.userId,c=>withEffectiveReadAuthority(c,session,"props.view",async()=>{
    const asked = mgt172MoneyAllowed(session) && free.length > 0;
    const {rows}=await c.query<{id:string;lease_id:string|null;former?:FormerOwed|null}>(`SELECT t.id::text, ${propertyLeaseStatusSql("$1","$2::uuid","id")} AS lease_id${
      asked ? `, CASE WHEN t.id=ANY($3::uuid[]) THEN ${formerOwedSql("$1","(SELECT (now() AT TIME ZONE rp.timezone)::date FROM properties rp WHERE rp.id=$2::uuid)","$4::boolean","$5::boolean")} END AS former` : ""} FROM (${propertyTargetsSql("$1","$2::uuid")}) t`,
      [session.orgId,data.id,...(asked ? [free,manage,can(session,"pay.record")] : [])]);
    for (const row of rows) if (row.former) formerByRoom.set(row.id,row.former);
    return new Map(rows.map(row=>[row.id,row.lease_id]));
  }),requireOrgScope(session),{readOnly:true}) : new Map<string,string|null>();
  let money = mgt172MoneyAllowed(session);
  let moneyRows: Awaited<ReturnType<typeof rentRoll>> = [];
  let month: string | undefined;
  const statuses = new Map<string, MoneyMonthRowStatus>();
  const dueDates = new Map<string, string>(), waits = new Map<string, {amount:string;currency:string}>();
  // A read that failed is not the same as no right to see money, and the page says so. A refusal stays silent.
  let moneyUnread = false;
  // The month's bills say on their own which of them has a report. Only such a bill stays without its word when the reports can't be read.
  const withheld = new Set<string>();
  if (money) {
    try {
      moneyRows = await rentRoll(session,data.id);
      const leaseIds = moneyRows.flatMap(row=>row.lease_id ? [row.lease_id] : []);
      // The same 3.0 rent page reader, including its month correction and report visibility, asked for this home's leases only.
      const page = await readMoneyPage(session, {}, {bills:(s,input,deps)=>moneyMonthBills(s,{...input,leaseIds},deps),
        reports:(s,input,deps)=>moneyMonthReports(s,{...input,leaseIds},deps),fullBill:async()=>false});
      month = String(Number(page.month.slice(5)));
      const first = new Set(leaseIds);
      if (page.bills.state === "ready") for (const bill of page.bills.rows) {
        if (!first.delete(bill.leaseId)) continue;
        if (bill.status === "reported" && page.reports.state !== "ready") { if (page.reports.state === "unavailable") withheld.add(bill.leaseId); }
        else {
          statuses.set(bill.leaseId,bill.status === "partial" ? (moneyBillMatchesTab(bill,"future") ? "future" : "due_today") : bill.status);
          if (includeOverviewFacts) dueDates.set(bill.leaseId,bill.dueDate);
          if (includeOverviewFacts && bill.status === "overdue") waits.set(bill.leaseId,{amount:bill.remainingMinor,currency:bill.currency});
          // Several payments that wait, or more than one read holds, have no single amount; 「去確認」 shows each.
          const sent = includeOverviewFacts && bill.status === "reported" && page.reports.state === "ready" && !page.reports.nextCursor ? page.reports.attached.filter(report => report.billRows.some(target => target.leaseId === bill.leaseId && target.month === page.month)) : [];
          if (sent.length === 1) waits.set(bill.leaseId,{amount:sent[0].amountMinor,currency:sent[0].currency});
        }
      }
      moneyUnread = page.bills.state === "unavailable";
      if (page.bills.state !== "ready") { money=false; moneyRows=[]; statuses.clear(); }
    } catch (error) { moneyUnread = (error as {key?:unknown} | null)?.key !== "errors.forbidden"; money=false; moneyRows=[]; statuses.clear(); }
  }
  // MGT-231-AC4: a room whose tenant has left offers what every free room offers. Its invitations come in one read, without whoever lived there.
  const leftRooms = manage ? data.rows.filter(row=>row.tenantLeft).map(row=>row.id) : [];
  const leftInvites = leftRooms.length ? await readLeftRoomInvites(session,leftRooms,includeOverviewFacts) : null;
  const leaseOf = (row: PropertyReady["rows"][number]) => (leaseIdsByRoom.has(row.id) ? leaseIdsByRoom.get(row.id) : row.leaseId) ?? null;
  const rollOf = (row: PropertyReady["rows"][number]) => { const id=leaseIdsByRoom.get(row.id); return moneyRows.find(r=>r.space_id===row.id && (id===undefined || r.lease_id===id)); };
  const hasLeft = (row: PropertyReady["rows"][number]) => row.tenantLeft || money && formerByRoom.has(row.id);
  // One connection for all let rooms, one for all free rooms and one for the drafts, however many rooms the home has.
  const letLeases = manage ? data.rows.flatMap(row=>hasLeft(row) ? [] : leaseOf(row) ?? []) : [];
  const freeRooms = manage ? data.rows.filter(row=>!row.tenantLeft && !row.leaseStatus).map(row=>row.id) : [];
  // Drafts are not in the rent-roll population. Their monthly amount is read only after the same admitted money read.
  const drafts = money ? data.rows.flatMap(row=>row.leaseStatus==="draft" && !rollOf(row)?.rent ? leaseOf(row) ?? [] : []) : [];
  const [leases,freeInvites,draftRents] = await Promise.all([
    letLeases.length ? brandLeasePanels(session,letLeases) : null,
    freeRooms.length ? readFreeRoomInvites(session,freeRooms,includeOverviewFacts) : null,
    drafts.length ? tx(session.userId,c=>withEffectiveReadAuthority(c,session,"props.view",async()=>new Map((await c.query<{id:string;rent:string;currency:string}>(DRAFT_RENTS_SQL,
      [session.orgId,drafts])).rows.map(row=>[row.id,row]))),requireOrgScope(session),{isolation:"repeatable read",readOnly:true}) : null,
  ]);
  const rows = data.rows.map((row): Mgt172Room => {
    const saved = row.kind === "room" ? detail.rooms.find(r=>r.id===row.id) : detail.wholes.find(r=>r.id===row.id);
    const roll = rollOf(row), leaseId = leaseOf(row);
    const people=(row.tenantLeft ? leftInvites : freeInvites)?.get(row.id) ?? null;
    const invite=people?.length===1 ? people[0] : undefined;
    const inviteAvailable = people?.length===0;
    const former=money ? formerByRoom.get(row.id) : undefined, left=hasLeft(row);
    const lease=leaseId && !left ? leases?.get(leaseId) ?? null : null;
    const draft=leaseId && row.leaseStatus==="draft" && !roll?.rent ? draftRents?.get(leaseId) : undefined;
    // PLT-58-AC7: an unpriced room (stored NULL, read back as 0) shows 「—」, never NT$0.
    // MGT-202-AC5c: the rent of the row's one lease. Once the tenant has left it is the list price too, also while they still owe.
    const rent=(left ? undefined : roll?.rent ?? draft?.rent) ?? (left || !row.leaseStatus ? listPrice(saved?.base_rent_minor) : undefined) ?? null;
    const tenantHref = left ? mgt172TenantHref(null,null,invite,tenantPageReady) : mgt172TenantHref(leaseId,lease,invite,tenantPageReady);
    // The month's word belongs to the present lease. Of a former one `owed` says it all: a payment reported, or the amount.
    const billLease=left ? null : leaseId, status=billLease && row.leaseStatus==="active" ? statuses.get(billLease) ?? null : null;
    return {id:row.id,label:row.label || row.unitLabel,place:roomPlace(data.name,row.unitLabel,row.label),
      ...(left ? {leaseId:null,leaseStatus:null,tenantLeft:true as const} : {leaseId,leaseStatus:row.leaseStatus,...(leaseId && row.endDate ? {endDate:row.endDate} : {}),
        ...(leaseId && row.startsOn ? {startsOn:row.startsOn} : {}),...(leaseId && row.leavesOn ? {leavesOn:row.leavesOn} : {})}),
      ...(former ? {owed:{leaseId:former.leaseId,amount:former.amount,currency:detail.property.currency,...(former.late ? {late:former.late} : {}),...(former.reported ? {reported:true as const} : {})}} : {}),callingCode:country?.callingCode,tenantHref,
      personName:former ? former.tenant ?? undefined : lease?.state==="ready" ? lease.tenant : undefined,invite,inviteAvailable,
      ...(money && rent!==null ? {rent:{amount:rent,currency:(left ? undefined : roll?.currency ?? draft?.currency) ?? detail.property.currency,status, ...(includeOverviewFacts && billLease ? {dueDate:dueDates.get(billLease),...(waits.has(billLease) ? {waits:waits.get(billLease)} : {})} : {})}} : {})};
  });
  // MGT-179-AC1: R41's 「新增房間」, for the live admin/manager role (the guard above) with props.edit, on a property with a
  // 分房 戶. Only 分房 戶 are offered, each with its active room names (prefill and the 30-room check); the writer
  // re-checks all of it. The room page (no overview facts) never offers it.
  // Archived room names are read too: they stay taken (the writer's unique check), so the prefill skips them. If that
  // read fails, the entry is left out rather than offering names the server would refuse. An archived property (also
  // refused above, and by the writer's archive admission) and a property whose 分房 戶 are all full get no entry.
  // 30 is B042B_MAX_ROOMS (MGT-80-AC2), kept literal: tests compile this reader with only its current imports resolvable.
  const roomsOf = (unitId:string) => data.rows.filter(row=>row.kind==="room" && row.unitId===unitId).map(row=>row.label);
  const addRoomAllowed = includeOverviewFacts && !data.archived && session.kind==="staff" && ["admin","manager"].includes(session.role ?? "") && can(session,"props.edit")
    && detail.byRoomUnits.some(unit=>roomsOf(unit.id).length<30);
  let archivedNames: {unit_id:string;label:string}[] | null = null;
  if (addRoomAllowed) {
    try {
      archivedNames = await tx(session.userId,c=>withEffectiveReadAuthority(c,session,"props.view",async()=>(await c.query<{unit_id:string;label:string}>(
        `SELECT r.unit_id::text AS unit_id, r.label FROM rooms r JOIN units u ON u.id=r.unit_id AND u.org_id=r.org_id
          JOIN properties p ON p.id=u.property_id AND p.org_id=u.org_id
          WHERE r.org_id=$1 AND u.property_id=$2::uuid AND u.rental_mode='by_room' AND u.archived_at IS NULL AND p.archived_at IS NULL
            AND r.archived_at IS NOT NULL`,
        [session.orgId,data.id])).rows),requireOrgScope(session),{readOnly:true});
    } catch { archivedNames = null; }
  }
  const addRoom = addRoomAllowed && archivedNames
    ? {propertyId:data.id,propertyName:data.name,units:detail.byRoomUnits.map(unit=>({id:unit.id,label:unit.label,rooms:roomsOf(unit.id),
      archived:archivedNames!.filter(row=>row.unit_id===unit.id).map(row=>row.label)}))} : undefined;
  return {rows,manage,money,month,...(moneyUnread || data.rows.some(row=>{const id=row.tenantLeft ? null : leaseIdsByRoom.get(row.id);return id && withheld.has(id);}) ? {moneyUnread:true as const} : {}),...(addRoom ? {addRoom} : {})};
}

/** Audit P-6 (Brand 3.0 property page while room_invite_v1 is OFF): a let room's 月租 is the rent of the SAME
 * lease the MGT-172 rows and 單位與房間 select (propertyLeaseStatusSql: active, else pending_signature, else draft —
 * one lease per room, so a renewal never competes). Same money gate; without it, no amounts. */
export const PROPERTY_LEASE_RENTS_SQL = `SELECT s.space, l.rent_amount_minor::text AS rent, l.currency::text AS currency
  FROM (SELECT t.id::text AS space, ${propertyLeaseStatusSql("$1","$2::uuid","id")} AS lease_id
    FROM (${propertyTargetsSql("$1","$2::uuid")}) t) s
  JOIN leases l ON l.org_id=$1 AND l.id=s.lease_id::uuid
  WHERE l.rent_amount_minor IS NOT NULL`;
export async function readPropertyLeaseRents(session: Session, propertyId: string, deps: {transaction?: typeof tx} = {}): Promise<Record<string, {amount: string; currency: string}>> {
  // B-017: decide money on the LIVE authority (never the session's saved snapshot), then keep both
  // props.view and stmt.view inside the read transaction, exactly as readMgt172RoomRows / rentRoll do.
  if (session.kind !== "staff") return {};
  try {
    const current = await guardEffectiveSession(session, "props.view");
    if (!mgt172MoneyAllowed(current)) return {};
    const admitted = await guardEffectiveSession(current, "stmt.view");
    // One repeatable-read snapshot for the in-transaction authority checks and the rent rows: a revocation or a rent
    // change committed between them cannot return an amount the checked authority never covered (#557 review H1).
    const rows = await (deps.transaction ?? tx)(admitted.userId, c => withEffectiveReadAuthority(c, admitted, "props.view", () =>
      withEffectiveReadAuthority(c, admitted, "stmt.view", async () =>
        (await c.query<{space: string; rent: string; currency: string}>(PROPERTY_LEASE_RENTS_SQL, [admitted.orgId, propertyId])).rows)),
    requireOrgScope(admitted), {isolation: "repeatable read", readOnly: true});
    return Object.fromEntries(rows.map(row => [row.space, {amount: row.rent, currency: row.currency}]));
  } catch (error) {
    // FlowError("errors.forbidden") from the B-017 guards: no money authority now, so no amounts.
    if ((error as {key?: unknown} | null)?.key === "errors.forbidden") return {};
    throw error;
  }
}
