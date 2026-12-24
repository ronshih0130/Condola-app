import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { svc, tx, withClient } from "./db";
import { createTicket } from "./domain";
import { cancelTenantRepair, saveRepairRecord } from "./repairs";
import { FlowError } from "./errors";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { loadIncomeExpense } from "./income-expense";
import { PHOTO_BUCKET, PHOTO_LIMIT, ticketPhotoPath } from "./repair-rules";
import { issueVendorUploadGrant } from "./ticket-photos";
import type { Session } from "./types";
import { confirmCost } from "./confirm-cost-fixture";
import {
  __setVendorLinkKillSwitchForTests,
  addVendor,
  approveVendorSharing,
  confirmVendorPhoto,
  dispatchVendor,
  loadVendorDispatch,
  loadVendorJob,
  streamVendorPhoto,
  revokeVendorJob,
  submitVendorReport,
} from "./vendor-repair";
import { lastCooperationParts } from "./vendor-repair-rules";
import { hashVendorToken } from "./vendor-repair-rules";

const ORG = ORG_ID;
const PRO_ORG = "10000000-0000-4000-8000-0000000000a1";
const SANDBOX_ORG = "10000000-0000-4000-8000-0000000000a2";
const ORIGIN = "http://127.0.0.1:43123";
const sessionUsers = [USERS.admin, USERS.manager, USERS.maintenance, USERS.accountant, USERS.coastAdmin, USERS.tenant, USERS.tenant2];
const sessionIds = new Map<string,string>(sessionUsers.map(user => [user, randomUUID()]));
test.before(async () => { await withClient(async client => { for (const user of sessionUsers) await client.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 day')`,[sessionIds.get(user),user,randomUUID()]); }); });
test.after(async () => { await withClient(client => client.query(`DELETE FROM auth_sessions WHERE id=ANY($1::uuid[])`,[[...sessionIds.values()]])); });

function staff(userId: string, role: Session["role"], orgId = ORG): Session {
  return {
    userId,
    sessionId: sessionIds.get(userId) ?? "vendor-repair-invalid",
    email: "staff@songxin.demo",
    name: "Staff",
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

function tenant(userId: string): Session {
  return {
    userId,
    sessionId: sessionIds.get(userId) ?? "vendor-tenant-invalid",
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

function tokenOf(url: string) {
  return decodeURIComponent(new URL(url).pathname.replace(/^\/v\//, ""));
}

async function leaseFor(userId: string) {
  const row = await tx(USERS.admin, (client) =>
    client.query<{ id: string }>(
      `SELECT l.id::text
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
  await withClient(async (client) => {
    const tickets = await client.query<{ id: string }>(
      `SELECT id FROM maintenance_tickets WHERE org_id = $1 AND title LIKE $2`,
      [ORG, `${titlePrefix}%`],
    );
    const ids = tickets.rows.map((row) => row.id);
    if (!ids.length) return;
    const expenses = await client.query<{ id: string; ledger: string | null }>(
      `SELECT id, ledger_transaction_id AS ledger FROM expenses WHERE org_id = $1 AND ticket_id = ANY($2::uuid[])`,
      [ORG, ids],
    );
    const expenseIds = expenses.rows.map((row) => row.id);
    const ledgerIds = expenses.rows.map((row) => row.ledger).filter((id): id is string => Boolean(id));
    await client.query(`UPDATE maintenance_tickets SET expense_id = NULL WHERE id = ANY($1::uuid[])`, [ids]);
    await client.query(`UPDATE repair_vendor_jobs SET expense_id = NULL WHERE ticket_id = ANY($1::uuid[])`, [ids]);
    if (expenseIds.length) {
      await client.query(`UPDATE expenses SET ledger_transaction_id = NULL WHERE id = ANY($1::uuid[])`, [expenseIds]);
    }
    if (ledgerIds.length) {
      await client.query(`ALTER TABLE ledger_entries DISABLE TRIGGER trg_ledger_entries_append_only`);
      await client.query(`ALTER TABLE ledger_transactions DISABLE TRIGGER trg_ledger_transactions_append_only`);
      try {
        await client.query(`DELETE FROM ledger_entries WHERE transaction_id = ANY($1::uuid[])`, [ledgerIds]);
        await client.query(`DELETE FROM ledger_transactions WHERE id = ANY($1::uuid[])`, [ledgerIds]);
      } finally {
        await client.query(`ALTER TABLE ledger_entries ENABLE TRIGGER trg_ledger_entries_append_only`);
        await client.query(`ALTER TABLE ledger_transactions ENABLE TRIGGER trg_ledger_transactions_append_only`);
      }
    }
    await client.query(`DELETE FROM repair_vendor_jobs WHERE ticket_id = ANY($1::uuid[])`, [ids]);
    if (expenseIds.length) await client.query(`DELETE FROM expenses WHERE id = ANY($1::uuid[])`, [expenseIds]);
    await client.query(`DELETE FROM maintenance_tickets WHERE id = ANY($1::uuid[])`, [ids]);
    await client.query(`DELETE FROM files WHERE org_id = $1 AND storage_bucket = $2 AND file_name LIKE $3`, [
      ORG,
      PHOTO_BUCKET,
      `${titlePrefix}%`,
    ]);
  });
}

async function dropFirms() {
  await svc(null, async (client) => {
    await client.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [[SANDBOX_ORG, PRO_ORG]]);
  });
}

describe("vendor repair dispatch", { concurrency: false }, () => {
  test("MGT-116 / MGT-150: v3 repair names preserve the job, re-dispatch replaces it, v2 still clears it", async () => {
    const title = `repair-vendor-${randomUUID()}`;
    const admin = staff(USERS.admin, "admin");
    const lease = await leaseFor(USERS.tenant2);
    const saved = await svc(null, c => c.query("SELECT feature_flags::text FROM organizations WHERE id = $1", [ORG]));
    const names = [`${title}-first`, `${title}-next`];
    try {
      __setVendorLinkKillSwitchForTests(true);
      await svc(null, c => c.query(`UPDATE organizations SET feature_flags = feature_flags ||
        '{"brand_v2":true,"brand_v3":true,"vendor_link":true,"vendor_dispatch":true}'::jsonb WHERE id = $1`, [ORG]));
      const ticketId = await createTicket(tenant(USERS.tenant2), {
        leaseId: lease.id, category: "plumbing", title, description: "Shared repair",
      });
      const first = await addVendor(admin, ticketId, { name: names[0], phone: "0912000111", trade: "water" });
      const next = await addVendor(admin, ticketId, { name: names[1], phone: "0912000222", trade: "water" });
      const dispatch = async (vendorId: string) => {
        const job = await dispatchVendor(admin, ticketId, {
          vendorId, vendorName: "", vendorPhone: "", contactWindow: "Monday",
        }, ORIGIN);
        await approveVendorSharing(admin, ticketId, job.jobId, { description: "Shared repair", attachmentIds: [] });
        return job;
      };
      const state = async (jobId: string) => (await svc(null, c => c.query(
        `SELECT t.vendor_name, t.assigned_vendor_contact_id, j.vendor_contact_id, j.active,
                j.revoked_at IS NOT NULL AS revoked, e.vendor_contact_id AS expense_vendor,
                (SELECT count(*)::int FROM repair_vendor_sharing_history h
                  WHERE h.org_id = t.org_id AND h.job_id = j.id AND h.reason = 'vendor_reassigned') AS reassignments
           FROM maintenance_tickets t
           JOIN repair_vendor_jobs j ON j.org_id = t.org_id AND j.ticket_id = t.id
           LEFT JOIN expenses e ON e.org_id = t.org_id AND e.id = t.expense_id
          WHERE t.org_id = $1 AND t.id = $2 AND j.id = $3`, [ORG, ticketId, jobId],
      ))).rows[0];
      const form = {
        status: "assigned", note: "", internal: false, vendorName: names[1], estimated: "",
        finalCost: "", costBearer: "owner", scheduledOn: "", completedOn: "", postExpense: false,
      };
      const original = await dispatch(first);
      await saveRepairRecord(admin, ticketId, form);
      assert.deepEqual(await state(original.jobId), {
        vendor_name: names[1], assigned_vendor_contact_id: first, vendor_contact_id: first,
        active: true, revoked: false, expense_vendor: null, reassignments: 0,
      });
      assert.equal((await loadVendorJob(tokenOf(original.url)))?.vendorLink?.capability, "write");

      const replacement = await dispatch(next);
      assert.equal((await state(original.jobId)).revoked, true);
      assert.equal(await loadVendorJob(tokenOf(original.url)), null);
      assert.equal((await state(replacement.jobId)).assigned_vendor_contact_id, next);

      // Gate A run C: record an already closed repair as a draft expense.
      await svc(null, c => c.query("UPDATE maintenance_tickets SET status = 'closed' WHERE org_id = $1 AND id = $2", [ORG, ticketId]));
      const link = async () => (await loadVendorJob(tokenOf(replacement.url)))?.vendorLink;
      assert.equal((await link())?.capability, "read_only");
      const closed = { ...form, status: "closed", vendorName: "", finalCost: "100", postExpense: true };
      await saveRepairRecord(admin, ticketId, closed);
      assert.deepEqual(await state(replacement.jobId), {
        vendor_name: null, assigned_vendor_contact_id: next, vendor_contact_id: next,
        active: true, revoked: false, expense_vendor: next, reassignments: 0,
      });
      const retained = await link();
      assert.equal(retained?.capability, "read_only");
      assert.equal(retained?.sharingApproved, true);

      await svc(null, c => c.query(`UPDATE organizations SET feature_flags = feature_flags || '{"brand_v3":false}'::jsonb WHERE id = $1`, [ORG]));
      await saveRepairRecord(admin, ticketId, { ...closed, postExpense: false });
      assert.deepEqual(await state(replacement.jobId), {
        vendor_name: null, assigned_vendor_contact_id: null, vendor_contact_id: next,
        active: false, revoked: true, expense_vendor: next, reassignments: 1,
      });
    } finally {
      __setVendorLinkKillSwitchForTests(null);
      await svc(null, c => c.query("UPDATE organizations SET feature_flags = $2::jsonb WHERE id = $1", [ORG, saved.rows[0].feature_flags]));
      await cleanup(title);
      await svc(null, c => c.query("DELETE FROM contacts WHERE org_id = $1 AND display_name = ANY($2::text[])", [ORG, names]));
    }
  });

  test("Design 2026-12-24: the form to share starts with what staff shared last, never with the tenant's words", async () => {
    const title = `repair-share-again-${randomUUID()}`, admin = staff(USERS.admin, "admin"), lease = await leaseFor(USERS.tenant2), names = [`${title}-first`, `${title}-next`];
    const saved = await svc(null, c => c.query("SELECT feature_flags::text FROM organizations WHERE id = $1", [ORG]));
    try {
      __setVendorLinkKillSwitchForTests(true);
      await svc(null, c => c.query(`UPDATE organizations SET feature_flags = feature_flags ||
        '{"brand_v2":true,"brand_v3":true,"vendor_link":true,"vendor_dispatch":true}'::jsonb WHERE id = $1`, [ORG]));
      const make = () => createTicket(tenant(USERS.tenant2), { leaseId: lease.id, category: "plumbing", title, description: "Tenant words, call 0900" });
      const ticketId = await make(), other = await make();
      const offered = async (id = ticketId) => (await loadVendorDispatch(admin, id, ORIGIN))?.job?.sharing?.description;
      const send = async (id: string, name: string) => {
        const vendorId = await addVendor(admin, id, { name, phone: "0912000333", trade: "water" });
        return (await dispatchVendor(admin, id, { vendorId, vendorName: "", vendorPhone: "", contactWindow: "Monday" }, ORIGIN)).jobId;
      };
      const first = await send(ticketId, names[0]);
      assert.equal(await offered(), undefined, "nothing was shared yet");
      await approveVendorSharing(admin, ticketId, first, { description: "Staff words", attachmentIds: [] });
      await approveVendorSharing(admin, ticketId, first, { description: "Staff words, corrected", attachmentIds: [] });
      assert.equal(await offered(), "Staff words, corrected");
      await revokeVendorJob(admin, ticketId, first);
      await send(ticketId, names[1]);
      const again = (await loadVendorDispatch(admin, ticketId, ORIGIN))?.job?.sharing;
      assert.deepEqual([again?.approved, again?.description], [false, "Staff words, corrected"], "offered again, and not shared until staff confirm it");
      await send(other, names[1]);
      assert.equal(await offered(other), undefined, "another repair has its own");
    } finally {
      __setVendorLinkKillSwitchForTests(null);
      await svc(null, c => c.query("UPDATE organizations SET feature_flags = $2::jsonb WHERE id = $1", [ORG, saved.rows[0].feature_flags]));
      await cleanup(title);
      await svc(null, c => c.query("DELETE FROM contacts WHERE org_id = $1 AND display_name = ANY($2::text[])", [ORG, names]));
    }
  });

  test("permissions, expiry, revocation, and the owner expense", async () => {
    const title = `師傅派工${Date.now()}`;
    const wang = await leaseFor(USERS.tenant2);
    assert.ok(wang);
    const admin = staff(USERS.admin, "admin");
    const maintenance = staff(USERS.maintenance, "maintenance");
    const accountant = staff(USERS.accountant, "accountant");
    const coast = staff(USERS.coastAdmin, "admin", ORG2_ID);
    let ticketId = "";
    try {
      ticketId = await createTicket(tenant(USERS.tenant2), {
        leaseId: wang.id,
        category: "plumbing",
        title,
        description: "廚房漏水",
      });
      await assert.rejects(() => dispatchVendor(accountant, ticketId, { vendorName: "陳水電", vendorPhone: "0912000111", contactWindow: "週三 14:00-17:00" }, ORIGIN), (error: unknown) => {
        return error instanceof FlowError && error.key === "errors.forbidden";
      });
      await assert.rejects(() => dispatchVendor(tenant(USERS.tenant2), ticketId, { vendorName: "陳水電", vendorPhone: "0912000111", contactWindow: "週三 14:00-17:00" }, ORIGIN), (error: unknown) => {
        return error instanceof FlowError && error.key === "errors.forbidden";
      });
      await assert.rejects(() => dispatchVendor(coast, ticketId, { vendorName: "陳水電", vendorPhone: "0912000111", contactWindow: "週三 14:00-17:00" }, ORIGIN), (error: unknown) => {
        return error instanceof FlowError && error.key === "errors.notFound";
      });

      const ownerView = await tx(USERS.owner, (client) =>
        client.query(`SELECT id FROM maintenance_tickets WHERE id = $1`, [ticketId]),
      );
      assert.equal(ownerView.rowCount, 0);

      const issued = await dispatchVendor(maintenance, ticketId, {
        vendorName: "陳水電",
        vendorPhone: "0912000111",
        vendorTrade: "水電",
        contactWindow: "週三 14:00-17:00",
      }, ORIGIN);
      const token = tokenOf(issued.url);
      assert.equal(token.length >= 43, true);
      const readOnly = await loadVendorDispatch(accountant, ticketId, ORIGIN);
      assert.equal(readOnly?.job?.jobId, issued.jobId);
      assert.equal(readOnly?.job?.link, "");
      assert.equal(readOnly?.job?.linkOpen, false);
      assert.equal(JSON.stringify(readOnly).includes(token), false);
      const editable = await loadVendorDispatch(admin, ticketId, ORIGIN);
      // Spec-Change: MGT-184-AC8, without vendor_link staff get no link; the job is open and says that the vendor can't open it.
      assert.deepEqual([editable?.job?.link, editable?.job?.linkOpen, editable?.job?.unreachable], ["", true, true]);
      assert.equal(JSON.stringify(editable).includes(token), false);
      await assert.rejects(
        () => dispatchVendor(accountant, ticketId, { vendorName: "陳水電", vendorPhone: "0912000111", contactWindow: "週三" }, ORIGIN),
        (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden",
      );
      const page = await loadVendorJob(token);
      // Spec-Change: VEN-01, without vendor_link the open link is the waiting page and shows nothing of the repair.
      assert.deepEqual([page?.title, page?.window, page?.address, page?.vendorLink?.sharingApproved], ["", "", "", false]);
      assert.equal(page?.reported, false);

      const own = await tx(USERS.admin, (client) =>
        client.query(`SELECT id FROM repair_vendor_jobs WHERE ticket_id = $1`, [ticketId]),
      );
      assert.equal(own.rowCount, 1);
      const otherFirm = await tx(USERS.coastAdmin, (client) =>
        client.query(`SELECT id FROM repair_vendor_jobs WHERE ticket_id = $1`, [ticketId]),
      );
      assert.equal(otherFirm.rowCount, 0);
      await assert.rejects(
        () => tx(USERS.admin, (client) => client.query(`SELECT token FROM repair_vendor_secrets`)),
        (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden",
      );
      await assert.rejects(
        () => tx(USERS.admin, (client) => client.query(`SELECT * FROM app.open_vendor_job($1)`, [hashVendorToken(token)])),
        (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden",
      );
      const privileges = await withClient((client) =>
        client.query<{ name: string; anon_exec: boolean; auth_exec: boolean; public_exec: boolean }>(
          `SELECT n.nspname || '.' || p.proname AS name,
                  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
                  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
                  EXISTS (
                    SELECT 1 FROM aclexplode(p.proacl) acl
                     WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
                  ) AS public_exec
             FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE (n.nspname, p.proname) IN (
              ('public', 'fn_vendor_job_photo'),
              ('app', 'drop_vendor_job_secret'),
              ('app', 'vendor_dispatch_enabled'),
              ('app', 'open_vendor_job')
            )`,
        ),
      );
      const byName = new Map(privileges.rows.map((row) => [row.name, row]));
      for (const name of [
        "public.fn_vendor_job_photo",
        "app.drop_vendor_job_secret",
        "app.vendor_dispatch_enabled",
        "app.open_vendor_job",
      ]) {
        const row = byName.get(name);
        assert.equal(row?.anon_exec, false, name);
        assert.equal(row?.auth_exec, false, name);
        assert.equal(row?.public_exec, false, name);
      }
      await assert.rejects(
        () =>
          tx(USERS.maintenance, (client) =>
            client.query(
              `INSERT INTO repair_vendor_jobs (
                 org_id, ticket_id, vendor_name, vendor_phone, contact_window, token_hash, expires_at
               ) VALUES ($1,$2,'甲','+886912000111','時段',$3, now() + interval '1 day')`,
              [ORG, ticketId, "a".repeat(64)],
            ),
          ),
        (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden",
      );

      const fileId = randomUUID();
      const path = ticketPhotoPath(ORG, ticketId, fileId, "image/jpeg");
      const internalId = randomUUID();
      const internalPath = ticketPhotoPath(ORG, ticketId, internalId, "image/jpeg");
      const otherTicket = await createTicket(tenant(USERS.tenant2), {
        leaseId: wang.id,
        category: "other",
        title: `${title}-other`,
        description: "別的",
      });
      const otherFile = randomUUID();
      const otherPath = ticketPhotoPath(ORG, otherTicket, otherFile, "image/jpeg");
      await svc(null, async (client) => {
        await client.query(
          `INSERT INTO files (id, org_id, storage_bucket, storage_path, file_name, mime_type, size_bytes)
           VALUES ($1,$2,$3,$4,$5,'image/jpeg',4), ($6,$2,$3,$7,$8,'image/jpeg',4), ($9,$2,$3,$10,$11,'image/jpeg',4)`,
          [fileId, ORG, PHOTO_BUCKET, path, `${title}.jpg`, internalId, internalPath, `${title}-internal.jpg`, otherFile, otherPath, `${title}-other.jpg`],
        );
        await client.query(
          `INSERT INTO ticket_attachments (org_id, ticket_id, file_id, is_internal)
           VALUES ($1,$2,$3,false), ($1,$2,$4,true), ($1,$5,$6,false)`,
          [ORG, ticketId, fileId, internalId, otherTicket, otherFile],
        );
      });
      // Spec-Change: VEN-01, nothing is shared here, so no photo is delivered by address.
      const ordinary = (
        await svc(null, (client) => client.query<{ id: string }>(`SELECT id::text FROM ticket_attachments WHERE file_id = $1`, [fileId]))
      ).rows[0].id;
      assert.equal(await streamVendorPhoto(token, ordinary), null);
      const internalAttachment = (
        await svc(null, (client) => client.query<{ id: string }>(`SELECT id::text FROM ticket_attachments WHERE file_id = $1`, [internalId]))
      ).rows[0].id;
      const otherAttachment = (
        await svc(null, (client) => client.query<{ id: string }>(`SELECT id::text FROM ticket_attachments WHERE file_id = $1`, [otherFile]))
      ).rows[0].id;
      assert.equal(await streamVendorPhoto(token, internalAttachment), null);
      assert.equal(await streamVendorPhoto(token, otherAttachment), null);
      assert.equal(await streamVendorPhoto("not-a-token", ordinary), null);
      assert.equal(await loadVendorJob("not-a-token"), null);

      await svc(null, async (client) => {
        for (let n = 2; n < PHOTO_LIMIT; n++) {
          const extraId = randomUUID();
          await client.query(
            `INSERT INTO files (id, org_id, storage_bucket, storage_path, file_name, mime_type, size_bytes)
             VALUES ($1,$2,$3,$4,$5,'image/jpeg',4)`,
            [extraId, ORG, PHOTO_BUCKET, ticketPhotoPath(ORG, ticketId, extraId, "image/jpeg"), `${title}-${n}.jpg`],
          );
          await client.query(
            `INSERT INTO ticket_attachments (org_id, ticket_id, file_id, is_internal)
             VALUES ($1,$2,$3,false)`,
            [ORG, ticketId, extraId],
          );
        }
      });
      const attached = await svc(null, (client) =>
        client.query<{ id: string; n: string }>(
          `SELECT id::text,
                  (SELECT count(*)::text FROM ticket_attachments WHERE ticket_id = $2) AS n
             FROM ticket_attachments WHERE file_id = $1`,
          [fileId, ticketId],
        ),
      );
      assert.equal(Number(attached.rows[0].n), PHOTO_LIMIT);
      const previousKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
      process.env.SUPABASE_SERVICE_ROLE_KEY = previousKey || "vendor-integration-key";
      try {
        const confirmed = await confirmVendorPhoto(token, {
          path,
          fileName: `${title}.jpg`,
          mime: "application/octet-stream",
          size: 4,
          uploadToken: issueVendorUploadGrant(hashVendorToken(token), ticketId, path),
        }, { remove: async () => { assert.fail("attached object must never be removed"); } });
        assert.equal(confirmed, attached.rows[0].id);

        const raceFileId = randomUUID();
        const racePath = ticketPhotoPath(ORG, ticketId, raceFileId, "image/jpeg");
        const removed: string[] = [];
        const remove = async (objectPath: string) => { removed.push(objectPath); };
        let displacedAttachment: string | undefined;
        try {
          const displaced = await svc(null, (client) =>
            client.query<{ attachment: string }>(
              `DELETE FROM ticket_attachments WHERE ticket_id = $1 AND file_id = $2
               RETURNING to_jsonb(ticket_attachments)::text AS attachment`,
              [ticketId, internalId],
            ),
          );
          displacedAttachment = displaced.rows[0]?.attachment;
          assert.equal(displaced.rowCount, 1);
          await withClient(async (holder) => {
            await holder.query("BEGIN");
            let pending: Promise<{ id: string; error?: never } | { id?: never; error: unknown }> | undefined;
            try {
              await holder.query(`SET LOCAL ROLE service_role`);
              await holder.query(`SELECT set_config('request.jwt.claim.role', 'service_role', true)`);
              await holder.query(`SELECT 1 FROM maintenance_tickets WHERE id = $1 FOR UPDATE`, [ticketId]);
              pending = confirmVendorPhoto(token, {
                path: racePath,
                fileName: `${title}-race.jpg`,
                mime: "application/octet-stream",
                size: 4,
                uploadToken: issueVendorUploadGrant(hashVendorToken(token), ticketId, racePath),
              }, { remove }).then(
                (id) => ({ id }),
                (error: unknown) => ({ error }),
              );
              const deadline = Date.now() + 5000;
              for (;;) {
                const waiting = await holder.query<{ blocked: boolean }>(
                  `SELECT EXISTS (
                     SELECT 1 FROM pg_locks
                      WHERE NOT granted
                        AND pid <> pg_backend_pid()
                        AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
                   ) AS blocked`,
                );
                if (waiting.rows[0].blocked) break;
                assert.ok(Date.now() < deadline, "confirmVendorPhoto must block on the ticket lock");
                await new Promise((resolve) => setTimeout(resolve, 20));
              }
              await holder.query(
                `INSERT INTO files (id, org_id, storage_bucket, storage_path, file_name, mime_type, size_bytes)
                 VALUES ($1,$2,$3,$4,$5,'image/jpeg',4)`,
                [raceFileId, ORG, PHOTO_BUCKET, racePath, `${title}-race.jpg`],
              );
              const inserted = await holder.query<{ id: string }>(
                `INSERT INTO ticket_attachments (org_id, ticket_id, file_id, is_internal, vendor_job_id)
                 VALUES ($1,$2,$3,false,$4) RETURNING id::text`,
                [ORG, ticketId, raceFileId, issued.jobId],
              );
              await holder.query("COMMIT");
              const result = await pending;
              if ("error" in result) throw result.error;
              assert.equal(result.id, inserted.rows[0].id);
              assert.deepEqual(removed, []);
              const surviving = await holder.query(
                `SELECT a.id FROM ticket_attachments a JOIN files f ON f.id = a.file_id
                  WHERE a.id = $1 AND f.storage_path = $2`,
                [inserted.rows[0].id, racePath],
              );
              assert.equal(surviving.rowCount, 1);
            } finally {
              await holder.query("ROLLBACK");
              if (pending) await pending;
            }
          });

          const discardPath = ticketPhotoPath(ORG, ticketId, randomUUID(), "image/jpeg");
          await assert.rejects(
            () => confirmVendorPhoto(token, {
              path: discardPath,
              fileName: `${title}-discard.jpg`,
              mime: "application/octet-stream",
              size: 4,
              uploadToken: issueVendorUploadGrant(hashVendorToken(token), ticketId, discardPath),
            }, { remove }),
            (error: unknown) => error instanceof FlowError && error.key === "errors.photoType",
          );
          assert.deepEqual(removed, [discardPath]);
        } finally {
          await svc(null, async (client) => {
            await client.query(`DELETE FROM ticket_attachments WHERE file_id = $1`, [raceFileId]);
            await client.query(`DELETE FROM files WHERE id = $1`, [raceFileId]);
            if (displacedAttachment !== undefined) {
              await client.query(
                `INSERT INTO ticket_attachments
                 SELECT * FROM jsonb_populate_record(NULL::ticket_attachments, $1::jsonb)`,
                [displacedAttachment],
              );
            }
          });
        }
      } finally {
        if (previousKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
        else process.env.SUPABASE_SERVICE_ROLE_KEY = previousKey;
      }
      const retained = await svc(null, (client) =>
        client.query(`SELECT a.id FROM ticket_attachments a JOIN files f ON f.id = a.file_id WHERE a.id = $1 AND f.storage_path = $2`, [attached.rows[0].id, path]),
      );
      assert.equal(retained.rowCount, 1);

      await svc(null, (client) =>
        client.query(`UPDATE repair_vendor_jobs SET expires_at = now() - interval '1 minute' WHERE id = $1`, [issued.jobId]),
      );
      const expired = await svc(null, (client) =>
        client.query(`SELECT job_id FROM app.open_vendor_job($1)`, [hashVendorToken(token)]),
      );
      assert.equal(expired.rowCount, 0);
      const secretAfterExpiry = await svc(null, (client) =>
        client.query(`SELECT job_id FROM repair_vendor_secrets WHERE job_id = $1`, [issued.jobId]),
      );
      assert.equal(secretAfterExpiry.rowCount, 0);
      await assert.rejects(() => submitVendorReport(token, { done: true, cost: "2400" }), (error: unknown) => {
        return error instanceof FlowError && error.key === "errors.notFound";
      });
      assert.equal(await streamVendorPhoto(token, (await svc(null, (client) => client.query<{ id: string }>(`SELECT id::text FROM ticket_attachments WHERE file_id = $1`, [fileId]))).rows[0].id), null);

      const again = await dispatchVendor(admin, ticketId, {
        vendorName: "陳水電",
        vendorPhone: "0912-000-111",
        vendorTrade: "水電",
        contactWindow: "週三 14:00-17:00",
      }, ORIGIN);
      const liveToken = tokenOf(again.url);
      await submitVendorReport(liveToken, { done: true, cost: "2400" });
      await submitVendorReport(liveToken, { done: true, cost: "9999" });
      const reported = await loadVendorJob(liveToken);
      assert.equal(reported?.reported, true);
      const costRow = await svc(null, (client) =>
        client.query<{ cost: string }>(`SELECT reported_cost_minor::text AS cost FROM repair_vendor_jobs WHERE id = $1`, [again.jobId]),
      );
      assert.equal(costRow.rows[0].cost, "240000");
      await assert.rejects(() => confirmCost(maintenance, ticketId, again.jobId), (error: unknown) => {
        return error instanceof FlowError && error.key === "errors.forbidden";
      });
      await assert.rejects(() => confirmCost(coast, ticketId, again.jobId), (error: unknown) => {
        return error instanceof FlowError && error.key === "errors.notFound";
      });

      const place = await tx(USERS.admin, (client) =>
        client.query<{ property_id: string; unit_id: string | null }>(
          `SELECT property_id::text, unit_id::text FROM maintenance_tickets WHERE id = $1`,
          [ticketId],
        ),
      );
      await confirmCost(admin, ticketId, again.jobId);
      const expense = await tx(USERS.admin, (client) =>
        client.query<{
          status: string;
          bill_to: string;
          amount: string;
          ticket_id: string;
          property_id: string;
          unit_id: string | null;
          incurred_on: string;
          ledger: string | null;
        }>(
          `SELECT e.status::text, e.bill_to::text, e.amount_minor::text AS amount, e.ticket_id::text,
                  e.property_id::text, e.unit_id::text, e.incurred_on::text, e.ledger_transaction_id::text AS ledger
             FROM expenses e
             JOIN maintenance_tickets t ON t.expense_id = e.id
            WHERE t.id = $1`,
          [ticketId],
        ),
      );
      const row = expense.rows[0];
      assert.equal(row.status, "posted");
      assert.equal(row.bill_to, "owner");
      const closedTicket = await tx(USERS.admin, (client) =>
        client.query<{ status: string }>(`SELECT status::text FROM maintenance_tickets WHERE id = $1`, [ticketId]),
      );
      assert.equal(closedTicket.rows[0]?.status, "closed");
      assert.equal(row.amount, "240000");
      assert.equal(row.ticket_id, ticketId);
      assert.equal(row.property_id, place.rows[0].property_id);
      assert.equal(row.unit_id, place.rows[0].unit_id);
      assert.ok(row.ledger);
      const day = row.incurred_on.slice(0, 10);
      const report = await loadIncomeExpense(admin, { start: day, end: day, propertyId: row.property_id });
      const property = report.find((item) => item.property_id === row.property_id);
      assert.ok(property);
      assert.ok(Number(property.expense_minor) >= 240000);

      const events = await svc(null, (client) =>
        client.query<{ event_type: string }>(
          `SELECT event_type FROM audit_log
            WHERE org_id = $1 AND new_row->>'ticketId' = $2
            ORDER BY id`,
          [ORG, ticketId],
        ),
      );
      const names = events.rows.map((item) => item.event_type);
      assert.ok(names.includes("repair_dispatch"));
      assert.ok(names.includes("repair_vendor_report"));
      assert.ok(names.includes("repair_cost_confirm"));
      const reportAudit = await svc(null, (client) =>
        client.query<{ body: string }>(
          `SELECT new_row::text AS body FROM audit_log
            WHERE org_id = $1 AND event_type = 'repair_vendor_report' AND new_row->>'ticketId' = $2`,
          [ORG, ticketId],
        ),
      );
      assert.equal(reportAudit.rows[0].body.includes("+886"), false);
      assert.equal(reportAudit.rows[0].body.includes(liveToken), false);

      await assert.rejects(() => dispatchVendor(admin, ticketId, { vendorName: "陳水電", vendorPhone: "0912000111", contactWindow: "週四" }, ORIGIN), (error: unknown) => {
        return error instanceof FlowError && error.key === "errors.expenseState";
      });

      const third = await createTicket(tenant(USERS.tenant2), {
        leaseId: wang.id,
        category: "other",
        title: `${title}-revoke`,
        description: "停用",
      });
      const revoked = await dispatchVendor(admin, third, {
        vendorName: "陳水電",
        vendorPhone: "0912000111",
        vendorTrade: "水電",
        contactWindow: "週五 9:00-12:00",
      }, ORIGIN);
      const revokedToken = tokenOf(revoked.url);
      await revokeVendorJob(admin, third, revoked.jobId);
      assert.equal(await loadVendorJob(revokedToken), null);
      const openAfterRevoke = await svc(null, (client) =>
        client.query(`SELECT job_id FROM app.open_vendor_job($1)`, [hashVendorToken(revokedToken)]),
      );
      assert.equal(openAfterRevoke.rowCount, 0);
      const secretAfterRevoke = await svc(null, (client) =>
        client.query(`SELECT job_id FROM repair_vendor_secrets WHERE job_id = $1`, [revoked.jobId]),
      );
      assert.equal(secretAfterRevoke.rowCount, 0);
      await assert.rejects(() => submitVendorReport(revokedToken, { done: true, cost: "100" }), (error: unknown) => {
        return error instanceof FlowError && error.key === "errors.notFound";
      });
      const revokeAudit = await svc(null, (client) =>
        client.query(`SELECT id FROM audit_log WHERE event_type = 'repair_dispatch_revoke' AND new_row->>'jobId' = $1`, [revoked.jobId]),
      );
      assert.equal(revokeAudit.rowCount, 1);
    } finally {
      await cleanup(title);
    }
  });

  test("a tenant can cancel only while the repair is still new", async () => {
    const title = `取消報修${Date.now()}`;
    const wang = await leaseFor(USERS.tenant2);
    assert.ok(wang);
    const person = tenant(USERS.tenant2);
    try {
      const openId = await createTicket(person, {
        leaseId: wang.id,
        category: "other",
        title,
        description: "還沒派人",
      });
      await cancelTenantRepair(person, openId);
      const cancelled = await tx(USERS.admin, (client) =>
        client.query<{ status: string }>(`SELECT status::text FROM maintenance_tickets WHERE id = $1`, [openId]),
      );
      assert.equal(cancelled.rows[0]?.status, "cancelled");
      await assert.rejects(() => cancelTenantRepair(person, openId), (error: unknown) => {
        return error instanceof FlowError && error.key === "errors.repairCancelLocked";
      });

      const assigned = await createTicket(person, {
        leaseId: wang.id,
        category: "other",
        title: `${title}-assigned`,
        description: "已指派",
      });
      await tx(USERS.admin, (client) =>
        client.query(`UPDATE maintenance_tickets SET status = 'assigned' WHERE id = $1`, [assigned]),
      );
      await assert.rejects(() => cancelTenantRepair(person, assigned), (error: unknown) => {
        return error instanceof FlowError && error.key === "errors.repairCancelLocked";
      });
      await assert.rejects(() => cancelTenantRepair(staff(USERS.admin, "admin"), openId), (error: unknown) => {
        return error instanceof FlowError && error.key === "errors.forbidden";
      });
    } finally {
      await cleanup(title);
    }
  });

  test("the flag stays off for a pro firm and a beta firm can turn it off", async () => {
    const tw = await svc(null, (client) => client.query<{ id: string }>(`SELECT id::text FROM jurisdictions WHERE code = 'TW'`));
    const jurisdictionId = tw.rows[0]?.id;
    assert.ok(jurisdictionId);
    await dropFirms();
    const existingSandbox = await svc(null, (client) =>
      client.query<{ id: string; feature_flags: string | null }>(
        `SELECT id::text, feature_flags::text
           FROM organizations
          WHERE environment = 'sandbox' AND live_org_id = $1 AND id <> $2`,
        [ORG, SANDBOX_ORG],
      ),
    );
    const sandbox = existingSandbox.rows[0];
    const sandboxOrgId = sandbox?.id ?? SANDBOX_ORG;
    try {
      await svc(null, (client) =>
        client.query(
          `INSERT INTO organizations (
             id, name, country_code, jurisdiction_id, default_currency, timezone, plan_tier, environment, created_by
           ) VALUES ($1, '進階公司', 'TW', $2, 'TWD', 'Asia/Taipei', 'pro', 'live', $3)`,
          [PRO_ORG, jurisdictionId, USERS.admin],
        ),
      );
      if (sandbox) {
        await svc(null, (client) =>
          client.query(
            `UPDATE organizations SET feature_flags = feature_flags - 'vendor_dispatch' WHERE id = $1`,
            [sandboxOrgId],
          ),
        );
      } else {
        await svc(null, (client) =>
          client.query(
            `INSERT INTO organizations (
               id, name, country_code, jurisdiction_id, default_currency, timezone, plan_tier, environment, live_org_id, created_by
             ) VALUES ($1, '練習公司', 'TW', $2, 'TWD', 'Asia/Taipei', 'free', 'sandbox', $3, $4)`,
            [sandboxOrgId, jurisdictionId, ORG, USERS.admin],
          ),
        );
      }
      const flags = await svc(null, (client) =>
        client.query<{ id: string; ok: boolean }>(
          `SELECT id::text, app.vendor_dispatch_enabled(id) AS ok
             FROM organizations WHERE id = ANY($1::uuid[])`,
          [[PRO_ORG, sandboxOrgId, ORG]],
        ),
      );
      const byId = new Map(flags.rows.map((row) => [row.id, row.ok]));
      assert.equal(byId.get(PRO_ORG), false);
      assert.equal(byId.get(sandboxOrgId), true);
      assert.equal(byId.get(ORG), true);
      await assert.rejects(
        () => dispatchVendor(staff(USERS.admin, "admin", PRO_ORG), randomUUID(), { vendorName: "陳水電", vendorPhone: "0912000111", contactWindow: "週三" }, ORIGIN),
        (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden",
      );
      await svc(null, (client) =>
        client.query(`UPDATE organizations SET feature_flags = feature_flags || '{"vendor_dispatch": false}'::jsonb WHERE id = $1`, [ORG]),
      );
      const off = await svc(null, (client) => client.query<{ ok: boolean }>(`SELECT app.vendor_dispatch_enabled($1::uuid) AS ok`, [ORG]));
      assert.equal(off.rows[0].ok, false);
      await assert.rejects(
        () => dispatchVendor(staff(USERS.admin, "admin"), randomUUID(), { vendorName: "陳水電", vendorPhone: "0912000111", contactWindow: "週三" }, ORIGIN),
        (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden",
      );
    } finally {
      if (sandbox) {
        await svc(null, (client) =>
          client.query(
            `UPDATE organizations SET feature_flags = $2::jsonb WHERE id = $1`,
            [sandboxOrgId, sandbox.feature_flags],
          ),
        );
      }
      await svc(null, (client) =>
        client.query(`UPDATE organizations SET feature_flags = feature_flags - 'vendor_dispatch' WHERE id = $1`, [ORG]),
      );
      await dropFirms();
    }
  });

  test("last cooperation is the latest repair month for that vendor", async () => {
    const title = `上次合作${Date.now()}`;
    const wang = await leaseFor(USERS.tenant2);
    assert.ok(wang);
    const admin = staff(USERS.admin, "admin");
    const person = tenant(USERS.tenant2);
    let first = "";
    let second = "";
    let vendorId = "";
    try {
      first = await createTicket(person, { leaseId: wang.id, category: "other", title, description: "第一次" });
      second = await createTicket(person, { leaseId: wang.id, category: "other", title: `${title}-2`, description: "第二次" });
      vendorId = await addVendor(admin, first, { name: title, phone: "0912000111", trade: "water" });
      await dispatchVendor(admin, first, { vendorId, vendorName: "", vendorPhone: "", contactWindow: "週三" }, ORIGIN);
      await tx(USERS.admin, (client) =>
        client.query(`UPDATE maintenance_tickets SET completed_on = '2026-08-20', scheduled_on = '2026-08-01' WHERE id = $1`, [first]),
      );
      const loaded = await loadVendorDispatch(admin, second, ORIGIN);
      const choice = loaded?.vendors.find((vendor) => vendor.id === vendorId);
      assert.equal(choice?.lastOn, "2026-08-20");
      assert.deepEqual(lastCooperationParts(choice?.lastOn), { year: "2026", month: "8" });
      const column = await svc(null, (client) =>
        client.query(
          `SELECT 1 FROM information_schema.columns
            WHERE table_name IN ('contacts', 'maintenance_tickets', 'repair_vendor_jobs')
              AND column_name = 'last_cooperation'`,
        ),
      );
      assert.equal(column.rowCount, 0);
    } finally {
      await cleanup(title);
      if (vendorId) {
        await svc(null, (client) => client.query(`DELETE FROM contacts WHERE id = $1 AND org_id = $2`, [vendorId, ORG]));
      }
    }
  });
});
