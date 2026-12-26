// MGT-206, VEN-33, MGT-116, MGT-112 and MGT-150.
// Given one available connection, a vendor link or repair panel returns its usual answer.
// A refused ticket never starts a decline or estimate read.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { brandRepairPanel } from "./b057-repairs";
import { decideVendorCase } from "./b105-vendor-case";
import { FlowError } from "./errors";
import { oneAtATime } from "./fixtures/one-at-a-time";
import { ORG2_ID } from "./ids";
import { ORG_ID, scheduleHarness, USERS } from "./r34-handover-schedule-fixtures";
import type { Session } from "./types";
import { approveVendorSharing, dispatchVendor } from "./vendor-repair";
import { hashVendorToken } from "./vendor-repair-rules";
import { vendorTokenBrand } from "./vendor-token-brand";

let h: Awaited<ReturnType<typeof scheduleHarness>>;
const saved = {
  BRAND_V2: process.env.BRAND_V2,
  CUSTOM_ROLES_ORG_ALLOWLIST: process.env.CUSTOM_ROLES_ORG_ALLOWLIST,
  LINE_LIVE_TRANSPORT: process.env.LINE_LIVE_TRANSPORT,
};

test.before(async () => {
  process.env.BRAND_V2 = "false";
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = "";
  process.env.LINE_LIVE_TRANSPORT = "false";
  h = await scheduleHarness();
});
test.after(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await h?.cleanup();
});

async function compare<T>(request: () => Promise<T>, expectedPeak: 0 | 1 = 1) {
  const usual = await request();
  const limited = await oneAtATime(request, true, expectedPeak);
  assert.deepEqual(limited, usual);
  return limited;
}

function staff(role: "admin" | "manager" | "maintenance" | "accountant"): Session {
  return { role, userId: USERS[role], sessionId: h.sessions[role], kind: "staff", orgId: ORG_ID, liveOrgId: ORG_ID,
    environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "Synthetic", email: role + "@example.test" };
}

async function ticket(org: string, status: "open" | "assigned", member: string | null = null) {
  return (await h.db.query<{ id: string; property_id: string }>(`INSERT INTO maintenance_tickets
    (org_id, property_id, ticket_number, title, status, assigned_member_id)
    SELECT $1, id, (SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$1),
      'Synthetic repair', $2::ticket_status, $3 FROM properties
    WHERE org_id=$1 AND archived_at IS NULL ORDER BY id LIMIT 1 RETURNING id, property_id`, [org, status, member])).rows[0];
}

test("MGT-206 and VEN-33 the vendor link follows the company that issued the job", async t => {
  const job = await ticket(ORG2_ID, "assigned");
  const token = randomBytes(32).toString("base64url");
  await h.db.query(`INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at)
    VALUES($1,$2,'Synthetic vendor','+886912000111','Monday',$3,clock_timestamp()+interval '1 day')`,
    [ORG2_ID, job.id, hashVendorToken(token)]);
  const read = () => vendorTokenBrand(token, true);
  for (const [name, v2, v3, v4, env] of [
    ["3.0", true, true, false, false],
    ["4.0", true, true, true, false],
    ["without 3.0", true, false, true, false],
    ["with 2.0 off", false, true, true, false],
    ["with 2.0 enabled by the environment", false, true, true, true],
  ] as const) {
    await t.test(name, async () => {
      process.env.BRAND_V2 = String(env);
      await h.db.query(`UPDATE organizations SET plan_tier='beta', feature_flags=coalesce(feature_flags,'{}') || $2::jsonb WHERE id=$1`,
        [ORG2_ID, JSON.stringify({ vendor_link: false, vendor_dispatch: true, brand_v2: v2, brand_v3: v3, brand_v4: v4 })]);
      const result = await compare(read);
      if (!v3 || !(v2 || env)) return assert.equal(result, null);
      assert.ok(result);
      assert.equal(result.name, "Synthetic vendor");
      assert.equal(result.brandV4, v4 ? true : undefined);
    });
  }
  await t.test("a well-formed token for no job returns null", async () => {
    const wrong = randomBytes(32).toString("base64url");
    assert.equal(await compare(() => vendorTokenBrand(wrong, true)), null);
  });
  await t.test("a job that was revoked, or whose link has ended, returns null", async () => {
    await h.db.query("UPDATE organizations SET feature_flags=feature_flags || '{\"brand_v2\":true,\"brand_v3\":true}'::jsonb WHERE id=$1", [ORG2_ID]);
    assert.ok(await compare(read));
    await h.db.query("UPDATE repair_vendor_jobs SET revoked_at=clock_timestamp() WHERE token_hash=$1", [hashVendorToken(token)]);
    assert.equal(await compare(read), null);
    await h.db.query("UPDATE repair_vendor_jobs SET revoked_at=NULL, expires_at=clock_timestamp()-interval '1 minute' WHERE token_hash=$1", [hashVendorToken(token)]);
    assert.equal(await compare(read), null);
  });
  process.env.BRAND_V2 = "false";
});

async function pendingEstimate(repair: { id: string; property_id: string }) {
  const version = randomUUID();
  await h.db.query("BEGIN");
  try {
    await h.db.query("INSERT INTO app.b013_estimate_heads(org_id,ticket_id,current_version_id) VALUES($1,$2,$3)",
      [ORG_ID, repair.id, version]);
    await h.db.query(`INSERT INTO app.b013_estimate_versions(id,org_id,ticket_id,property_id,version_no,currency,minor_unit,amount_minor,work_scope,
      designated_ownership_id,designated_contact_id,designated_principal_id,captured_threshold_minor,threshold_source,threshold_provenance_sha256,payload_sha256,submitted_by)
      VALUES($1,$2,$3,$4,1,'TWD',0,600000,'Synthetic scope',$5,$5,$5,100000,'regional_default',sha256('t'),sha256('p'),$6)`,
      [version, ORG_ID, repair.id, repair.property_id, randomUUID(), USERS.admin]);
    await h.db.query("COMMIT");
  } catch (error) {
    await h.db.query("ROLLBACK");
    throw error;
  }
}

async function declinedTicket() {
  const manager = staff("manager");
  const { id } = await ticket(ORG_ID, "open");
  const vendorId = (await h.db.query<{ id: string }>(`INSERT INTO contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade)
    VALUES($1,true,'Synthetic vendor','+886900000119','plumbing') RETURNING id`, [ORG_ID])).rows[0].id;
  const { jobId, url } = await dispatchVendor(manager, id,
    { vendorId, vendorName: "", vendorPhone: "", contactWindow: "Monday" }, "https://example.test");
  await approveVendorSharing(manager, id, jobId, { description: "Synthetic repair", attachmentIds: [] });
  const token = new URL(url).pathname.split("/").at(-1)!;
  const decision = await decideVendorCase(token, { requestId: randomUUID(), decision: "declined", agreedOn: null, reason: "Unavailable" });
  assert.equal(decision.status, "recorded");
  return id;
}

test("MGT-116, MGT-112 and MGT-150 repair panels use one connection at a time", async t => {
  const gates = { vendor_job_v3: true, vendor_link: true, vendor_proxy_acceptance: true, repair_approvals: true, daily_ops_panel: true };
  for (const key of Object.keys(gates)) {
    await h.db.query(`INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  }
  await h.db.query("UPDATE organizations SET feature_flags=feature_flags || $2::jsonb WHERE id=$1",
    [ORG_ID, JSON.stringify({ ...gates, vendor_dispatch: true })]);
  const member = (await h.db.query<{ id: string }>("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2",
    [ORG_ID, USERS.maintenance])).rows[0].id;
  const open = await ticket(ORG_ID, "open"), assigned = await ticket(ORG_ID, "assigned", member);
  const pending = await ticket(ORG_ID, "assigned", member), other = await ticket(ORG2_ID, "open");
  await pendingEstimate(pending);
  const declined = await declinedTicket();

  await t.test("a failed estimate read makes the panel unavailable", async t => {
    const errors = t.mock.method(console, "error", () => {});
    const estimate = async () => { throw new Error("Estimate unavailable"); };
    const panel = await compare(() => brandRepairPanel(staff("manager"), assigned.id, "progress", { estimate }));
    assert.deepEqual(panel, { state: "unavailable" });
    assert.equal(errors.mock.callCount(), 2);
  });
  await t.test("a failed decline read leaves the usual progress panel", async t => {
    const errors = t.mock.method(console, "error", () => {});
    const declines = async () => { throw new Error("Declines unavailable"); };
    const panel = await compare(() => brandRepairPanel(staff("manager"), declined, "progress", { declines }));
    assert.ok(panel.state === "ready" && panel.kind === "progress");
    assert.equal(panel.jobDeclined, undefined);
    assert.equal(errors.mock.callCount(), 2);
  });

  for (const role of ["admin", "manager", "maintenance"] as const) {
    const session = staff(role);
    const manages = role !== "maintenance";
    for (const kind of ["progress", "dispatch"] as const) {
      if (!manages && kind === "dispatch") {
        await t.test("maintenance cannot dispatch", async () => {
          assert.deepEqual(await compare(() => brandRepairPanel(session, open.id, kind), 0), { state: "forbidden" });
        });
        continue;
      }
      await t.test(`${role} ${kind} shows an unassigned repair`, async () => {
        const panel = await compare(() => brandRepairPanel(session, open.id, kind));
        assert.ok(panel.state === "ready" && panel.kind === kind && panel.dispatchable);
        assert.equal(panel.members.some(m => m.id === member), manages);
      });
      for (const [repair, waiting] of [[assigned, false], [pending, true]] as const) {
        await t.test(`${role} ${kind} ${waiting ? "awaits approval" : "has no estimate"}`, async () => {
          const panel = await compare(() => brandRepairPanel(session, repair.id, kind));
          assert.ok(panel.state === "ready" && panel.kind === kind);
          assert.equal(panel.value, "assigned");
          assert.deepEqual(panel.options, waiting ? ["assigned"] : ["assigned", "in_progress", "done"]);
        });
      }
      await t.test(`${role} ${kind} after the vendor declines`, async () => {
        const panel = await compare(() => brandRepairPanel(session, declined, kind));
        assert.ok(panel.state === "ready");
        assert.equal(panel.kind, manages ? "dispatch" : "progress");
        assert.equal(panel.jobDeclined, manages ? true : undefined);
        assert.deepEqual(panel.members, []);
      });
      await t.test(`${role} ${kind} cannot find another company's ticket`, async () => {
        let reads = 0;
        const deps = { declines: async () => { reads++; return new Map<string, string>(); }, estimate: async () => { reads++; return false; } };
        assert.deepEqual(await compare(() => brandRepairPanel(session, other.id, kind, deps)), { state: "not_found" });
        assert.equal(reads, 0);
      });
    }
  }
  for (const kind of ["progress", "dispatch"] as const) {
    await t.test(`an accountant cannot open ${kind}`, async () => {
      await compare(() => assert.rejects(brandRepairPanel(staff("accountant"), open.id, kind),
        (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden"), 0);
    });
  }
});
