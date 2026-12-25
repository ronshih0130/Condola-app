// MGT-173 visual evidence only. Run after seed.ts against a fresh migrated DB.
// Reuse the MGT-172 disposable fixture recipe for the mixed property (seven
// rooms as in R41-PROP); the wizard and two extra rent states are not needed.
// The manifest contains only non-secret property/room UUIDs, never bearer links.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, ftruncateSync, openSync, writeFileSync } from "node:fs";
import { acceptInvite } from "../src/server/auth";
import { provedJoin } from "../src/server/join-code-test-helper";
import { buildStoredConsent } from "../src/server/consent";
import { query, one, withClient, svc } from "../src/server/db";
import { createLease, createProperty, recordPayment } from "../src/server/domain";
import { ORG_ID, USERS } from "../src/server/ids";
import { useEmailBinding as setEmailBinding } from "../src/server/mail";
import { toMinor } from "../src/server/money";
import { ensureThread, issueMoveInInvoice } from "../src/server/move-in-invoice";
import { issuePortalInvite } from "../src/server/portal-invite";
import { disposableDbUrl } from "../src/server/test-disposable-db";
import { insertTestAuthSession } from "../src/server/test-auth-session";
import { brandProperty } from "../src/server/b3-property";
import { propertyDetail } from "../src/server/queries";
import { readCustodian, setCustodian } from "../src/server/b135b-custodian";
import { readPropertyOverview } from "../src/components/v3/m/properties/overview-data";
import { missingPropertyItems, propertyUrgency } from "../src/components/v3/m/properties/overview-rules";
import { readMgt172RoomRows } from "../src/server/mgt172-room-rows";
import type { Session } from "../src/server/types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const out = process.env.MGT173_FIXTURES;
if (!out) throw new Error("MGT173_FIXTURES required");

// Force the missing-binding mail path and refuse any accidental HTTP call in
// this process. The runner must likewise use a credential-free local app.
process.env.MAIL_PROVIDER = "cloudflare";
// Only this fixture process; the app runner must separately set this switch.
process.env.ESIGN_ENABLED = "true";
setEmailBinding(null);
globalThis.fetch = async () => { throw new Error("Visual fixtures forbid outbound HTTP"); };

// Domain helpers can log caught DB errors. Suppress their output in this
// dedicated process; only the fixed stage diagnostics below go to stdout/stderr.
for (const method of ["log", "info", "warn", "error", "debug"] as const) {
  console[method] = () => undefined;
}

const rentMajor = 12000;
let stage = "seed admission";

async function main(out: string) {
  const admin: Session = {
    userId: USERS.admin, sessionId: await withClient(c => insertTestAuthSession(c, USERS.admin)),
    email: "yating.lin@songxin.demo", name: "Fixture admin", kind: "staff", role: "admin",
    orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW",
    calendar: "gregorian", leaseId: null, consent: buildStoredConsent("signup"),
  };
  const seed = await withClient(c => one<{ owner_id: string; tenant_id: string; today: string; month_start: string; month_end: string; lease_end: string }>(c,
    `SELECT owner.id AS owner_id, tenant.id AS tenant_id,
       (now() AT TIME ZONE o.timezone)::date::text AS today,
       date_trunc('month', now() AT TIME ZONE o.timezone)::date::text AS month_start,
       (date_trunc('month', now() AT TIME ZONE o.timezone) + interval '1 month - 1 day')::date::text AS month_end,
       (date_trunc('month', now() AT TIME ZONE o.timezone) + interval '1 year - 1 day')::date::text AS lease_end
     FROM organizations o
     JOIN contacts owner ON owner.org_id=o.id AND owner.user_id=$2 AND owner.is_owner
     JOIN contacts tenant ON tenant.org_id=o.id AND tenant.user_id=$3 AND tenant.is_tenant
     WHERE o.id=$1 AND o.environment='live'`, [ORG_ID, USERS.owner, USERS.tenant]));

  stage = "feature flags";
  await query(`UPDATE organizations SET feature_flags=coalesce(feature_flags,'{}'::jsonb)
      || '{"brand_v2":true,"brand_v3":true,"room_invite_v1":true,"esign":true,"cotenant_portal_invite":true,"daily_ops_panel":false}'::jsonb,
      firm_kind='firm' WHERE id=$1`, [ORG_ID]);
  const rollout = await query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))
    WHERE key='room_invite_v1'`, [ORG_ID]);
  if (rollout.rowCount !== 1) throw new Error("room invite migration required");

  stage = "properties and rooms";
  async function property(name: string, street: string, labels: string[], extraLabels: string[] = []) {
    const created = await createProperty(admin, {
      name, city: "台北市", district: "信義區", street, currency: "TWD",
      ownerMode: seed.owner_id, ownerName: "", ownerPhone: "", ownerEmail: "",
      canViewTenantPhone: false, unitLabel: "3 樓", floor: "3", rentalMode: "by_room",
      rooms: labels.map(label => ({ label, roomType: "suite", baseRentMajor: rentMajor })),
      extraUnits: extraLabels.length ? [{ label: "5 樓", floor: "5", door: "",
        rooms: extraLabels.map(label => ({ label, roomType: "suite", baseRentMajor: rentMajor })) }] : [],
    });
    if (created.roomIds.length !== labels.length + extraLabels.length) throw new Error("incomplete property fixture");
    return created;
  }
  const evidence = await property("信義路公寓（視覺測試）", "信義路測試101號",
    ["3A","3B","3C","3D","3E","3F","3G"]);
  const [vacant, pending, joined, signing, paid, reported, overdue] = evidence.roomIds;

  async function invite(roomId: string, name: string, email: string, phone: string) {
    const result = await issuePortalInvite(admin, {
      kind: "tenant", contactId: "", pageId: roomId, targetId: roomId,
      roomContact: { name, phone, email },
    }, "http://127.0.0.1:43163");
    if (result.activated) throw new Error("expected a fresh invitation");
    return result;
  }
  stage = "room invitations";
  await invite(pending, "林怡君", "mgt173-pending@example.invalid", "+12025550101");
  const joiningEmail = "mgt173-joined@example.invalid";
  const joining = await invite(joined, "陳品妤", joiningEmail, "+12025550102");
  const joinedPassword = randomUUID();
  const accepted = await acceptInvite(joining.token, "", joinedPassword, joinedPassword,
    { ua: "mgt173-visual-fixture", ip: null }, joiningEmail, "", true, false, await provedJoin(joining.token, joiningEmail));
  if (!accepted.ok) throw new Error("room invitation acceptance failed");

  stage = "pending-signature lease";
  await createLease(admin, {
    roomId: signing, tenantName: "吳冠宇", tenantPhone: "+12025550103",
    tenantEmail: "mgt173-signing@example.invalid", lineUserId: "",
    startDate: seed.month_start, endDate: seed.lease_end, rentMajor, depositMonths: 2,
    depositReason: "", dueDay: 5, splitMethod: "even", periodStart: seed.month_start,
    periodEnd: seed.lease_end, billTotalMajor: null, usageKwh: null, rateMajor: null,
    rateSource: "bill_average", overrideReason: "", subUsages: [], idempotencyKey: randomUUID(),
  });

  // Historical active leases use the same representation as seed.ts (not an
  // electronic-signature operation). The live 3.0 signing path would require
  // identity/documents and potentially delivery. Issue the actual first bill
  // and ledger using the domain helper, with zero deposit so it is rent-only.
  async function historicalLease(propertyId: string, roomId: string, name: string, offset: number, contactId?: string) {
    return svc(admin.userId, async c => {
      const room = await one<{ unit_id: string }>(c,
        "SELECT unit_id FROM rooms WHERE org_id=$1 AND id=$2", [ORG_ID, roomId]);
      const contact = contactId ?? (await one<{ id: string }>(c,
        `INSERT INTO contacts (org_id,is_tenant,display_name,locale)
         VALUES ($1,true,$2,'zh-TW') RETURNING id`, [ORG_ID, name])).id;
      const leaseId = randomUUID();
      const hash = createHash("sha256").update(leaseId).digest("hex");
      const member = await one<{ id: string }>(c,
        "SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2 AND status='active'", [ORG_ID, USERS.admin]);
      await c.query(`INSERT INTO leases (id,org_id,property_id,unit_id,target_room_id,status,esign_status,
          start_date,end_date,currency,rent_amount_minor,due_day,prorate_first_period,deposit_amount_minor,deposit_months,
          document_sha256,signed_at,created_by)
        VALUES ($1,$2,$3,$4,$5,'active','fully_signed',$6,$7,'TWD',$8,5,false,0,0,$9,now(),$10)`,
        [leaseId, ORG_ID, propertyId, room.unit_id, roomId, seed.month_start, seed.lease_end, toMinor(rentMajor), hash, USERS.admin]);
      await c.query("INSERT INTO lease_parties (org_id,lease_id,contact_id,role) VALUES ($1,$2,$3,'primary')", [ORG_ID, leaseId, contact]);
      await c.query(`INSERT INTO lease_signatures (org_id,lease_id,signer_role,contact_id,member_id,status,signing_order,
          signed_name,document_sha256,consent_text_key,signed_at)
        VALUES ($1,$2,'tenant',$3,NULL,'signed',1,$4,$5,'lease.consent',now()),
               ($1,$2,'manager',NULL,$6,'signed',2,$7,$5,'lease.consent',now())`,
        [ORG_ID, leaseId, contact, name, hash, member.id, admin.name]);
      await ensureThread(c, leaseId);
      const invoiceId = await issueMoveInInvoice(c, leaseId, USERS.admin);
      // The move-in helper fixes due_date to current_date+7. Set just fixture
      // dates on the invoice (the money reader compares property-local today).
      await c.query(`UPDATE invoices SET due_date=$3::date+$4::int,
        issue_date=least(issue_date,$3::date+$4::int),period_end=$5::date
        WHERE org_id=$1 AND id=$2`, [ORG_ID, invoiceId, seed.today, offset, seed.month_end]);
      return leaseId;
    });
  }

  stage = "active leases and rent bills";
  const reportedLease = await historicalLease(evidence.propertyId, reported, "張雅文", 0, seed.tenant_id);
  const overdueLease = await historicalLease(evidence.propertyId, overdue, "李佳玲", -1);
  const paidLease = await historicalLease(evidence.propertyId, paid, "蔡明哲", 0);

  stage = "payment report and record";
  const tenant: Session = {
    ...admin, userId: USERS.tenant, sessionId: await withClient(c => insertTestAuthSession(c, USERS.tenant)),
    kind: "tenant", role: null, name: "張雅文", email: "yawen.zhang@tenant.demo", leaseId: reportedLease,
  };
  await recordPayment(tenant, { leaseId: reportedLease, amountMajor: rentMajor, paidOn: seed.today,
    last5: "12345", reference: "MGT173 fixture", requestId: randomUUID() });
  await recordPayment(admin, { leaseId: paidLease, amountMajor: rentMajor, paidOn: seed.today,
    last5: "12345", reference: "MGT173 fixture", requestId: randomUUID() });

  stage = "all-let property and two unit groups";
  const allOk = await property("信義路公寓（都順利・視覺測試）", "信義路測試102號",
    ["3A","3B","3C"], ["5A","5B"]);
  const allOkNames = ["張家豪","王小明","陳怡如","林志豪","黃美玲"];
  const allOkPaid = [true,true,false,true,false];
  for (const [index, roomId] of allOk.roomIds.entries()) {
    const leaseId = await historicalLease(allOk.propertyId, roomId, allOkNames[index], allOkPaid[index] ? 0 : 7);
    if (allOkPaid[index]) await recordPayment(admin, { leaseId, amountMajor: rentMajor, paidOn: seed.today,
      last5: "12345", reference: "MGT173 fixture", requestId: randomUUID() });
  }

  stage = "new property and missing items";
  const fresh = await createProperty(admin, {
    name: "永和公寓（視覺測試）", city: "新北市", district: "永和區", street: "中正路測試100號",
    currency: "TWD", ownerMode: seed.owner_id, ownerName: "", ownerPhone: "", ownerEmail: "",
    canViewTenantPhone: false, unitLabel: "2 樓", floor: "2", rentalMode: "by_room",
    rooms: ["A","B","C"].map((label,index) => ({label,roomType:"suite",baseRentMajor:index===2?9500:10000})),
  });
  if (fresh.roomIds.length !== 3) throw new Error("incomplete new property fixture");
  // createProperty requires an owner and a valid room type. Remove only the
  // synthetic fixture's owner association to model an incomplete imported/new
  // property; the current schema cannot represent the mockup's missing room type.
  await query("DELETE FROM property_owners WHERE org_id=$1 AND property_id=$2", [ORG_ID, fresh.propertyId]);

  stage = "money settings and repair history";
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"b135b_custodian_settings":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  const setting = await setCustodian(admin, async () => ({
    requestId:randomUUID(),kind:"property",target:allOk.propertyId,custodian:"owner",
  }));
  if (setting.status !== "ok") throw new Error("all-let custodian setting unavailable");
  // Historical repair record only: do not dispatch, notify or open a ticket in the UI.
  await query(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,category,priority,status,title,currency)
    SELECT $1,coalesce(max(ticket_number),0)+1,$2,'other','normal','open','合成修繕紀錄','TWD'
    FROM maintenance_tickets WHERE org_id=$1`, [ORG_ID,evidence.propertyId]);

  // Fail before publishing the manifest if the actual UI projection does
  // not see all the states (rather than reproducing the rent calculation).
  stage = "UI reader verification";
  const data = await brandProperty(admin, evidence.propertyId);
  const detail = await propertyDetail(admin, evidence.propertyId);
  if (data.state !== "ready" || !detail) throw new Error("property not ready");
  const projection = await readMgt172RoomRows(admin, data, detail, true);
  if (!projection?.money || !projection.manage) throw new Error("room rows unavailable");
  const byId = new Map(projection.rows.map(row => [row.id, row]));
  if (!byId.get(vacant)?.inviteAvailable || byId.get(pending)?.invite?.state !== "pending" ||
      byId.get(joined)?.invite?.state !== "joined" || byId.get(signing)?.leaseStatus !== "pending_signature") {
    throw new Error("room occupancy states missing");
  }
  for (const [id, expected] of [[reported,"reported"], [overdue,"overdue"], [paid,"paid"]] as const) {
    const row = byId.get(id);
    if (row?.leaseStatus !== "active" || row.rent?.status !== expected) throw new Error("rent status missing");
  }
  const mixedOverview = await readPropertyOverview(admin,data,projection,true);
  const mixedMissing = missingPropertyItems(data.rows,data.id,mixedOverview.moneyMissing,!detail.owner,!!detail.property.address_display);
  if (mixedMissing.map(item=>item.key).join(",") !== "money" || detail.repairs.length === 0 ||
      propertyUrgency(data.rows,projection,mixedOverview.urgencyFacts,mixedMissing.length)?.kind !== "overdue") {
    throw new Error("mixed property overview unavailable");
  }

  stage = "all-let UI reader verification";
  const allOkData = await brandProperty(admin, allOk.propertyId);
  const allOkDetail = await propertyDetail(admin, allOk.propertyId);
  if (allOkData.state !== "ready" || !allOkDetail || allOkData.rows.length !== 5 ||
      allOkDetail.byRoomUnits.map(unit=>unit.label).join(",") !== "3 樓,5 樓") throw new Error("two-unit property unavailable");
  const allOkRows = await readMgt172RoomRows(admin, allOkData, allOkDetail, true);
  if (!allOkRows?.money || !allOkRows.manage || allOkRows.rows.length !== 5 ||
      allOkRows.rows.some(row=>row.leaseStatus !== "active" || row.rent?.status !== (allOkPaid[allOk.roomIds.indexOf(row.id)] ? "paid" : "future"))) {
    throw new Error("all-let rent status missing");
  }
  const allOkOverview = await readPropertyOverview(admin,allOkData,allOkRows,true);
  const allOkMissing = missingPropertyItems(allOkData.rows,allOkData.id,allOkOverview.moneyMissing,!allOkDetail.owner,!!allOkDetail.property.address_display);
  const custodian = await readCustodian(admin,"property",allOk.propertyId);
  if (custodian.status !== "ok" || custodian.resolved !== "owner" || allOkMissing.length ||
      propertyUrgency(allOkData.rows,allOkRows,allOkOverview.urgencyFacts,allOkMissing.length)) throw new Error("all-let property not complete");

  stage = "new property UI reader verification";
  const newData = await brandProperty(admin,fresh.propertyId);
  const newDetail = await propertyDetail(admin,fresh.propertyId);
  if (newData.state !== "ready" || !newDetail || newData.rows.length !== 3 || newData.rows.some(row=>row.leaseStatus)) throw new Error("new property not vacant");
  const newRows = await readMgt172RoomRows(admin,newData,newDetail,true);
  if (!newRows?.money || !newRows.manage || newRows.rows.some(row=>!row.inviteAvailable || row.rent?.status)) throw new Error("new property room rows unavailable");
  const newOverview = await readPropertyOverview(admin,newData,newRows,true);
  const newMissing = missingPropertyItems(newData.rows,newData.id,newOverview.moneyMissing,!newDetail.owner,!!newDetail.property.address_display);
  if (newMissing.map(item=>item.key).join(",") !== "owner,money" ||
      propertyUrgency(newData.rows,newRows,newOverview.urgencyFacts,newMissing.length)?.kind !== "missing") throw new Error("new property missing items unavailable");

  stage = "fixture manifest";
  const lines = [
    `MGT173_PROPERTY_ID=${evidence.propertyId}`,
    `MGT173_ALLOK_PROPERTY_ID=${allOk.propertyId}`,
    `MGT173_NEW_PROPERTY_ID=${fresh.propertyId}`,
    `MGT173_OVERDUE_LEASE_ID=${overdueLease}`,
    ...evidence.roomIds.map((id,index)=>`MGT173_MIXED_ROOM_${index+1}=${id}`),
    ...allOk.roomIds.map((id,index)=>`MGT173_ALLOK_ROOM_${index+1}=${id}`),
    ...fresh.roomIds.map((id,index)=>`MGT173_NEW_ROOM_${index+1}=${id}`),
  ];
  // The runner may supply a pre-created mktemp path. Enforce 0600 even
  // for an existing file, and never follow a symbolic link.
  const fd = openSync(out, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
    ftruncateSync(fd, 0);
    writeFileSync(fd, lines.join("\n") + "\n");
  } finally { closeSync(fd); }
}

main(out).then(() => {
  process.stdout.write("MGT-173 visual fixtures ready\n");
  process.exit(0);
}, () => {
  // Never print exception messages, query parameters, invite links or session secrets.
  process.stderr.write(`MGT-173 visual fixtures failed at ${stage}\n`);
  process.exit(1);
});
