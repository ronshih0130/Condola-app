// MGT-172 visual evidence only. Run after seed.ts against a fresh migrated DB.
// The manifest contains only non-secret property/room UUIDs, never bearer links.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, ftruncateSync, openSync, writeFileSync } from "node:fs";
import { acceptInvite } from "../src/server/auth";
import { provedJoin } from "../src/server/join-code-test-helper";
import { buildStoredConsent } from "../src/server/consent";
import { query, one, withClient, svc } from "../src/server/db";
import { createLease, createProperty, recordPayment } from "../src/server/domain";
import { esignFlowV3 } from "../src/server/esign/v3";
import { ORG_ID, USERS } from "../src/server/ids";
import { useEmailBinding as setEmailBinding } from "../src/server/mail";
import { toMinor } from "../src/server/money";
import { ensureThread, issueMoveInInvoice } from "../src/server/move-in-invoice";
import { issuePortalInvite } from "../src/server/portal-invite";
import { disposableDbUrl } from "../src/server/test-disposable-db";
import { insertTestAuthSession } from "../src/server/test-auth-session";
import { brandProperty } from "../src/server/b3-property";
import { propertyDetail, vacantRooms } from "../src/server/queries";
import { readMgt172RoomRows } from "../src/server/mgt172-room-rows";
import type { Session } from "../src/server/types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const out = process.env.MGT172_FIXTURES;
if (!out) throw new Error("MGT172_FIXTURES required");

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
      || '{"brand_v2":true,"brand_v3":true,"room_invite_v1":true,"esign":true,"cotenant_portal_invite":true}'::jsonb,
      firm_kind='firm' WHERE id=$1`, [ORG_ID]);
  const rollout = await query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))
    WHERE key='room_invite_v1'`, [ORG_ID]);
  if (rollout.rowCount !== 1) throw new Error("room invite migration required");

  stage = "properties and rooms";
  async function property(name: string, street: string, labels: string[]) {
    const created = await createProperty(admin, {
      name, city: "台北市", district: "信義區", street, currency: "TWD",
      ownerMode: seed.owner_id, ownerName: "", ownerPhone: "", ownerEmail: "",
      canViewTenantPhone: false, unitLabel: "3F", floor: "3", rentalMode: "by_room",
      rooms: labels.map(label => ({ label, roomType: "suite", baseRentMajor: rentMajor })),
    });
    if (created.roomIds.length !== labels.length) throw new Error("incomplete property fixture");
    return created;
  }
  const evidence = await property("信義路公寓（視覺測試）", "信義路測試101號",
    ["3A","3B","3C","3D","3E","3F","3G","3H","3I"]);
  const [vacant, pending, joined, signing, future, due, reported, overdue, paid] = evidence.roomIds;
  const wizard = await property("信義路公寓（簽約測試）", "信義路測試102號", ["3A","3B","3C","3D"]);

  async function invite(roomId: string, name: string, email: string) {
    const result = await issuePortalInvite(admin, {
      kind: "tenant", contactId: "", pageId: roomId, targetId: roomId,
      roomContact: { name, phone: "+886912000001", email },
    }, "http://127.0.0.1:43163");
    if (result.activated) throw new Error("expected a fresh invitation");
    return result;
  }
  stage = "room invitations";
  await invite(pending, "林怡君", "mgt172-pending@example.invalid");
  const joiningEmail = "mgt172-joined@example.invalid";
  const joining = await invite(joined, "陳品妤", joiningEmail);
  const joinedPassword = randomUUID();
  const accepted = await acceptInvite(joining.token, "", joinedPassword, joinedPassword,
    { ua: "mgt172-visual-fixture", ip: null }, joiningEmail, "", true, false, await provedJoin(joining.token, joiningEmail));
  if (!accepted.ok) throw new Error("room invitation acceptance failed");

  stage = "pending-signature lease";
  await createLease(admin, {
    roomId: signing, tenantName: "吳冠宇", tenantPhone: "+886912000002",
    tenantEmail: "mgt172-signing@example.invalid", lineUserId: "",
    startDate: seed.month_start, endDate: seed.lease_end, rentMajor, depositMonths: 2,
    depositReason: "", dueDay: 5, splitMethod: "even", periodStart: seed.month_start,
    periodEnd: seed.lease_end, billTotalMajor: null, usageKwh: null, rateMajor: null,
    rateSource: "bill_average", overrideReason: "", subUsages: [], idempotencyKey: randomUUID(),
  });

  // Historical active leases use the same representation as seed.ts (not an
  // electronic-signature operation). The live 3.0 signing path would require
  // identity/documents and potentially delivery. Issue the actual first bill
  // and ledger using the domain helper, with zero deposit so it is rent-only.
  async function historicalLease(roomId: string, name: string, offset: number, contactId?: string) {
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
        [leaseId, ORG_ID, evidence.propertyId, room.unit_id, roomId, seed.month_start, seed.lease_end, toMinor(rentMajor), hash, USERS.admin]);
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
  await historicalLease(future, "許文婷", 7);
  await historicalLease(due, "黃志豪", 0);
  const reportedLease = await historicalLease(reported, "張雅文", 0, seed.tenant_id);
  await historicalLease(overdue, "李佳玲", -1);
  const paidLease = await historicalLease(paid, "蔡明哲", 0);

  stage = "payment report and record";
  const tenant: Session = {
    ...admin, userId: USERS.tenant, sessionId: await withClient(c => insertTestAuthSession(c, USERS.tenant)),
    kind: "tenant", role: null, name: "張雅文", email: "yawen.zhang@tenant.demo", leaseId: reportedLease,
  };
  await recordPayment(tenant, { leaseId: reportedLease, amountMajor: rentMajor, paidOn: seed.today,
    last5: "12345", reference: "MGT172 fixture", requestId: randomUUID() });
  await recordPayment(admin, { leaseId: paidLease, amountMajor: rentMajor, paidOn: seed.today,
    last5: "12345", reference: "MGT172 fixture", requestId: randomUUID() });

  // Fail before publishing the manifest if the actual UI projection does
  // not see all the states (rather than reproducing the rent calculation).
  stage = "UI reader verification";
  const data = await brandProperty(admin, evidence.propertyId);
  const detail = await propertyDetail(admin, evidence.propertyId);
  if (data.state !== "ready" || !detail) throw new Error("property not ready");
  const projection = await readMgt172RoomRows(admin, data, detail);
  if (!projection?.money || !projection.manage) throw new Error("room rows unavailable");
  const byId = new Map(projection.rows.map(row => [row.id, row]));
  if (!byId.get(vacant)?.inviteAvailable || byId.get(pending)?.invite?.state !== "pending" ||
      byId.get(joined)?.invite?.state !== "joined" || byId.get(signing)?.leaseStatus !== "pending_signature") {
    throw new Error("room occupancy states missing");
  }
  for (const [id, expected] of [[future,"future"], [due,"due_today"], [reported,"reported"], [overdue,"overdue"], [paid,"paid"]] as const) {
    const row = byId.get(id);
    if (row?.leaseStatus !== "active" || row.rent?.status !== expected) throw new Error("rent status missing");
  }
  const available = new Set((await vacantRooms(admin)).map(room => room.id));
  if (!wizard.roomIds.every(id => available.has(id))) throw new Error("wizard rooms not vacant");

  stage = "wizard signing options";
  for (const roomId of wizard.roomIds) {
    const options = await esignFlowV3.sendFormForCreate(admin, { roomId, tenantName: "張家豪" });
    if (options.organization.firm_kind !== "firm" || options.defaultCompanySigner !== admin.userId ||
        !options.prospectiveTenant || !options.ownerOption || options.onlineSendBlocked) {
      throw new Error("wizard signer options missing");
    }
  }

  stage = "fixture manifest";
  const keys = ["CHROMIUM_390","CHROMIUM_1280","WEBKIT_390","WEBKIT_1280"];
  const lines = [`MGT172_PROPERTY_ID=${evidence.propertyId}`,
    ...keys.map((key,index) => `MGT172_STEP8_ROOM_${key}=${wizard.roomIds[index]}`)];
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
  process.stdout.write("MGT-172 visual fixtures ready\n");
  process.exit(0);
}, () => {
  // Never print exception messages, query parameters, invite links or session secrets.
  process.stderr.write(`MGT-172 visual fixtures failed at ${stage}\n`);
  process.exit(1);
});
