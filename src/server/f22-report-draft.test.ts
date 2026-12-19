import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import * as drafts from "../components/v3/tenant/pay-client";

const owner = { userId: "tenant-a", orgId: "org-a", leaseId: "lease-a" };
const values = { amount: "100", paidOn: "2026-12-19", last5: "12345", note: "private note" };
const key = drafts.reportDraftKey(owner);
function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() { return items.size; },
    clear: () => items.clear(),
    key: i => [...items.keys()][i] ?? null,
    getItem: k => items.get(k) ?? null,
    setItem: (k, v) => { items.set(k, v); },
    removeItem: k => { items.delete(k); },
  };
}

test("F22: session-only draft contains amount and date without account digits or notes", () => {
  const raw = JSON.parse(drafts.writeDraft(owner, values));
  assert.deepEqual(raw.values, { amount: values.amount, paidOn: values.paidOn }, "F22 draft contains sensitive fields");
  const session = memoryStorage(), local = memoryStorage();
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: session });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: local });
  try {
    drafts.saveReportDraft(owner, values);
    assert.ok(session.getItem(key));
    assert.equal(local.getItem(key), null);
  } finally {
    for (const name of ["sessionStorage", "localStorage"] as const) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

test("F22: expired and legacy drafts are ignored and removed", () => {
  const storage = memoryStorage();
  const now = 1000;
  storage.setItem(key, drafts.writeDraft(owner, values, now));
  assert.equal(drafts.consumeDraft(storage, owner, now + drafts.REPORT_DRAFT_TTL_MS), null);
  assert.equal(storage.getItem(key), null);
  storage.setItem(key, JSON.stringify({ v: 1, ...owner, values }));
  assert.equal(drafts.consumeDraft(storage, owner, now), null);
  assert.equal(storage.getItem(key), null);
  storage.setItem(key, drafts.writeDraft(owner, values, now));
  assert.deepEqual(drafts.consumeDraft(storage, owner, now), { amount: values.amount, paidOn: values.paidOn });
  assert.equal(storage.getItem(key), null);
});

test("F22: logout and account changes sweep report drafts and preserve unrelated storage", async () => {
  const session = memoryStorage(), local = memoryStorage();
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: session });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: local });
  try {
    const { clearOtherReportDrafts } = await import("../components/report-draft-lifecycle");
    session.setItem(key, "draft");
    local.setItem(key, "legacy draft");
    session.setItem("unrelated", "keep");
    clearOtherReportDrafts(owner);
    assert.equal(local.getItem(key), null);
    assert.equal(session.getItem(key), "draft");
    clearOtherReportDrafts({ ...owner, userId: "tenant-b" });
    assert.equal(session.getItem(key), null);
    session.setItem(key, "draft");
    clearOtherReportDrafts(null);
    assert.equal(session.getItem(key), null);
    assert.equal(session.getItem("unrelated"), "keep");
    const lifecycle = readFileSync("src/components/report-draft-lifecycle.tsx", "utf8");
    assert.match(lifecycle, /action\.pathname === "\/api\/auth\/sign-out"[\s\S]*?clearOtherReportDrafts\(null\)/);
    assert.match(readFileSync("src/app/layout.tsx", "utf8"), /<ReportDraftLifecycle /);
  } finally {
    for (const name of ["sessionStorage", "localStorage"] as const) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
