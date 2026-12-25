import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, before } from "node:test";
import { conversationHead, conversationMessages, listConversations } from "./conversations";
import { query, withClient } from "./db";
import { FlowError } from "./errors";
import { ORG_ID, USERS } from "./ids";
import { blockedReports, previewEarlierReport } from "./owner-report-check";
import { can, type PermKey } from "./perms";
import * as readers from "./queries";
import { resetAndSeed } from "./seed";
import { taipowerView } from "./taipower-bill";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";
import type { OrgRole, Session } from "./types";
import { openElectricity } from "./utility-correction";
import { readingView } from "./utility-last-reading";
import { listUtilityBoard, registeredElectricityGoesTo, utilityRunDetail } from "./utility-posting";

// Every shared staff reader asks for the right it names, for the four standard roles. Seeded sample company, own database.
const ROLES = ["admin", "manager", "accountant", "maintenance"] as const satisfies readonly OrgRole[];
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
const ids: Record<"lease" | "property" | "owner" | "tenant" | "statement" | "thread" | "room" | "unit", string> = { lease: "", property: "", owner: "", tenant: "", statement: "", thread: "", room: "", unit: "" };
const live: Partial<Record<keyof typeof USERS, string>> = {};
const as = (role: OrgRole): Session => ({ userId: USERS[role], sessionId: live[role]!, email: "", name: role, kind: "staff", role, orgId: ORG_ID, liveOrgId: ORG_ID,
  environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null });
const refused = (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden";

before(async () => {
  clone = await cloneTestDatabase();
  process.env.DEMO_MODE = "true";
  await resetAndSeed();
  // The electricity page's readers answer in 3.0 only.
  await query(`UPDATE organizations SET feature_flags = feature_flags || '{"brand_v2":true,"brand_v3":true}'::jsonb WHERE id = $1`, [ORG_ID]);
  for (const who of [...ROLES, "tenant2", "owner"] as const) live[who] = await withClient(client => insertTestAuthSession(client, USERS[who]));
  const first = async (sql: string) => { const row = (await query<{ id: string }>(sql, [ORG_ID])).rows[0]; assert.ok(row, sql); return row.id; };
  // The seeded tenant's own lease with its home and conversation, the seeded owner's report, and somebody else as the tenant asked for.
  const own = (column: string, from = "") => first(`SELECT ${column}::text AS id FROM leases l JOIN lease_parties p ON p.lease_id=l.id JOIN contacts c ON c.id=p.contact_id AND c.user_id='${USERS.tenant2}' ${from}
    WHERE l.org_id=$1 AND l.status='active' ORDER BY l.start_date DESC LIMIT 1`);
  ids.lease = await own("l.id"); ids.property = await own("l.property_id"); ids.unit = await own("l.unit_id"); ids.room = await own("l.target_room_id");
  ids.thread = await own("t.id", "JOIN message_threads t ON t.lease_id=l.id AND t.kind='lease'");
  ids.owner = await first(`SELECT id::text FROM contacts WHERE org_id=$1 AND user_id='${USERS.owner}'`);
  ids.statement = await first(`SELECT s.id::text FROM owner_statements s JOIN contacts c ON c.id=s.owner_contact_id AND c.user_id='${USERS.owner}' WHERE s.org_id=$1 AND s.status='issued' ORDER BY s.period_start DESC LIMIT 1`);
  ids.tenant = await first(`SELECT c.id::text FROM contacts c JOIN lease_parties p ON p.contact_id=c.id WHERE c.org_id=$1 AND c.user_id IS DISTINCT FROM '${USERS.tenant2}' ORDER BY c.display_name LIMIT 1`);
});
after(async () => { await clone?.cleanup(); });

const MONTH = "2026-11";
const READERS: [string, PermKey, (s: Session) => Promise<unknown>][] = [
  ["dashboard", "dash.view", s => readers.dashboard(s)],
  ["listProperties", "props.view", s => readers.listProperties(s)],
  ["searchProperties", "props.view", s => readers.searchProperties(s)],
  ["propertyDetail", "props.view", s => readers.propertyDetail(s, ids.property)],
  ["listOwners", "props.view", s => readers.listOwners(s)],
  ["listOwnerDirectory", "props.view", s => readers.listOwnerDirectory(s)],
  ["ownerEditor", "props.edit", s => readers.ownerEditor(s, ids.owner)],
  ["propertyEditor", "props.edit", s => readers.propertyEditor(s, ids.property)],
  ["listTenants", "props.view", s => readers.listTenants(s)],
  ["searchTenants", "props.view", s => readers.searchTenants(s)],
  ["tenantDetail", "props.view", s => readers.tenantDetail(s, ids.tenant)],
  ["searchSpaces", "props.view", s => readers.searchSpaces(s)],
  ["vacantRooms", "leases.edit", s => readers.vacantRooms(s)],
  ["searchLeases", "props.view", s => readers.searchLeases(s)],
  ["leaseDetail", "props.view", s => readers.leaseDetail(s, ids.lease)],
  ["listPayments", "pay.record", s => readers.listPayments(s)],
  ["listMatches", "bank.reconcile", s => readers.listMatches(s)],
  ["latestUnmatchedPayment", "bank.reconcile", s => readers.latestUnmatchedPayment(s)],
  ["rentRoll", "stmt.view", s => readers.rentRoll(s)],
  ["listStatements", "stmt.view", s => readers.listStatements(s)],
  ["statementDetail", "stmt.view", s => readers.statementDetail(s, ids.statement)],
  ["statementRoster", "stmt.view", s => readers.statementRoster(s, MONTH)],
  ["listSpaces", "props.view", s => readers.listSpaces(s)],
  ["spaceEditor", "props.edit", s => readers.spaceEditor(s, "room", ids.room)],
  ["leasePdfSource", "props.view", s => readers.leasePdfSource(s, ids.lease)],
  ["listUtilityBoard", "stmt.view", s => listUtilityBoard(s, `${MONTH}-01`, `${MONTH}-30`)],
  ["utilityRunDetail", "stmt.view", s => utilityRunDetail(s, randomUUID())],
  ["registeredElectricityGoesTo", "stmt.view", s => registeredElectricityGoesTo(s, randomUUID())],
  ["openElectricity", "stmt.view", s => openElectricity(s, ids.unit, MONTH)],
  ["taipowerView", "stmt.view", s => taipowerView(s, ids.property, null)],
  ["readingView", "stmt.view", s => readingView(s, { unitId: ids.unit, spaceIds: [], month: MONTH })],
  ["listTeam", "team.manage", s => readers.listTeam(s)],
  ["listConversations", "messages.send", s => listConversations(s)],
  ["conversationHead", "messages.send", s => conversationHead(s, ids.thread)],
  ["conversationMessages", "messages.send", s => conversationMessages(s, ids.thread)],
  ["blockedReports", "stmt.view", s => blockedReports(s, MONTH)],
  ["previewEarlierReport", "stmt.view", s => previewEarlierReport(s, ids.owner, MONTH)],
];

test("a staff reader answers the roles that have its right and refuses the others", async t => {
  for (const [name, key, read] of READERS) await t.test(name, async () => {
    for (const role of ROLES) {
      if (can(role, key)) await assert.doesNotReject(read(as(role)), `${name} answers ${role}`);
      else await assert.rejects(read(as(role)), refused, `${name} asks ${role} for ${key}`);
    }
  });
});

test("the sample company has something to read, so an answer above isn't empty by chance", async () => {
  const admin = as("admin");
  assert.ok((await readers.listOwnerDirectory(admin)).length > 0, "owners");
  assert.ok((await readers.listPayments(admin)).length > 0, "payments");
  assert.ok((await listConversations(admin)).length > 0, "conversations");
  assert.ok(await readers.leaseDetail(admin, ids.lease), "a lease");
  for (const role of ["admin", "manager", "accountant"] as const) {
    assert.ok((await readers.listStatements(as(role))).length > 0, `${role}: reports`);
    assert.ok(await readers.statementDetail(as(role), ids.statement), `${role}: a report`);
  }
});

test("the repairs page still reads for every staff role, its lease list included", async () => {
  for (const role of ROLES) {
    const s = as(role);
    assert.ok((await readers.listLeases(s)).length > 0, `${role}: leases to choose from`);
    await assert.doesNotReject(readers.listTickets(s), `${role}: repairs`);
    await assert.doesNotReject(readers.listTicketProperties(s), `${role}: homes`);
    await assert.doesNotReject(readers.listTicketFilters(s), `${role}: filters`);
    await assert.doesNotReject(readers.spaceRepairs(s, { roomId: ids.room }), `${role}: a room's repairs`);
  }
});

test("the 2.0 menu counts waiting payments for the roles that record payments, and open repairs for everybody", async () => {
  await query(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by)
    SELECT $1,$2,$3,c.id,'TWD',100,'2026-11-01','bank_transfer','submitted','tenant_portal',c.user_id FROM contacts c WHERE c.org_id=$1 AND c.user_id=$4`, [ORG_ID, ids.property, ids.lease, USERS.tenant2]);
  const waiting = Number((await query<{ n: string }>("SELECT count(*)::text AS n FROM payments WHERE org_id=$1 AND status='submitted'", [ORG_ID])).rows[0].n);
  assert.equal(waiting, 1, "a payment waits");
  for (const role of ROLES) {
    const { firm, badge } = await readers.loadManagerChrome(as(role));
    assert.ok(firm.name.length > 0, `${role}: the company's name`);
    assert.equal(badge.pending, can(role, "pay.record") ? waiting : 0, `${role}: payments`);
    assert.ok(badge.tickets > 0, `${role}: repairs`);
  }
});

test("the lease page still reads its messages for the roles that open it", async () => {
  for (const role of ["admin", "manager", "accountant"] as const) assert.ok((await readers.threadMessages(as(role), ids.thread)).length > 0, role);
});

test("a tenant's and an owner's own pages read as before", async () => {
  const tenant: Session = { ...as("admin"), userId: USERS.tenant2, sessionId: live.tenant2!, kind: "tenant", role: null };
  const owner: Session = { ...as("admin"), userId: USERS.owner, sessionId: live.owner!, kind: "owner", role: null };
  assert.ok((await conversationMessages(tenant, ids.thread)).length > 0, "the tenant's messages");
  const reports = await readers.listStatements(owner);
  assert.ok(reports.length > 0, "the owner's reports");
});

test("for a tenant and an owner a reader holds nobody else's name, phone or mail", async () => {
  for (const [who, kind] of [["tenant2", "tenant"], ["owner", "owner"]] as const) {
    const portal: Session = { ...as("admin"), userId: USERS[who], sessionId: live[who]!, kind, role: null };
    const people = (await query<{ w: string | null }>(`SELECT unnest(ARRAY[c.display_name, c.phone_e164, c.email::text]) AS w FROM contacts c WHERE c.org_id = $1 AND c.user_id IS DISTINCT FROM $2
      AND c.display_name NOT IN (SELECT display_name FROM contacts WHERE org_id = $1 AND user_id = $2)`, [ORG_ID, USERS[who]])).rows.flatMap(row => row.w && row.w.length > 1 ? [row.w] : []);
    assert.ok(people.length > 5, "other people to look for");
    for (const [name, , read] of READERS) {
      const answer = JSON.stringify(await read(portal).catch((error: unknown) => { assert.ok(error instanceof FlowError, `${name}: ${String(error)}`); return null; })) ?? "";
      assert.deepEqual(people.filter(word => answer.includes(word)), [], `${name} for ${kind}`);
    }
  }
});

test("the signed lease is for who may download it", async () => {
  for (const role of ROLES) await assert.doesNotReject(readers.signedLeasePdf(as(role), ids.lease), role);
  assert.equal(await readers.signedLeasePdf(as("maintenance"), ids.lease), null);
});
