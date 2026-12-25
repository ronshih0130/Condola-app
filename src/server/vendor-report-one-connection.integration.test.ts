// The vendor's report, by its link and in LINE, holds one database connection at a time and answers as it did with two.
// Synthetic rows in a disposable clone. No mail, LINE or storage call leaves this process.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { POST as flows } from "../app/api/line/flows/route";
import { POST as exchange } from "../app/api/line/session/route";
import { POST as lineReport } from "../app/api/line/vendor-job/route";
import { setup, staff } from "./b005-s2b-test-fixture";
import { query, svc } from "./db";
import { FlowError } from "./errors";
import { ORG_ID } from "./ids";
import { LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE } from "./line/login-routes";
import { lineTransaction, randomProof } from "./line/login-link";
import { LINE_JOB_COOKIE } from "./line/vendor-scope";
import { repairApprovalsEnabled } from "./repair-approval";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { approveVendorSharing, dispatchVendor, orgVendorDispatchEnabled, submitVendorReport } from "./vendor-repair";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const origin = "https://app.condola.app", secret = randomUUID(), savedSecrets = process.env.LINE_CHANNEL_SECRETS;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, restore: () => Promise<void>;

/** One of the company's switches: for everybody, for the listed companies, and in the company itself. */
async function flag(key: string, enabled = true, listed = true, own: boolean | null = true) {
  await query("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, { enabled, allowed_org_ids: listed ? [ORG_ID] : [] }]);
  await query("UPDATE organizations SET feature_flags=(feature_flags - $2::text) || CASE WHEN $3::boolean IS NULL THEN '{}'::jsonb ELSE jsonb_build_object($2::text,$3::boolean) END WHERE id=$1", [ORG_ID, key, own]);
}
test.before(async () => {
  clone = await cloneTestDatabase();
  restore = await setup();
  process.env.LINE_CHANNEL_SECRETS = JSON.stringify({ "local-ref": { secret, identityPepper: randomUUID(), destination: "local" } });
  for (const key of ["line_vendor_portal", "vendor_link", "vendor_dispatch"]) await flag(key);
  await flag("repair_approvals", false);
});
test.after(async () => {
  await restore?.(); await clone?.cleanup();
  if (savedSecrets === undefined) delete process.env.LINE_CHANNEL_SECRETS; else process.env.LINE_CHANNEL_SECRETS = savedSecrets;
});

/** A pool with a single connection: whoever asks for a second one while the first is out is refused, as when the waiting time is over. */
async function withOneConnection<T>(work: () => Promise<T>): Promise<{ value: T; refused: number }> {
  const { connect } = Client.prototype;
  let open = 0, refused = 0;
  Client.prototype.connect = async function (this: Client) {
    if (open) { refused += 1; throw new Error("no connection left"); }
    open += 1; this.once("end", () => { open -= 1; });
    return (connect as () => Promise<unknown>).call(this);
  } as typeof connect;
  try { return { value: await work(), refused }; } finally { Client.prototype.connect = connect; }
}
const READS = { "the first switch": /plan_tier::text, feature_flags/, "the second switch": /f\.key='repair_approvals'/ };
/** The database refuses this one read with `message`, on the connection that asks. A transaction that asked is broken from there on. */
async function withFailingRead<T>(read: RegExp, message: string, work: () => Promise<T>): Promise<{ value: T; failed: number }> {
  const { query: real } = Client.prototype;
  let failed = 0;
  Client.prototype.query = function (this: Client, ...args: unknown[]) {
    if (typeof args[0] !== "string" || !read.test(args[0])) return (real as (...all: unknown[]) => unknown).apply(this, args);
    failed += 1;
    return (real as (sql: string) => unknown).call(this, `DO $$ BEGIN RAISE EXCEPTION '${message}'; END $$`);
  } as typeof real;
  try { return { value: await work(), failed }; } finally { Client.prototype.query = real; }
}

type Job = { ticketId: string; jobId: string; report: () => Promise<string> };
async function dispatched() {
  const ticketId = randomUUID();
  await query(`INSERT INTO maintenance_tickets(id,org_id,property_id,ticket_number,category,title,description,status)
    SELECT $1,$2,id,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$2),'plumbing','水龍頭','漏水','open'
      FROM properties WHERE org_id=$2 AND archived_at IS NULL ORDER BY id LIMIT 1`, [ticketId, ORG_ID]);
  const job = await dispatchVendor(staff, ticketId, { vendorName: `水電-${ticketId.slice(0, 6)}`, vendorPhone: "0912111222", vendorTrade: "plumbing", contactWindow: "週一" }, origin);
  await approveVendorSharing(staff, ticketId, job.jobId, { description: "更換水龍頭", attachmentIds: [] });
  return { ticketId, jobId: job.jobId, token: new URL(job.url).pathname.slice(3) };
}
/** What the vendor gets back: the link's error key, or LINE's status and code. */
const ways: Record<"link" | "LINE", () => Promise<Job>> = {
  async link() {
    const { token, ...job } = await dispatched();
    return { ...job, report: () => submitVendorReport(token, { done: true, cost: "1200" }).then(() => "saved", error => { if (error instanceof FlowError) return error.key; throw error; }) };
  },
  async LINE() {
    const { token, ...job } = await dispatched(), browser = randomProof(), csrf = randomProof();
    const send = (post: (request: Request) => Promise<Response>, path: string, input: Record<string, string>, claim = "") => post(new Request(origin + path, { method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json", Cookie: `${LINE_BROWSER_COOKIE}=${browser}; ${LINE_CSRF_COOKIE}=${csrf}${claim}` }, body: JSON.stringify({ csrf, ...input }) }));
    const started = await send(flows, "/api/line/flows", { purpose: "login", persona: "vendor", orgId: ORG_ID, jobToken: token });
    assert.equal(started.status, 201, await started.clone().text());
    const now = Math.floor(Date.now() / 1000), raw = [{ alg: "HS256" }, { iss: "https://access.line.me", aud: "local-login", sub: `U${randomUUID().replaceAll("-", "")}`, iat: now - 1, exp: now + 300 }]
      .map(part => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
    const entered = await send(exchange, "/api/line/session", { flow: (await started.json()).flow, idToken: `${raw}.${createHmac("sha256", secret).update(raw).digest("base64url")}` });
    const claim = new RegExp(`${LINE_JOB_COOKIE}=([^;,]+)`).exec(entered.headers.get("set-cookie") ?? "")?.[1];
    assert.ok(claim, await entered.text());
    return { ...job, report: async () => {
      const answer = await send(lineReport, "/api/line/vendor-job", { done: "true", cost: "1200" }, `; ${LINE_JOB_COOKIE}=${claim}`), body = await answer.json();
      return body.status === "reported" ? "saved" : `${answer.status} ${body.error}`;
    } };
  },
};
/** Everything a report writes. */
const written = async (job: Job) => (await query(`SELECT to_jsonb(t) AS repair, to_jsonb(j) AS job,
    (SELECT count(*)::int FROM audit_log WHERE org_id=$1) AS audit, (SELECT count(*)::int FROM notifications WHERE org_id=$1) AS notices
  FROM maintenance_tickets t JOIN repair_vendor_jobs j ON j.ticket_id=t.id WHERE t.org_id=$1 AND t.id=$2`, [ORG_ID, job.ticketId])).rows;
const done = async (job: Job) => (await query<{ status: string; cost: string; reported: boolean }>(`SELECT t.status::text, j.reported_cost_minor::text AS cost, j.reported_at IS NOT NULL AS reported
  FROM maintenance_tickets t JOIN repair_vendor_jobs j ON j.ticket_id=t.id WHERE t.id=$1`, [job.ticketId])).rows;
const SAVED = [{ status: "resolved", cost: "120000", reported: true }];

for (const way of ["link", "LINE"] as const) {
  test(`VEN-01 ${way}: the report is saved, or refused for want of an approval, with a single database connection`, async () => {
    const job = await ways[way]();
    // The company asks for an approval and this repair has none: refused, and nothing is written.
    await flag("repair_approvals");
    try {
      const before = await written(job);
      assert.deepEqual(await withOneConnection(job.report), { value: way === "link" ? "errors.forbidden" : "404 not_found", refused: 0 });
      assert.deepEqual(await written(job), before);
    } finally { await flag("repair_approvals", false); }
    assert.deepEqual(await withOneConnection(job.report), { value: "saved", refused: 0 });
    assert.deepEqual(await done(job), SAVED);
  });

  test(`VEN-01 ${way}: when a switch can't be read the vendor gets the answer known so far, nothing is half saved, and the report can be sent again`, async () => {
    const job = await ways[way](), before = await written(job);
    // The first switch is read as the server role, whose failures are translated; the second one's reach LINE as they are.
    const answers = { "the first switch": { link: ["errors.forbidden", "errors.generic"], LINE: ["404 not_found", "404 not_found"] },
      "the second switch": { link: ["errors.forbidden", "errors.generic"], LINE: ["503 line_unavailable", "503 line_unavailable"] } };
    for (const name of ["the first switch", "the second switch"] as const) for (const [i, message] of ["permission denied", "something else"].entries()) {
      assert.deepEqual(await withFailingRead(READS[name], message, job.report), { value: answers[name][way][i], failed: 1 }, `${name}, ${message}`);
      assert.deepEqual(await written(job), before, `${name}, ${message}`);
    }
    assert.equal(await job.report(), "saved");
    assert.deepEqual(await done(job), SAVED);
  });
}

test("both switches answer the same on the link's transaction, on LINE's and on a connection of their own", async () => {
  const role = async (c: Client) => (await c.query<{ role: string }>("SELECT current_user AS role")).rows[0].role;
  const own = (await query<{ role: string }>("SELECT current_user AS role")).rows[0].role;
  assert.equal(await svc(null, role), "service_role");
  assert.equal(await lineTransaction(role), own); assert.notEqual(own, "service_role");
  const everywhere = async (read: (orgId: string, held?: Client) => Promise<boolean>, orgId = ORG_ID) =>
    [await read(orgId), await svc(null, c => read(orgId, c)), await lineTransaction(c => read(orgId, c))];
  const plan = (await query<{ plan: string }>("SELECT plan_tier::text AS plan FROM organizations WHERE id=$1", [ORG_ID])).rows[0].plan;
  try {
    for (const [on, tier, answer] of [[true, "beta", true], [null, "beta", true], [false, "beta", false], [true, "pro", false]] as const) {
      await flag("vendor_dispatch", true, true, on);
      await query("UPDATE organizations SET plan_tier=$2 WHERE id=$1", [ORG_ID, tier]);
      assert.deepEqual(await everywhere(orgVendorDispatchEnabled), [answer, answer, answer], `vendor dispatch ${on} ${tier}`);
    }
    for (const [enabled, listed, on, answer] of [[true, true, true, true], [false, true, true, false], [true, false, true, false], [true, true, false, false], [true, true, null, false]] as const) {
      await flag("repair_approvals", enabled, listed, on);
      assert.deepEqual(await everywhere(repairApprovalsEnabled), [answer, answer, answer], `approvals ${enabled} ${listed} ${on}`);
    }
    for (const read of [orgVendorDispatchEnabled, repairApprovalsEnabled]) assert.deepEqual(await everywhere(read, randomUUID()), [false, false, false], "a company that doesn't exist");
  } finally {
    await query("UPDATE organizations SET plan_tier=$2 WHERE id=$1", [ORG_ID, plan]);
    await flag("vendor_dispatch"); await flag("repair_approvals", false);
  }
});
