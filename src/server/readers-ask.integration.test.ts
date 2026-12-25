import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, before } from "node:test";
import { conversationHead, conversationMessages, listConversations } from "./conversations";
import { query } from "./db";
import { FlowError } from "./errors";
import { ORG_ID, USERS } from "./ids";
import { blockedReports, previewEarlierReport } from "./owner-report-check";
import { can, type PermKey } from "./perms";
import * as readers from "./queries";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import type { OrgRole, Session } from "./types";

// Every shared staff reader asks for the right it names, for the four standard roles. Seeded sample company, own database.
const ROLES = ["admin", "manager", "accountant", "maintenance"] as const satisfies readonly OrgRole[];
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
const ids: Record<"lease" | "property" | "owner" | "tenant" | "statement" | "thread" | "room", string> = { lease: "", property: "", owner: "", tenant: "", statement: "", thread: "", room: "" };
const as = (role: OrgRole): Session => ({ userId: USERS[role], sessionId: randomUUID(), email: "", name: role, kind: "staff", role, orgId: ORG_ID, liveOrgId: ORG_ID,
  environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null });
const refused = (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden";

before(async () => {
  clone = await cloneTestDatabase();
  process.env.DEMO_MODE = "true";
  await resetAndSeed();
  const first = async (sql: string) => (await query<{ id: string }>(sql, [ORG_ID])).rows[0]?.id ?? randomUUID();
  ids.lease = await first("SELECT id::text FROM leases WHERE org_id=$1 AND status='active' ORDER BY id LIMIT 1");
  ids.property = await first("SELECT id::text FROM properties WHERE org_id=$1 ORDER BY id LIMIT 1");
  ids.owner = await first("SELECT id::text FROM contacts WHERE org_id=$1 AND is_owner ORDER BY id LIMIT 1");
  ids.tenant = await first("SELECT c.id::text FROM contacts c JOIN lease_parties p ON p.contact_id=c.id WHERE c.org_id=$1 ORDER BY c.id LIMIT 1");
  ids.statement = await first("SELECT id::text FROM owner_statements WHERE org_id=$1 ORDER BY id LIMIT 1");
  ids.thread = await first("SELECT t.id::text FROM message_threads t JOIN messages m ON m.thread_id=t.id WHERE t.org_id=$1 AND t.kind='lease' ORDER BY t.id LIMIT 1");
  ids.room = await first("SELECT id::text FROM rooms WHERE org_id=$1 ORDER BY id LIMIT 1");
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

test("the lease page still reads its messages for the roles that open it", async () => {
  for (const role of ["admin", "manager", "accountant"] as const) assert.ok((await readers.threadMessages(as(role), ids.thread)).length > 0, role);
});

test("a tenant's and an owner's own pages read as before", async () => {
  const tenant: Session = { ...as("admin"), userId: USERS.tenant, kind: "tenant", role: null };
  const owner: Session = { ...as("admin"), userId: USERS.owner, kind: "owner", role: null };
  await assert.doesNotReject(conversationMessages(tenant, ids.thread));
  await assert.doesNotReject(readers.listStatements(owner));
  await assert.doesNotReject(readers.statementDetail(owner, ids.statement));
});
