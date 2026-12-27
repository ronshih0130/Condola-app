import assert from "node:assert/strict";
import test from "node:test";
import { query, withClient } from "./db";
import { ORG_ID, USERS } from "./ids";
import { commitImportBatch, previewImport } from "./import-batch";
import type { ImportRequestRow, SameOwners } from "./owner-import";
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
    depositReason: "", rateReason: "", notes: "", ...overrides,
  };
}
function commit(name: string, rows: ImportRequestRow[], sameOwners?: SameOwners) {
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
  await query(`UPDATE property_owners SET effective_from=(now() AT TIME ZONE 'Asia/Taipei')::date-10, effective_to=(now() AT TIME ZONE 'Asia/Taipei')::date-1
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
  const sameOwners = { file: [], saved: [first.id], other: [] };
  assert.deepEqual(await previewImport(admin, { fileName: "q.csv", rows, sameOwners }), []);
  assert.deepEqual(keys((await commit("ask3", rows, sameOwners)).errors), []);
  assert.deepEqual((await owners("詢問乙")).map((owner) => owner.id), [first.id]);
});

test("a saved owner without an Email is not split in two when the file has one", async () => {
  const name = `趙屋主${stamp}`;
  await commit("mail1", [row(2, "補信箱甲", { ownerName: name })]);
  const [first] = await owners("補信箱甲");
  const email = `zhao.${stamp}@example.com`;
  const rows = [row(2, "補信箱乙", { ownerName: name, ownerEmail: email })];
  assert.deepEqual(keys((await commit("mail2", rows)).errors), ["im_e_owner_saved"]);
  assert.deepEqual(keys((await commit("mail3", rows, { file: [], saved: [`${first.id} ${email}`], other: [] })).errors), []);
  assert.deepEqual((await owners("補信箱乙")).map((owner) => owner.id), [first.id]);
});

test("an Email typed as one owner's name never joins that owner to another", async () => {
  const mail = `typed.${stamp}@example.com`;
  assert.deepEqual(keys((await commit("typed", [
    row(2, "錯欄甲", { ownerName: mail }), row(3, "錯欄乙", { ownerName: `李小美${stamp}`, ownerEmail: mail }),
  ])).errors), []);
  assert.deepEqual((await owners("錯欄乙")).map((owner) => owner.name), [`李小美${stamp}`]);
});

test("an import after an ownership has ended gives the property a current owner: the same one again, or a new one", async () => {
  const mail = `back.${stamp}@example.com`, name = `吳屋主${stamp}`, back = row(2, "回來", { ownerName: name, ownerEmail: mail });
  const current = async (property: string) => (await query<{ name: string; is_primary: boolean }>(
    `SELECT c.display_name AS name, po.is_primary FROM property_owners po JOIN properties p ON p.id=po.property_id JOIN contacts c ON c.id=po.owner_contact_id
      WHERE p.org_id=$1 AND p.name=$2 AND po.effective_from<=(now() AT TIME ZONE 'Asia/Taipei')::date AND (po.effective_to IS NULL OR po.effective_to>(now() AT TIME ZONE 'Asia/Taipei')::date)`, [ORG_ID, `${property}${stamp}`])).rows;
  const end = (property: string, from: string, to: string) => query(`UPDATE property_owners SET effective_from=${from}, effective_to=${to}
    WHERE property_id=(SELECT id FROM properties WHERE org_id=$1 AND name=$2) AND effective_to IS NULL`, [ORG_ID, `${property}${stamp}`]);
  const rows = async () => (await query<{ n: number }>(`SELECT count(*)::int AS n FROM property_owners WHERE property_id=(SELECT id FROM properties WHERE org_id=$1 AND name=$2)`, [ORG_ID, `回來${stamp}`])).rows[0].n;
  assert.deepEqual(keys((await commit("back1", [back])).errors), []);
  await end("回來", "(now() AT TIME ZONE 'Asia/Taipei')::date-10", "(now() AT TIME ZONE 'Asia/Taipei')::date-1");
  assert.deepEqual(keys((await commit("back2", [{ ...back, line: 3, unitLabel: "3F" }])).errors), []);
  assert.deepEqual(await current("回來"), [{ name, is_primary: true }], "the former owner is the owner again");
  // Ended on the day it began: the same day can't hold a second row for this owner, so the ownership goes on.
  await end("回來", "(now() AT TIME ZONE 'Asia/Taipei')::date", "(now() AT TIME ZONE 'Asia/Taipei')::date");
  assert.deepEqual(keys((await commit("back3", [{ ...back, line: 4, unitLabel: "4F" }])).errors), []);
  assert.deepEqual(await current("回來"), [{ name, is_primary: true }]);
  assert.deepEqual(keys((await commit("back4", [{ ...back, line: 5, unitLabel: "5F" }])).errors), []);
  assert.equal(await rows(), 2, "a current owner is not added again");

  assert.deepEqual(keys((await commit("next1", [row(2, "換人", { ownerName: name, ownerEmail: mail })])).errors), []);
  await end("換人", "(now() AT TIME ZONE 'Asia/Taipei')::date-10", "(now() AT TIME ZONE 'Asia/Taipei')::date-1");
  const next = `許屋主${stamp}`;
  assert.deepEqual(keys((await commit("next2", [row(3, "換人", { ownerName: next, ownerEmail: `next.${stamp}@example.com` })])).errors), []);
  assert.deepEqual(await current("換人"), [{ name: next, is_primary: true }], "the new owner is the main one");
  const main = async (property: string) => (await query<{ name: string }>(`SELECT c.display_name AS name FROM property_owners po JOIN contacts c ON c.id=po.owner_contact_id
    WHERE po.is_primary AND po.property_id=(SELECT id FROM properties WHERE org_id=$1 AND name=$2)`, [ORG_ID, `${property}${stamp}`])).rows;
  assert.deepEqual([await main("換人"), (await main("回來")).length], [[{ name: next }], 1], "no former owner is still marked as the main one");
});

test("two names in one owner cell save nothing; a saved company with a slash in its name imports (MGT-209-AC12)", async () => {
  const joined = [row(2, "同格", { ownerName: `王一${stamp}、王二${stamp}` })];
  assert.deepEqual(keys(await previewImport(admin, { fileName: "p.csv", rows: joined })), ["im_e_owner_several"]);
  assert.deepEqual(keys((await commit("joined", joined)).errors), ["im_e_owner_several"]);
  assert.deepEqual(await owners("同格"), []);
  const company = `A/B資產${stamp}`, mail = `ab.${stamp}@example.com`;
  await query("INSERT INTO contacts(org_id,display_name,email,is_owner) VALUES($1,$2,$3,true)", [ORG_ID, company, mail]);
  assert.deepEqual(keys((await commit("company", [row(3, "公司", { ownerName: company, ownerEmail: mail })])).errors), []);
  assert.deepEqual((await owners("公司")).map((owner) => owner.name), [company]);
});

test("a file over 100 rows with one row refused at saving saves none of them, and names that row", async () => {
  const many = Array.from({ length: 120 }, (_, index) => row(index + 2, `大檔${index}`, { ownerName: index === 109 ? `王一${stamp}、王二${stamp}` : `大檔屋主${index}${stamp}` }));
  const result = await commit("many", many);
  assert.deepEqual(result.errors.map((issue) => [issue.line, issue.key]), [[111, "im_e_owner_several"]]);
  assert.equal((await query<{ n: number }>("SELECT count(*)::int AS n FROM properties WHERE org_id=$1 AND name LIKE $2", [ORG_ID, `大檔%${stamp}`])).rows[0].n, 0);
});
