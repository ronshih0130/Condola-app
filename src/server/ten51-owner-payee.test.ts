import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TenantHomeV3 } from "../components/v3/tenant/home";
import { TenantPayState, type TenantPayMode } from "../components/v3/tenant/pay";
import { tenantHomeView } from "./b090-tenant-home";
import type { TenantPayView } from "./b090-tenant-pay";
import { tenantPayState } from "./b090-tenant-pay-rules";
import type { Session } from "./types";

const bill = { state: "due", overdue: false, balanceMinor: 1_850_000, paidMinor: 0, currency: "TWD" } as const;
const facts = (pendingMinor: number) => ({
  pendingMinor, nextDue: { month: "2026-12", dueOn: "2026-12-05" }, overdue: null, paidMonth: null,
});
const company = "測試公司";
const noop = async () => {};
function pay(payee: "owner" | "company", pending: number, mode: Partial<TenantPayMode> = {}) {
  const view: TenantPayView = {
    state: "ready", currency: "TWD", pay: tenantPayState(bill, facts(pending), true),
    today: "2026-12-01", lastLast5: null, redo: null, history: [], olderMonths: false,
    account: { kind: "account", payee, holder: null, bank: null, bankCode: null, number: "12345", swift: null, routing: null },
    editEnabled: true, ownPending: [{ id: "p", amountMinor: pending, currency: "TWD", paidOn: "2026-12-01", last5: null, reference: null }],
  };
  return renderToStaticMarkup(React.createElement(TenantPayState, {
    view, locale: "zh-TW", place: "A", company, brand: "B",
    owner: { orgId: "o", userId: "u", leaseId: "l" }, mode: { report: false, errorKey: undefined, renderId: "r", ...mode },
    action: noop, change: { edit: noop, withdraw: noop }, legacy: null,
  }));
}

test("TEN-51-AC5: payment wait follows the current collector", () => {
  const html = pay("owner", 1_850_000);
  const line = (s: string) => s.match(/data-testid="tenant-pay-wait".*?<span>([^<]+)<\/span>/)?.[1];
  assert.equal(line(html), "已回報 NT$18,500・等待屋主確認", "TEN-51-AC5 owner wait must name 屋主");
  assert.doesNotMatch(html, /測試公司確認/);
  assert.equal(line(pay("company", 1_850_000)), "已回報 NT$18,500・等待測試公司確認");
  for (const mode of [{}, { report: true }, { edit: "p" }, { withdraw: "p" }]) {
    assert.equal(line(pay("owner", 1_500_000, mode)), "已回報 NT$15,000・等待屋主確認；還差 NT$3,500");
  }
});

test("TEN-51-AC5: home shows the current collector and preserves the remainder", async () => {
  const session = { orgId: "o" } as Session;
  let reads = 0;
  async function home(pending: number, owner: boolean) {
    const view = await tenantHomeView(session, "l", {
      read: async () => ({ state: "ready", bill, facts: facts(pending), redo: false }),
      repairs: async () => [],
      payee: async (s, leaseId, denied) => {
        reads++;
        assert.deepEqual([s, leaseId, denied], [session, "l", true]);
        return { enabled: true, last5: null, account: {
          id: "a", holder_name: "private", bank_name: null, bank_code: null, branch_code: null,
          account_number: "12345", account_last5: null, owner_contact_id: owner ? "owner" : null,
          is_default_payee: false, details: {},
        } };
      },
    });
    assert.equal(view.state, "ready");
    assert.doesNotMatch(JSON.stringify(view), /private|12345/);
    return renderToStaticMarkup(React.createElement(TenantHomeV3, { view, locale: "zh-TW", name: "", company }));
  }
  const full = await home(1_850_000, true);
  assert.match(full, /已回報 NT\$18,500・等待屋主確認/);
  assert.doesNotMatch(full, /測試公司確認/);
  const part = await home(1_500_000, true);
  assert.match(part, /已回報 NT\$15,000・等待屋主確認/);
  assert.match(part, /還差 NT\$3,500/);
  assert.match(await home(1_850_000, false), /已回報 NT\$18,500，等測試公司確認。/);
  assert.doesNotMatch(await home(0, true), /tenant-home-wait/);
  assert.equal(reads, 3);
});
