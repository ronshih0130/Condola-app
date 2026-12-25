import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import { query, svc, tx, withClient } from "./db";
import { insertTestAuthSession } from "./test-auth-session";
import { createTicket, updateTicket } from "./domain";
import { FlowError } from "./errors";
import { ORG_ID, USERS } from "./ids";
import { propertyDetail, tenantRepairs, ticketDetail } from "./queries";
import { PHOTO_BUCKET, PHOTO_MAX_BYTES, ticketPhotoPath } from "./repair-rules";
import { addTicketComment, attachRepairPhoto, readRepairPhoto, saveRepairRecord } from "./repairs";
import { confirmTicketPhoto, openTicketPhoto, ticketPhotoResponse } from "./ticket-photos";
import type { Session } from "./types";

const ORG = ORG_ID;
const JPEG = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0);
const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const WEBP = Uint8Array.of(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50);

function staff(userId: string, role: Session["role"]): Session {
  return {
    userId,
    sessionId: "repair",
    email: "staff@songxin.demo",
    name: "Staff",
    kind: "staff",
    role,
    orgId: ORG,
    liveOrgId: ORG,
    environment: "live",
    locale: "zh-TW",
    calendar: "gregorian",
    leaseId: null,
  };
}

function tenant(userId: string): Session {
  return {
    userId,
    sessionId: "repair-tenant",
    email: "tenant@demo",
    name: "租客",
    kind: "tenant",
    role: null,
    orgId: ORG,
    liveOrgId: ORG,
    environment: "live",
    locale: "zh-TW",
    calendar: "gregorian",
    leaseId: null,
  };
}

async function leaseFor(userId: string) {
  const row = await tx(USERS.admin, (client) =>
    client.query<{ id: string; property_id: string }>(
      `SELECT l.id::text, l.property_id::text
         FROM leases l
         JOIN lease_parties lp ON lp.lease_id = l.id
         JOIN contacts c ON c.id = lp.contact_id
        WHERE c.user_id = $1 AND l.org_id = $2 AND l.status = 'active'
        ORDER BY l.created_at
        LIMIT 1`,
      [userId, ORG],
    ),
  );
  return row.rows[0];
}

async function cleanup(titlePrefix: string) {
  await svc(null, async (client) => {
    const tickets = await client.query<{ id: string }>(
      `SELECT id FROM maintenance_tickets WHERE org_id = $1 AND title LIKE $2`,
      [ORG, `${titlePrefix}%`],
    );
    const ids = tickets.rows.map((row) => row.id);
    if (!ids.length) return;
    await client.query(`UPDATE maintenance_tickets SET expense_id = NULL WHERE id = ANY($1::uuid[])`, [ids]);
    await client.query(`DELETE FROM expenses WHERE org_id = $1 AND ticket_id = ANY($2::uuid[])`, [ORG, ids]);
    await client.query(`DELETE FROM maintenance_tickets WHERE id = ANY($1::uuid[])`, [ids]);
    await client.query(
      `DELETE FROM files WHERE org_id = $1 AND storage_bucket = $2 AND file_name LIKE $3`,
      [ORG, PHOTO_BUCKET, `${titlePrefix}%`],
    );
  });
}

test("a tenant's report holds one database connection at a time and continues the company's numbers", async () => {
  const title = `測試編號${Date.now()}`;
  const [first, second] = [tenant(USERS.tenant2), tenant(USERS.tenant)];
  // Where a pooler lends its connections per transaction, a request that holds one and waits for a second can wait forever.
  const { connect } = Client.prototype;
  let open = 0, most = 0;
  try {
    for (const actor of [first, second]) actor.sessionId = await withClient((c) => insertTestAuthSession(c, actor.userId));
    const report = async (session: Session) => createTicket(session, { leaseId: (await leaseFor(session.userId)).id, category: "plumbing", title, description: "漏水" });
    const a = await report(first);
    Client.prototype.connect = function (this: Client) { most = Math.max(most, ++open); this.once("end", () => { open -= 1; }); return (connect as () => Promise<unknown>).call(this); } as typeof connect;
    const b = await report(second);
    Client.prototype.connect = connect;
    assert.equal(most, 1);
    const rows = (await query<{ id: string; ticket_number: number; org_id: string }>(
      "SELECT id::text, ticket_number, org_id::text FROM maintenance_tickets WHERE id = ANY($1::uuid[]) ORDER BY ticket_number", [[a, b]])).rows;
    assert.deepEqual(rows.map((row) => row.id), [a, b]);
    // The second tenant cannot see the first one's repair, but the number goes on from it.
    assert.equal(Number(rows[1].ticket_number), Number(rows[0].ticket_number) + 1);
    assert.equal((await tx(second.userId, (c) => c.query("SELECT 1 FROM maintenance_tickets WHERE id = $1", [a]))).rowCount, 0);
  } finally {
    Client.prototype.connect = connect;
    await cleanup(title);
    await query("DELETE FROM auth_sessions WHERE id = ANY($1::uuid[])", [[first, second].map((s) => s.sessionId).filter((id) => /^[0-9a-f-]{36}$/.test(id))]);
  }
});

test("reports at the same moment each get their own number, and a refused one uses none up", async () => {
  const title = `測試同時${Date.now()}`;
  const [first, second] = [tenant(USERS.tenant2), tenant(USERS.tenant)];
  try {
    for (const actor of [first, second]) actor.sessionId = await withClient((c) => insertTestAuthSession(c, actor.userId));
    const leases = new Map([[first, (await leaseFor(first.userId)).id], [second, (await leaseFor(second.userId)).id]]);
    const report = (session: Session, visit?: Parameters<typeof createTicket>[2]) =>
      createTicket(session, { leaseId: leases.get(session)!, category: "plumbing", title, description: "漏水" }, visit);
    const highest = async () => Number((await query<{ n: string }>("SELECT coalesce(max(ticket_number), 1000)::text AS n FROM maintenance_tickets WHERE org_id = $1", [ORG])).rows[0].n);
    // Refused last, after its number was read and its repair written.
    const refused = (session: Session) => assert.rejects(report(session, { requestId: "not-a-request", choice: "authorised_entry", slots: [] }),
      (error) => error instanceof FlowError && error.key === "errors.notFound");
    const before = await highest();
    // All six stand at the company's number lock before the first one may read a number.
    const all = await withClient(async (gate) => {
      await gate.query("BEGIN");
      await gate.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`tickets:${ORG}`]);
      const running = Promise.allSettled([report(first), report(second), refused(first), report(second), report(first), report(second)]);
      let waiting = 0;
      for (let i = 0; i < 200 && waiting < 6; i++) {
        waiting = Number((await gate.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)).rows[0].n);
        if (waiting < 6) await new Promise((done) => setTimeout(done, 50));
      }
      await gate.query("COMMIT");
      const results = await running;
      assert.equal(waiting, 6);
      return results;
    });
    assert.deepEqual(all.map((r) => r.status === "rejected" ? String(r.reason) : r.status), Array(6).fill("fulfilled"));
    const numbers = async () => (await query<{ n: number }>("SELECT ticket_number AS n FROM maintenance_tickets WHERE org_id = $1 AND title = $2 ORDER BY 1", [ORG, title])).rows.map((row) => Number(row.n) - before);
    assert.deepEqual(await numbers(), [1, 2, 3, 4, 5]);
    await refused(second);
    await report(first);
    assert.deepEqual(await numbers(), [1, 2, 3, 4, 5, 6]);
  } finally {
    await cleanup(title);
    await query("DELETE FROM auth_sessions WHERE id = ANY($1::uuid[])", [[first, second].map((s) => s.sessionId).filter((id) => /^[0-9a-f-]{36}$/.test(id))]);
  }
});

test("staff and a tenant at the same moment each get their own number, and neither is refused", async () => {
  const title = `測試員工同時${Date.now()}`;
  const [person, office] = [tenant(USERS.tenant2), staff(USERS.admin, "admin")];
  try {
    for (const actor of [person, office]) actor.sessionId = await withClient((c) => insertTestAuthSession(c, actor.userId));
    const leaseId = (await leaseFor(person.userId)).id;
    const report = (session: Session) => {
      const sent = createTicket(session, { leaseId, category: "plumbing", title, description: "漏水" });
      sent.catch(() => undefined); // looked at below, after the wait
      return sent;
    };
    const before = Number((await query<{ n: string }>("SELECT coalesce(max(ticket_number), 1000)::text AS n FROM maintenance_tickets WHERE org_id = $1", [ORG])).rows[0].n);
    const waiting = async (gate: Pick<Client, "query">, wanted: number) => {
      for (let i = 0; i < 200; i++) {
        const n = Number((await gate.query<{ n: string }>("SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows[0].n);
        if (n === wanted) return;
        await gate.query("SELECT pg_stat_clear_snapshot()");
        await new Promise((done) => setTimeout(done, 50));
      }
      assert.fail(`never ${wanted} waiting`);
    };
    // The office's repair is written but not saved yet: its reference to the person who entered it waits for this row. Then the tenant sends theirs.
    const results = await withClient(async (gate) => {
      const running: Promise<string>[] = [];
      try {
        await gate.query("BEGIN");
        await gate.query("SELECT 1 FROM auth.users WHERE id = $1 FOR UPDATE", [office.userId]);
        running.push(report(office));
        await waiting(gate, 1);
        running.push(report(person));
        await waiting(gate, 2);
      } finally {
        await gate.query("ROLLBACK");
        await Promise.allSettled(running);
      }
      return Promise.allSettled(running);
    });
    assert.deepEqual(results.map((r) => r.status === "rejected" ? `refused: ${String(r.reason)}` : r.status), ["fulfilled", "fulfilled"]);
    // Both at the lock itself, the tenant first and the office first.
    for (const order of [[person, office], [office, person]]) await withClient(async (gate) => {
      const running: Promise<string>[] = [];
      try {
        await gate.query("BEGIN");
        await gate.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`tickets:${ORG}`]);
        for (const [i, actor] of order.entries()) { running.push(report(actor)); await waiting(gate, i + 1); }
      } finally {
        await gate.query("ROLLBACK");
        await Promise.allSettled(running);
      }
      await Promise.all(running);
    });
    const numbers = (await query<{ n: number }>("SELECT ticket_number AS n FROM maintenance_tickets WHERE org_id = $1 AND title = $2 ORDER BY 1", [ORG, title])).rows.map((row) => Number(row.n) - before);
    assert.deepEqual(numbers, [1, 2, 3, 4, 5, 6]);
  } finally {
    await cleanup(title);
    await query("DELETE FROM auth_sessions WHERE id = ANY($1::uuid[])", [[person, office].map((s) => s.sessionId).filter((id) => /^[0-9a-f-]{36}$/.test(id))]);
  }
});

test("a repair saved twice by a double tap keeps its note once; a colleague's, another or a later note is kept", async () => {
  const title = `測試重複備註${Date.now()}`, admin = staff(USERS.admin, "admin"), colleague = staff(USERS.manager, "manager");
  try {
    for (const actor of [admin, colleague]) actor.sessionId = await withClient((c) => insertTestAuthSession(c, actor.userId));
    const ticketId = await createTicket(admin, { leaseId: (await leaseFor(USERS.tenant2)).id, category: "plumbing", title, description: "漏水" });
    const save = (note: string, more: { status?: string; internal?: boolean; actor?: Session } = {}) => saveRepairRecord(more.actor ?? admin, ticketId,
      { status: more.status ?? "open", note, internal: more.internal ?? false, estimated: "", finalCost: "", costBearer: "undecided", scheduledOn: "", completedOn: "", postExpense: false });
    const lines = async (note: string) => (await query<{ line: string }>(
      "SELECT concat_ws(' ', status_from, status_to, CASE WHEN is_internal THEN 'internal' END) AS line FROM ticket_comments WHERE ticket_id = $1 AND body = $2 ORDER BY created_at", [ticketId, note])).rows.map((row) => row.line);
    await Promise.all([save("已約師傅"), save("已約師傅")]);
    assert.deepEqual(await lines("已約師傅"), [""]);
    // With a new status the note stands on that line, and the second save adds none beside it.
    await Promise.all([save("師傅已出發", { status: "in_progress" }), save("師傅已出發", { status: "in_progress" })]);
    assert.deepEqual(await lines("師傅已出發"), ["open in_progress"]);
    // The status was wrong: the same words with the right one stand on that line too.
    await save("等零件", { status: "on_hold" }); await save("等零件", { status: "in_progress" });
    assert.deepEqual(await lines("等零件"), ["in_progress on_hold", "on_hold in_progress"]);
    // An internal note stays its own entry, once; the same words for the tenant are another note.
    const now = { status: "in_progress" };
    await Promise.all([save("報價偏高", { ...now, internal: true }), save("報價偏高", { ...now, internal: true })]);
    await save("報價偏高", now);
    assert.deepEqual(await lines("報價偏高"), ["internal", ""]);
    await save("已約師傅", { ...now, actor: colleague });
    assert.deepEqual(await lines("已約師傅"), ["", ""]);
    await query("UPDATE ticket_comments SET created_at = created_at - interval '2 minutes' WHERE ticket_id = $1", [ticketId]);
    await save("已約師傅", now);
    assert.deepEqual(await lines("已約師傅"), ["", "", ""]);
  } finally {
    await cleanup(title);
    await query("DELETE FROM auth_sessions WHERE id = ANY($1::uuid[])", [[admin, colleague].map((s) => s.sessionId).filter((id) => /^[0-9a-f-]{36}$/.test(id))]);
  }
});

test("tenants see only their own repairs; staff can record cost, vendor, dates, comments, photos, and a draft expense link", async () => {
  const title = `測試修繕${Date.now()}`;
  const wang = await leaseFor(USERS.tenant2);
  const zhang = await leaseFor(USERS.tenant);
  assert.ok(wang);
  assert.ok(zhang);
  const admin = staff(USERS.admin, "admin");
  const accountant = staff(USERS.accountant, "accountant");
  const wangSession = tenant(USERS.tenant2);
  const zhangSession = tenant(USERS.tenant);
  let ticketId = "";
  const authIds:string[]=[];
  try {
    for(const actor of [admin,accountant,wangSession,zhangSession]){actor.sessionId=await withClient(c=>insertTestAuthSession(c,actor.userId));authIds.push(actor.sessionId);}
    ticketId = await createTicket(wangSession, {
      leaseId: wang.id,
      category: "plumbing",
      title,
      description: "廚房漏水",
    });

    const own = await tx(USERS.tenant2, (client) =>
      client.query<{ n: string }>(`SELECT count(*)::text AS n FROM maintenance_tickets WHERE id = $1`, [ticketId]),
    );
    assert.equal(own.rows[0].n, "1");
    const otherTenant = await tx(USERS.tenant, (client) =>
      client.query(`SELECT id FROM maintenance_tickets WHERE id = $1`, [ticketId]),
    );
    assert.equal(otherTenant.rowCount, 0);
    const otherFirm = await tx(USERS.coastAdmin, (client) =>
      client.query(`SELECT id FROM maintenance_tickets WHERE id = $1`, [ticketId]),
    );
    assert.equal(otherFirm.rowCount, 0);
    const hiddenComment = await tx(USERS.tenant, (client) =>
      client.query(`SELECT id FROM ticket_comments WHERE ticket_id = $1`, [ticketId]),
    );
    assert.equal(hiddenComment.rowCount, 0);

    const opened = await ticketDetail(admin, ticketId);
    assert.ok(opened);
    assert.ok(opened.comments.some((comment) => comment.status_to === "open" && !comment.status_from));

    const costWrite = await tx(USERS.tenant2, (client) =>
      client.query(`UPDATE maintenance_tickets SET final_cost_minor = 100, currency = 'TWD' WHERE id = $1`, [ticketId]),
    );
    assert.equal(costWrite.rowCount, 0);
    await assert.rejects(
      tx(USERS.tenant2, (client) =>
        client.query(
          `INSERT INTO ticket_comments (org_id, ticket_id, author_user_id, status_to)
           VALUES ($1,$2,$3,'in_progress')`,
          [ORG, ticketId, USERS.tenant2],
        ),
      ),
    );

    await addTicketComment(wangSession, ticketId, "請盡快處理", false);
    await addTicketComment(admin, ticketId, "內部報價", true);
    const tenantView = await ticketDetail(wangSession, ticketId);
    assert.ok(tenantView);
    assert.ok(tenantView.comments.some((comment) => comment.body === "請盡快處理"));
    assert.equal(tenantView.comments.some((comment) => comment.body === "內部報價"), false);
    const staffView = await ticketDetail(admin, ticketId);
    assert.ok(staffView?.comments.some((comment) => comment.body === "內部報價" && comment.internal));

    await saveRepairRecord(admin, ticketId, {
      status: "resolved",
      note: "已更換龍頭",
      internal: false,
      vendorName: "老張水電",
      estimated: "1500",
      finalCost: "1800",
      costBearer: "owner",
      scheduledOn: "2026-11-01",
      completedOn: "2026-11-03",
      postExpense: true,
    });
    const saved = await tx(USERS.admin, (client) =>
      client.query<{
        vendor: string;
        vendor_id: string | null;
        estimated: string;
        final: string;
        scheduled: string;
        completed: string;
        status: string;
        expense_id: string;
        expense_status: string;
        expense_ticket: string;
        ledger: string | null;
        amount: string;
      }>(
        `SELECT t.vendor_name AS vendor, t.assigned_vendor_contact_id::text AS vendor_id,
                t.estimated_cost_minor::text AS estimated, t.final_cost_minor::text AS final,
                t.scheduled_on::text AS scheduled, t.completed_on::text AS completed, t.status::text,
                t.expense_id::text, e.status::text AS expense_status, e.ticket_id::text AS expense_ticket,
                e.ledger_transaction_id::text AS ledger, e.amount_minor::text AS amount
           FROM maintenance_tickets t
           JOIN expenses e ON e.id = t.expense_id
          WHERE t.id = $1`,
        [ticketId],
      ),
    );
    const row = saved.rows[0];
    assert.equal(row.vendor, "老張水電");
    assert.ok(row.vendor_id);
    assert.equal(row.estimated, "150000");
    assert.equal(row.final, "180000");
    assert.equal(row.scheduled, "2026-11-01");
    assert.equal(row.completed, "2026-11-03");
    assert.equal(row.status, "resolved");
    assert.equal(row.expense_status, "draft");
    assert.equal(row.expense_ticket, ticketId);
    assert.equal(row.ledger, null);
    assert.equal(row.amount, "180000");
    const vendorId = row.vendor_id;

    await saveRepairRecord(admin, ticketId, {
      status: "resolved",
      note: "",
      internal: false,
      vendorName: "臨時水電",
      estimated: "1500",
      finalCost: "1800",
      costBearer: "owner",
      scheduledOn: "2026-11-01",
      completedOn: "2026-11-03",
      postExpense: false,
    });
    const unmatched = await tx(USERS.admin, (client) =>
      client.query<{ vendor: string; vendor_id: string | null }>(
        `SELECT vendor_name AS vendor, assigned_vendor_contact_id::text AS vendor_id
           FROM maintenance_tickets WHERE id = $1`,
        [ticketId],
      ),
    );
    assert.equal(unmatched.rows[0].vendor, "臨時水電");
    assert.equal(unmatched.rows[0].vendor_id, vendorId);

    await saveRepairRecord(admin, ticketId, {
      status: "resolved",
      note: "",
      internal: false,
      vendorName: "老張水電",
      estimated: "1500",
      finalCost: "1800",
      costBearer: "owner",
      scheduledOn: "2026-11-01",
      completedOn: "2026-11-03",
      postExpense: true,
    });
    const expenses = await tx(USERS.admin, (client) =>
      client.query<{ n: string }>(`SELECT count(*)::text AS n FROM expenses WHERE ticket_id = $1 AND status <> 'void'`, [ticketId]),
    );
    assert.equal(expenses.rows[0].n, "1");
    await assert.rejects(
      svc(null, (client) =>
        client.query(
          `INSERT INTO expenses (
             org_id, property_id, ticket_id, category, description, currency, amount_minor, incurred_on,
             paid_by, bill_to, status
           ) VALUES ($1,$2,$3,'repair','重複','TWD',100, current_date, 'manager_firm','owner','draft')`,
          [ORG, wang.property_id, ticketId],
        ),
      ),
    );

    await tx(USERS.admin, (client) =>
      client.query(`UPDATE expenses SET status = 'void' WHERE ticket_id = $1 AND status = 'draft'`, [ticketId]),
    );
    const voided = await ticketDetail(admin, ticketId);
    assert.equal(voided?.ticket.expense_id != null, true);
    assert.equal(voided?.ticket.expense_status, "void");
    await saveRepairRecord(admin, ticketId, {
      status: "resolved",
      note: "",
      internal: false,
      vendorName: "老張水電",
      estimated: "1500",
      finalCost: "1800",
      costBearer: "owner",
      scheduledOn: "2026-11-01",
      completedOn: "2026-11-03",
      postExpense: true,
    });
    const afterVoid = await tx(USERS.admin, (client) =>
      client.query<{ status: string; linked: string; expense_id: string }>(
        `SELECT e.status::text, (e.id = t.expense_id) AS linked, t.expense_id::text
           FROM expenses e
           JOIN maintenance_tickets t ON t.id = e.ticket_id
          WHERE e.ticket_id = $1
          ORDER BY e.created_at`,
        [ticketId],
      ),
    );
    assert.deepEqual(
      afterVoid.rows.map((entry) => entry.status),
      ["void", "draft"],
    );
    assert.equal(afterVoid.rows[1].linked, true);

    const timeline = await ticketDetail(admin, ticketId);
    assert.ok(timeline?.comments.some((comment) => comment.status_from === "open" && comment.status_to === "resolved"));
    assert.ok(timeline?.comments.some((comment) => comment.body === "已更換龍頭"));

    const history = await propertyDetail(admin, wang.property_id);
    assert.ok(history?.repairs.some((repair) => repair.id === ticketId));
    const wangList = await tenantRepairs(wangSession, wang.id);
    assert.ok(wangList.some((repair) => repair.id === ticketId));
    const zhangList = await tenantRepairs(zhangSession, zhang.id);
    assert.equal(zhangList.some((repair) => repair.id === ticketId), false);
    assert.equal(await ticketDetail(zhangSession, ticketId), null);

    const fileId = "40000000-0000-4000-8000-000000000099";
    const path = ticketPhotoPath(ORG, ticketId, fileId, "image/jpeg");
    await attachRepairPhoto(wangSession, {
      ticketId,
      path,
      fileName: `${title}.jpg`,
      mime: "image/jpeg",
      storedMime: "image/jpeg",
      size: 2048,
      internal: false,
      header: JPEG,
    });
    const seen = await tx(USERS.tenant2, (client) =>
      client.query<{ id: string }>(`SELECT a.id::text FROM ticket_attachments a WHERE a.ticket_id = $1`, [ticketId]),
    );
    assert.equal(seen.rowCount, 1);
    const replayed = await confirmTicketPhoto(wangSession, {
      ticketId,
      path,
      fileName: "wrong.png",
      mime: "image/png",
      size: 12,
      internal: false,
      uploadToken: "not-issued",
    });
    assert.equal(replayed, seen.rows[0].id);
    const stillThere = await tx(USERS.tenant2, (client) =>
      client.query(`SELECT id FROM files WHERE storage_path = $1`, [path]),
    );
    assert.equal(stillThere.rowCount, 1);
    const storedPhoto = await readRepairPhoto(wangSession, seen.rows[0].id);
    assert.equal(storedPhoto?.name, `${title}.jpg`);
    assert.equal(storedPhoto?.mime, "image/jpeg");
    assert.equal(storedPhoto?.ticket_id, ticketId);
    await assert.rejects(
      readRepairPhoto(accountant, seen.rows[0].id),
      (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden",
    );
    const accountantPhoto = await ticketPhotoResponse(() => openTicketPhoto(accountant, seen.rows[0].id));
    assert.equal(accountantPhoto.status, 404);
    assert.equal(await accountantPhoto.text(), "Not found");
    const storedBytes = await tx(USERS.tenant2, (client) =>
      client.query<{ empty: boolean }>(`SELECT content IS NULL AS empty FROM ticket_attachments WHERE id = $1`, [seen.rows[0].id]),
    );
    assert.equal(storedBytes.rows[0]?.empty, true);
    assert.equal(await readRepairPhoto(zhangSession, seen.rows[0].id), null);
    const ghost = ticketPhotoPath(ORG, ticketId, "40000000-0000-4000-8000-000000000094", "image/jpeg");
    await assert.rejects(
      confirmTicketPhoto(wangSession, {
        ticketId,
        path: ghost,
        fileName: "ghost.jpg",
        mime: "image/jpeg",
        size: 12,
        internal: false,
        uploadToken: "not-issued",
      }),
      (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden",
    );
    const hiddenPhoto = await tx(USERS.tenant, (client) =>
      client.query(`SELECT id FROM ticket_attachments WHERE ticket_id = $1`, [ticketId]),
    );
    assert.equal(hiddenPhoto.rowCount, 0);

    const internalPath = ticketPhotoPath(ORG, ticketId, "40000000-0000-4000-8000-000000000098", "image/png");
    await attachRepairPhoto(admin, {
      ticketId,
      path: internalPath,
      fileName: `${title}-note.png`,
      mime: "image/png",
      storedMime: "image/png",
      size: 100,
      internal: true,
      header: PNG,
    });
    const publicPath = ticketPhotoPath(ORG, ticketId, "40000000-0000-4000-8000-000000000096", "image/webp");
    await attachRepairPhoto(admin, {
      ticketId,
      path: publicPath,
      fileName: `${title}-public.webp`,
      mime: "image/webp",
      storedMime: "image/webp",
      size: 120,
      internal: false,
      header: WEBP,
    });
    await assert.rejects(
      attachRepairPhoto(admin, {
        ticketId,
        path: ticketPhotoPath(ORG, ticketId, "40000000-0000-4000-8000-000000000097", "image/jpeg"),
        fileName: "not-a-photo.jpg",
        mime: "image/jpeg",
        storedMime: "image/jpeg",
        size: 32,
        internal: false,
        header: Uint8Array.of(0x25, 0x50, 0x44, 0x46),
      }),
      (error: unknown) => error instanceof FlowError && error.key === "errors.photoType",
    );
    const tenantPhotos = await ticketDetail(wangSession, ticketId);
    assert.equal(tenantPhotos?.photos.length, 2);
    assert.ok(tenantPhotos?.photos.some((photo) => photo.name === `${title}.jpg`));
    assert.ok(tenantPhotos?.photos.some((photo) => photo.name === `${title}-public.webp`));
    assert.equal(tenantPhotos?.photos.some((photo) => photo.internal), false);
    const staffPhotos = await ticketDetail(admin, ticketId);
    assert.equal(staffPhotos?.photos.length, 3);
    const tenantFile = await tx(USERS.tenant2, (client) =>
      client.query(`SELECT id FROM files WHERE storage_path = $1`, [publicPath]),
    );
    assert.equal(tenantFile.rowCount, 1);
    const hiddenFile = await tx(USERS.tenant2, (client) =>
      client.query(`SELECT id FROM files WHERE storage_path = $1`, [internalPath]),
    );
    assert.equal(hiddenFile.rowCount, 0);
    const otherTenantFile = await tx(USERS.tenant, (client) =>
      client.query(`SELECT id FROM files WHERE storage_path = $1`, [publicPath]),
    );
    assert.equal(otherTenantFile.rowCount, 0);

    for (let index = 0; index < 5; index += 1) {
      const fileId = `40000000-0000-4000-8000-0000000000${10 + index}`;
      await attachRepairPhoto(admin, {
        ticketId,
        path: ticketPhotoPath(ORG, ticketId, fileId, "image/jpeg"),
        fileName: `${title}-extra-${index}.jpg`,
        mime: "image/jpeg",
        storedMime: "image/jpeg",
        size: 80,
        internal: false,
        header: JPEG,
      });
    }
    await assert.rejects(
      attachRepairPhoto(admin, {
        ticketId,
        path: ticketPhotoPath(ORG, ticketId, "40000000-0000-4000-8000-00000000001f", "image/jpeg"),
        fileName: `${title}-ninth.jpg`,
        mime: "image/jpeg",
        storedMime: "image/jpeg",
        size: 80,
        internal: false,
        header: JPEG,
      }),
      (error: unknown) => error instanceof FlowError && error.key === "errors.photoLimit",
    );

    await assert.rejects(
      svc(null, (client) =>
        client.query(
          `INSERT INTO files (org_id, storage_bucket, storage_path, file_name, mime_type, size_bytes, uploaded_by)
           VALUES ($1,$2,$3,'too-big.jpg','image/jpeg',$4,$5)`,
          [ORG, PHOTO_BUCKET, `org/${ORG}/tickets/${ticketId}/too-big.jpg`, PHOTO_MAX_BYTES + 1, USERS.admin],
        ),
      ),
    );
    await assert.rejects(
      svc(null, (client) =>
        client.query(
          `INSERT INTO files (org_id, storage_bucket, storage_path, file_name, mime_type, size_bytes, uploaded_by)
           VALUES ($1,$2,$3,'anim.gif','image/gif',12,$4)`,
          [ORG, PHOTO_BUCKET, `org/${ORG}/tickets/${ticketId}/anim.gif`, USERS.admin],
        ),
      ),
    );
    const strayId = "40000000-0000-4000-8000-000000000095";
    const otherTicket = "50000000-0000-4000-8000-000000000001";
    await assert.rejects(
      svc(null, async (client) => {
        await client.query(
          `INSERT INTO files (id, org_id, storage_bucket, storage_path, file_name, mime_type, size_bytes, uploaded_by)
           VALUES ($1,$2,$3,$4,$5,'image/jpeg',100,$6)`,
          [strayId, ORG, PHOTO_BUCKET, `org/${ORG}/tickets/${otherTicket}/${strayId}.jpg`, `${title}-stray.jpg`, USERS.admin],
        );
        await client.query(
          `INSERT INTO ticket_attachments (org_id, ticket_id, file_id, is_internal) VALUES ($1,$2,$3,false)`,
          [ORG, ticketId, strayId],
        );
      }),
    );

    const accountantWrite = await tx(USERS.accountant, (client) =>
      client.query(`UPDATE maintenance_tickets SET vendor_name = '不該寫入' WHERE id = $1`, [ticketId]),
    );
    assert.equal(accountantWrite.rowCount, 0);
    await assert.rejects(saveRepairRecord(accountant, ticketId, {
      status: "closed",
      note: "",
      internal: false,
      vendorName: "不該寫入",
      estimated: "",
      finalCost: "1",
      costBearer: "owner",
      scheduledOn: "",
      completedOn: "",
      postExpense: false,
    }), (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden");

    await updateTicket(admin, ticketId, { status: "closed", note: "結案" });
    const closed = await tx(USERS.admin, (client) =>
      client.query<{ status: string; completed: string }>(
        `SELECT status::text, completed_on::text AS completed FROM maintenance_tickets WHERE id = $1`,
        [ticketId],
      ),
    );
    assert.equal(closed.rows[0].status, "closed");
    assert.equal(closed.rows[0].completed, "2026-11-03");

    const staffTicket = await createTicket(admin, {
      leaseId: zhang.id,
      category: "other",
      title: `${title}-staff`,
      description: "公司代報",
    });
    const zhangSeesStaff = await tx(USERS.tenant, (client) =>
      client.query(`SELECT id FROM maintenance_tickets WHERE id = $1`, [staffTicket]),
    );
    assert.equal(zhangSeesStaff.rowCount, 1);
    const wangMissesStaff = await tx(USERS.tenant2, (client) =>
      client.query(`SELECT id FROM maintenance_tickets WHERE id = $1`, [staffTicket]),
    );
    assert.equal(wangMissesStaff.rowCount, 0);
  } finally {
    await cleanup(title);
    for(const id of authIds)await query(`DELETE FROM auth_sessions WHERE id=$1`,[id]);
  }
});
