import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

const path = "supabase/migrations/20261231235000_line_pending_drain.sql";
const sql = () => readFileSync(path, "utf8").replace(/--.*$/gm, "");
test("PLT-55 H3 both LINE rechecks bind the pending claim before dispatch", () => {
  const worker = readFileSync("src/server/line/handoff-pushes.ts", "utf8");
  const hooks = worker.split("authorize: async c => {").slice(1);
  assert.equal(hooks.length, 2);
  for (const hook of hooks) {
    const body = hook.split("} });")[0];
    assert.match(body, /pendingHandoff\(c, orgId, row.recipient_id, ctx.claimId, envV2/);
  }
  assert.match(worker, /app\.b120_line_authorized\(\$1,\$2,\$3,\$4\)/);
  assert.match(sql(), /d\.recipient_id=p_recipient AND d\.claim_id=p_claim AND d\.status='pending'/);
  assert.match(sql(), /d\.claim_id=p_claim AND d\.status='pending'\s+FOR UPDATE NOWAIT/);
});

// Spec-Change: docs/design/line-pending-drain.md#review-edge-cases
test("PLT-55 H3 pinned predecessor and evidence-only correction of an in-flight handoff", () => {
  const old = readFileSync("supabase/migrations/20261124160000_b120_handoff_notifications.sql", "utf8");
  const body = (s: string) => s.match(/FUNCTION app\.b120_sent\([\s\S]+?AS \$\$([\s\S]+?)\$\$;/)![1];
  const pin = createHash("md5").update(body(old)).digest("hex");
  assert.ok(sql().includes("to_regprocedure('app.b120_sent(uuid,uuid)')"));
  assert.ok(sql().includes("IS DISTINCT FROM '" + pin + "'"));
  const sent = body(sql());
  // Keep a byte-for-byte guard on the expanded replacement as well.
  assert.equal(createHash("sha256").update(sent).digest("hex"), "759de77c82142e40a644745db104172aa317aa1e4e43dcfbf7cdf68334c83609");
  assert.match(sent, /SET status='sent',reason=NULL/);
  assert.match(sent, /d.status IN \('pending','suppressed','withheld'\)/);
  assert.match(sent, /NOT IN \('operator_drain','operator_settle'\)/);
  assert.match(sent, /r.status='settled'/);
  assert.match(sent, /x.b033_claim_id=r.claim_id/);
  assert.match(sent, /x.notification_id=r.notification_id/);
  assert.match(sent, /x.channel='line' AND x.status IN \('sent','delivered','read'\)/);
  assert.match(sent, /x.sent_at IS NOT NULL AND x.counts_toward_quota AND x.error IS NULL/);
  assert.equal(sent.split(";").length, 2, "single owner update");
  assert.deepEqual([...sql().matchAll(/CREATE OR REPLACE FUNCTION app\.(\w+)/gi)].map(m => m[1]), ["b120_sent"]);
});

test("G4 missed refusal mark and paid mid-dispatch have narrow settlement exits", () => {
  const source = sql();
  assert.match(source, /e.lane='v3Rent' AND e.st='claimed' AND e.ds='skipped'/);
  assert.match(source, /e.independent AND e.fallback_reason=e.err AND e.failed_evidence/);
  assert.match(source, /e.ns='cancelled' AND e.lane='v3Rent' AND e.st='suppressed'/);
  assert.match(source, /i.code='settle' OR i.res_state IS NOT NULL/);
});

test("PLT-55 H1 late Email needs the exact attempt and absent fallback pointers", () => {
  assert.match(sql(), /o.st='email' AND a.id IS NOT NULL[\s\S]*?o.reason='line_unavailable' AND f.claim_id IS NULL AND r.fallback_claim_id IS NULL/);
  assert.match(sql(), /a.source_kind='b120_handoff' AND a.source_id=o.recipient AND a.recipient_key='handoff:'\|\|o.recipient/);
});

test("PLT-55 rollout order and apply-only checks precede mutation", () => {
  const doc = readFileSync("docs/design/line-pending-drain.md", "utf8");
  assert.match(doc, /Apply the migration[\s\S]*Deploy the Worker[\s\S]*Confirm old invocations have ended[\s\S]*Then drain/);
  assert.match(sql(), /'worker_verification','external_required','worker_version',NULL,'old_invocations_ended',NULL/);
  const gates = sql().split("IF NOT p_dry THEN")[1].split("SELECT i.* INTO target")[0];
  assert.match(gates, /key='owner_payment_reminders' FOR UPDATE NOWAIT/);
  assert.match(gates, /current_setting\('app.line_drain_verified_run',true\) IS DISTINCT FROM p_run::text/);
  assert.match(gates, /current_setting\('statement_timeout'\)/);
  assert.match(gates, /app.line_pending_readout\(p_org,p_quiet\)/);
});

test("Gate b G4 / PLT-55 maintenance has a closed write and application call inventory", () => {
  const code = sql().slice(sql().indexOf("CREATE FUNCTION app.line_"));
  assert.doesNotMatch(code, /\b(delete|truncate|merge|call|execute\s+(?!on\b)|set_config|digest|pg_notify)\b/i);
  assert.deepEqual([...new Set([...code.matchAll(/\b(?:UPDATE|INSERT INTO)\s+((?:public|app)\.\w+)/gi)].map(m => m[1]))].sort(),
    ["app.b033_push_reservations", "app.b037_rent_push_claims", "app.b120_handoff_deliveries",
      "public.audit_log", "public.deliveries", "public.notifications"]);
  for (const [, name] of code.matchAll(/\bapp\.(\w+)\s*\(/g)) {
    assert.match(name, /^(line_(pending_(scope|items|ref|audit|readout|apply)|drain_(v3_rent|handoff)|settle_uncertain)|org_brand_v3_effective|b120_legacy_allowed)$/);
  }
  assert.match(code, /sha256\(convert_to\(/);
  assert.match(code, /key='line_push' FOR UPDATE NOWAIT/);
  assert.doesNotMatch(code, /SKIP LOCKED/i);
});

test("PLT-55 H3 both worker paths fail closed on false or absent claim authority", async () => {
  const { load } = await import("./line/test-first-release-events");
  const row = { claim_id: "claim", recipient_id: "recipient", kind: "payment_confirmed", persona: "tenant" };
  const context = { ...row, claimId: row.claim_id, notificationId: "notice", vars: { month: "12", amount_minor: "100" },
    locale: "zh-TW", company: "Fixture", contactId: "contact", channelId: "channel", linkId: "link",
    liffId: "legacy", destination: "/t/payments" };
  for (const lineOnly of [true, false]) for (const ok of [true, false, null]) {
    const calls: unknown[] = [];
    const client = { query: async (sql: string, args?: unknown[]) => {
      if (/b120_pending_line|f14_b120_pending/.test(sql)) return { rows: [row] };
      if (sql.includes("b120_context")) return { rows: [{ context }] };
      if (sql.includes("app.active_org_id")) calls.push(args);
      if (sql.includes("app.b120_line_authorized")) {
        calls.push(args);
        return { rows: ok === null ? [] : [{ ok }] };
      }
      return { rows: [] };
    } };
    const worker = load<typeof import("./line/handoff-pushes")>("line/handoff-pushes", {
      "./handoff-policy": { handoffTransaction: () => (_: unknown, fn: (c: typeof client) => unknown) => fn(client) },
      "../b129-handoff-context": { enrichHandoffContext: (_: unknown, __: unknown, value: unknown) => value },
      "./quota": { dispatchLinePush: async (_: unknown, __: unknown, ___: unknown,
        hooks: { authorize: (c: typeof client) => Promise<string> }) => ({ status: await hooks.authorize(client) }) },
    });
    const outcomes = await worker.runHandoffPushes("org", {
      env: { BRAND_V2: "true", LINE_PLATFORM_ENABLED: "true" },
      lineOnlyKinds: lineOnly ? new Set([row.kind]) : undefined,
      transport: { push: async () => assert.fail("unexpected transport") },
      resolveRecipient: async () => ({ to: "fixture", identityPepper: "fixture" }),
    });
    assert.deepEqual(calls, [["org"], ["org", row.recipient_id, row.claim_id, true, lineOnly ? ["line_rent_push"] : []]]);
    assert.deepEqual(outcomes, [{ claimId: row.claim_id, status: ok ? "ok" : "off" }]);
  }
});
