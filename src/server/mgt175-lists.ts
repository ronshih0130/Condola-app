import type { Client } from "pg";
import { brandV3ReadForOrg } from "./brand-v3";
import { brandV2Enabled } from "./brand-v2";
import { guardEffectiveSession, customAuthorityAllowsOn, withEffectiveReadAuthority, withEffectiveAuthority } from "./b017-custom-role-governance";
import { assertCurrentArchiveCaller } from "./record-archive-caller";
import { assertPerm, can } from "./perms";
import { svc, tx } from "./db";
import { requireOrgScope } from "./org-guard";
import { FlowError, logServerError } from "./errors";
import { TENANTS_ADMISSION_SQL, TENANTS_LIST_SQL } from "./b3-tenants";
import { PROPERTY_ROOMS_SQL, propertyAddressDisplaySql } from "./b3-property";
import { CURRENT_PRIMARY_OWNER_SQL, formerOwedSql, type FormerOwed } from "./property-occupancy";
import { propertyRoomState, tenantHasLeft, type PropertyRoomFacts } from "./b3-property-rules";
import { leasesListSql, type LeaseListRow } from "./b3-leases";
import { LEASE_GAP_IDS_SQL } from "./b3-lease-panel";
import { nextTenantSql, OWN_LEASE_SQL, ROOM_INVITE_STATE_SQL, roomInviteEnabledForOrg, type RoomInviteRow } from "./room-invite";
import { roomInviteEnabledOn } from "./portal-tenant-gate";
import { LIVE_CONTACT_INVITE_SQL, tenantHistoryPartySql, tenantRoomAssociationSql } from "./invite-card";
import { rejectedSigningDeliverySql } from "./esign/create-signing-state";
import { esignAvailableFor, requireEsignOrganization, EsignUnavailable } from "./esign/access";
import { renewalLane } from "./b071-renewal-lane";
import { renewalNeedsIntent } from "../components/v3/m/properties/overview-data";
import type { RenewalResult } from "./b071-renewal";
import { taipeiDate } from "../lib/b071-renewal-ui";
import { moneyMonthStatus, mgt175CurrentMonthSql, mgt175OpenMonthsSql, type MoneyMonthRowStatus } from "./b3-money-month";
import { leaseEndEnabledForOrg } from "./b124-lease-end";
import { LEASE_HOME_RANK } from "./lease-last-day";
import { dailyOpsPayConfirmEnabledForOrg, dailyOpsPanelEnabledForOrg } from "./b057-daily-ops-flags";
import { unpaidBalanceMinor } from "../i18n/copy-limits";
import { custodianSettingsEnabled } from "./b135b-custodian";
import { staffInviteVisible } from "./b040-staff-ui";
import { staffInvitePath, staffRoomInvitePath } from "../lib/staff-invite";
import { consentCoversCurrent } from "./consent";
import { loadOrgCountry } from "./org-country";
import { tenantOverviewEnabledForOrg } from "./b3-tenant-one";
import { missingPropertyItems } from "../components/v3/m/properties/overview-rules";
import { propertyListTurn, leaseListTurn, roomListTurn, tenantListTurn, type Turn } from "../components/v3/m/lists/rules";
import type { Mgt172Room } from "../components/v3/m/properties/room-rows";
import { leftRentStatus } from "./mgt172-room-rows";
import { mgt172ListPrice, mgt172RoomPlace } from "../components/v3/m/properties/room-row-rules";
import type { Session } from "./types";

// AC7: one bounded organisation snapshot, not a record-page reader loop. The
// lookahead is deliberate: never publish partial counts on an oversized result.
export const MGT175_LIMIT = 1000;
export type ListKind = "properties" | "leases" | "tenants" | "units";
export type ListRow = {
  id: string; name: string; place?: string | null; turn: Turn; status: string;
  search?: string; occupied?: number; rooms?: number; owner?: string|null;
  endDate?: string|null; movedOutOn?: string; rent?: string; debt?: string; currency?: string; reportId?: string; reportMonth?: string;
  phone?: string|null; leaseStatus?: string|null; joined?: boolean;
  room?: Mgt172Room; legacyInviteHref?:string; roomKind?: "room"|"whole_unit"; property?: string;
};
export type ListData = {state:"ready";rows:ListRow[];accountant:boolean;phone:boolean;money:boolean;manage:boolean;clickable:boolean;month:string;canConfirm:boolean}
  | {state:"off"|"unavailable"|"forbidden"};
export type Options = {reports:boolean;financial:boolean;legacyInvites:boolean;manage:boolean;phone:boolean;money:boolean;invites:boolean;delivery:boolean;renew:boolean;leaseEnd:boolean;directory:boolean;accountant:boolean};
export function listNeedsService(kind:ListKind,o:Pick<Options,"invites"|"delivery"|"renew"|"financial">):boolean {
  return kind==="leases"?o.renew:kind==="tenants"?o.invites||o.delivery:o.invites||o.delivery||o.renew||o.financial;
}
const bound = MGT175_LIMIT+1;
const READ = {readOnly:true as const,isolation:"repeatable read" as const};

// The exact single contact-wide invitation selected by invite-card.ts. Do not
// query a second pending invitation when it belongs to a different lease/role.
const pending = (contact:string) => `SELECT i.id,i.kind,i.lease_id,i.target_room_id,i.target_unit_id
  FROM invitations i WHERE i.org_id=$1 AND i.contact_id=${contact} AND ${LIVE_CONTACT_INVITE_SQL}
  ORDER BY i.created_at DESC,i.id LIMIT 1`;
const delivery = (o:Options, invite:string) => o.delivery ? `EXISTS(SELECT 1 FROM app.mgt172_invite_delivery d WHERE d.org_id=$1 AND d.invitation_id=${invite} AND d.state='rejected')` : "false";
const renew = (o:Options, lease:string, status:string, end:string, renewal:string) => o.renew ?
  `CASE WHEN ${status}='active' AND ${renewal}='none' AND ${end}::date BETWEEN ($3::timestamptz AT TIME ZONE 'Asia/Taipei')::date
  AND ($3::timestamptz AT TIME ZONE 'Asia/Taipei')::date+60 THEN app.b071_read_renewal($1,$4::uuid,$5::text,$6::uuid,${lease}::uuid,NULL,NULL,$7::boolean) END` : "NULL::jsonb";

function months(o:Options, sql:string) {
  // Same month/bill population and allocation rules as the tenant record page.
  const source = sql.replaceAll("$2::date","date_trunc('month',$3::timestamptz)::date");
  return o.money ? source :
    `SELECT NULL::text AS "leaseId",NULL::text AS month,NULL::text AS currency,0 AS currency_count,NULL::text AS "dueDate",
    '0' AS "totalMinor",'0' AS "confirmedMinor",'0' AS "remainingMinor",NULL::text AS "propertyToday",false AS has_pending_report,false AS counted,NULL::text AS "reportId" WHERE false`;
}
type Month = {month:string;currency:string;currency_count:number;dueDate:string;totalMinor:string;confirmedMinor:string;remainingMinor:string;propertyToday:string;has_pending_report:boolean;counted:boolean;reportId:string|null};
export function billStatus(bill:Month|null, reports:boolean): MoneyMonthRowStatus|null {
  if (!bill) return null;
  if (bill.currency_count!==1) throw Error("Incomplete list month");
  if (!bill.counted) return "stopped";
  const status=moneyMonthStatus(bill.totalMinor,bill.confirmedMinor,reports && bill.has_pending_report,bill.dueDate,bill.propertyToday);
  return status==="partial" ? bill.dueDate===bill.propertyToday ? "due_today":"future" : status;
}

export function roomFactsSql(o:Options) {
  // PROPERTY_ROOMS_SQL already resolves the record page's target, missing
  // fields and lease precedence. The outer property id is fixed SQL, not input.
  // "leaseKey": under row security a cast from text inside "people" keeps PostgreSQL from finding a lease's people by its
  // number; it then reads the whole company's for every room.
  // "OFFSET 0" in "people" looks each person up once per lease party; without it PostgreSQL goes through all contacts first.
  const roomSql=PROPERTY_ROOMS_SQL.replaceAll("$2::uuid","p0.id");
  // MGT-231-AC4: the tenant of the shown lease has left (tenantHasLeft). The room is offered like a free one; whoever lived there is not the next tenant.
  const left=`(f."leaseStatus"='active' AND NOT f."rentedToday")`;
  // What a former lease still owes (formerOwedSql), only for rooms without a present or next lease. The month is read for the shown leases alone, also
  // an ended one whatever lease_end_invoices says: that switch adds them to the rent page, and here a payment reported before the nightly job keeps its word after it.
  const former=o.money ? `CASE WHEN t.free THEN ${formerOwedSql("$1","(now() AT TIME ZONE p0.timezone)::date",String(o.manage))} END`:"NULL::jsonb";
  const billLease='coalesce(f.former->>\'leaseId\',f."leaseId")';
  return `WITH facts AS MATERIALIZED (
    SELECT p0.id::text AS property,p0.name AS "propertyName",${propertyAddressDisplaySql("p0")} AS address,
      (SELECT c.display_name FROM property_owners po JOIN contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
        WHERE po.org_id=$1 AND po.property_id=p0.id AND ${CURRENT_PRIMARY_OWNER_SQL}
        ORDER BY po.id LIMIT 1) AS owner,
      f.*,f."leaseId"::uuid AS "leaseKey",${former} AS former,p0.currency::text AS currency,
      ${o.financial ? "(app.b135b_read_custodian($1,$4::uuid,$5::text,$6::uuid,'property',p0.id) @> '{\"status\":\"ok\",\"resolved\":null}'::jsonb)" : "false"} AS "moneyMissing",
      ${o.money ? "coalesce(CASE WHEN NOT t.free THEN l.rent_amount_minor END,r.base_rent_minor,u.base_rent_minor)::text" : "NULL::text"} AS rent
    FROM properties p0 LEFT JOIN LATERAL (${roomSql}) f ON true
    LEFT JOIN LATERAL (SELECT f.id::uuid AS id,f."unitId"::uuid AS unit_id,f.kind,(f."leaseStatus" IS NULL OR ${left}) AS free OFFSET 0) t ON f.id IS NOT NULL
    LEFT JOIN leases l ON l.org_id=$1 AND l.id=f."leaseId"::uuid
    LEFT JOIN units u ON u.org_id=$1 AND u.id=f."unitId"::uuid
    LEFT JOIN rooms r ON r.org_id=$1 AND r.id=f.id::uuid AND f.kind='room'
    WHERE p0.org_id=$1 AND p0.archived_at IS NULL ORDER BY p0.created_at,p0.id,f."unitLabel",f.label,f.id LIMIT ${bound}
  ), bills AS MATERIALIZED (${months(o,mgt175CurrentMonthSql(`ARRAY(SELECT DISTINCT ${billLease}::uuid FROM facts f WHERE ${billLease} IS NOT NULL)`,o.reports))})
  SELECT f.*,to_jsonb(b) AS bill,
    ${renew(o,'f."leaseId"','f."leaseStatus"','f."endDate"','f."renewalStatus"')} AS renewal,
    ${o.manage ? `(SELECT jsonb_agg(jsonb_build_object('id',c.id,'name',c.display_name) ORDER BY CASE lp.role WHEN 'primary' THEN 0 ELSE 1 END,lp.created_at,lp.id)
      FROM lease_parties lp CROSS JOIN LATERAL (SELECT c.id,c.display_name FROM contacts c WHERE c.org_id=lp.org_id AND c.id=lp.contact_id OFFSET 0) c WHERE lp.org_id=$1 AND lp.lease_id=f."leaseKey" AND lp.role IN ('primary','co_tenant'))`:"NULL::jsonb"} AS people,
    ${o.invites ? `CASE WHEN f.id IS NOT NULL AND (f."leaseStatus" IS NULL OR ${left}) THEN
      (SELECT jsonb_agg(jsonb_build_object('state',i.state,'contactId',i.contact_id,'name',i.name,'inviteId',i.invitation_id,'invitedAt',i.invited_at,'joinedAt',i.joined_at)) FROM (${ROOM_INVITE_STATE_SQL.replaceAll("$2","f.id::uuid")}) i WHERE ${nextTenantSql("i",`l.unit_id=f."unitId"::uuid AND (${left} OR ${OWN_LEASE_SQL("f.id::uuid")})`)}) END`:"NULL::jsonb"} AS invites,
    ${o.delivery ? rejectedSigningDeliverySql('f."leaseId"::uuid'):"false"} AS failed
  FROM facts f LEFT JOIN bills b ON b."leaseId"=${billLease} ORDER BY f."propertyName",f.property,f."unitLabel",f.label,f.id`;
}
type RoomFact = PropertyRoomFacts & {property:string;propertyName:string;address:string;owner:string|null;currency:string;rent:string|null;former:FormerOwed|null;bill:Month|null;renewal:RenewalResult|null;people:{id:string;name:string}[]|null;invites:RoomInviteRow[]|null;failed:boolean;moneyMissing:boolean};
function roomModel(f:RoomFact,o:Options,callingCode:string|undefined,tenantReady:boolean):Mgt172Room {
  const invite=f.invites?.length===1 ? f.invites[0]:undefined;
  const people=f.people??[], former=o.money ? f.former:null, left=tenantHasLeft(f)||!!former, month=former||f.leaseStatus==="active"?billStatus(f.bill,o.reports):null;
  const tenantHref=left ? invite && (invite.state==="joined"||tenantReady) ? `/m/tenants/${invite.contactId}`:undefined : people.length>1 ? `/m/leases/${f.leaseId}#tenant-invite` : people[0] ? `/m/tenants/${people[0].id}`
    : invite && (invite.state==="joined"||tenantReady) ? `/m/tenants/${invite.contactId}`:undefined;
  // PLT-58-AC7: without a lease the amount is the list price, also once the tenant has left (MGT-202-AC5c); an unpriced (0) room shows 「—」.
  const rent=f.leaseId && !left ? f.rent : mgt172ListPrice(f.rent) ?? null, status=left ? leftRentStatus(month):month;
  return {id:f.id,label:f.label||f.unitLabel,place:mgt172RoomPlace(f.propertyName,f.unitLabel,f.label),...(left ? {leaseId:null,leaseStatus:null,tenantLeft:true as const}
      :{leaseId:f.leaseId??null,leaseStatus:f.leaseStatus,...(f.leaseId && f.endDate ? {endDate:f.endDate}:{}),...(f.startsOn ? {startsOn:f.startsOn}:{}),...(f.leavesOn ? {leavesOn:f.leavesOn}:{})}),
    ...(former ? {owed:{leaseId:former.leaseId,amount:former.amount,currency:f.currency,...(former.late ? {late:former.late}:{})}}:{}),
    ...(callingCode?{callingCode}:{}),tenantHref,personName:(former ? former.tenant : people[0]?.name)??undefined,invite,inviteAvailable:o.invites && (left || !f.leaseStatus) && !f.invites?.length,
    ...(o.money && (rent!==null || (left && status)) ? {rent:{amount:rent,currency:f.currency,status,dueDate:f.bill?.dueDate}}:{})};
}
function projectRooms(facts:RoomFact[],o:Options,kind:ListKind,callingCode:string|undefined,tenantReady:boolean):ListRow[] {
  if (kind==="units") return facts.filter(f=>f.id).map(f=>{
    const room=roomModel(f,o,callingCode,tenantReady);
    return {id:f.id,name:room.label,place:f.propertyName,turn:roomListTurn(room),status:"room",room,roomKind:f.kind,property:f.propertyName,legacyInviteHref:o.legacyInvites && (!o.invites || (!room.tenantHref && !room.inviteAvailable)) ? (f.kind==="room"?staffRoomInvitePath(f.id):staffInvitePath(f.unitId)):undefined};
  });
  const groups=new Map<string,RoomFact[]>();
  for (const fact of facts) groups.set(fact.property,[...(groups.get(fact.property)??[]),fact]);
  return [...groups].map(([id,group])=>{
    const head=group[0], relevant=group.filter(f=>f.id), rows=relevant.map(propertyRoomState), projection={rows:relevant.map(f=>roomModel(f,o,callingCode,tenantReady)),money:o.money,manage:o.manage};
    const extra=relevant.flatMap(f=>[
      ...(f.failed?[{kind:"inviteFailed" as const,roomId:f.id}]:[]),
      ...(!tenantHasLeft(f) && renewalNeedsIntent(f.renewal)?[{kind:"renewal" as const,roomId:f.id,date:f.endDate??undefined}]:[]),
    ]);
    // Same facts as the property page: the shown owner and the shown address (MGT-173-AC3, audit P-4).
    const missing=missingPropertyItems(rows,id,head.moneyMissing,!head.owner,head.address!=="").length;
    const status=propertyListTurn(rows,projection,extra,missing);
    return {id,name:head.propertyName,place:head.address,owner:head.owner,occupied:rows.filter(r=>r.leaseStatus==="active" && r.occupied).length,rooms:rows.length,turn:status.turn,status:status.urgency?.kind==="overdue" && status.urgency.owed?"owed":status.urgency?.kind??(status.vacant?"vacant":status.turn==="waiting"?(projection.rows.some(r=>r.invite?.state==="pending")?"invited":"pending_signature"):"occupied")};
  });
}
export function leaseFactsSql(o:Options) {
  return `WITH base AS MATERIALIZED (${leasesListSql(false).replaceAll("$2::text","NULL::text").replaceAll("ILIKE $2","ILIKE NULL::text").replace("LIMIT $4 OFFSET $5",`LIMIT ${bound}`)}),
   bills AS MATERIALIZED (${months(o,mgt175OpenMonthsSql(o.leaseEnd,'ARRAY(SELECT id::uuid FROM base)',o.reports))}),
   gaps AS MATERIALIZED (${LEASE_GAP_IDS_SQL.replace("$2::uuid[]",'ARRAY(SELECT id::uuid FROM base)')})
   SELECT b.*,l.rent_amount_minor::text AS rent,l.currency::text AS currency,
      ${renew(o,"l.id","l.status::text","l.end_date","l.renewal_status::text")} AS renewal,
      g.id IS NOT NULL AS gap,to_jsonb(m) AS bill,
      ${o.money ? `(SELECT jsonb_agg(jsonb_build_object('status',i.status,'balance',i.balance_minor::text))
        FROM invoices i JOIN properties p ON p.org_id=i.org_id AND p.id=i.property_id
        WHERE i.org_id=$1 AND i.lease_id=l.id AND i.status IN ('open','partially_paid')
          AND i.due_date<($3::timestamptz AT TIME ZONE p.timezone)::date)`:"NULL::jsonb"} AS debts

   FROM base b JOIN leases l ON l.id=b.id::uuid AND l.org_id=$1
   LEFT JOIN bills m ON m."leaseId"=b.id LEFT JOIN gaps g ON g.id=b.id ORDER BY l.created_at DESC,l.id`;
}
type LeaseFact=LeaseListRow&{rent:string;currency:string;renewal:RenewalResult|null;gap:boolean;bill:Month|null;debts:Parameters<typeof unpaidBalanceMinor>[0]|null};
function projectLease(f:LeaseFact,o:Options):ListRow {
  const status=billStatus(f.bill,o.reports);
  const choice=leaseListTurn({status:f.status,ended:f.ended,reported:status==="reported",overdue:status==="overdue",renewal:renewalNeedsIntent(f.renewal),gap:f.gap});
  return {id:f.id,name:f.tenant,place:f.place,endDate:f.endDate,...(f.movedOutOn?{movedOutOn:f.movedOutOn}:{}),turn:choice.turn,status:choice.status,
    ...(o.money? {rent:f.rent,currency:f.currency,debt:String(unpaidBalanceMinor(f.debts??[])),reportId:status==="reported"?f.bill?.reportId??undefined:undefined,reportMonth:status==="reported"?f.bill?.month:undefined}:{})};
}

export function tenantFactsSql(o:Options) {
  // Reuse the admitted directory/legacy population and lease place history.
  // The shared tenantRoomAssociationSql filters by the latest scoped move-out
  // before this lateral can override history (including the failed predicate).
  // Room-invite OFF retains the existing R2-TEN LINE-link fact; never read auth.users
  // or broaden grants to obtain a password-readiness projection.
  const base=TENANTS_LIST_SQL.replace("f.id::text,f.name,f.place,f.phone,","f.id::text,f.name,f.place,f.places,f.legal_name,f.phone,")
    .replaceAll("$2::text","NULL::text").replaceAll("ILIKE $2","ILIKE NULL::text").replaceAll("$3::boolean",String(o.directory))
    .replaceAll("$4::boolean",String(o.phone)).replaceAll("$5::boolean","false").replaceAll("$6::boolean","false")
    .replaceAll("$7::text","NULL::text").replaceAll("$8::uuid","NULL::uuid").replace("LIMIT $9",`LIMIT ${bound}`);
  // "contactKey": under row security a cast from text inside "history" keeps PostgreSQL from finding a person's leases by their
  // number; it then reads the whole company's leases for every person.
  return `WITH base AS MATERIALIZED (SELECT listed.*,listed.id::uuid AS "contactKey" FROM (${base}) listed)
    SELECT br.*,${o.invites?'CASE WHEN association."targetId" IS NOT NULL THEN NULL ELSE history.status END':"history.status"} AS "leaseStatus",
      coalesce(${o.invites?"association.place":"NULL"},history.place) AS "leasePlace",
      ${o.manage? (o.invites ? `(i.id IS NULL AND app.mgt172_contact_joined($1,br.id::uuid))` :
         `(i.id IS NULL AND br."lineLinked")`): (o.accountant?"NULL::boolean":'br."lineLinked"')} AS joined,
      ${o.manage?"i.id IS NOT NULL":"false"} AS invited,
      ${o.manage? `(i.kind='tenant' AND (${o.invites?'CASE WHEN association."targetId" IS NOT NULL THEN i.lease_id IS NULL AND coalesce(i.target_room_id,i.target_unit_id)::text=association."targetId" ELSE i.lease_id=history.id END':"i.lease_id=history.id"}) AND ${delivery(o,"i.id")})`:"false"} AS failed
    FROM base br LEFT JOIN LATERAL (
      SELECT l.id,l.status::text,p.name||' '||u.label||coalesce(' '||r.label,'') AS place
      FROM lease_parties lp JOIN leases l ON l.org_id=lp.org_id AND l.id=lp.lease_id
      JOIN properties p ON p.org_id=l.org_id AND p.id=l.property_id JOIN units u ON u.org_id=l.org_id AND u.id=l.unit_id
      LEFT JOIN rooms r ON r.org_id=l.org_id AND r.id=l.target_room_id
      WHERE lp.org_id=$1 AND lp.contact_id=br."contactKey" AND ${tenantHistoryPartySql(o.directory)}
      AND l.status IN ('active','pending_signature','ended','terminated')
      ORDER BY ${LEASE_HOME_RANK},CASE WHEN ${LEASE_HOME_RANK}=1 THEN l.start_date END,l.start_date DESC,l.id LIMIT 1
    ) history ON true
    ${o.manage?`LEFT JOIN LATERAL (${pending('br."contactKey"')}) i ON true`:""}
    ${o.invites?`LEFT JOIN LATERAL (${tenantRoomAssociationSql(o.directory).replaceAll("$2","br.id::uuid")}) association ON history.status IS NULL OR history.status IN ('ended','terminated')`:""}
    ORDER BY br.name,br.id`;
}
type TenantFact={id:string;name:string;place:string|null;places:string|null;legal_name:string|null;phone:string|null;leaseStatus:string|null;leasePlace:string|null;joined:boolean;invited:boolean;failed:boolean};
function projectTenant(f:TenantFact,o:Options):ListRow {
  const turn=o.accountant?"rest":tenantListTurn({former:f.leaseStatus==="ended"||f.leaseStatus==="terminated",joined:f.joined,leaseStatus:f.leaseStatus,phone:f.phone,canViewPhone:o.phone,invite:o.manage?(f.invited?"pending":f.joined?"joined":"none"):undefined,failed:f.failed});
  return {id:f.id,name:f.name,place:f.leasePlace??f.place,search:[f.places,f.leasePlace,!o.accountant?f.legal_name:null].filter(Boolean).join(" "),turn,status:f.joined?"joined":"notJoined",leaseStatus:f.leaseStatus,
    ...(o.phone?{phone:f.phone}:{}),...(!o.accountant?{joined:f.joined}: {})};
}

export async function readMgt175List(session:Session, kind:ListKind, now=new Date()):Promise<ListData> {
  try {
    if (!await brandV3ReadForOrg(session.orgId)) return {state:"off"};
    if ((kind==="properties"||kind==="leases") && !await dailyOpsPanelEnabledForOrg(session.orgId)) return {state:"off"};
    session=await guardEffectiveSession(session,"props.view");
    assertPerm(session,"props.view");
    if (session.needsSandbox || session.kind!=="staff" || !consentCoversCurrent(session.consent??null)) throw new FlowError("errors.forbidden");
    if (kind==="leases") assertPerm(session,"leases.edit");
    const scope=requireOrgScope(session);
    const manage=can(session,"leases.edit") && ["admin","manager"].includes(session.role??"")
      && await tx(session.userId,c=>customAuthorityAllowsOn(c,session,"leases.edit"),scope,READ);
    if (kind==="leases" && !manage) throw new FlowError("errors.forbidden");
    const accountant=session.role==="accountant";
    const invites=kind!=="leases" && manage && await roomInviteEnabledForOrg(session.orgId);
    const deliveryOn=invites && await esignAvailableFor(session);
    const financial=kind==="properties" && manage && invites && await custodianSettingsEnabled(session);
    const legacyInvites=kind==="units" && manage && await staffInviteVisible(session);
    const renewOn=kind!=="tenants" && manage && await renewalLane(session.orgId)==="v3";
    const leaseEnd=await leaseEndEnabledForOrg(session.orgId);
    const tenantReady=kind==="units" && invites && session.locale==="zh-TW" && await tenantOverviewEnabledForOrg(session.orgId);
    const callingCode=kind==="units" && invites ? (await loadOrgCountry(session.orgId)).callingCode:undefined;
    const canConfirm=kind==="leases" && can(session,"pay.record") && await dailyOpsPayConfirmEnabledForOrg(session.orgId);
    const projection={invites,delivery:deliveryOn,renew:renewOn,financial};
    const run=async(c:Client,service:boolean):Promise<ListData|null>=>{
      await c.query("SET LOCAL statement_timeout = '8s'");
      // Service role only for existing gated invite/renewal projections; current
      // membership and effective authorities are checked before any data read.
      await assertCurrentArchiveCaller(c,session);
      const context=(await c.query<{role:string;directory:boolean}>(TENANTS_ADMISSION_SQL,[session.orgId,session.sessionId,session.userId,session.environment,session.liveOrgId])).rows[0];
      if (!context || context.role!==session.role) throw new FlowError("errors.forbidden");
      if (!await customAuthorityAllowsOn(c,session,"props.view")) throw new FlowError("errors.forbidden");
      const effectiveManage=manage && await customAuthorityAllowsOn(c,session,"leases.edit");
      if (kind==="leases" && !effectiveManage) throw new FlowError("errors.forbidden");
      if (service && !effectiveManage) return null;
      const phone=kind==="tenants" && !accountant && await customAuthorityAllowsOn(c,session,"tenants.contact") && can(session,"tenants.contact");
      const money=kind!=="tenants" && can(session,"stmt.view") && await customAuthorityAllowsOn(c,session,"stmt.view");
      const roomGate=service && effectiveManage && projection.invites && await roomInviteEnabledOn(c,session.orgId);
      let delivery=deliveryOn && roomGate;
      if(delivery) try {await requireEsignOrganization(c,session,false);} catch(e) {if(e instanceof EsignUnavailable) delivery=false;else throw e;}
      const reports=money && can(session,"pay.record") && await customAuthorityAllowsOn(c,session,"pay.record");
      const o:Options={reports,financial:roomGate && projection.financial,legacyInvites:effectiveManage && legacyInvites,manage:effectiveManage,phone,money,invites:roomGate,delivery,renew:service && effectiveManage && projection.renew,leaseEnd,directory:context.directory,accountant};
      // A gate or effective authority may have changed since the metadata probe.
      // Never execute an ungated list snapshot via the service connection.
      if (service && !listNeedsService(kind,o)) return null;
      // Bind only placeholders actually used by this fixed query.
      const sql=kind==="leases"?leaseFactsSql(o):kind==="tenants"?tenantFactsSql(o):roomFactsSql(o);
      const values=[session.orgId,null,now.toISOString(),session.liveOrgId,session.environment,session.sessionId,brandV2Enabled()];
      // PostgreSQL requires every numbered placeholder to have a type, even if
      // a feature gate omits one. A typed parameter CTE keeps the ABI uniform.
      const statement=`WITH pins AS (SELECT $1::uuid,$2::text,$3::timestamptz,$4::uuid,$5::text,$6::uuid,$7::boolean) SELECT result.*,to_char($3::timestamptz AT TIME ZONE org.timezone,'YYYY-MM') AS list_month FROM (${sql}) result JOIN organizations org ON org.id=$1`;
      if(service) await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)",[session.orgId,session.environment]);
      const found=(await (service
        ? withEffectiveAuthority(c,session,"leases.edit",()=>c.query(statement,values))
        : c.query(statement,values))).rows;
      if(found.length>MGT175_LIMIT) throw Error("List exceeds bounded snapshot");
      const rows=kind==="leases"? (found as LeaseFact[]).map(f=>projectLease(f,o)):kind==="tenants"?(found as TenantFact[]).map(f=>projectTenant(f,o)):projectRooms(found as RoomFact[],o,kind,callingCode,tenantReady);
      const month=(found[0]?.list_month as string|undefined)??taipeiDate(now).slice(0,7);
      // Native P-MNT lacks props.view (AC6); clickable also covers a custom props.view grant.
      return {state:"ready",rows,accountant,phone,money,manage:o.manage,clickable:session.role!=="maintenance",month,canConfirm:canConfirm && await customAuthorityAllowsOn(c,session,"pay.record")};
    };
    if (listNeedsService(kind,projection)) {
      const result=await svc(session.userId,c=>run(c,true),READ);
      if (result!==null) return result;
    }
    return (await tx(session.userId,c=>withEffectiveReadAuthority(c,session,"props.view",()=>run(c,false)),scope,READ))??{state:"unavailable"};
  } catch(error) {
    if(error instanceof FlowError && error.key==="errors.forbidden") return {state:"forbidden"};
    logServerError("mgt175_lists",error);
    return {state:"unavailable"};
  }
}
