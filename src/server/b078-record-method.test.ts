import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Client } from "pg";
import { stableStringify } from "@/idempotency";
import {
  assertRecordLast5,
  assertRecordMethodAllowed,
  legacyRecordMethod,
  parseRecordMethod,
  recordDigestPayload,
  resolveRecordMethod,
} from "./b078-record-method";

// B-078 (MGT-143-AC4, CAP-M-49): pure rules of the staff record-payment method extension.
const key = (k: string) => (e: unknown) => (e as { key?: string }).key === k;
const sha = (v: unknown) => createHash("sha256").update(stableStringify(v)).digest("hex");

test("MGT-143-AC4: only an absent key means no method; cash and bank_transfer are the only accepted values", () => {
  assert.equal(parseRecordMethod(undefined), undefined);
  assert.equal(parseRecordMethod("cash"), "cash");
  assert.equal(parseRecordMethod("bank_transfer"), "bank_transfer");
  for (const bad of [null, "", "check", "zelle", "ach", "card_offline", "other", "CASH", 1, true, {}, []]) {
    assert.throws(() => parseRecordMethod(bad), key("errors.generic"), String(bad));
  }
});

test("MGT-143-AC4: stored method keeps today's default unless the method is cash", () => {
  assert.equal(legacyRecordMethod("TWD"), "bank_transfer");
  assert.equal(legacyRecordMethod("USD"), "zelle");
  assert.equal(resolveRecordMethod("TWD", undefined), "bank_transfer");
  assert.equal(resolveRecordMethod("USD", undefined), "zelle");
  assert.equal(resolveRecordMethod("TWD", "bank_transfer"), "bank_transfer");
  assert.equal(resolveRecordMethod("USD", "bank_transfer"), "zelle");
  assert.equal(resolveRecordMethod("TWD", "cash"), "cash");
  assert.equal(resolveRecordMethod("USD", "cash"), "cash");
});

test("MGT-143-AC4: last five is required only for TWD transfers and must be empty for cash", () => {
  for (const method of [undefined, "bank_transfer"] as const) {
    assert.doesNotThrow(() => assertRecordLast5("TWD", method, "12345"));
    for (const bad of ["", "1234", "123456", "abcde", undefined]) assert.throws(() => assertRecordLast5("TWD", method, bad), key("errors.last5"));
    assert.doesNotThrow(() => assertRecordLast5("USD", method, ""));
  }
  for (const currency of ["TWD", "USD"]) {
    assert.doesNotThrow(() => assertRecordLast5(currency, "cash", ""));
    assert.doesNotThrow(() => assertRecordLast5(currency, "cash", undefined));
    assert.throws(() => assertRecordLast5(currency, "cash", "12345"), key("errors.generic"));
  }
});

test("MGT-143-AC4 B-010: the retry digest is today's object unless the method is cash (pre-extension fixture)", () => {
  const input = { leaseId: "b0780000-0000-4000-8000-000000000001", paidOn: "2026-11-02", last5: "", reference: "B078 fixture" };
  // Computed on base ef8e7c0e from its literal {leaseId,amount,paidOn,last5,reference}.
  const fixture = "c8a1963f2fcf5cbd00cbbe8e9b7ca3cc12a97f16cb4733432e9a91ca99d10834";
  const legacy = { leaseId: input.leaseId, amount: 1000, paidOn: input.paidOn, last5: input.last5, reference: input.reference };
  for (const currency of ["USD", "TWD"]) {
    for (const method of [undefined, "bank_transfer"] as const) {
      assert.deepEqual(recordDigestPayload(input, 1000, currency, method), legacy);
      assert.equal(sha(recordDigestPayload(input, 1000, currency, method)), fixture);
    }
    assert.deepEqual(recordDigestPayload(input, 1000, currency, "cash"), { ...legacy, method: "cash" });
    assert.notEqual(sha(recordDigestPayload(input, 1000, currency, "cash")), fixture);
  }
});

test("MGT-143-AC4: a present method needs brand_v3; off, a missing org row or a failed read refuse; no method never reads", async () => {
  const client = {} as Client;
  let reads = 0;
  const reader = (answer: () => Promise<boolean>) => async () => { reads += 1; return answer(); };
  await assertRecordMethodAllowed(client, "org", undefined, reader(async () => { throw new Error("must not run"); }));
  assert.equal(reads, 0);
  await assertRecordMethodAllowed(client, "org", "cash", reader(async () => true));
  await assert.rejects(assertRecordMethodAllowed(client, "org", "cash", reader(async () => false)), key("errors.generic"));
  await assert.rejects(assertRecordMethodAllowed(client, "org", "bank_transfer", reader(async () => { throw new Error("connection reset"); })), key("errors.generic"));
  assert.equal(reads, 3);
  // The default reader is the fail-closed effective brand_v3 read; a missing org row throws there and is translated here.
  const noRow = { query: async () => ({ rows: [] }) } as unknown as Client;
  await assert.rejects(assertRecordMethodAllowed(noRow, "org", "cash"), key("errors.generic"));
  const broken = { query: async () => { throw new Error("syntax error"); } } as unknown as Client;
  await assert.rejects(assertRecordMethodAllowed(broken, "org", "cash"), key("errors.generic"));
});

test("MGT-143-AC4: recordPayment wiring: tenant refusal before the tenant branch, flag check before the first staff read", () => {
  const src = readFileSync("src/server/domain.ts", "utf8");
  const start = src.indexOf("export async function recordPayment(");
  const end = src.indexOf("export async function confirmPayment(", start);
  const fn = src.slice(start, end);
  const refuse = fn.indexOf('if (session.kind === "tenant" && input.method !== undefined) throw new FlowError("errors.forbidden");');
  const tenantBranch = fn.indexOf('if (session.kind === "tenant") {');
  const staff = fn.indexOf('assertStaff(session, ["admin", "manager", "accountant"], "pay.record");');
  const allowed = fn.indexOf("await assertRecordMethodAllowed(client, session.orgId, method);");
  const firstRead = fn.indexOf("SELECT property_id::text, currency FROM leases WHERE id = $1 AND org_id = $2");
  assert.ok(refuse > 0 && refuse < tenantBranch, "tenant refusal sits above the tenant branch");
  assert.ok(staff > tenantBranch && allowed > staff && firstRead > allowed, "flag check runs before the staff lease read");
  // The tenant branch itself is untouched: it still writes today's default and never sees a method.
  const tenant = fn.slice(tenantBranch, staff);
  assert.match(tenant, /lease\.currency === "USD" \? "zelle" : "bank_transfer"/);
  assert.doesNotMatch(tenant, /resolveRecordMethod|assertRecordLast5|input\.method/);
  assert.equal(fn.split("resolveRecordMethod(lease.currency, method)").length - 1, 1);
  assert.equal(fn.split("assertRecordLast5(lease.currency, method, input.last5);").length - 1, 2);
});
