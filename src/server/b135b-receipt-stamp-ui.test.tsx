import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CustodianMissing } from "../components/v3/deposit/deposit";
import { receiptAction } from "./b011-receipts";
import type { Session } from "./types";

// B-135(b) PR 3 (MGT-83-AC6; CoS 2026-12-05): custodian_missing on a new deposit.
const PROPERTY = "40000000-0000-4000-8000-000000000001";
const ORG = "00000000-0000-4000-8000-000000000001";
const base: Session = { kind: "staff", role: "admin", orgId: ORG, liveOrgId: ORG, userId: randomUUID(), sessionId: randomUUID(),
  environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null } as unknown as Session;

test("B-135(b) PR 3: an admin gets the set-it line and the 金流設定 link; others get the ask-an-admin line, no link", () => {
  const admin = renderToStaticMarkup(<CustodianMissing propertyId={PROPERTY} canSet />);
  assert.match(admin, /本物件尚未設定押金保管方，設定後才能記錄押金。/);
  assert.match(admin, new RegExp(`<a class="deposit-custodian-link" href="/m/properties/${PROPERTY}/financial">前往金流設定</a>`));
  assert.match(admin, /<div class="v3-topup-warn" role="alert"/);
  assert.match(readFileSync("public/brand/v3/deposit.css", "utf8"), /\.deposit-custodian-link \{ white-space:nowrap; \}/);
  const staff = renderToStaticMarkup(<CustodianMissing propertyId={PROPERTY} canSet={false} />);
  assert.match(staff, /本物件尚未設定押金保管方，請管理員設定後再記錄押金。/);
  assert.doesNotMatch(staff, /<a |前往金流設定|設定後才能記錄押金/);
  const noProperty = renderToStaticMarkup(<CustodianMissing propertyId={null} canSet />);
  assert.doesNotMatch(noProperty, /<a /);
});

test("B-135(b) PR 3: the adapter adds the lease's property and whether this person may set it, in the writer's transaction", async () => {
  const lease = randomUUID();
  for (const [role, canSet] of [["admin", true], ["manager", false], ["accountant", false]] as const) {
    const calls: { sql: string; args?: unknown[] }[] = [];
    const transaction = (async (_user: string, run: (c: unknown) => Promise<unknown>) => run({
      query: async (sql: string, args?: unknown[]) => {
        calls.push({ sql, args });
        if (sql.includes("app.b011_receipt_write")) return { rows: [{ result: { status: "custodian_missing" } }] };
        if (sql.includes("SELECT property_id")) return { rows: [{ id: PROPERTY }] };
        return { rows: [] };
      },
    })) as never;
    const form = { requestId: randomUUID(), leaseId: lease, receivedOn: "2026-12-05", amountMinor: "100" };
    const result = await receiptAction({ ...base, role } as Session, async () => ({ action: "record", form }), { enabled: async () => true, transaction });
    assert.deepEqual(result, { status: "custodian_missing", propertyId: PROPERTY, canSet }, role);
    const write = calls.findIndex(c => c.sql.includes("app.b011_receipt_write"));
    const property = calls.findIndex(c => c.sql.includes("SELECT property_id"));
    assert.ok(write >= 0 && property > write, role);
    assert.deepEqual(calls[property].args, [ORG, lease]);
  }
});

test("B-135(b) PR 3: the form keeps the draft on custodian_missing and clears the line on the next try", () => {
  const source = readFileSync("src/components/v3/deposit/deposit.tsx", "utf8");
  assert.match(source, /if \(result\.status === "custodian_missing"\) \{\n\s+setCustodian\(\{ propertyId: typeof result\.propertyId === "string" \? result\.propertyId : null, canSet: result\.canSet === true \}\); setWarning\(null\); return;\n\s+\}/);
  assert.match(source, /locked\.current = true; setBusy\(true\); setFailure\(false\); setCustodian\(null\);/);
  assert.match(source, /\{custodian && <CustodianMissing \{\.\.\.custodian\} \/>\}/);
});
