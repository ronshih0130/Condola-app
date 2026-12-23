import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

const path = "supabase/migrations/20261231235625_line_pending_drain.sql";
const sql = () => readFileSync(path, "utf8").replace(/--.*$/gm, "");

test("G4 / PLT-55 the operator pin covers the exact drain migration", () => {
  const doc = readFileSync("docs/design/line-pending-drain.md", "utf8");
  const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
  assert.ok(doc.includes("raw SHA-256 of `" + path.split("/").at(-1) + "` against `" + digest + "`"));
});

// Spec-Change: PLT-55 / G4: one worker is left here. The LINE-only one is replaced by app.line_now_start, which takes the message's
// own row before every request (line-send-now.integration.test.ts).
test("PLT-55 H3 the LINE recheck binds the pending claim before dispatch", () => {
  const worker = readFileSync("src/server/line/handoff-pushes.ts", "utf8");
  const hooks = worker.split("authorize: async c => {").slice(1);
  assert.equal(hooks.length, 1);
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
  assert.deepEqual([...sql().matchAll(/CREATE OR REPLACE FUNCTION app\.(\w+)/gi)].map(m => m[1]), ["b120_sent", "b033_push_reserve"]);
});

test("G4 missed refusal mark and paid mid-dispatch have narrow settlement exits", () => {
  const source = sql();
  assert.match(source, /e.lane='v3Rent' AND e.st='claimed' AND e.ds='skipped'/);
  assert.match(source, /e.independent AND e.fallback_reason=e.err AND e.failed_evidence/);
  assert.match(source, /e.ns='cancelled' AND e.lane='v3Rent' AND e.st='suppressed'/);
  assert.match(source, /i.code='settle' OR i.res_state IS NOT NULL/);
});

test("G4 independent links verify the recipient claim and separate B-136 attempt before terminal classification", () => {
  const source = sql();
  const items = source.split("CREATE FUNCTION app.line_pending_items")[1].split("CREATE FUNCTION app.line_pending_readout")[0];
  assert.match(items, /app\.b028_recipient_claims rc ON rc\.org_id=a\.org_id AND rc\.event_id=a\.event_id/);
  assert.match(items, /rc\.contact_id=a\.contact_id AND rc\.channel='email'/);
  assert.match(items, /a\.email_planned[\s\S]*?mail\.id IS NOT NULL/);
  assert.match(items, /mail\.source_kind='b136_rent' AND mail\.source_id=a\.id/);
  assert.match(items, /mail\.recipient_key='tenant:'\|\|a\.contact_id AND mail\.channel='email'/);
  assert.match(items, /f\.email_claim_id IS NOT DISTINCT FROM o\.rent_recipient/);
  assert.match(items, /r\.fallback_claim_id IS NOT DISTINCT FROM f\.email_claim_id/);
  assert.match(items, /e\.lane='v3Rent' AND NOT e\.clean_links THEN 'conflict'[\s\S]*?WHEN NOT e\.active/);
  assert.match(source, /FOR SHARE OF rc,mail NOWAIT/);
  assert.match(source, /'queued_fallback_email'[^;]*?a\.source_kind<>'b136_rent'/);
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

// Spec-Change: PLT-55 / G4: the LINE-only path is gone. Its messages go out through line-now.ts, where only the answer
// "go" of app.line_now_start leads to a request (line/line-now.test.ts, "only go asks LINE").
test("PLT-55 H3 the worker fails closed on false or absent claim authority", async () => {
  const { load } = await import("./line/test-first-release-events");
  const row = { claim_id: "claim", recipient_id: "recipient", kind: "payment_confirmed", persona: "tenant" };
  const context = { ...row, claimId: row.claim_id, notificationId: "notice", vars: { month: "12", amount_minor: "100" },
    locale: "zh-TW", company: "Fixture", contactId: "contact", channelId: "channel", linkId: "link",
    liffId: "legacy", destination: "/t/payments" };
  for (const ok of [true, false, null]) {
    const calls: unknown[] = [];
    const client = { query: async (sql: string, args?: unknown[]) => {
      if (/f14_b120_pending/.test(sql)) return { rows: [row] };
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
      transport: { push: async () => assert.fail("unexpected transport") },
      resolveRecipient: async () => ({ to: "fixture", identityPepper: "fixture" }),
    });
    assert.deepEqual(calls, [["org"], ["org", row.recipient_id, row.claim_id, true]]);
    assert.deepEqual(outcomes, [{ claimId: row.claim_id, status: ok ? "ok" : "off" }]);
  }
});

// Spec-Change: docs/design/line-pending-drain.md#why-old-workers-matter
test("PLT-55 / G4 reserve preserves every non-cancelled path and refusal verbatim", () => {
  const original = readFileSync("supabase/migrations/20261107000000_b033_line_shared_foundation.sql", "utf8")
    .match(/CREATE FUNCTION app\.b033_push_reserve\([\s\S]*?END \$\$;/)![0];
  const pin = createHash("md5").update(original.split("$$")[1]).digest("hex");
  const migration = readFileSync(path, "utf8");
  const lock = " PERFORM pg_advisory_xact_lock(hashtextextended(p_claim::text,33));";
  const guard = `
 IF EXISTS(SELECT FROM public.notifications n WHERE n.id=p_notification AND n.org_id=p_org AND n.status='cancelled') THEN
  RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='22023';
 END IF;`;
  const replacement = migration.match(/CREATE OR REPLACE FUNCTION app\.b033_push_reserve\([\s\S]*?END \$\$;/)?.[0];
  assert.ok(replacement, "missing cancellation guard for old Workers");
  assert.equal(replacement, original.replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION").replace(lock, lock + guard));
  assert.ok(migration.includes("to_regprocedure('app.b033_push_reserve(uuid,uuid,uuid,uuid,integer)')"));
  assert.ok(migration.includes("IS DISTINCT FROM '" + pin + "'"));
  assert.doesNotMatch(sql(), /(?:ALTER|DROP|GRANT|REVOKE)[^;]*\bb033_push_reserve\b/i);
});

test("PLT-55 / G4 manual blockers take precedence over terminal and repair paths", () => {
  const classifier = sql().split("WHEN e.conflicting THEN 'conflict'")[1].split("WHEN NOT e.active")[0];
  assert.match(classifier, /e.rs='settled' AND e.reason IN \('operator_drain','operator_settle'\) THEN 'operator_send_incident'/);
  assert.match(classifier, /e.rs='settled' AND e.lane='v3Rent' AND e.st='suppressed' THEN 'accepted_rent_conflict'/);
});

test("PLT-55 old recipient hook passes but cancelled reserve rolls back and checks fallback once", async () => {
  const { load } = await import("./line/test-first-release-events");
  const { providerUserHash } = await import("./line/webhook");
  const to = "U" + "a".repeat(32), events: string[] = [];
  const query = async (statement: string, args: unknown[] = []) => {
    if (statement.includes("AS eligible")) return { rows: [{ enabled: true, eligible: true, fallback_ready: true,
      event_kind: "payment_confirmed", line_provider_id: "provider", provider_user_hash: providerUserHash("provider", to, "fixture") }] };
    if (/pg_advisory_xact_lock|b033_push_reservations|b033_push_fallbacks/.test(statement)) return { rows: [] };
    if (statement.includes("b120_notification_allowed")) return { rows: [{ allowed: true }] };
    if (statement.includes("b033_push_reserve(")) {
      events.push("reserve");
      throw Object.assign(new Error("Notification unavailable"), { code: "22023" });
    }
    if (statement.includes("b120_push_fallback(")) {
      events.push(String(args[4]));
      return { rows: [{ state: "disabled", email_claim: null }] };
    }
    events.push("unexpected SQL");
    throw new Error("unexpected SQL");
  };
  const worker = load<typeof import("./line/quota")>("line/quota", {
    "./handoff-policy": { handoffTransaction: () => async (_: unknown, fn: (c: unknown) => Promise<unknown>) => {
      try { return await fn({ query }); } catch (error) { events.push("rollback"); throw error; }
    } },
  });
  const outcome = await worker.dispatchLinePush({ orgId: "org", notificationId: "notice", channelId: "channel",
    claimId: "claim", to, identityPepper: "fixture", persona: "tenant", messages: [] },
  { push: async () => { events.push("transport"); return { status: "accepted" }; } },
  { LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true", LINE_PUSH_MONTHLY_LIMIT: "50" },
  { fallbackGateway: "b120", authorize: async () => { events.push("authorized"); return "ok"; } });
  assert.deepEqual(events, ["authorized", "reserve", "rollback", "line_guard"]);
  assert.deepEqual(outcome, { status: "disabled" });
});
