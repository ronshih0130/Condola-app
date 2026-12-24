import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { query, withClient } from "./db";
import { FlowError } from "./errors";
import { addExpense, approveExpense, createExpense, voidExpense } from "./expenses";
import { ORG_ID, USERS } from "./ids";
import { saveRepairRecord } from "./repairs";
import { insertTestAuthSession } from "./test-auth-session";
import type { Session } from "./types";

// A repair cost always has someone who pays it, and one press of 「新增支出」 records one expense.
const admin: Session = {
  userId: USERS.admin, sessionId: "", email: "yating.lin@songxin.demo", name: "Admin", kind: "staff", role: "admin", orgId: ORG_ID,
  liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null,
};
const stamp = randomUUID().slice(0, 8);
const tickets: string[] = [];
let place: { id: string; unit_id: string };
test.before(async () => {
  await withClient(async (client) => { admin.sessionId = await insertTestAuthSession(client, admin.userId); });
  place = (await query<{ id: string; unit_id: string }>(
    `SELECT p.id::text, u.id::text AS unit_id FROM properties p JOIN units u ON u.property_id=p.id WHERE p.org_id=$1 AND p.archived_at IS NULL AND u.archived_at IS NULL ORDER BY p.name LIMIT 1`,
    [ORG_ID])).rows[0];
});
test.after(async () => {
  const rows = (await query<{ id: string }>(
    `UPDATE expenses SET ledger_transaction_id=NULL WHERE org_id=$1 AND (description LIKE $2 OR ticket_id=ANY($3::uuid[])) RETURNING id::text`,
    [ORG_ID, `%${stamp}%`, tickets])).rows.map((row) => row.id);
  await query(`UPDATE maintenance_tickets SET expense_id=NULL WHERE id=ANY($1::uuid[])`, [tickets]);
  await query(`DELETE FROM expenses WHERE id=ANY($1::uuid[])`, [rows]);
  await query(`DELETE FROM ticket_comments WHERE ticket_id=ANY($1::uuid[])`, [tickets]);
  await query(`DELETE FROM maintenance_tickets WHERE id=ANY($1::uuid[])`, [tickets]);
  await query(`DELETE FROM auth_sessions WHERE id=$1`, [admin.sessionId]);
});

async function ticket() {
  const row = (await query<{ id: string }>(
    `INSERT INTO maintenance_tickets (org_id, property_id, unit_id, category, title, status, reported_by_user, ticket_number)
     SELECT $1,$2,$3,'plumbing',$4,'in_progress',$5, coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$1 RETURNING id::text`, [ORG_ID, place.id, place.unit_id, `漏水${stamp}`, USERS.admin])).rows[0];
  tickets.push(row.id);
  return row.id;
}
const save = (id: string, costBearer: string, postExpense: boolean) => saveRepairRecord(admin, id, {
  status: "in_progress", note: "", internal: false, vendorName: "", estimated: "", finalCost: "3000", costBearer, scheduledOn: "", completedOn: "", postExpense,
});
async function expensesOf(id: string) {
  return (await query<{ id: string; bill_to: string; status: string; posted: boolean }>(
    `SELECT id::text, bill_to::text, status::text, ledger_transaction_id IS NOT NULL AS posted FROM expenses WHERE ticket_id=$1 AND status<>'void' ORDER BY created_at`, [id])).rows;
}
const key = (expected: string) => (error: unknown) => error instanceof FlowError && error.key === expected;

test("a repair cost without a payer is not recorded as an expense", async () => {
  const id = await ticket();
  await assert.rejects(() => save(id, "undecided", true), key("errors.expensePayer"));
  await assert.rejects(() => save(id, "", true), key("errors.expensePayer"));
  assert.deepEqual(await expensesOf(id), []);
  await save(id, "undecided", false);
});

test("a draft takes the payer chosen later on the repair", async () => {
  const id = await ticket();
  await save(id, "tenant", true);
  await save(id, "owner", false);
  const [draft] = await expensesOf(id);
  assert.equal(draft.status, "draft");
  await approveExpense(admin, draft.id, { seenPayer: "owner" });
  const [approved] = await expensesOf(id);
  assert.deepEqual([approved.bill_to, approved.status, approved.posted], ["owner", "posted", true]);
  await save(id, "tenant", false);
  assert.equal((await expensesOf(id))[0].bill_to, "owner", "an approved expense keeps its payer");
});

test("a draft without a payer cannot be approved until one is chosen", async () => {
  const id = await ticket();
  await save(id, "owner", true);
  await save(id, "undecided", false);
  const [draft] = await expensesOf(id);
  await assert.rejects(() => approveExpense(admin, draft.id, { seenPayer: "undecided" }), key("errors.expensePayerApprove"));
  assert.equal((await expensesOf(id))[0].status, "draft");
  await save(id, "manager", false);
  await approveExpense(admin, draft.id, { seenPayer: "manager" });
  assert.deepEqual((await expensesOf(id)).map((row) => [row.bill_to, row.posted]), [["manager", false]]);
});

test("the same press records one expense, and a changed or voided one records again", async () => {
  const requestId = randomUUID();
  const input = { propertyId: place.id, unitId: place.unit_id, category: "cleaning", amountText: "1500", incurredOn: "2099-06-15",
    vendorName: `廠商${stamp}`, description: `連按${stamp}`, requestId };
  const [first, second] = await Promise.all([createExpense(admin, input), createExpense(admin, input)]);
  assert.equal(first.expenseId, second.expenseId);
  const count = async () => (await query<{ n: number }>(`SELECT count(*)::int AS n FROM expenses WHERE org_id=$1 AND description LIKE $2`, [ORG_ID, `連按${stamp}%`])).rows[0].n;
  assert.equal(await count(), 1);
  assert.equal((await query<{ n: number }>(`SELECT count(*)::int AS n FROM ledger_transactions WHERE source_table='expenses' AND source_id=$1`, [first.expenseId])).rows[0].n, 1);
  const changed = await createExpense(admin, { ...input, amountText: "1600" });
  assert.notEqual(changed.expenseId, first.expenseId);
  await voidExpense(admin, first.expenseId, `作廢${stamp}`);
  const again = await createExpense(admin, input);
  assert.notEqual(again.expenseId, first.expenseId);
  assert.equal(await count(), 3);
  const plain = { ...input, requestId: undefined, description: `連按${stamp}無編號` };
  assert.notEqual((await createExpense(admin, plain)).expenseId, (await createExpense(admin, plain)).expenseId);
  await assert.rejects(() => createExpense(admin, { ...input, requestId: "x" }), key("errors.required"));
});

test("the statements shortcut records one expense per press, with only a receipt and no unit or date", async () => {
  const input = { propertyId: place.id, description: `捷徑${stamp}`, amountText: "800", receiptName: `收據${stamp}.jpg`, requestId: randomUUID() };
  const [first, second] = [await addExpense(admin, input), await addExpense(admin, input)];
  assert.equal(second.expenseId, first.expenseId);
  assert.notEqual((await addExpense(admin, { ...input, receiptName: `另一張${stamp}.jpg` })).expenseId, first.expenseId);
  assert.notEqual((await addExpense(admin, { ...input, requestId: randomUUID() })).expenseId, first.expenseId);
});
