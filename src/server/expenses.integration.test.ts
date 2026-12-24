import assert from "node:assert/strict";
import test from "node:test";
import { svc, tx } from "./db";
import { FlowError } from "./errors";
import {
  STATEMENT_EXPENSE_SQL,
  approveExpense,
  createExpense,
  getExpense,
  listExpenses,
  updateExpense,
  voidExpense,
  type ExpenseDetail,
} from "./expenses";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { taipeiToday } from "./money";
import type { OrgRole, Session } from "./types";

function staff(userId: string, role: OrgRole, orgId = ORG_ID): Session {
  return {
    userId,
    sessionId: "expenses",
    email: `${role}@songxin.demo`,
    name: role,
    kind: "staff",
    role,
    orgId,
    liveOrgId: orgId,
    environment: "live",
    locale: "zh-TW",
    calendar: "gregorian",
    leaseId: null,
  };
}

const admin = staff(USERS.admin, "admin");
const manager = staff(USERS.manager, "manager");
const accountant = staff(USERS.accountant, "accountant");
const maintenance = staff(USERS.maintenance, "maintenance");
const coast = staff(USERS.coastAdmin, "admin", ORG2_ID);

function draftFrom(row: ExpenseDetail, patch: Partial<{ description: string; amountCents: number }> = {}) {
  return {
    propertyId: row.property_id,
    unitId: row.unit_id ?? "",
    category: row.category,
    amountCents: patch.amountCents ?? Number(row.amount_minor),
    incurredOn: row.incurred_on,
    vendorName: row.vendor_name ?? "",
    description: patch.description ?? row.description,
    receiptName: "",
  };
}

test("staff can add, edit, and void an expense; the statement only keeps approved and posted", async () => {
  const stamp = Date.now().toString(36);
  const note = `水管${stamp}`;
  const vendor = `測試廠商${stamp}`;
  const voidReason = `重複登錄${stamp}`;
  const draftNote = `draft${stamp}`;
  let linkedId = "";
  let linkedNote = "";
  let since: { id: string; day: string }[] = [];
  try {
    const place = await tx(USERS.admin, async (client) => {
      const row = await client.query<{ id: string; unit_id: string }>(
        `SELECT p.id::text, u.id::text AS unit_id
           FROM properties p
           JOIN units u ON u.property_id = p.id AND u.label = '3F'
          WHERE p.org_id = $1 AND p.name = '信義松仁'
          LIMIT 1`,
        [ORG_ID],
      );
      return row.rows[0];
    });
    assert.ok(place, "seeded 信義松仁 / 3F");

    await assert.rejects(() => createExpense(maintenance, {
      propertyId: place.id,
      category: "repair",
      amountCents: 1000,
      incurredOn: "2099-06-15",
      description: "nope",
    }), (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden");

    await assert.rejects(
      () =>
        tx(USERS.maintenance, (client) =>
          client.query(
            `INSERT INTO expenses (
               org_id, property_id, category, currency, amount_minor, incurred_on, paid_by, bill_to, status
             ) VALUES ($1,$2,'repair','TWD',100,'2099-06-15','manager_firm','owner','posted')`,
            [ORG_ID, place.id],
          ),
        ),
      (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden",
    );

    const created = await createExpense(manager, {
      propertyId: place.id,
      unitId: place.unit_id,
      category: "cleaning",
      amountCents: 150000,
      incurredOn: "2099-06-15",
      vendorName: vendor,
      description: note,
      receiptName: `receipt-${stamp}.txt`,
    });
    const row = await getExpense(accountant, created.expenseId);
    assert.ok(row);
    assert.equal(row.status, "posted");
    assert.equal(row.included, true);
    assert.equal(row.bill_to, "owner");
    assert.equal(row.unit_label, "3F");
    assert.equal(row.vendor_name, vendor);
    assert.equal(row.description, note);
    assert.equal(row.amount_minor, "150000");
    assert.equal(row.receipt_name, `receipt-${stamp}.txt`);
    assert.equal(row.incurred_on, "2099-06-15");

    const counted = await tx(USERS.admin, (client) =>
      client.query(`SELECT id FROM expenses WHERE id = $1 AND ${STATEMENT_EXPENSE_SQL}`, [created.expenseId]),
    );
    assert.equal(counted.rows.length, 1);

    const audit = await tx(USERS.admin, (client) =>
      client.query<{ action: string; reason: string | null; actor_user_id: string }>(
        `SELECT action, reason, actor_user_id::text
           FROM audit_log WHERE table_name = 'expenses' AND row_id = $1
          ORDER BY id`,
        [created.expenseId],
      ),
    );
    assert.ok(audit.rows.some((entry) => entry.action === "insert" && entry.reason === "expense_create" && entry.actor_user_id === USERS.manager));
    const hiddenAudit = await tx(USERS.accountant, (client) =>
      client.query(`SELECT id FROM audit_log WHERE table_name = 'expenses' AND row_id = $1`, [created.expenseId]),
    );
    assert.equal(hiddenAudit.rows.length, 0);

    const coastHidden = await tx(USERS.coastAdmin, (client) =>
      client.query(`SELECT id FROM expenses WHERE description = $1`, [note]),
    );
    assert.equal(coastHidden.rows.length, 0);

    await updateExpense(accountant, created.expenseId, draftFrom(row, { description: `${note}改` }));
    const edited = await getExpense(admin, created.expenseId);
    assert.equal(edited?.description, `${note}改`);
    const updateAudit = await tx(USERS.admin, (client) =>
      client.query<{ reason: string | null }>(
        `SELECT reason FROM audit_log WHERE table_name = 'expenses' AND row_id = $1 AND action = 'update' AND reason = 'expense_update'`,
        [created.expenseId],
      ),
    );
    assert.ok(updateAudit.rows.length > 0);

    await voidExpense(admin, created.expenseId, voidReason);
    const voided = await getExpense(admin, created.expenseId);
    assert.equal(voided?.status, "void");
    assert.equal(voided?.included, false);
    const afterVoid = await tx(USERS.admin, (client) =>
      client.query(`SELECT id FROM expenses WHERE id = $1 AND ${STATEMENT_EXPENSE_SQL}`, [created.expenseId]),
    );
    assert.equal(afterVoid.rows.length, 0);
    const reversal = await tx(USERS.admin, (client) =>
      client.query<{ effective_date: string }>(
        `SELECT r.id::text, r.effective_date::text
           FROM expenses e
           JOIN ledger_transactions r ON r.reverses_transaction_id = e.ledger_transaction_id
          WHERE e.id = $1`,
        [created.expenseId],
      ),
    );
    assert.equal(reversal.rows.length, 1);
    assert.equal(reversal.rows[0].effective_date, taipeiToday());
    const voidAudit = await tx(USERS.admin, (client) =>
      client.query(
        `SELECT reason FROM audit_log WHERE table_name = 'expenses' AND row_id = $1 AND reason = $2`,
        [created.expenseId, voidReason],
      ),
    );
    assert.equal(voidAudit.rows.length > 0, true);
    await assert.rejects(
      () => voidExpense(admin, created.expenseId, "again"),
      (error: unknown) => error instanceof FlowError && error.key === "errors.expenseVoid",
    );

    const bare = await createExpense(admin, {
      propertyId: place.id,
      category: "repair",
      amountCents: 2000,
      incurredOn: "2099-07-01",
      description: `無收據${stamp}`,
    });
    const bareRow = await getExpense(admin, bare.expenseId);
    assert.equal(bareRow?.receipt_name ?? null, null);
    assert.equal(bareRow?.vendor_name ?? null, null);
    assert.equal(bareRow?.included, true);

    const draft = await tx(USERS.admin, async (client) => {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO expenses (
           org_id, property_id, category, description, currency, amount_minor, incurred_on, paid_by, bill_to, status, created_by
         ) VALUES ($1,$2,'tax',$3,'TWD',100,'2099-08-01','manager_firm','owner','draft',$4)
         RETURNING id::text`,
        [ORG_ID, place.id, draftNote, USERS.admin],
      );
      return inserted.rows[0].id;
    });
    const draftCount = async (status: string) => {
      await tx(USERS.admin, (client) => client.query(`UPDATE expenses SET status = $2::expense_status WHERE id = $1`, [draft, status]));
      const found = await tx(USERS.admin, (client) =>
        client.query(`SELECT id FROM expenses WHERE id = $1 AND ${STATEMENT_EXPENSE_SQL}`, [draft]),
      );
      return found.rows.length;
    };
    assert.equal(await draftCount("draft"), 0);
    assert.equal(await draftCount("submitted"), 0);
    assert.equal(await draftCount("rejected"), 0);
    assert.equal(await draftCount("approved"), 1);
    assert.equal(await draftCount("posted"), 1);
    assert.equal(await draftCount("void"), 0);

    const ticket = await tx(USERS.admin, async (client) => {
      const found = await client.query<{ id: string; ticket_number: string }>(
        `SELECT id::text, ticket_number::text FROM maintenance_tickets
          WHERE org_id = $1 AND ticket_number = 1002`,
        [ORG_ID],
      );
      return found.rows[0];
    });
    assert.ok(ticket, "seeded repair 1002");
    const repairNote = `ticket-draft-${stamp}`;
    const repairId = await tx(USERS.admin, async (client) => {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO expenses (
           org_id, property_id, unit_id, ticket_id, category, description, currency, amount_minor,
           incurred_on, paid_by, bill_to, status, created_by
         ) VALUES ($1,$2,$3,$4,'repair',$5,'TWD',50000,'2099-10-01','manager_firm','owner','draft',$6)
         RETURNING id::text`,
        [ORG_ID, place.id, place.unit_id, ticket.id, repairNote, USERS.admin],
      );
      return inserted.rows[0].id;
    });
    const repairDraft = await getExpense(manager, repairId);
    assert.equal(repairDraft?.status, "draft");
    assert.equal(repairDraft?.included, false);
    assert.equal(repairDraft?.ticket_id, ticket.id);
    assert.equal(repairDraft?.ticket_number, "1002");
    const listed = await listExpenses(manager, { status: "draft" });
    assert.ok(listed.some((row) => row.id === repairId && row.ticket_number === "1002" && row.included === false));
    await updateExpense(manager, repairId, draftFrom(repairDraft!, { description: `${repairNote}改` }));
    const editedDraft = await getExpense(admin, repairId);
    assert.equal(editedDraft?.description, `${repairNote}改`);
    assert.equal(editedDraft?.ticket_id, ticket.id);
    assert.equal(editedDraft?.status, "draft");
    await assert.rejects(
      () => approveExpense(maintenance, repairId, { seenPayer: "owner" }),
      (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden",
    );
    assert.equal(await getExpense(coast, repairId), null);
    await approveExpense(manager, repairId, { seenPayer: "owner" });
    const postedRepair = await getExpense(accountant, repairId);
    assert.equal(postedRepair?.status, "posted");
    // Spec-Change: MGT-218-AC4, an approved cost for the owner counts at once, also while its repair is open: the owner's report takes it then.
    assert.equal(postedRepair?.included, true);
    await tx(USERS.admin, (client) =>
      client.query(`UPDATE maintenance_tickets SET status = 'closed', closed_at = now() WHERE id = $1`, [ticket.id]),
    );
    const closedRepair = await getExpense(accountant, repairId);
    assert.equal(closedRepair?.included, true);
    assert.equal(postedRepair?.ticket_id, ticket.id);
    assert.equal(postedRepair?.amount_minor, "50000");
    const postedCount = await tx(USERS.admin, (client) =>
      client.query(`SELECT id FROM expenses WHERE id = $1 AND ${STATEMENT_EXPENSE_SQL}`, [repairId]),
    );
    assert.equal(postedCount.rows.length, 1);
    const repairLedger = await tx(USERS.admin, (client) =>
      client.query(`SELECT ledger_transaction_id FROM expenses WHERE id = $1 AND ledger_transaction_id IS NOT NULL`, [repairId]),
    );
    assert.equal(repairLedger.rows.length, 1);
    const approveAudit = await tx(USERS.admin, (client) =>
      client.query(
        `SELECT reason FROM audit_log WHERE table_name = 'expenses' AND row_id = $1 AND reason = 'expense_approve'`,
        [repairId],
      ),
    );
    assert.equal(approveAudit.rows.length > 0, true);
    await assert.rejects(
      () => approveExpense(admin, repairId, { seenPayer: "owner" }),
      (error: unknown) => error instanceof FlowError && error.key === "errors.expenseState",
    );

    const tenantNote = `tenant-draft-${stamp}`;
    const tenantId = await tx(USERS.admin, async (client) => {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO expenses (
           org_id, property_id, ticket_id, category, description, currency, amount_minor,
           incurred_on, paid_by, bill_to, status, created_by
         ) VALUES ($1,$2,$3,'repair',$4,'TWD',8000,'2099-10-02','manager_firm','tenant','draft',$5)
         RETURNING id::text`,
        [ORG_ID, place.id, ticket.id, tenantNote, USERS.admin],
      );
      return inserted.rows[0].id;
    });
    await approveExpense(accountant, tenantId, { seenPayer: "tenant" });
    const tenantPosted = await getExpense(admin, tenantId);
    assert.equal(tenantPosted?.status, "posted");
    assert.equal(tenantPosted?.included, false);
    assert.equal(tenantPosted?.ticket_id, ticket.id);
    assert.equal(tenantPosted?.bill_to, "tenant");
    const tenantLedger = await tx(USERS.admin, (client) =>
      client.query(`SELECT ledger_transaction_id FROM expenses WHERE id = $1`, [tenantId]),
    );
    assert.equal(tenantLedger.rows[0]?.ledger_transaction_id ?? null, null);
    await updateExpense(accountant, tenantId, {
      propertyId: place.id,
      category: "repair",
      amountCents: 9000,
      incurredOn: "2099-10-02",
      description: tenantNote,
    });
    const tenantEdited = await getExpense(admin, tenantId);
    assert.equal(tenantEdited?.amount_minor, "9000");
    assert.equal(tenantEdited?.ticket_id, ticket.id);
    const tenantLedgerAfterEdit = await tx(USERS.admin, (client) =>
      client.query<{ ledger_transaction_id: string | null; payable: string }>(
        `SELECT e.ledger_transaction_id::text,
                (SELECT count(*)::text FROM ledger_entries le
                   JOIN ledger_transactions lt ON lt.id = le.transaction_id
                  WHERE lt.source_table = 'expenses' AND lt.source_id = e.id AND le.account = 'owner_payable') AS payable
           FROM expenses e WHERE e.id = $1`,
        [tenantId],
      ),
    );
    assert.equal(tenantLedgerAfterEdit.rows[0]?.ledger_transaction_id ?? null, null);
    assert.equal(tenantLedgerAfterEdit.rows[0]?.payable, "0");
    await voidExpense(admin, tenantId, `tenant-void-${stamp}`);
    const tenantVoided = await getExpense(admin, tenantId);
    assert.equal(tenantVoided?.status, "void");
    assert.equal(tenantVoided?.ticket_id, null);
    const tenantLedgerAfterVoid = await tx(USERS.admin, (client) =>
      client.query(`SELECT ledger_transaction_id FROM expenses WHERE id = $1 AND ledger_transaction_id IS NOT NULL`, [tenantId]),
    );
    assert.equal(tenantLedgerAfterVoid.rows.length, 0);

    await voidExpense(admin, repairId, `repair-void-${stamp}`);
    const repairVoided = await getExpense(admin, repairId);
    assert.equal(repairVoided?.status, "void");
    assert.equal(repairVoided?.ticket_id, null);
    const repairReversal = await tx(USERS.admin, (client) =>
      client.query(
        `SELECT r.id FROM expenses e
           JOIN ledger_transactions r ON r.reverses_transaction_id = e.ledger_transaction_id
          WHERE e.id = $1`,
        [repairId],
      ),
    );
    assert.equal(repairReversal.rows.length, 1);
    const replacementId = await tx(USERS.admin, async (client) => {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO expenses (
           org_id, property_id, ticket_id, category, description, currency, amount_minor,
           incurred_on, paid_by, bill_to, status, created_by
         ) VALUES ($1,$2,$3,'repair',$4,'TWD',12000,'2099-10-03','manager_firm','owner','draft',$5)
         RETURNING id::text`,
        [ORG_ID, place.id, ticket.id, `repair-again-${stamp}`, USERS.admin],
      );
      return inserted.rows[0].id;
    });
    const replacement = await getExpense(manager, replacementId);
    assert.equal(replacement?.status, "draft");
    assert.equal(replacement?.ticket_id, ticket.id);
    assert.equal(replacement?.included, false);

    const closed = await svc(null, async (client) => {
      const posted = await client.query<{ id: string }>(
        `INSERT INTO expenses (
           org_id, property_id, category, description, currency, amount_minor, incurred_on, paid_by, bill_to, status, created_by
         ) VALUES ($1,$2,'repair',$3,'TWD',100,'2020-01-15','manager_firm','owner','posted',$4)
         RETURNING id::text`,
        [ORG_ID, place.id, `closed-${stamp}`, USERS.admin],
      );
      const draftRow = await client.query<{ id: string }>(
        `INSERT INTO expenses (
           org_id, property_id, category, description, currency, amount_minor, incurred_on, paid_by, bill_to, status, created_by
         ) VALUES ($1,$2,'repair',$3,'TWD',100,'2020-01-20','manager_firm','owner','draft',$4)
         RETURNING id::text`,
        [ORG_ID, place.id, `closed-draft-${stamp}`, USERS.admin],
      );
      await client.query(
        `INSERT INTO month_closes (org_id, period_month, closed_by) VALUES ($1, '2020-01-01', $2)
         ON CONFLICT (org_id, period_month) DO NOTHING`,
        [ORG_ID, USERS.admin],
      );
      // The owner already had the property then: money from before an owner's first report counts later instead (MGT-200-AC7).
      since = (await client.query<{ id: string; day: string }>("SELECT id::text, effective_from::text AS day FROM property_owners WHERE org_id = $1 AND property_id = $2", [ORG_ID, place.id])).rows;
      await client.query("UPDATE property_owners SET effective_from = '2019-01-01' WHERE id = ANY($1::uuid[])", [since.map((row) => row.id)]);
      return { posted: posted.rows[0].id, draft: draftRow.rows[0].id };
    });
    await assert.rejects(
      () =>
        createExpense(admin, {
          propertyId: place.id,
          category: "repair",
          amountCents: 3000,
          incurredOn: "2020-01-20",
          description: `closed-new-${stamp}`,
        }),
      (error: unknown) => error instanceof FlowError && error.key === "errors.monthClosed",
    );
    await assert.rejects(
      () => voidExpense(admin, closed.posted, "too late"),
      (error: unknown) => error instanceof FlowError && error.key === "errors.monthClosed",
    );
    await assert.rejects(
      () => approveExpense(admin, closed.draft, { seenPayer: "owner" }),
      (error: unknown) => error instanceof FlowError && error.key === "errors.monthClosed",
    );
    await assert.rejects(
      () =>
        tx(USERS.admin, (client) =>
          client.query(`UPDATE expenses SET description = description || 'x' WHERE id = $1 AND org_id = $2`, [closed.posted, ORG_ID]),
        ),
      (error: unknown) => error instanceof FlowError && error.key === "errors.monthClosed",
    );
    await assert.rejects(
      () =>
        tx(USERS.admin, (client) =>
          client.query(
            `INSERT INTO expenses (
               org_id, property_id, category, description, currency, amount_minor, incurred_on, paid_by, bill_to, status, created_by
             ) VALUES ($1,$2,'repair',$3,'TWD',100,'2020-01-10','manager_firm','owner','posted',$4)`,
            [ORG_ID, place.id, `closed-insert-${stamp}`, USERS.admin],
          ),
        ),
      (error: unknown) => error instanceof FlowError && error.key === "errors.monthClosed",
    );
    await assert.rejects(
      () =>
        tx(USERS.admin, (client) =>
          client.query(`DELETE FROM expenses WHERE id = $1 AND org_id = $2`, [closed.posted, ORG_ID]),
        ),
      (error: unknown) => error instanceof FlowError && error.key === "errors.monthClosed",
    );
    const stillOpen = await createExpense(admin, {
      propertyId: place.id,
      category: "other",
      amountCents: 4000,
      incurredOn: "2099-09-01",
      description: `open-${stamp}`,
    });
    assert.ok(stillOpen.expenseId);

    const linked = await tx(USERS.admin, async (client) => {
      const found = await client.query<{ id: string }>(
        `SELECT id::text FROM expenses WHERE org_id = $1 AND description = '冷氣維修' AND status = 'approved' LIMIT 1`,
        [ORG_ID],
      );
      return found.rows[0]?.id;
    });
    if (!linked) throw new Error("seeded 冷氣維修");
    linkedId = linked;
    const linkedRow = await getExpense(admin, linked);
    assert.ok(linkedRow);
    assert.equal(linkedRow.included, true);
    assert.equal(linkedRow.on_issued, true);
    linkedNote = linkedRow.description;
    await updateExpense(manager, linked, draftFrom(linkedRow, { description: "冷氣維修備註" }));
    const renamed = await getExpense(admin, linked);
    assert.equal(renamed?.description, "冷氣維修備註");
    assert.equal(renamed?.amount_minor, linkedRow.amount_minor);
    await assert.rejects(
      () => updateExpense(admin, linked, draftFrom(renamed!, { amountCents: Number(linkedRow.amount_minor) + 100 })),
      (error: unknown) => error instanceof FlowError && error.key === "errors.expenseLocked",
    );
    await assert.rejects(
      () => voidExpense(admin, linked, "issued stays"),
      (error: unknown) => error instanceof FlowError && error.key === "errors.expenseLocked",
    );
    await assert.rejects(
      () =>
        tx(USERS.admin, (client) =>
          client.query(`UPDATE expenses SET status = 'void' WHERE id = $1 AND org_id = $2`, [linked, ORG_ID]),
        ),
      (error: unknown) => error instanceof FlowError && error.key === "errors.expenseLocked",
    );
    const stillIssued = await getExpense(admin, linked);
    assert.equal(stillIssued?.status, "approved");
  } finally {
    if (linkedId && linkedNote) {
      const current = await getExpense(admin, linkedId);
      if (current && current.description !== linkedNote) {
        await updateExpense(admin, linkedId, draftFrom(current, { description: linkedNote }));
      }
    }
    await svc(null, async (client) => {
      for (const row of since) await client.query("UPDATE property_owners SET effective_from = $2 WHERE id = $1", [row.id, row.day]);
      await client.query(
        `UPDATE maintenance_tickets
            SET status = 'in_progress', closed_at = NULL
          WHERE org_id = $1 AND ticket_number = 1002`,
        [ORG_ID],
      );
      await client.query(`DELETE FROM month_closes WHERE org_id = $1 AND period_month = '2020-01-01'`, [ORG_ID]);
      await client.query(`DELETE FROM expenses WHERE org_id = $1 AND description = $2`, [ORG_ID, draftNote]);
      await client.query(`DELETE FROM expenses WHERE org_id = $1 AND description = $2`, [ORG_ID, `closed-${stamp}`]);
      await client.query(`DELETE FROM expenses WHERE org_id = $1 AND description LIKE $2`, [ORG_ID, `%${stamp}%`]);
    });
  }
});
