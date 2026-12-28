// A colleague's role is changed while they are signed in. The sign-in stays; from their next request on they have the new role's pages and
// actions, and nothing of the old one. Every request here reads the cookie as the app does. Made-up requests: what is let in finds nothing to change.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { Client } from "pg";
import { GET as exportReport } from "@/app/m/reports/export/route";
import { ENV_COOKIE, ORG_COOKIE, SESSION_COOKIE, cookieName } from "@/lib/cookie-names";
import { revokeInvite, setMemberRole } from "./auth";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { closeMonth, reversePayment, updateTicket } from "./domain";
import { FlowError } from "./errors";
import { ORG_ID, USERS } from "./ids";
import { previewImport } from "./import-batch";
import { areasFor } from "./nav-v3";
import { noPermHref } from "./perms";
import { getSession, sessionTokenHash } from "./session";
import { cloneTestDatabase } from "./test-database-clone";
import type { OrgRole, Session } from "./types";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client, cookie = "";
const tokens = { boss: randomUUID(), colleague: randomUUID() };
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url }); await db.connect();
  await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"custom_roles\":false}'::jsonb WHERE id=$1", [ORG_ID]);
  for (const [who, user, role] of [["boss", USERS.admin, "admin"], ["colleague", USERS.manager, "manager"]] as const) {
    const { sessionId } = await decisionSession(db, user, "staff", role);
    await db.query("UPDATE auth_sessions SET token_hash=$2 WHERE id=$1", [sessionId, sessionTokenHash(tokens[who])]);
  }
  mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/m/account" }));
  mock.method(nextHeaders, "cookies", async () => ({ get(name: string) {
    const value = { [cookieName(SESSION_COOKIE)]: cookie, [cookieName(ENV_COOKIE)]: "live", [cookieName(ORG_COOKIE)]: ORG_ID }[name];
    return value === undefined ? undefined : { value };
  } }));
});
test.after(async () => { mock.restoreAll(); try { await db?.end(); } finally { await clone?.cleanup(); } });

/** One request by this person: who they are is read again from the cookie. */
async function request<T>(who: keyof typeof tokens, act: (session: Session) => Promise<T>) {
  cookie = tokens[who];
  return act(await getSession());
}
/** Let in, though there is nothing to do, or refused for the role. Any other answer is a mistake of this test. */
async function letIn(act: () => Promise<unknown>, nothing?: string) {
  try { await act(); } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") return false;
    assert.ok(error instanceof FlowError && error.key === nothing, String(error)); return true;
  }
  assert.equal(nothing, undefined, "an answer was expected"); return true;
}
const NOBODY = randomUUID();
const ACTIONS: Record<string, () => Promise<boolean>> = {
  "take back an invitation": () => letIn(() => request("colleague", s => revokeInvite(s, NOBODY)), "errors.notFound"),
  "import": () => letIn(() => request("colleague", s => previewImport(s, { fileName: "synthetic.csv", rows: [] }))),
  "take back a payment": () => letIn(() => request("colleague", s => reversePayment(s, NOBODY, "Synthetic")), "errors.paymentState"),
  "close a month": () => letIn(() => request("colleague", s => closeMonth(s, "no month", "")), "errors.required"),
  "work on a repair": () => letIn(() => request("colleague", s => updateTicket(s, NOBODY, { note: "Synthetic" })), "errors.notFound"),
  "export the figures": async () => {
    cookie = tokens.colleague;
    const { status } = await exportReport(new Request("http://127.0.0.1/m/reports/export?month=2026-10")); assert.ok([200, 403].includes(status), String(status)); return status === 200;
  },
};
const PAGES = ["/m/team", "/m/audit", "/m/settings", "/m/import", "/m/leases/new", "/m/messages", "/m/close", "/m/bank", "/m/statements", "/m/tenants", "/m/tickets"];
// Written out by hand from the page 角色權限, not read from the table that the app itself uses.
const MAY: Record<OrgRole, { actions: string[]; pages: string[] }> = {
  admin: { actions: Object.keys(ACTIONS), pages: PAGES },
  manager: { actions: ["import", "work on a repair", "export the figures"], pages: ["/m/import", "/m/leases/new", "/m/messages", "/m/statements", "/m/tenants", "/m/tickets"] },
  accountant: { actions: ["take back a payment", "close a month", "export the figures"], pages: ["/m/close", "/m/bank", "/m/statements", "/m/tenants", "/m/tickets"] },
  maintenance: { actions: ["work on a repair"], pages: ["/m/tickets"] },
};

test("a role changed while the colleague is signed in: the next request has the new role's pages and actions, none of the old one's, and the same sign-in", async () => {
  const member = (await db.query<{ id: string }>("SELECT id::text FROM org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, USERS.manager])).rows[0].id;
  const signedIn = await request("colleague", async s => s.sessionId);
  const has = async (role: OrgRole) => {
    const session = await request("colleague", async s => s);
    assert.deepEqual([session.role, session.sessionId], [role, signedIn]);
    const actions: string[] = [];
    for (const [name, act] of Object.entries(ACTIONS)) if (await act()) actions.push(name);
    assert.deepEqual(actions, MAY[role].actions, role);
    assert.deepEqual(PAGES.filter(path => !noPermHref(path, session)), MAY[role].pages, `${role}: an address typed by hand`);
    const menu = areasFor(session).flatMap(area => [area.href, ...area.links.map(link => link.href)]);
    assert.deepEqual(PAGES.filter(path => menu.includes(path) && !MAY[role].pages.includes(path)), [], `${role}: the menu`);
  };
  await has("manager");
  for (const role of ["accountant", "maintenance", "admin", "accountant", "manager"] as const) {
    await request("boss", boss => setMemberRole(boss, member, role));
    await has(role);
  }
});

test("nobody changes their own role, and a colleague who isn't an administrator changes nobody's", async () => {
  const members = Object.fromEntries((await db.query<{ user: string; id: string }>("SELECT user_id::text AS user,id::text FROM org_members WHERE org_id=$1", [ORG_ID])).rows.map(row => [row.user, row.id]));
  const refused = (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden";
  for (const target of [USERS.manager, USERS.accountant]) await assert.rejects(request("colleague", s => setMemberRole(s, members[target], "admin")), refused);
  await assert.rejects(request("boss", s => setMemberRole(s, members[USERS.admin], "manager")), (error: unknown) => error instanceof FlowError && ["errors.ownRole", "errors.lastAdmin"].includes(error.key));
  assert.equal(await request("boss", async s => s.role), "admin");
  assert.deepEqual((await db.query("SELECT role::text FROM org_members WHERE id=ANY($1::uuid[]) ORDER BY role::text", [[members[USERS.manager], members[USERS.accountant]]])).rows, [{ role: "accountant" }, { role: "manager" }]);
});
