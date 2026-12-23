import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BillsPage } from "../components/v3/m/money/bills";
import { FullBillsPage } from "../components/v3/m/money/full-bills";
import { EsignCardV3, type EsignCardProps } from "../components/v3/m/leases/esign-card";
import { billWarningsAvailable, billsView, readBillPreview } from "./b169-bills";
import { applyFullBillResult, fullBillView, parseFullBillRow, readFullBillPreview } from "./j32-full-bill-preview";
import { planMonthlyRentOperation } from "./monthly-rent-operation-plan";
import { issueMoveInInvoice } from "./move-in-invoice";
import { heldLeases } from "./held-leases";
import { svcOn } from "./db";
import { buildStoredConsent } from "./consent";
import type { Session } from "./types";

const month = "2032-02";
const orgId = randomUUID();
const staff: Session = { orgId, liveOrgId: orgId, sessionId: randomUUID(), userId: randomUUID(), role: "admin", kind: "staff",
  environment: "live", needsSandbox: false, email: "staff@example.com", name: "Test", calendar: "gregorian", locale: "zh-TW",
  leaseId: null, consent: buildStoredConsent("signup") };

test("MGT-185a B/F move-in checks both switches on the caller's connection", async t => {
  t.mock.method(Client.prototype, "connect", () => assert.fail("second connection during move-in"));
  const leaseId = randomUUID();
  const client = { query: async (sql: string, params: string[]) => {
    if (sql.includes("deposit_hold")) {
      assert.deepEqual(params, [leaseId]);
      return { rows: [{ org_id: orgId, held: true }] };
    }
    assert.deepEqual(params, [orgId]);
    assert.match(sql, /full_bill_v1/);
    assert.match(sql, /billing_previews/);
    return { rows: [{ enabled: true }] };
  } };
  assert.equal(await issueMoveInInvoice(client as unknown as Client, leaseId), null);
});

test("MGT-185a AC1/11 rent continues, but the held digest cannot issue an ordinary lease or vice versa", () => {
  function plan(deposit_hold?: string | null) {
    const r = planMonthlyRentOperation({ orgId: "org", environment: "live", month, capped: false, rent: [],
      lease: { id: "lease", status: "active", property_currency: "TWD", property_id: "property", property_name: "A", unit_label: "Unit",
        start_date: "2032-01-01", end_date: null, terminated_on: null, moved_out_on: null, currency: "TWD", deposit_hold,
        currency_config: { minorUnit: 2, displayDecimals: 0 }, rent: "1000000", frequency: "monthly", due_day: 5 },
      parties: [{ partyId: "party", contactId: "payer", contactOrgId: "org", payerName: "Payer", isTenant: true, archivedAt: null, rentShareBp: null }] });
    assert.equal(r.kind, "supported");
    return r.operation;
  }
  assert.equal(plan(null).digest, "16e1ba5218d132fc75041801428cc1368c9c053eb8ad13376a96b1ab022b061c");
  assert.deepEqual(plan(), plan(null));
  for (const hold of ["pending", "covered"]) {
    assert.notEqual(plan(hold).digest, plan().digest);
    assert.equal(plan(hold).amountMinor, "1000000");
  }
});

test("MGT-185a AC7 both previews name every lease, including those outside this month's rows, only once", () => {
  const held = Array.from({ length: 27 }, (_, i) => ({ leaseId: randomUUID(), place: "A" + i, tenant: "林", start: "2026-01-01", pending: i > 1 }));
  const raw = { ...held[2], state: "ready" as const, currency: "TWD", digest: "a".repeat(64), reason: null };
  const rent = billsView({ state: "ready", month, held, rows: [{ ...raw, amountMinor: "100" }] }, false);
  const full = fullBillView({ state: "ready", month, held, rows: [parseFullBillRow({ ...raw, totalMinor: "100",
    parts: [{ kind: "rent", state: "ready", amountMinor: "100" }, { kind: "deposit", state: "pending_confirmation" },
      { kind: "electricity", state: "deferred" }] })] });
  assert.equal(full.counted.totalMinor, "100");
  assert.deepEqual(full.excluded, []);
  const complete = renderToStaticMarkup(<FullBillsPage view={full} locale="zh-TW" />);
  const simple = renderToStaticMarkup(<BillsPage view={rent} posting locale="zh-TW" action={async () => null} />);
  for (const html of [simple, complete]) {
    // Spec-Change: MGT-185, the title also fits a renewal or a room change, and a new line points to the earlier lease.
    assert.match(html, /27 份租約的押金或租金可能先前已收取，請先核對。<\/strong><\/p><p>如果租客先前已在此居住，請查看較早的租約，確認押金是否已收。<\/p><p>請確認本期租金/);
    assert.match(html, /請確認本期租金是否已在租多啦以外收取。已收取的，產生帳單後請記錄收到的錢。/);
    assert.equal(html.match(/押金尚未確認，未列入。收到押金後，請到租約的「押金」記錄。/g)?.length, 25);
    for (const h of held) {
      assert.ok(html.includes(h.place + " 林：2026-01-01 起租。"));
      assert.ok(html.includes("/m/leases/" + h.leaseId + "?tab=deposit"));
    }
    assert.ok(html.indexOf("查看租約") < html.indexOf("<table"));
  }
  assert.match(complete, /待確認/);
  assert.doesNotMatch(simple, /<th[^>]*>押金/);
  const result = applyFullBillResult(full, { outcomes: [{ leaseId: raw.leaseId, status: "issued" }], totals: { generated: 1, failed: 0 } });
  // A: rent was issued, but the deposit is still unanswered.
  assert.deepEqual(result?.held, held);
  assert.equal(result?.showDeposit, true);
  const covered = { ...full, held: [{ ...held[2], pending: false }] };
  assert.deepEqual(applyFullBillResult(covered, { outcomes: [{ leaseId: raw.leaseId, status: "issued" }],
    totals: { generated: 1, failed: 0 } })?.held, []);
});

test("MGT-185a AC7/12 unreadable warnings fail closed, tenant and owner never read them", async () => {
  for (const read of [readFullBillPreview, readBillPreview]) {
    let failed = false;
    const transaction = async (_id: string, run: (client: unknown, holds: boolean) => Promise<unknown>) => run({ query: async (sql: string) => {
      if (sql.includes("deposit_hold")) { failed = true; throw Error("unavailable"); }
      if (sql.includes("j32_full_bill_preview")) return { rows: [{ r: { status: "ready", rows: [] } }] };
      return { rows: [{ pin: orgId, live_id: orgId, env: "live", consent: staff.consent, value: { enabled: true, allowed_org_ids: [orgId] }, feature_flags: { billing_previews: true } }], rowCount: 1 };
    } }, true);
    for (const kind of ["tenant", "owner"] as const)
      assert.equal((await read({ ...staff, kind, role: null }, month, { transaction: transaction as never })).state, "forbidden");
    assert.equal(failed, false);
    assert.equal((await read(staff, month, { transaction: transaction as never })).state, "unavailable");
    assert.equal(failed, true);
    assert.equal(await billWarningsAvailable(staff, transaction as never), false);
  }
});

test("MGT-185a B/F rent-only posting ignores the hold list when full billing is off", async () => {
  const transaction = async (_id: string, run: (client: unknown, holds: boolean) => Promise<unknown>) => run({
    query: async (sql: string) => {
      if (sql.includes("deposit_hold")) throw Error("unexpected hold lookup");
      return { rows: [{ pin: orgId, live_id: orgId, env: "live", consent: staff.consent,
        value: { enabled: true, allowed_org_ids: [orgId] }, feature_flags: { billing_previews: true } }], rowCount: 1 };
    },
  }, false);
  assert.equal(await billWarningsAvailable(staff, transaction as never), true);
});

test("MGT-185a AC4 a held signing offers paper only", () => {
  const props = { role: "admin", data: { depositHeld: true }, view: { mode: "none" },
    paperEntry: <button>上傳已簽署的紙本租約</button> } as unknown as EsignCardProps;
  const html = renderToStaticMarkup(<EsignCardV3 {...props} />);
  // Spec-Change: MGT-185, the refusal also covers a lease that has not started but follows an earlier one.
  assert.match(html, /此租約已經開始，或租客可能有較早的租約，目前無法使用電子簽署。請上傳已簽署的紙本租約。/);
  assert.match(html, /<button>上傳已簽署的紙本租約<\/button>/);
  assert.doesNotMatch(html, /送出簽署/);
  // An imported lease is already running: it keeps its own line and is never told to upload a contract.
  const running = renderToStaticMarkup(<EsignCardV3 {...props} imported="2026-12-01T00:00:00Z"
    data={{ depositHeld: true, organization: { timezone: "Asia/Taipei" } } as never} />);
  assert.match(running, /此租約匯入時已在履行，無須重新簽署。/);
  assert.doesNotMatch(running, /目前無法使用電子簽署|送出簽署/);
});

test("MGT-185a D/AC11 move-in refreshes an unstamped lease after waiting for evidence", async () => {
  const leaseId = randomUUID();
  const statements: string[] = [];
  const client = { query: async (sql: string) => {
    statements.push(sql);
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [{ org_id: orgId, held: false }] };
    if (/UPDATE leases/.test(sql)) return { rows: [{ org_id: orgId, held: true }] };
    if (sql.includes("full_bill_v1")) return { rows: [{ enabled: true }] };
    assert.fail("writer planned a bill before the locked recheck");
  } };
  assert.equal(await issueMoveInInvoice(client as unknown as Client, leaseId), null);
  assert.match(statements[0], /FOR UPDATE/);
  assert.match(statements[1], /SET deposit_hold/);
});

test("MGT-185a AC7 both warning panels display the uncapped total", async () => {
  const item = { leaseId: randomUUID(), place: "A", tenant: null, start: "2032-01-01", pending: true };
  const client = { query: async (sql: string, args: unknown[]) => {
    assert.match(sql, /count\(\*\) OVER\s*\(\)/i);
    assert.match(sql, /ORDER BY place, l.id LIMIT \$2/);
    assert.deepEqual(args, [orgId, 2000]);
    return { rows: [{ ...item, total: 2001 }] };
  } };
  const warnings = await heldLeases(client as unknown as Client, orgId);
  const ready = { state: "ready" as const, month, rows: [], ...warnings };
  const rent = billsView(ready, false);
  const full = fullBillView(ready);
  for (const html of [
    renderToStaticMarkup(<FullBillsPage view={full} locale="zh-TW" />),
    renderToStaticMarkup(<BillsPage view={rent} posting locale="zh-TW" action={async () => null} />),
  ]) {
    assert.match(html, /2001 份租約/);
    assert.ok(html.includes(item.leaseId));
  }
});

test("MGT-185a AC7 a covered lease beyond the displayed page leaves the total on issue", () => {
  const held = [{ leaseId: randomUUID(), place: "A", tenant: null, start: "2032-01-01", pending: true }];
  const leaseId = randomUUID();
  const full = fullBillView({ state: "ready", month, held, heldCount: 2001, rows: [
    parseFullBillRow({ leaseId, place: "Z", state: "ready", currency: "TWD", digest: "a".repeat(64),
      totalMinor: "100", parts: [{ kind: "rent", state: "ready", amountMinor: "100" }] }),
  ] });
  const next = applyFullBillResult(full, { outcomes: [{ leaseId, status: "issued" }], totals: { generated: 1, failed: 0 },
    warnings: { held, heldCount: 2000 } });
  assert.equal(next?.heldCount, 2000);
  assert.deepEqual(next?.held, held);
});

test("MGT-185a AC11 the pinned monthly writer rechecks before planning and undo restores its exact body", () => {
  const file = "20261231234960_mgt185a_deposit_hold.sql";
  const up = readFileSync("supabase/migrations/" + file, "utf8");
  const down = readFileSync("scripts/rollback/" + file, "utf8");
  const original = readFileSync("supabase/migrations/20261216090000_mgt170_postlease_electricity.sql", "utf8")
    .split("FUNCTION app.j32_full_bill_issue(")[1].split("AS $$")[1].split("$$;")[0];
  function patch(sql: string, body: string) {
    const section = sql.split("fn := 'app.j32_full_bill_issue(")[1].split("EXECUTE replace(pg_get_functiondef")[0];
    const hash = () => createHash("md5").update(body).digest("hex");
    assert.ok(section.includes("md5(body)!='" + hash() + "'"));
    for (const [, before, after] of section.matchAll(/replace\(\w+, \$sql\$([\s\S]*?)\$sql\$, \$sql\$([\s\S]*?)\$sql\$\);/g)) {
      assert.equal(body.split(before).length, 2);
      body = body.replace(before, () => after);
    }
    assert.ok(section.includes("!='" + hash() + "'"));
    return body;
  }
  const issued = patch(up, original);
  assert.match(issued, /mgt185a:[\s\S]+utility-post:[\s\S]+invoice-seq[\s\S]+FOR UPDATE SKIP LOCKED[\s\S]+mgt185a_due\(l\)[\s\S]+v_plan := app\.j32_full_bill_plan[\s\S]+INSERT INTO public\.invoices/);
  assert.equal(patch(down, issued), original);
});

test("MGT-185a AC6 the activation transaction rolls back a refused header and allows a fresh retry", async () => {
  const boundaries: string[] = [];
  const client = { query: async (sql: string) => {
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) boundaries.push(sql);
    if (sql === "INSERT INTO invoices") throw Object.assign(new Error("Deposit hold"), { code: "23514" });
    return { rows: [] };
  } } as unknown as Client;
  await assert.rejects(svcOn(client, null, async c => {
    await c.query("INSERT INTO esign_signature_images");
    await c.query("UPDATE leases");
    await c.query("INSERT INTO invoices");
  }, { errorLog: "caller" }), { cause: { code: "23514" } });
  assert.deepEqual(boundaries, ["BEGIN", "ROLLBACK"]);
  await svcOn(client, null, async c => { await c.query("UPDATE leases"); });
  assert.deepEqual(boundaries, ["BEGIN", "ROLLBACK", "BEGIN", "COMMIT"]);
});

test("MGT-185a A/E release pins cover both files and undo removes every new trigger", () => {
  const file = "20261231234960_mgt185a_deposit_hold.sql";
  const up = readFileSync("supabase/migrations/" + file, "utf8");
  const down = readFileSync("scripts/rollback/" + file, "utf8");
  const release = readFileSync("docs/j32/MGT-185a.md", "utf8");
  for (const sql of [up, down]) assert.ok(release.includes(createHash("sha256").update(sql).digest("hex")));
  const created = [...up.matchAll(/CREATE (?:CONSTRAINT )?TRIGGER (\w+) [^;]*? ON ([\w.]+)/g)].map(m => m[1] + " ON " + m[2]);
  const dropped = [...down.matchAll(/DROP TRIGGER ([^;]+);/g)].map(m => m[1]);
  assert.deepEqual(created.sort(), dropped.sort());
});
