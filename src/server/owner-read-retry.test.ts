import assert from "node:assert/strict";
import test from "node:test";
import type { Client } from "pg";
import { ownerRuleView } from "./b091-owner-rules";
import { ownerUnits } from "./b092-owner-units";
import { ownerRenewalHome } from "./b094-owner-renewal";
import { svcOn, type svc } from "./db";
import { FlowError, sqlStateForLog } from "./errors";
import type { Session } from "./types";

// OWN-33-AC1/AC4, OWN-36-AC1…AC4, OWN-34-AC3. Only pg is fake. svcOn must
// roll back, map the error and start a new scoped snapshot on each attempt.
const org = "00000000-0000-4000-8000-000000000001";
const owner: Session = {
  kind: "owner", role: null, orgId: org, liveOrgId: org, environment: "live",
  userId: "00000000-0000-4000-8000-000000000002", sessionId: "00000000-0000-4000-8000-000000000003",
  locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "", email: "",
};
const readers = [
  { read: ownerUnits, tag: "b092_owner_units", result: { rows: [] } },
  { read: ownerRenewalHome, tag: "b094_owner_renewal_home",
    result: { rule: "ask_every_time", today: "2026-12-13", questions: [], renewed: [], moveOuts: [] } },
  { read: ownerRuleView, tag: "b091_owner_rule_view", result: { rule: "ask_every_time", revision: 0, changedAt: null } },
];
const dbError = (code: string) => Object.assign(new Error("synthetic private detail"), { code });
const conflict = dbError("40001");
const cases = [
  { name: "retry 40001", errors: [conflict], state: "ready" },
  { name: "retry 40P01 and succeed on the last attempt", errors: [dbError("40P01"), conflict], state: "ready" },
  { name: "exhaust three attempts", errors: [conflict, conflict, conflict], state: "unavailable" },
  { name: "stop on denial after conflict", errors: [conflict, dbError("42501")], state: "forbidden" },
  { name: "honour forbidden even with conflict metadata",
    errors: [Object.assign(new FlowError("errors.forbidden"), { cause: { code: "40001" } })], state: "forbidden" },
  { name: "do not retry lock timeout", errors: [dbError("55P03")], state: "unavailable" },
];

for (const { read, tag, result } of readers) {
  for (const { name, errors, state } of cases) {
    test(`owner readers ${name} — ${tag}`, async t => {
      const log = t.mock.method(console, "error", () => {});
      const trace: string[] = [];
      const scopes: unknown[] = [], identities: unknown[] = [], args: unknown[] = [];
      const client = {
        async query(sql: string, values?: unknown[]) {
          if (/^(BEGIN|ROLLBACK|COMMIT)/.test(sql)) trace.push(sql);
          if (sql.includes("request.jwt.claim.sub")) identities.push(values);
          if (sql.includes("app.active_org_id")) scopes.push(values);
          if (!sql.includes("app." + tag + "(")) return { rows: [] };
          trace.push("gateway");
          const error = errors[args.length];
          args.push(values);
          if (error) throw error;
          return { rows: [{ result }] };
        },
      } as unknown as Client;
      const transaction: typeof svc = (user, fn, options) => svcOn(client, user, fn, options);
      const v3 = async () => { trace.push("admit"); return true; };
      assert.equal((await read(owner, { v3, transaction })).state, state, "owner snapshot outcome");
      const attempts = errors.length + Number(state === "ready");
      assert.deepEqual(trace, Array.from({ length: attempts }, (_, i) => [
        "admit", "BEGIN ISOLATION LEVEL REPEATABLE READ", "gateway", i < errors.length ? "ROLLBACK" : "COMMIT",
      ]).flat());
      assert.deepEqual(identities, Array(attempts).fill([owner.userId]));
      assert.deepEqual(scopes, Array(attempts).fill([org, "live"]));
      assert.deepEqual(args, Array(attempts).fill([org, org, "live", owner.sessionId]));
      assert.equal(log.mock.callCount(), Number(state === "unavailable"));
      if (state === "unavailable") {
        const [label, fields] = log.mock.calls[0].arguments;
        assert.equal(label, tag + " failed");
        assert.equal(fields.sqlstate, sqlStateForLog(errors.at(-1)));
        assert.doesNotMatch(JSON.stringify(fields), /synthetic private detail/);
      }
    });
  }
}

test("ordinary svcOn calls still log and rethrow mapped errors without replay", async t => {
  const log = t.mock.method(console, "error", () => {});
  const client = { query: async () => ({ rows: [] }) } as unknown as Client;
  await assert.rejects(svcOn(client, null, async () => { throw conflict; }),
    error => error instanceof FlowError && sqlStateForLog(error) === "40001");
  assert.equal(log.mock.callCount(), 1);
  assert.equal(log.mock.calls[0].arguments[0], "database failed");
});
