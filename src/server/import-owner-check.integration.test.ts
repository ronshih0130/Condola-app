import assert from "node:assert/strict";
import test from "node:test";
import { query, withClient } from "./db";
import { ORG_ID, USERS } from "./ids";
import { commitImportBatch, previewImport } from "./import-batch";
import type { ImportRequestRow } from "./owner-import";
import { insertTestAuthSession } from "./test-auth-session";
import type { Session } from "./types";

const admin: Session = {
  userId: USERS.admin, sessionId: "", email: "yating.lin@songxin.demo", name: "Admin", kind: "staff", role: "admin", orgId: ORG_ID,
  liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null,
};
const stamp = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const made: string[] = [];
test.before(async () => { await withClient(async (client) => { admin.sessionId = await insertTestAuthSession(client, admin.userId); }); });
test.after(async () => {
  await query(`DELETE FROM properties WHERE org_id=$1 AND name LIKE $2`, [ORG_ID, `%${stamp}%`]);
  await query(`DELETE FROM contacts WHERE org_id=$1 AND display_name LIKE $2`, [ORG_ID, `%${stamp}%`]);
  await query(`DELETE FROM import_jobs WHERE column_map->>'fileName' = ANY($1::text[])`, [made]);
  await query(`DELETE FROM auth_sessions WHERE id=$1`, [admin.sessionId]);
});

function row(line: number, property: string, overrides: Partial<ImportRequestRow>): ImportRequestRow {
  return {
    line, propertyName: `${property}${stamp}`, address: `台北市大安區${property}路${stamp}號`, ownerName: `王大明${stamp}`, ownerEmail: "",
    rentalMode: "整層", unitLabel: `${line}F`, roomLabel: "", roomType: "", area: "", rent: "20000", tenantName: "", tenantPhone: "",
    tenantEmail: "", startDate: "", endDate: "", deposit: "", dueDay: "", electricity: "", rate: "", billKwh: "", billAmount: "",
    opening: "", depositReason: "", rateReason: "", notes: "", ...overrides,
  };
}
function commit(name: string, rows: ImportRequestRow[], sameOwners?: { file: string[]; saved: string[] }) {
  const fileName = `${name}-${stamp}.csv`;
  made.push(fileName);
  return commitImportBatch(admin, { fileName, rows, ...(sameOwners ? { sameOwners } : {}) });
}
const keys = (issues: { key: string; severity: string }[]) => [...new Set(issues.filter((issue) => issue.severity === "error").map((issue) => issue.key))];
async function owners(property: string) {
  return (await query<{ id: string; name: string }>(
    `SELECT c.id::text, c.display_name AS name FROM property_owners po JOIN properties p ON p.id=po.property_id JOIN contacts c ON c.id=po.owner_contact_id
      WHERE p.org_id=$1 AND p.name=$2 ORDER BY c.display_name`, [ORG_ID, `${property}${stamp}`])).rows;
}

test("a file with two owners on one property saves nothing", async () => {
  const result = await commit("two", [
    row(2, "兩人", { ownerEmail: `two.a.${stamp}@example.com` }),
    row(3, "兩人", { ownerName: `李小美${stamp}`, ownerEmail: `two.b.${stamp}@example.com` }),
  ]);
  assert.deepEqual(keys(result.errors), ["im_e_owner_property"]);
  assert.deepEqual(await owners("兩人"), []);
});

test("a later file cannot add a second owner to a saved property, and a former owner does not count", async () => {
  const mail = `kept.${stamp}@example.com`;
  const name = `周屋主${stamp}`;
  assert.deepEqual(keys((await commit("kept", [row(2, "原本", { ownerName: name, ownerEmail: mail })])).errors), []);
  const other = [row(3, "原本", { ownerName: `李小美${stamp}`, ownerEmail: `other.${stamp}@example.com` })];
  const preview = await previewImport(admin, { fileName: "p.csv", rows: other });
  assert.deepEqual(preview.map((issue) => [issue.key, issue.vars?.name]), [["im_e_owner_current", name]]);
  assert.deepEqual(keys((await commit("other", other)).errors), ["im_e_owner_current"]);
  assert.deepEqual((await owners("原本")).map((owner) => owner.name), [name]);
  assert.deepEqual(keys((await commit("same", [row(4, "原本", { ownerName: name })])).errors), [], "the current owner needs no question");
  await query(`UPDATE property_owners SET effective_from=current_date-10, effective_to=current_date-1
                WHERE property_id=(SELECT id FROM properties WHERE org_id=$1 AND name=$2)`, [ORG_ID, `原本${stamp}`]);
  assert.deepEqual(keys((await commit("after", other)).errors), []);
});

test("two people who share one Email are never made one owner", async () => {
  const mail = `home.${stamp}@example.com`;
  await commit("home1", [row(2, "共用甲", { ownerName: `林爸爸${stamp}`, ownerEmail: mail })]);
  const result = await commit("home2", [row(2, "共用乙", { ownerName: `林媽媽${stamp}`, ownerEmail: mail.toUpperCase() })]);
  assert.deepEqual(keys(result.errors), ["im_e_owner_email_saved"]);
  assert.deepEqual(await owners("共用乙"), []);
});

test("a saved owner with the same name and no Email is used only after the person says so", async () => {
  const name = `張屋主${stamp}`;
  await commit("ask1", [row(2, "詢問甲", { ownerName: name })]);
  const [first] = await owners("詢問甲");
  const rows = [row(2, "詢問乙", { ownerName: name })];
  const [question] = await previewImport(admin, { fileName: "q.csv", rows });
  assert.deepEqual([question.key, question.vars?.id, question.vars?.props], ["im_e_owner_saved", first.id, `詢問甲${stamp}`]);
  assert.deepEqual(keys((await commit("ask2", rows)).errors), ["im_e_owner_saved"]);
  assert.deepEqual(await owners("詢問乙"), []);
  const sameOwners = { file: [], saved: [first.id] };
  assert.deepEqual(await previewImport(admin, { fileName: "q.csv", rows, sameOwners }), []);
  assert.deepEqual(keys((await commit("ask3", rows, sameOwners)).errors), []);
  assert.deepEqual((await owners("詢問乙")).map((owner) => owner.id), [first.id]);
});
