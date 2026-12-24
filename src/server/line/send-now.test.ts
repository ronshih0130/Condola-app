import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { inspect } from "node:util";
import { Client } from "pg";
import type { Session } from "../types";
import { scheduleLineSend, SEND_NOW_START_WINDOW_MS } from "./send-now";

const id = "20000000-0000-4000-8000-000000000002", org = "10000000-0000-4000-8000-000000000001";
const staff: Session = { userId: org, sessionId: org, orgId: org, liveOrgId: org, environment: "live", kind: "staff", role: "admin",
  email: "", name: "", locale: "zh-TW", calendar: "gregorian", leaseId: null };
const worker = Symbol.for("__cloudflare-context__"), globals = globalThis as Record<symbol, unknown>;
const enabled = { LINE_PLATFORM_ENABLED: "true", B137_LINE_PUSH_ENABLED: "true", LINE_LIVE_TRANSPORT: "true",
  LINE_PUSH_QUOTA_GUARD: "true", LINE_PUSH_MONTHLY_LIMIT: "50", CONDOLA_SITE_URL: "https://staging.condola.app", CONDOLA_ENV: "staging" };

function setup(t: TestContext, waitUntil: (p: Promise<unknown>) => void) {
  const prior = globals[worker], env = process.env;
  process.env = { ...env, ...enabled };
  globals[worker] = { ctx: { waitUntil } };
  t.after(() => { process.env = env; if (prior === undefined) delete globals[worker]; else globals[worker] = prior; });
  t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected HTTP"); });
  return t.mock.method(console, "warn", () => {});
}

test("PLT-55: only a valid id in the live company registers work, and only with our three switches on", t => {
  const work: Promise<unknown>[] = [];
  setup(t, p => work.push(p));
  const connect = t.mock.method(Client.prototype, "connect", async () => { throw new Error("unexpected lookup"); });
  for (const bad of [null, undefined, "", "1", id + "x"]) scheduleLineSend("payment", bad, staff);
  scheduleLineSend("payment", id, { ...staff, environment: "sandbox" });
  scheduleLineSend("payment", id, { ...staff, liveOrgId: id });
  for (const key of ["LINE_PLATFORM_ENABLED", "B137_LINE_PUSH_ENABLED", "LINE_LIVE_TRANSPORT"] as const) {
    delete process.env[key];
    scheduleLineSend("payment", id, staff);
    process.env[key] = enabled[key];
  }
  assert.equal(work.length, 0);
  assert.equal(connect.mock.callCount(), 0);
});

test("PLT-55 D9: with a setting missing the work still starts, to note that the message is held back", async t => {
  const work: Promise<unknown>[] = [];
  const warn = setup(t, p => work.push(p));
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "end", async () => {});
  const held: unknown[] = [];
  t.mock.method(Client.prototype, "query", async (sql: string, values: unknown[]) => {
    if (sql.includes("app.line_now_hold(")) held.push(values);
    return { rows: sql.includes("app.line_now_of(") ? [{ claim_id: org }] : [], rowCount: 0 };
  });
  for (const key of ["LINE_PUSH_QUOTA_GUARD", "LINE_PUSH_MONTHLY_LIMIT"] as const) {
    delete process.env[key];
    scheduleLineSend("payment", id, staff);
    await Promise.all(work);
    process.env[key] = enabled[key];
  }
  assert.deepEqual(held, [[[org], "settings"], [[org], "settings"]]);
  assert.deepEqual(warn.mock.calls.map(c => c.arguments), [["line_send_now_held"], ["line_send_now_held"]]);
});

test("PLT-55: a start later than eight seconds asks neither the database nor LINE", async t => {
  const work: Promise<unknown>[] = [];
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  setup(t, p => { work.push(p); now += SEND_NOW_START_WINDOW_MS; });
  const connect = t.mock.method(Client.prototype, "connect", async () => { throw new Error("unexpected lookup"); });
  scheduleLineSend("visit", id);
  await Promise.all(work);
  assert.equal(work.length, 1);
  assert.equal(connect.mock.callCount(), 0);
});

test("PLT-55: a failure is swallowed and logged without any detail", async t => {
  const work: Promise<unknown>[] = [];
  const warn = setup(t, p => work.push(p));
  const error = t.mock.method(console, "error", () => {});
  t.mock.method(Client.prototype, "connect", async () => { throw new Error("private diagnostic 0912345678 " + id); });
  t.mock.method(Client.prototype, "end", async () => {});
  scheduleLineSend("vendor_job", id, staff);
  await Promise.all(work);
  globals[worker] = { ctx: { waitUntil: () => { throw new Error("private diagnostic"); } } };
  scheduleLineSend("vendor_job", id, staff);
  globals[worker] = { get ctx() { throw new Error("private context"); } };
  scheduleLineSend("vendor_job", id, staff);
  assert.deepEqual(warn.mock.calls.map(c => c.arguments), [["line_send_now_failed"], ["line_send_now_not_scheduled"], ["line_send_now_not_scheduled"]]);
  for (const call of error.mock.calls) assert.doesNotMatch(inspect(call.arguments, { depth: null }), /0912345678|private/);
});
