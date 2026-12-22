import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
    assert.match(html, /27 份租約在加入租多啦前已經開始，請先核對。/);
    assert.match(html, /請確認本期租金是否已在租多啦以外收取。已收取的，產生帳單後請記錄收款。/);
    assert.equal(html.match(/押金尚未確認，未列入。/g)?.length, 25);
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
  assert.match(html, /此租約已經開始，目前無法使用電子簽署。請上傳已簽署的紙本租約。/);
  assert.match(html, /<button>上傳已簽署的紙本租約<\/button>/);
  assert.doesNotMatch(html, /送出簽署/);
});
