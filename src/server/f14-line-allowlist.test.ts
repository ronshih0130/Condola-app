// F14 / Round 53 AC14; PLT-55-AC1 as narrowed by RD-08 and the December 19 decision.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { providerUserHash } from "./line/webhook";
import { load } from "./line/test-first-release-events";
import { pushText } from "./test-line-text";

const rows = (values: unknown[] = []) => ({ rows: values, rowCount: values.length });
const env = { LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true", BRAND_V2: "true" };
const target = `U${"a".repeat(32)}`;
const fixed = { orgId: "org", notificationId: "notice", claimId: "claim", channelId: "channel", persona: "tenant" as const,
  to: target, identityPepper: "fixture", messages: [{ type: "text" as const, text: "local" }] };

test("F14 a LINE send for a kind outside the first-release allowlist is refused before quota and transport", async () => {
  let calls = 0, reservations = 0, recorded = 0;
  const query = async (sql: string) => {
    if (sql.includes("AS eligible")) return rows([{ event_kind: "handover_published", enabled: true, eligible: true, fallback_ready: true,
      recipient_contact_id: "contact", link_id: "link", line_provider_id: "provider", provider_user_hash: providerUserHash("provider", target, "fixture") }]);
    if (sql.includes("f14_suppress_line_claim")) { recorded++; return rows([{ state: "suppressed" }]); }
    if (sql.includes("b033_push_reservations") || sql.includes("b033_push_fallbacks") || sql.includes("pg_advisory_xact_lock")) return rows();
    if (sql.includes("b033_push_reserve(")) { reservations++; return rows([{ status: "reserved", period_month: "2026-12-01", pushed_count: 0, reserved_count: 1 }]); }
    if (sql.includes("b033_push_start")) return rows([{ state: "dispatching" }]);
    if (sql.includes("b033_push_settle")) return rows([{ done: true }]);
    if (sql.includes("INSERT INTO public.deliveries")) return rows();
    throw new Error("unexpected query");
  };
  const mod = load<typeof import("./line/quota")>("line/quota", { "./handoff-policy": { handoffTransaction: () => async (_: unknown, fn: (c: unknown) => unknown) => fn({ query }) } });
  const outcome = await mod.dispatchLinePush(fixed, { push: async () => { calls++; return { status: "accepted" }; } }, env);
  assert.equal(calls, 0, "F14 prohibited event reached LINE transport");
  assert.equal(reservations, 0);
  assert.equal(outcome.status, "suppressed");
  assert.equal(recorded, 1);
});

for (const kind of ["owner_receipt_confirmation_requested", "owner_receipt_confirmation_reminder"]) {
  test(`F14 OPR-only ${kind} is terminally denied by the shared dispatcher`, async () => {
    const operations: string[] = [];
    const query = async (sql: string, params?: unknown[]) => {
      if (sql.includes("AS eligible")) return rows([{ event_kind: kind, enabled: true, eligible: true, fallback_ready: true,
        recipient_contact_id: "contact", link_id: "link", line_provider_id: "provider", provider_user_hash: providerUserHash("provider", target, "fixture") }]);
      if (sql.includes("f14_suppress_line_claim")) {
        assert.deepEqual(params, [fixed.orgId, fixed.claimId, fixed.notificationId]);
        operations.push("suppress");
        return rows();
      }
      operations.push(sql);
      throw new Error("unexpected shared dispatch query");
    };
    const mod = load<typeof import("./line/quota")>("line/quota", workerMocks(query));
    const outcome = await mod.dispatchLinePush({ ...fixed, persona: "owner" }, pushTransport, env);
    assert.deepEqual(outcome, { status: "suppressed", reason: "first_release_event_denied" });
    assert.deepEqual(operations, ["suppress"]);
  });

  test(`F14 OPR-only ${kind} cannot reach a queued LINE-triggered Email fallback`, async () => {
    let pending = true, calls = 0;
    const reasons: unknown[] = [], policies: Record<string, string>[] = [];
    const query = async (sql: string, params?: unknown[]) => {
      if (sql.includes("set_config('app.f14_line_events'")) {
        policies.push(JSON.parse(String(params?.[0])));
        return rows();
      }
      if (sql.includes("set_config")) return rows();
      if (sql.includes("b028_delivery_claim")) {
        if (!pending) return rows();
        pending = false;
        return rows([{ attempt_id: "attempt", token: "fixture", source_kind: "line_notification", source_id: "source",
          recipient_key: "contact:owner", attempt: 1 }]);
      }
      // Exercise the TS guard even if a scope is returned for the owner.
      if (sql.includes("f14_email_fallback_scope")) return rows([{ kind, personas: ["owner"] }]);
      if (sql.includes("f14_suppress_delivery_attempt")) { reasons.push(params?.[3]); return rows(); }
      assert.fail("F14 OPR-only fallback reached another gateway");
    };
    const mod = load<typeof import("./notification-delivery")>("notification-delivery", { ...workerMocks(query),
      "./line/config": { readLineConfig: () => ({ platformEnabled: false }) } });
    const adapter = { channel: "email" as const, deliver: async () => { calls++; return { result: "captured" as const }; } };
    assert.equal(await mod.runDeliveryAttempts("org", adapter, 2, { env }), 1);
    assert.equal(await mod.runDeliveryAttempts("org", adapter, 2, { env }), 0);
    assert.equal(calls, 0);
    assert.deepEqual(reasons, ["first_release_event_denied"]);
    assert.equal(policies.length, 1);
    assert.equal(Object.hasOwn(policies[0], kind), false);
  });
}

test("F14 explicit approved kind/persona pairs pass and all other kinds fail closed", async () => {
  const { OPR_FIRST_RELEASE_LINE_EVENTS, SHARED_FIRST_RELEASE_LINE_EVENTS, DISABLED_FIRST_RELEASE_LINE_EVENTS, isFirstReleaseLineEvent } = await import("./line/first-release-events");
  // Spec-Change: PLT-55 — `ticket_status` (legacy repair progress) left the list and is refused like any other kind.
  const shared = {
    rent_due: "tenant", rent_overdue: "tenant", payment_confirmed: "tenant", payment_rejected: "tenant",
    visit_proposed: "tenant", visit_agreed_in_slots: "tenant", visit_agreed: "tenant",
    dispatch_assigned: "vendor", dispatch_rescheduled: "vendor", dispatch_cancelled: "vendor",
    vendor_time_confirmed: "vendor", vendor_acceptance_recorded: "vendor", vendor_case_reopened: "vendor",
  };
  const opr = { owner_receipt_confirmation_requested: "owner", owner_receipt_confirmation_reminder: "owner" };
  const approved = { ...shared, ...opr };
  assert.deepEqual(OPR_FIRST_RELEASE_LINE_EVENTS, approved);
  assert.deepEqual(SHARED_FIRST_RELEASE_LINE_EVENTS, shared);
  assert.deepEqual(DISABLED_FIRST_RELEASE_LINE_EVENTS, {});
  for (const [kind, persona] of Object.entries(approved)) {
    assert.equal(isFirstReleaseLineEvent(kind, persona), Object.hasOwn(shared, kind));
    assert.equal(isFirstReleaseLineEvent(kind, persona, "opr"), true);
    for (const denied of ["staff", null]) {
      assert.equal(isFirstReleaseLineEvent(kind, denied), false);
      assert.equal(isFirstReleaseLineEvent(kind, denied, "opr"), false);
    }
    for (const other of ["tenant", "owner", "vendor"].filter(value => value !== persona)) {
      assert.equal(isFirstReleaseLineEvent(kind, other), false);
      assert.equal(isFirstReleaseLineEvent(kind, other, "opr"), false);
    }
  }
  for (const denied of [null, undefined, "", "HANDOVER_PUBLISHED", "handover_published", "handover_confirmed_on_behalf",
    "approval_requested", "repair_approval_requested", "approval_reminder_24h", "emergency_owner_notice", "owner_agreement_recorded",
    "renewal_requested", "report_version_recorded", "tenant_joined", "owner_joined", "owner_payment_reported", "esign_sign_requested", "message", "postback", "constructor", "__proto__", "future_kind", "ticket_status"]) {
    for (const persona of ["tenant", "owner", "vendor", "staff", "webhook"]) {
      assert.equal(isFirstReleaseLineEvent(denied, persona), false);
      assert.equal(isFirstReleaseLineEvent(denied, persona, "opr"), false);
    }
  }
  assert.equal(Object.isFrozen(OPR_FIRST_RELEASE_LINE_EVENTS), true);
  assert.equal(Object.isFrozen(SHARED_FIRST_RELEASE_LINE_EVENTS), true);
  const { isLineOrEmailEvent, LINE_OR_EMAIL_EVENTS } = await import("./line/first-release-events");
  assert.deepEqual(LINE_OR_EMAIL_EVENTS, { ...shared, ticket_status: "tenant" });
  for (const [kind, persona] of Object.entries(LINE_OR_EMAIL_EVENTS)) for (const who of ["tenant", "owner", "vendor", "staff"])
    assert.equal(isLineOrEmailEvent(kind, who), who === persona, `${kind} ${who}`);
  assert.equal(isLineOrEmailEvent("owner_receipt_confirmation_requested", "owner"), false);
});

function workerMocks(query: (sql: string, params?: unknown[]) => Promise<unknown>) {
  const transaction = async (_: unknown, fn: (c: unknown) => unknown) => fn({ query });
  return { "../db": { svc: transaction }, "./db": { svc: transaction },
    "./handoff-policy": { handoffTransaction: () => transaction, legacyLineAllowed: async () => true } };
}
const forbidden = async () => { assert.fail("F14 reached resolver or transport"); };
const pushTransport = { push: forbidden };

for (const route of ["direct", "legacy runner", "v3 runner"]) test(`F14 ${route} rent claim suppresses an unknown kind before fallback or transport`, async () => {
  let suppressed = 0;
  const query = async (sql: string) => {
    if (sql.includes("b136_pending_line")) return rows([{ admission_id: "admission" }]);
    if (sql.includes("b136_claim_line")) return rows([{ id: "claim" }]);
    if (sql.includes("b136_line_scope")) return rows([{ allowed: true }]);
    if (sql.includes("b037_pending")) return rows();
    if (sql.includes("b037_open")) return rows([{ org_id: "org", claim_id: "claim" }]);
    if (sql.includes("b037_prepare")) return rows([{ state: "eligible", kind: "future_event", notification_id: "notice", channel_id: "channel", line_reason: "line_guard" }]);
    if (sql.includes("f14_suppress_line_claim")) { suppressed++; return rows(); }
    if (sql.includes("b033_unified_enabled")) return rows([{ enabled: false }]);
    assert.fail("F14 unexpected rent query");
  };
  const mod = load<typeof import("./line/rent-pushes")>("line/rent-pushes", workerMocks(query));
  const now = new Date("2026-12-19T00:00:00Z");
  const result = route === "direct" ? await mod.dispatchRentPush("org", "claim", now, pushTransport, forbidden, env)
    : route === "legacy runner" ? (await mod.runLineRentPushes(now, pushTransport, forbidden, env)).results[0]
      : (await mod.runV3RentPushes("org", now, pushTransport, forbidden, env))[0];
  assert.equal(result.outcome, "suppressed");
  assert.equal(result.reason, "first_release_event_denied");
  assert.equal(suppressed, 1);
});

test("F14 B-137 rent denial precedes the missing-recipient skip and retains terminal outcomes", async () => {
  let state = "eligible", suppressed = 0;
  const mod = load<typeof import("./line/rent-pushes")>("line/rent-pushes", workerMocks(async sql => {
    if (sql.includes("b037_prepare")) return rows([{ state, kind: "future_event", channel_id: null, line_reason: "line_guard" }]);
    if (sql.includes("f14_suppress_line_claim")) { suppressed++; return rows(); }
    assert.fail("denied rent reached LIFF, mark or fallback");
  }));
  const run = () => mod.dispatchRentPush("org", "claim", new Date(), pushTransport, forbidden, env, { skipWithoutRecipient: true });
  assert.equal((await run()).outcome, "suppressed");
  for (state of ["sent", "fallback", "disabled", "suppressed"]) assert.equal((await run()).outcome, state);
  assert.equal(suppressed, 1);
});

test("F14 PLT-55 rent returns the dispatcher's preference suppression without marking or starting Email", async () => {
  const calls: string[] = [];
  const mocks = workerMocks(async (sql, params) => {
    if (sql.includes("b037_prepare")) return rows([{ state: "eligible", kind: "rent_due", notification_id: "notice",
      channel_id: "channel", link_id: "link", recipient_contact_id: "contact", liff_id: "legacy", due_date: "2026-12-05", amount_minor: "0", currency: "TWD" }]);
    if (sql.includes("line_rent_bill")) return rows([{ period_start: null, amount_minor: "0", currency: "TWD", due_date: "2026-12-05" }]);
    if (sql.startsWith("SET LOCAL") || sql.includes("pg_advisory_xact_lock") || sql.includes("b033_push_reservations")
      || sql.includes("b033_push_fallbacks")) return rows();
    if (sql.includes("AS eligible")) return rows([{ event_kind: "rent_due", enabled: true, eligible: true, fallback_ready: true }]);
    if (sql.includes("b033_unified_enabled")) return rows([{ enabled: false }]);
    if (sql.includes("b120_notification_allowed")) return rows([{ allowed: false }]);
    if (sql.includes("b037_push_fallback(")) {
      calls.push(String(params?.[4]));
      return rows([{ state: "suppressed", reason: "suppressed_by_preference", email_claim: null }]);
    }
    assert.fail("unexpected rent dispatch query");
  });
  const mod = load<typeof import("./line/rent-pushes")>("line/rent-pushes", {
    ...mocks, "./quota": load("line/quota", mocks),
  });
  const result = await mod.dispatchRentPush("org", "claim", new Date(), pushTransport, async () => fixed, env, { skipWithoutRecipient: true });
  assert.deepEqual(result, { claimId: "claim", outcome: "suppressed", reason: "suppressed_by_preference" });
  assert.deepEqual(calls, ["suppressed_by_preference"]);
});

test("F14 repair worker closes older pending owner events and refuses an unlisted claim before resolution", async () => {
  let claimed = false, oldPending = true, suppressed = 0, sweeps = 0, expirySweeps = 0;
  const query = async (sql: string) => {
    if (sql.includes("b038_repair_enqueue")) return rows([{ n: 2 }]);
    if (sql.includes("set_config")) return rows();
    if (sql.includes("f14_suppress_expiring_pushes")) { expirySweeps++; return rows(); }
    if (sql.includes("f14_suppress_repair_queue")) {
      sweeps++;
      if (!oldPending) return rows();
      oldPending = false;
      return rows([{ notification_id: "old" }]);
    }
    if (sql.includes("b038_repair_claim")) {
      if (claimed) return rows();
      claimed = true;
      return rows([{ notification_id: "notice", claim_id: "claim", persona: "owner", source_kind: "approval_requested", channel_id: "channel" }]);
    }
    if (sql.includes("f14_suppress_line_claim")) { suppressed++; return rows(); }
    assert.fail("F14 unexpected repair query");
  };
  const mod = load<typeof import("./line/repair-push")>("line/repair-push", workerMocks(query));
  const result = await mod.runLineRepairPushes("org", { env, transport: pushTransport, resolveTarget: forbidden });
  assert.deepEqual(result.results.map(row => row.status), ["suppressed", "suppressed"]);
  assert.equal(suppressed, 1);
  assert.equal(sweeps, 1, "F14 repair suppression scan repeated inside the claim loop");
  assert.equal(expirySweeps, 1);
});

test("F14 handoff worker retains handover Email and closes in-app-only owner approval", async () => {
  const suppressed: unknown[] = [], email: unknown[] = [];
  let pending = true, resolved = 0, pushed = 0;
  const query = async (sql: string, params?: unknown[]) => {
    if (sql.includes("set_config") || sql.includes("f14_suppress_expiring_pushes")) return rows();
    if (sql.includes("f14_suppress_handoff_queue")) return rows();
    if (sql.includes("f14_b120_pending")) {
      if (!pending) return rows();
      pending = false;
      return rows([{ claim_id: "handover", recipient_id: "tenant-recipient", kind: "handover_published", persona: "tenant" },
        { claim_id: "approval", recipient_id: "owner-recipient", kind: "repair_approval_requested", persona: "owner" }]);
    }
    if (sql.includes("b120_context")) {
      assert.equal(params?.[1], "tenant-recipient");
      return rows([{ context: { kind: "handover_published", persona: "tenant", claimId: "handover", notificationId: "notice",
        contactId: "tenant", channelId: "channel", linkId: "link", liffId: "liff", email: "fixture@example.invalid",
        locale: "zh-TW", company: "Fixture", vars: { phase: "move_in" }, destination: "/t/handover/fixture" } }]);
    }
    if (sql.includes("b129_handoff_labels")) return rows([{ name: "Fixture" }]);
    if (sql.includes("b120_email(")) { email.push(params?.[1]); return rows(); }
    if (sql.includes("f14_suppress_line_claim")) { suppressed.push(params?.[1]); return rows(); }
    if (sql.includes("b120_expire")) return rows();
    assert.fail("F14 unexpected handoff query");
  };
  const mod = load<typeof import("./line/handoff-pushes")>("line/handoff-pushes", workerMocks(query));
  const deps = { env, transport: { push: async () => { pushed++; return { status: "accepted" as const }; } },
    resolveRecipient: async () => { resolved++; return null; } };
  assert.deepEqual((await mod.runHandoffPushes("org", deps)).map(row => row.status), ["email_or_bell", "suppressed"]);
  assert.deepEqual(await mod.runHandoffPushes("org", deps), []);
  assert.deepEqual(suppressed, ["approval"]);
  assert.deepEqual(email, ["tenant-recipient"]);
  assert.equal(resolved, 0);
  assert.equal(pushed, 0);
});

// Spec-Change: PLT-55 / G4: the messages somebody is waiting for go out through line-now.ts instead of the LINE-only worker.
// The tests below ask it for the same things: the list of kinds and persons, no text for anything else, the adopted words.
test("F14 B-137 P0.1 the runner's own discovery never touches a handoff row", async () => {
  const asked: string[] = [];
  const policy = { handoffTransaction: () => async (_: unknown, fn: (c: unknown) => unknown) => fn({ query: async (sql: string) => {
    asked.push(sql);
    if (sql.includes("allowed_contact_ids")) return rows([{ ids: ["00000000-0000-4000-8000-000000000001"] }]);
    if (sql.includes("app.line_now_due(")) return rows([{ due: false }]);
    return rows();
  } }) };
  const mod = load<typeof import("./line/push-runner")>("line/push-runner", { "./handoff-policy": policy, "./rent-pushes": {},
    "./line-now": load("line/line-now", { "./handoff-policy": policy }) });
  const run = await mod.runLinePushes({ env: { ...env, B137_LINE_PUSH_ENABLED: "true", LINE_LIVE_TRANSPORT: "true", LINE_PUSH_MONTHLY_LIMIT: "50" },
    transport: pushTransport, resolver: forbidden });
  assert.deepEqual(run.runners.find(r => r.runner === "handoff"), { runner: "handoff", skipped: "flag_off" });
  assert.ok(asked.some(sql => sql.includes("app.line_now_due(")));
  for (const sql of asked) assert.doesNotMatch(sql, /b120_pending|line_now_(?:close|next|prepare|start)/);
});

/** What the database would hand out for one message, and what the app does with it. */
async function sendNow(row: Record<string, unknown>, context: Record<string, unknown> | null, label: Record<string, unknown> = { name: "Fixture" }) {
  const calls: string[] = [], sent: string[] = [], claim = "30000000-0000-4000-8000-000000000003";
  const prepared = { state: "first", org_id: "org", recipient_id: "recipient", contact_id: "contact", link_id: "link", channel_id: "channel", sealed: null, ...row };
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.includes("app.line_now_of(")) return rows([{ claim_id: claim }]);
    if (sql.includes("app.line_now_prepare(")) return rows([prepared]);
    if (sql.includes("app.b120_context(")) { calls.push("context"); return rows([{ context: context && { claimId: claim, notificationId: "notice", contactId: "contact",
      channelId: "channel", linkId: "link", liffId: "1-synthetic", company: "Example Co", locale: "en", email: null, ...context } }]); }
    if (sql.includes("app.b129_handoff_labels(")) { calls.push("labels"); return rows([label]); }
    if (sql.includes("app.b120_withhold(")) { calls.push("withhold"); return rows(); }
    if (sql.includes("app.line_now_hold(")) { calls.push(`hold ${params[1]}`); return rows(); }
    if (sql.includes("app.line_now_start(")) { calls.push("start"); return rows([{ state: "go" }]); }
    if (sql.includes("app.line_now_answer(")) { calls.push(`answer ${params[2]}`); return rows(); }
    assert.fail("unexpected query of a message that is sent right after a save");
  };
  const mod = load<typeof import("./line/line-now")>("line/line-now", { ...workerMocks(query),
    "./liff-url": { ...await import("./line/liff-url"), linePushEntryOn: async () => ({ liffId: "1-synthetic", mode: "legacy" }) } });
  const saved = process.env.CONDOLA_SITE_URL;
  process.env.CONDOLA_SITE_URL = "https://staging.condola.app";
  try {
    const result = await mod.runLineNowFor("payment", claim, { deadline: Date.now() + 8000,
      env: { ...env, B137_LINE_PUSH_ENABLED: "true", LINE_LIVE_TRANSPORT: "true", LINE_PUSH_MONTHLY_LIMIT: "50", LINE_RECIPIENT_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") },
      resolver: async () => { calls.push("resolve"); return { to: target, identityPepper: "fixture" }; },
      transport: { push: forbidden, ask: async request => { calls.push("ask"); assert.equal(request.messages[0].type, "flex"); sent.push(pushText(request.messages[0]).split("\n")[0]); return "accepted"; } } });
    return { result, calls, sent };
  } finally { if (saved === undefined) delete process.env.CONDOLA_SITE_URL; else process.env.CONDOLA_SITE_URL = saved; }
}
// Whole addresses, as the database makes them: a message whose page LINE's entry doesn't know isn't sent.
const ID = "11111111-1111-4111-8111-111111111111";
const PAYMENT = { kind: "payment_confirmed", persona: "tenant" }, paid = { ...PAYMENT, vars: { month: "12", amount_minor: "100" }, destination: `/t/pay?lease=${ID}&payment=${ID}&month=2026-12` };

test("F14 B-137 P0.1 checks both row and context before rendering and sends only to the right person", async () => {
  // A kind or a person that isn't on the list: no text is made.
  for (const row of [{ ...PAYMENT, persona: "owner" }, { kind: "handover_published", persona: "tenant" }, { kind: "repair_approval_requested", persona: "owner" },
    { kind: "rent_due", persona: "vendor" }]) {
    assert.deepEqual(await sendNow(row, paid), { result: ["held"], calls: ["hold settings"], sent: [] }, JSON.stringify(row));
  }
  // The context is about something else than the row.
  for (const context of [{ ...paid, kind: "payment_rejected" }, { ...paid, persona: "vendor" }, { ...paid, claimId: "another" }, null]) {
    assert.deepEqual(await sendNow(PAYMENT, context), { result: ["ended"], calls: ["context", "withhold"], sent: [] }, JSON.stringify(context));
  }
  assert.deepEqual((await sendNow(PAYMENT, paid)).calls, ["context", "labels", "resolve", "start", "ask", "answer accepted"]);
});

test("F14 MED2 exactly seven kinds are sent right after a save, each to the person on the list, and handover never", async () => {
  const { SHARED_FIRST_RELEASE_LINE_EVENTS: list } = await import("./line/first-release-events");
  const sql = readFileSync("supabase/migrations/20261231235655_line_send_at_once.sql", "utf8");
  const body = sql.split("CREATE FUNCTION app.line_now_kind(")[1].split("$$;")[0];
  const now = body.match(/IN \(([^)]*)\)\s*THEN 'now'/)![1].split(",").map(kind => kind.trim().replaceAll("'", ""));
  assert.deepEqual(new Set(now), new Set(["payment_confirmed", "payment_rejected", "dispatch_assigned", "visit_proposed", "visit_agreed", "visit_agreed_in_slots", "vendor_time_confirmed"]));
  for (const kind of now) assert.ok(kind in list, `${kind} is on the list of the first release`);
  assert.equal("handover_published" in list, false);
});

test("F14 / F15 MED2 renders only matching claims with fixed payment and TEN-56 visit copy", async () => {
  const VISIT = { kind: "visit_proposed", persona: "tenant" }, visit = { ...VISIT, vars: { date: "2026-12-20", time: "14:00", item: "Private title" }, destination: `/t/repair?id=${ID}` };
  // Without a category there is only the tenant's own free text, and that never goes to LINE.
  assert.deepEqual(await sendNow(VISIT, visit, { name: "Fixture", item: null }), { result: ["ended"], calls: ["context", "labels", "withhold"], sent: [] });
  assert.deepEqual((await sendNow(VISIT, visit, { name: "Fixture", item: "plumbing" })).sent,
    ['Example Co\'s technician would like to come on December 20 at 14:00 to handle "漏水". Please confirm whether that works for you.']);
  assert.deepEqual((await sendNow({ ...PAYMENT, kind: "payment_rejected" }, { ...paid, kind: "payment_rejected" })).sent,
    ["Example Co couldn't confirm your payment report for December. Please check the reason."]);
  // Several months, or none that can be named.
  assert.deepEqual((await sendNow({ ...PAYMENT, kind: "payment_rejected" }, { ...paid, kind: "payment_rejected", vars: {} })).sent,
    ["Example Co couldn't confirm your payment report. Please check the reason."]);
  assert.deepEqual((await sendNow(PAYMENT, { ...paid, vars: { amount_minor: "200000" } })).sent, ["Example Co has confirmed your payment of NT$2,000."]);
  // OWN-38-AC6, AC9: the owner decided, in both languages; the company isn't named.
  for (const [locale, kind, vars, text] of [["zh-TW", "payment_confirmed", { month: "12", amount_minor: "200000" }, "屋主已確認你 12 月的繳款 NT$2,000。"],
    ["zh-TW", "payment_confirmed", { amount_minor: "200000" }, "屋主已確認你的繳款 NT$2,000。"], ["zh-TW", "payment_rejected", { month: "12" }, "屋主未能確認你 12 月的繳款回報，請查看原因。"],
    ["zh-TW", "payment_rejected", {}, "屋主未能確認你的繳款回報，請查看原因。"], ["en", "payment_confirmed", { month: "12", amount_minor: "200000" }, "The owner has confirmed your December payment of NT$2,000."],
    ["en", "payment_confirmed", { amount_minor: "200000" }, "The owner has confirmed your payment of NT$2,000."], ["en", "payment_rejected", { month: "12" }, "The owner couldn't confirm your payment report for December. Please check the reason."],
    ["en", "payment_rejected", {}, "The owner couldn't confirm your payment report. Please check the reason."]] as const)
    assert.deepEqual((await sendNow({ ...PAYMENT, kind }, { ...paid, kind, vars, locale, decidedByOwner: true })).sent, [text]);
});

test("F14 GAP3 stale-only orgs reach scoped settlement without mutating discovery or admitting stale sends", () => {
  const sql = readFileSync("supabase/migrations/20261231213000_f14_line_event_allowlist.sql", "utf8");
  const worker = readFileSync("src/server/line/handoff-pushes.ts", "utf8");
  const body = (name: string) => sql.split(`CREATE FUNCTION app.${name}(`)[1]?.split("AS $$")[1]?.split("$$;")[0] ?? "";
  const pending = body("f14_b120_pending");
  assert.match(pending, /app\.b120_repair_fresh\(e\) IS NOT TRUE AS stale/);
  assert.match(pending, /app\.b120_authorized[^\n]+ OR [a-z]+\.stale/);
  assert.doesNotMatch(pending, /UPDATE |INSERT |DELETE |app\.b120_pending\(/i);
  for (const field of ["d.claim_id", "d.recipient_id", "e.kind", "r.persona"])
    assert.ok(pending.includes(`CASE WHEN NOT f.stale THEN ${field} END`), `stale probe exposes ${field}`);
  assert.match(worker, /app\.f14_b120_pending\(\$1,\$2,\$3\) WHERE NOT stale/);
  const settle = body("b120_close_stale_repairs");
  assert.match(settle, /app\.b120_category_allowed[\s\S]*'suppressed_by_preference'[\s\S]*'repair_handoff_stale'/);
  assert.match(settle, /e\.kind=ANY\(p_kinds\)/);
  assert.match(settle, /p_allowed->>e\.kind=h\.persona/);
  assert.match(settle, /app\.b120_repair_fresh\(e\) IS NOT TRUE/);
  assert.match(settle, /FOR UPDATE OF x SKIP LOCKED/);
  assert.match(body("f14_suppress_handoff_queue"), /app\.b120_close_stale_repairs/);
  const line = body("b120_pending_line");
  assert.match(line, /app\.b120_close_stale_repairs\(p_org,p_allowed_kinds,p_allowed\)/);
  assert.match(line, /app\.b120_pending_line\(p_org,p_env_v2,p_allowed_kinds,p_limit\) WITH ORDINALITY/);
  assert.match(line, /p_allowed->>e\.kind=r\.persona[\s\S]+app\.f14_reservation_allowed[\s\S]+ORDER BY page\.ordinality/);
});

test("F14 vendor dispatch worker suppresses the source kind before selecting channel or dependency", async () => {
  let pending = true, suppressed = 0;
  const query = async (sql: string) => {
    if (sql.includes("b039_dispatch_push_enabled")) return rows([{ ok: true }]);
    if (sql.includes("FROM app.b039_dispatch_events e JOIN")) {
      if (!pending) return rows();
      pending = false;
      return rows([{ notification_id: "notice", claim_id: "claim", kind: "future_kind" }]);
    }
    if (sql.includes("f14_suppress_line_claim")) { suppressed++; return rows(); }
    assert.fail("F14 unexpected dispatch query");
  };
  const mod = load<typeof import("./line/dispatch-push")>("line/dispatch-push", workerMocks(query));
  const deps = { env, origin: "https://local.invalid", transport: pushTransport, resolveRecipient: forbidden };
  assert.equal((await mod.runVendorDispatchPushes("org", deps))[0].status, "suppressed");
  assert.deepEqual(await mod.runVendorDispatchPushes("org", deps), []);
  assert.equal(suppressed, 1);
});

test("B-039 AC16 fresh user-initiated replies are sent once including replay protection", async () => {
  const { createHmac } = await import("node:crypto");
  const seen = new Set<unknown>();
  const query = async (sql: string, params?: unknown[]) => {
    if (sql.includes("FROM public.line_channels")) return rows([{ messaging_channel_secret_ref: "fixture", line_provider_id: "provider" }]);
    if (sql.includes("b033_selected_channel")) return rows([{ id: channel }]);
    if (sql.includes("b033_webhook_record")) { const id = params?.[1], applied = !seen.has(id); seen.add(id); return rows([{ applied }]); }
    assert.fail("F14 unexpected webhook query");
  };
  const channel = ["00000000", "0000", "4000", "8000", "000000000001"].join("-");
  const org = ["00000000", "0000", "4000", "8000", "000000000002"].join("-");
  const mod = load<typeof import("./line/webhook")>("line/webhook", workerMocks(query));
  let replies = 0;
  const post = mod.createWebhookPost({ env, resolveSecret: async () => ({ secret: "fixture", identityPepper: "fixture", destination: "bot" }),
    transport: { reply: async () => { replies++; return { status: "accepted" }; } }, replyMessages: () => [{ type: "text", text: "local" }] });
  const body = JSON.stringify({ destination: "bot", events: ["message", "postback", "follow"].map(type => ({ webhookEventId: type, type, timestamp: 1, replyToken: type })) });
  const request = () => new Request(`https://local.invalid/?org=${org}&channel=${channel}`, { method: "POST", body,
    headers: { "x-line-signature": createHmac("sha256", "fixture").update(body).digest("base64") } });
  assert.equal((await post(request())).status, 200);
  assert.equal((await post(request())).status, 200);
  assert.equal(replies, 2, "B-039 AC16 Reply API must remain available and deduplicate replay");
});

test("F14 generic LINE adapter claim is terminal without an adapter call", async () => {
  let pending = true, suppressed = 0;
  const query = async (sql: string) => {
    if (sql.includes("set_config")) return rows();
    if (sql.includes("b028_delivery_claim")) {
      if (!pending) return rows();
      pending = false;
      return rows([{ attempt_id: "attempt", token: "fixture", source_kind: "future_kind", source_id: "source", recipient_key: "contact", attempt: 1 }]);
    }
    if (sql.includes("f14_suppress_delivery_attempt")) { suppressed++; return rows(); }
    assert.fail("F14 unexpected adapter query");
  };
  const mod = load<typeof import("./notification-delivery")>("notification-delivery", workerMocks(query));
  assert.equal(await mod.runDeliveryAttempts("org", { channel: "line", deliver: forbidden }, 2, { env }), 1);
  assert.equal(await mod.runDeliveryAttempts("org", { channel: "line", deliver: forbidden }, 2, { env }), 0);
  assert.equal(suppressed, 1);
});

const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);

test("F14 only the dedicated OPR caller and quota boundary select the OPR lane", () => {
  const allowed = new Set([
    "src/server/line/owner-payment-reminder-pushes.ts",
    "src/server/line/quota.ts",
  ]);
  const files = walk("src").filter(file => /\.[cm]?[jt]sx?$/.test(file) && !/\.(test|spec)\./.test(file) && !allowed.has(file));
  for (const file of files) {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      if (ts.isStringLiteralLike(node) && node.text === "opr") {
        const parent = node.parent;
        // The central policy defines the lane type and compares it when selecting the map.
        const policyDefinition = file === "src/server/line/first-release-events.ts" && (
          ts.isLiteralTypeNode(parent) || (ts.isBinaryExpression(parent)
            && parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
            && parent.left.getText(source) === "lane" && parent.right === node));
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        assert.ok(policyDefinition, `F14 OPR lane outside its authorized callers: ${file}:${line + 1}`);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
});

/** Detect the transport methods by their declarations as well as lexical receivers.
 * This catches renamed Pick<LineTransport, ...> parameters and bound method calls. */
test("F14 source scan every LINE push is gated and Reply API is restricted to webhook", () => {
  const files = [...walk("src"), ...walk("scripts")].filter(file => /\.[cm]?[jt]sx?$/.test(file) && !/\.(test|spec)\./.test(file));
  const config = ts.readConfigFile("tsconfig.json", ts.sys.readFile);
  const options = ts.parseJsonConfigFileContent(config.config, ts.sys, process.cwd()).options;
  const program = ts.createProgram(files, { ...options, allowJs: true }), checker = program.getTypeChecker();
  const transports: string[] = [], adapterCalls: string[] = [];
  function centralGuard(expression: ts.Expression): boolean {
    if (ts.isPrefixUnaryExpression(expression) && expression.operator === ts.SyntaxKind.ExclamationToken && ts.isCallExpression(expression.operand)) {
      let symbol = checker.getSymbolAtLocation(expression.operand.expression);
      if (symbol && (symbol.flags & ts.SymbolFlags.Alias)) symbol = checker.getAliasedSymbol(symbol);
      return symbol?.valueDeclaration?.getSourceFile().fileName.endsWith("/src/server/line/first-release-events.ts") === true;
    }
    return ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
      && centralGuard(expression.right);
  }
  function guarded(call: ts.Node, condition: string) {
    let current = call;
    while (current.parent) {
      const parent = current.parent;
      if (ts.isBlock(parent)) {
        const statement = current as ts.Statement;
        for (const previous of parent.statements.slice(0, parent.statements.indexOf(statement))) {
          if (ts.isIfStatement(previous) && previous.expression.getText() === condition && centralGuard(previous.expression)) {
            const then = previous.thenStatement;
            const statements = ts.isBlock(then) ? then.statements : [then];
            if (statements.some(node => ts.isReturnStatement(node) || ts.isContinueStatement(node))) return true;
          }
        }
      }
      if (ts.isFunctionLike(parent)) break;
      current = parent;
    }
    return false;
  }
  for (const file of files) {
    const source = program.getSourceFile(file)!;
    // Direct HTTP messaging endpoints cannot bypass the transport contract.
    assert.doesNotMatch(source.text, /\/v2\/bot\/message\/(?:push|reply|multicast|broadcast|narrowcast)/, file);
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node)) {
        const expression = node.expression;
        const declaration = checker.getResolvedSignature(node)?.declaration;
        const declaredAt = declaration?.getSourceFile().fileName.replaceAll("\\", "/");
        const method = declaration && (ts.isMethodSignature(declaration) || ts.isMethodDeclaration(declaration) || ts.isFunctionDeclaration(declaration))
          ? declaration.name?.getText() : undefined;
        const transportCall = declaredAt?.endsWith("/src/server/line/transport.ts")
          && (method === "push" || method === "ask" || method === "reply")
          || /(?:^|\.)transport\.(?:push|ask|reply)$/.test(expression.getText());
        if ((declaredAt?.endsWith("/src/server/line/transport.ts") && declaration && ts.isPropertySignature(declaration.parent)
            && declaration.parent.name.getText() === "submit")
            || expression.getText() === "prepared.submit") {
          assert.ok(file.endsWith("/quota.ts") && guarded(node, '!isFirstReleaseLineEvent(eventKind, req.persona, lane)'),
            `F14 unguarded prepared LINE push in ${file}`);
        }
        if (transportCall) {
          transports.push(`${file}#${expression.getText()}`);
          if (method === "reply" || expression.getText().endsWith(".reply")) {
            assert.equal(file, "src/server/line/webhook.ts", "B-039 AC16 Reply API outside the webhook");
          } else {
            assert.ok(file.endsWith("/quota.ts") && guarded(node, '!isFirstReleaseLineEvent(eventKind, req.persona, lane)'),
              `F14 unguarded LINE push in ${file}`);
          }
        }
        if (declaredAt?.endsWith("/src/server/notification-delivery.ts") && method === "deliver"
          || expression.getText() === "adapter.deliver") {
          adapterCalls.push(`${file}#${expression.getText()}`);
          assert.equal(file, "src/server/notification-delivery.ts", "F14 adapter call outside the gated runner");
          let owner: ts.Node | undefined = node.parent;
          while (owner && !ts.isFunctionDeclaration(owner)) owner = owner.parent;
          assert.ok(owner && ts.isFunctionDeclaration(owner) && owner.name?.text === "boundedDeliver");
        }
        if (expression.getText() === "boundedDeliver" && file === "src/server/notification-delivery.ts") {
          assert.ok(guarded(node, 'adapter.channel === "line" && !isFirstReleaseLineEvent(claim.source_kind, null)'),
            "F14 generic adapter must be gated before delivery");
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  // Spec-Change: PLT-55 / G4: the messages right after the save have their own question to LINE, askLineNow in quota.ts, behind the
  // same guard. The scan now also finds `ask`.
  assert.deepEqual(transports.sort(), ["src/server/line/quota.ts#transport.ask", "src/server/line/quota.ts#transport.push",
    "src/server/line/quota.ts#transport.push", "src/server/line/webhook.ts#deps.transport.reply"]);
  assert.deepEqual(adapterCalls, ["src/server/notification-delivery.ts#adapter.deliver"]);
});

test("F14 an approved persisted tenant repair event still goes through quota and settles", async () => {
  let calls = 0, settled = 0, preferenceChecks = 0;
  const query = async (sql: string, params?: unknown[]) => {
    if (sql.includes("AS eligible")) return rows([{ event_kind: "visit_proposed", enabled: true, eligible: true, fallback_ready: true,
      recipient_contact_id: "contact", link_id: "link", line_provider_id: "provider", provider_user_hash: providerUserHash("provider", target, "fixture") }]);
    if (sql.includes("b033_push_reservations") || sql.includes("b033_push_fallbacks") || sql.includes("pg_advisory_xact_lock")) return rows();
    if (sql.includes("app.b120_notification_allowed(")) {
      assert.deepEqual(params, [fixed.orgId, fixed.notificationId]);
      preferenceChecks++;
      return rows([{ allowed: true }]);
    }
    if (sql.includes("b033_push_reserve(")) return rows([{ status: "reserved", period_month: "2026-12-01", pushed_count: 0, reserved_count: 1 }]);
    if (sql.includes("b033_push_start")) return rows([{ state: "dispatching" }]);
    if (sql.includes("b033_push_settle")) { settled++; return rows([{ done: true }]); }
    if (sql.includes("INSERT INTO public.deliveries")) return rows();
    assert.fail("F14 approved event reached an unexpected query");
  };
  const mod = load<typeof import("./line/quota")>("line/quota", workerMocks(query));
  const outcome = await mod.dispatchLinePush(fixed, { push: async () => { calls++; return { status: "accepted" }; } }, env);
  assert.equal(outcome.status, "accepted");
  assert.equal(preferenceChecks, 1);
  assert.equal(calls, 1);
  assert.equal(settled, 1);
});

test("F14 expiry maintenance suppresses disallowed reservations before any LINE fallback", async () => {
  const operations: string[] = [];
  // Spec-Change: PLT-55 — the SQL gateways also keep `ticket_status`, for its Email; LINE itself refuses it.
  const { LINE_OR_EMAIL_EVENTS } = await import("./line/first-release-events");
  const query = async (sql: string, params?: unknown[]) => {
    if (sql.includes("set_config('app.f14_line_events'")) {
      assert.deepEqual(JSON.parse(String(params?.[0])), LINE_OR_EMAIL_EVENTS);
      operations.push("bind"); return rows();
    }
    if (sql.includes("set_config")) return rows();
    if (sql.includes("f14_suppress_expiring_pushes")) {
      const policy = JSON.parse(String(params?.[1]));
      assert.equal(policy.ticket_status, "tenant");
      assert.equal(Object.hasOwn(policy, "approval_requested"), false);
      assert.equal(Object.hasOwn(policy, "owner_receipt_confirmation_requested"), false);
      assert.equal(Object.hasOwn(policy, "owner_receipt_confirmation_reminder"), false);
      assert.deepEqual(policy, LINE_OR_EMAIL_EVENTS);
      operations.push("policy"); return rows();
    }
    if (sql.includes("b033_push_expire")) { operations.push("expire"); return rows([{ expired: 0 }]); }
    assert.fail("F14 unexpected expiry query");
  };
  const mod = load<typeof import("./line/quota")>("line/quota", workerMocks(query));
  assert.equal(await mod.expireLinePushes("org", env), 0);
  assert.deepEqual(operations, ["policy", "bind", "expire"]);
});

for (const source of ["b120_handoff", "line_notification"]) test(`F14 queued ${source} fallback for a denied kind is suppressed before provider start`, async () => {
  let pending = true, suppressed = 0;
  const query = async (sql: string) => {
    if (sql.includes("set_config")) return rows();
    if (sql.includes("b028_delivery_claim")) {
      if (!pending) return rows();
      pending = false;
      return rows([{ attempt_id: "attempt", token: "fixture", source_kind: source, source_id: "source", recipient_key: "contact", attempt: 1 }]);
    }
    if (sql.includes("f14_email_fallback_scope")) return rows([{ kind: "repair_approval_requested", personas: ["owner"] }]);
    if (sql.includes("f14_suppress_delivery_attempt")) { suppressed++; return rows(); }
    assert.fail("F14 fallback reached another gateway");
  };
  const mod = load<typeof import("./notification-delivery")>("notification-delivery", { ...workerMocks(query), "./line/config": { readLineConfig: () => ({ platformEnabled: false }) } });
  assert.equal(await mod.runDeliveryAttempts("org", { channel: "email", deliver: forbidden }, 2, { env }), 1);
  assert.equal(await mod.runDeliveryAttempts("org", { channel: "email", deliver: forbidden }, 2, { env }), 0);
  assert.equal(suppressed, 1);
});

test("F14 legacy in-app-only event cannot reach Email after handoff suppression", async () => {
  let calls = 0;
  const reasons: unknown[] = [];
  const query = async (sql: string, params?: unknown[]) => {
    if (sql.includes("set_config")) return rows();
    if (sql.includes("b028_delivery_claim")) return rows([{ attempt_id: "attempt", token: "fixture",
      source_kind: "b028_event", source_id: "event", recipient_key: "owner:contact", attempt: 1 }]);
    if (sql.includes("f14_email_fallback_scope")) return rows([{ kind: "repair_approval_requested", personas: ["owner"] }]);
    // B-120 no longer owns the Email once its delivery was suppressed.
    if (sql.includes("b120_legacy_email_allowed")) return rows([{ ok: true }]);
    if (sql.includes("f14_suppress_delivery_attempt")) { reasons.push(params?.[3]); return rows(); }
    return rows();
  };
  const mod = load<typeof import("./notification-delivery")>("notification-delivery", {
    ...workerMocks(query),
    "./line/config": { readLineConfig: () => ({ platformEnabled: false }) },
    "./b129-invitation-mail": { prepareInvitationMail: async () => ({ state: "not_applicable" }) },
  });
  await mod.runDeliveryAttempts("org", { channel: "email", deliver: async () => { calls++; return { result: "captured" }; } }, 1, { env });
  assert.equal(calls, 0, "F14 in-app-only legacy event reached Email adapter");
  assert.deepEqual(reasons, ["first_release_event_denied"]);
});

test("F14 legacy Email preference contract: independent events and opt-outs", async () => {
  const cases = [
    { kind: "payment_reversed", persona: "tenant", honoursPreference: false },
    { kind: "handover_published", persona: "tenant", honoursPreference: true },
    { kind: "report_version_recorded", persona: "owner", honoursPreference: true },
    { kind: "repair_emergency_notice", persona: "owner", honoursPreference: false },
  ];
  for (const { kind, persona, honoursPreference } of cases) {
    for (const enabled of [true, false]) {
      const preferenceSuppressed = honoursPreference && !enabled;
      let calls = 0;
      const reasons: unknown[] = [];
      const query = async (sql: string, params?: unknown[]) => {
        if (sql.includes("set_config")) return rows();
        if (sql.includes("b028_delivery_claim")) return rows([{ attempt_id: "attempt", token: "fixture",
          source_kind: "b028_event", source_id: "event", recipient_key: `${persona}:contact`, attempt: 1 }]);
        if (sql.includes("f14_email_fallback_scope")) return rows([{ kind, personas: [persona], preference_suppressed: preferenceSuppressed }]);
        if (sql.includes("b120_legacy_email_allowed")) return rows([{ ok: true }]);
        if (sql.includes("f14_suppress_delivery_attempt")) { reasons.push(params?.[3]); return rows(); }
        if (sql.includes("b028_delivery_complete")) return rows();
        if (sql.includes("b001s3a_generic_invite_suppressed")) return rows([{ suppressed: false }]);
        assert.fail("F14 unexpected legacy Email query");
      };
      const mod = load<typeof import("./notification-delivery")>("notification-delivery", {
        ...workerMocks(query), "./line/config": { readLineConfig: () => ({ platformEnabled: false }) },
        "./b129-invitation-mail": { prepareInvitationMail: async () => ({ state: "not_applicable" }) },
      });
      await mod.runDeliveryAttempts("org", { channel: "email", deliver: async () => { calls++; return { result: "captured" }; } }, 1, { env });
      assert.equal(calls, preferenceSuppressed ? 0 : 1, `${persona} ${kind} switch=${enabled}`);
      assert.deepEqual(reasons, preferenceSuppressed ? ["preference"] : []);
    }
  }
});

test("F14 legacy Email preference contract: kind/persona table matches the B-028 producer", async () => {
  const sql = readFileSync("supabase/migrations/20261107080000_b028_notification_event_producers.sql", "utf8");
  // Read the latest producer body, so a later replacement cannot silently
  // introduce a kind that the original migration did not account for.
  const definitions = readdirSync("supabase/migrations").filter(file => file.endsWith(".sql")).sort()
    .flatMap(file => [...readFileSync(path.join("supabase/migrations", file), "utf8")
      .matchAll(/CREATE (?:OR REPLACE )?FUNCTION app\.b028_produce_event\([\s\S]*?AS \$\$([\s\S]*?)END \$\$;/g)]);
  const producer = definitions.at(-1)?.[1];
  assert.ok(producer, "B-028 producer definition missing");
  const quoted = (value: string) => [...value.matchAll(/'([a-z_]+)'/g)].map(match => match[1]);
  // Derive kinds from the actual producer: literal assignments, payment status
  // expansion, and B-010 source kinds (which emit events but own their Email).
  const literalKinds = [...producer.matchAll(/v_kind:='([a-z_]+)';/g)].map(match => match[1]);
  const bills = quoted(producer.match(/e\.kind IN \(([^)]+)\)/)![1]);
  const payments = quoted(producer.match(/p\.status::text IN \(([^)]+)\)/)![1]).map(status => `payment_${status}`);
  assert.match(producer, /v_kind:=r\.kind;/);
  assert.match(producer, /v_kind:='payment_' \|\| r\.status;/);
  assert.match(producer, /IF v_family <> 'bill' AND app\.b028_events_flag/);
  assert.equal([...producer.matchAll(/v_kind\s*:=/g)].length, literalKinds.length + 2,
    "a new producer kind assignment needs explicit coverage");
  // Recipients are resolved by these family/kind branches in the producer.
  // Pin the persona expressions too, including the dynamic invitation kind.
  assert.match(producer, /i\.kind::text IN \('owner','tenant'\)/);
  assert.match(producer, /IF v_family='invite' THEN[\s\S]*?v_offset,v_offset \|\| ':'/);
  assert.match(producer, /ELSIF v_family IN \('payment','handover'\) THEN[\s\S]*?v_offset,'tenant','tenant:'/);
  assert.match(producer, /ELSIF v_family='report' OR v_kind IN \('repair_approval_requested','repair_emergency_notice'\) THEN[\s\S]*?v_offset,'owner','owner:'/);
  assert.match(producer, /ELSIF v_kind='repair_decision_recorded' THEN[\s\S]*?v_offset,'staff','staff:'/);
  const expected: Record<string, string[]> = {
    invite_issued: ["tenant", "owner"],
    rent_due: [], rent_overdue: [], rent_manual: [],
    payment_confirmed: ["tenant"], payment_rejected: ["tenant"], payment_reversed: ["tenant"],
    handover_published: ["tenant"], report_version_recorded: ["owner"],
    repair_approval_requested: [], repair_emergency_notice: ["owner"], repair_decision_recorded: ["staff"],
  };
  assert.deepEqual([...literalKinds, ...bills, ...payments].sort(), Object.keys(expected).sort());
  // The CHECK bounds all kinds, including any future producer not yet represented
  // by these three assignment forms. The table must account for every one.
  assert.deepEqual(quoted(sql.match(/kind text NOT NULL CHECK \(kind IN \(([^)]+)\)/)![1]).sort(), Object.keys(expected).sort());
  const { isLegacyEventEmail } = await import("./notification-delivery");
  assert.equal(typeof isLegacyEventEmail, "function");
  for (const [kind, allowed] of Object.entries(expected)) {
    for (const persona of ["tenant", "owner", "staff", "vendor", "unknown"]) {
      assert.equal(isLegacyEventEmail(kind, persona), allowed.includes(persona), `${kind}/${persona}`);
    }
  }
  assert.equal(isLegacyEventEmail("unknown", "tenant"), false);
});

test("F14 legacy Email preference contract: SQL switch split and terminal claims", () => {
  const sql = readFileSync("supabase/migrations/20261231213000_f14_line_event_allowlist.sql", "utf8");
  const scope = sql.split("CREATE FUNCTION app.f14_email_fallback_scope(")[1].split("$$;")[0];
  const preferenceCase = scope.split("SELECT e.kind,ARRAY[r.persona],")[1]?.split("FROM claim a")[0];
  assert.ok(preferenceCase);
  assert.doesNotMatch(preferenceCase, /payment_reversed|repair_emergency_notice|rent_manual/);
  assert.match(scope, /preference_suppressed boolean/);
  assert.match(preferenceCase, /WHEN \(e.kind='handover_published' AND r.persona='tenant'\) OR \(e.kind='report_version_recorded' AND r.persona='owner'\) THEN EXISTS/);
  assert.match(preferenceCase, /WHEN 'handover_published' THEN pref.handoff_action ELSE pref.handoff_result END/);
  assert.match(preferenceCase, /ELSE false END/);
  const manual = sql.split("CREATE OR REPLACE FUNCTION app.b028_claim_manual(")[1].split("END $$;")[0];
  assert.match(manual, /state='skipped'[\s\S]*?failure_code='preference'/);
  assert.match(manual, /state IN \('queued','failed'\)/);
  const suppress = sql.split("CREATE FUNCTION app.f14_suppress_delivery_attempt(")[1].split("END $$;")[0];
  assert.match(suppress, /WHEN p_reason='preference' THEN 'skipped'/);
});

test("F14 suppression SQL batches are bounded and legacy expiry filters the overflow", () => {
  const sql = readFileSync("supabase/migrations/20261231213000_f14_line_event_allowlist.sql", "utf8");
  const body = (name: string) => {
    const definition = sql.split(`FUNCTION app.${name}(`)[1];
    assert.ok(definition, name);
    return definition.split("AS $$")[1].split("END $$;")[0];
  };
  for (const [name, alias] of [
    ["f14_suppress_expiring_pushes", "z"],
    ["f14_suppress_repair_queue", "p"],
    ["f14_suppress_handoff_queue", "d"],
  ]) {
    const loop = body(name);
    assert.match(loop, new RegExp(`LIMIT 25 FOR UPDATE OF ${alias} SKIP LOCKED LOOP`),
      "F14 suppression batch has no bounded SKIP LOCKED selection");
    assert.match(loop, /pg_try_advisory_xact_lock/);
  }
  for (const name of ["b033_push_expire", "b038_repair_claim", "b120_expire"]) {
    const loop = body(name);
    assert.match(loop, /app\.f14_reservation_allowed\([\s\S]*?current_setting\('app\.f14_line_events',true\)[\s\S]*?LIMIT \d+ FOR UPDATE/,
      "F14 legacy expiry can still select denied rows awaiting suppression");
  }
});

test("F14 replacements retain the legacy gateway search path pins", () => {
  const sql = readFileSync("supabase/migrations/20261231213000_f14_line_event_allowlist.sql", "utf8");
  for (const [name, searchPath] of [
    ["b033_push_expire", "pg_catalog,public,app"],
    ["b038_repair_claim", "pg_catalog,public,app,pg_temp"],
    ["b120_expire", "pg_catalog,public,app"],
    ["b038_repair_claim_line", "pg_catalog,pg_temp"],
    ["b120_legacy_email_allowed", "pg_catalog,pg_temp"],
    ["b028_claim_manual", "pg_catalog,public,app"],
  ]) {
    const definition = sql.split(`CREATE OR REPLACE FUNCTION app.${name}(`)[1]?.split("AS $$")[0];
    assert.ok(definition, name);
    assert.match(definition.trimEnd(), new RegExp(`SECURITY DEFINER SET search_path=${searchPath}(?: SET |$)`),
      `F14 changed legacy gateway search_path for ${name}`);
  }
});

test("F14 scope failures are isolated in every suppression batch", () => {
  const sql = readFileSync("supabase/migrations/20261231213000_f14_line_event_allowlist.sql", "utf8");
  for (const name of ["f14_suppress_expiring_pushes", "f14_suppress_repair_queue", "f14_suppress_handoff_queue"]) {
    const body = sql.split(`CREATE FUNCTION app.${name}(`)[1].split("END $$;")[0];
    assert.match(body, /WHEN insufficient_privilege THEN\s+RAISE WARNING 'F14 suppression scope error';[\s\S]+?UPDATE [\s\S]+?CONTINUE;/,
      `F14 scope failure aborts suppression batch: ${name}`);
  }
});

test("F14 legacy LINE Email scope receives the central kind/persona policy", async () => {
  let policy: Record<string, string> | undefined;
  const query = async (sql: string, params?: unknown[]) => {
    if (sql.includes("set_config('app.f14_line_events'")) { policy = JSON.parse(String(params?.[0])); return rows(); }
    if (sql.includes("set_config")) return rows();
    if (sql.includes("b028_delivery_claim")) return rows([{ attempt_id: "attempt", token: "fixture", source_kind: "line_notification",
      source_id: "source", recipient_key: "contact:fixture", attempt: 1 }]);
    if (sql.includes("f14_email_fallback_scope")) {
      assert.equal(policy?.ticket_status, "tenant", "F14 fallback scope lacks the central persona policy");
      return rows();
    }
    if (sql.includes("f14_suppress_delivery_attempt")) return rows();
    assert.fail("F14 empty fallback scope reached another gateway");
  };
  const mod = load<typeof import("./notification-delivery")>("notification-delivery", {
    ...workerMocks(query), "./line/config": { readLineConfig: () => ({ platformEnabled: false }) },
  });
  assert.equal(await mod.runDeliveryAttempts("org", { channel: "email", deliver: forbidden }, 1, { env }), 1);
});

test("F14 / PLT-55 S8: independently queued scheduled Email still needs the exact scope and B-120 gate", async () => {
  const scenarios = [
    { kind: "rent_due", persona: "tenant", expected: "capture" },
    { kind: "rent_overdue", persona: "tenant", expected: "capture" },
    { kind: "rent_overdue", persona: "staff", expected: "capture" },
    { kind: "rent_due", persona: "tenant", policyOff: true, expected: "cancel" },
    { kind: "rent_due", persona: "tenant", noScope: true, expected: "deny" },
    { kind: "rent_due", persona: "tenant", key: "tenant:local", expected: "deny" },
    { kind: "rent_overdue", persona: "tenant", key: "staff:00000000-0000-4000-8000-000000000001", expected: "deny" },
    { kind: "rent_due", persona: "staff", expected: "deny" },
    { kind: "rent_due", persona: "owner", expected: "deny" },
    { kind: "rent_overdue", persona: "vendor", expected: "deny" },
    { kind: "rent_manual", persona: "tenant", expected: "deny" },
  ];
  for (const { kind, persona, policyOff, noScope, expected, key = `${persona}:00000000-0000-4000-8000-000000000001` } of scenarios) {
    const trace: string[] = [];
    let pending = true;
    const query = async (sql: string, params?: unknown[]) => {
      if (sql.includes("set_config")) {
        assert.doesNotMatch(sql, /app\.f14_line_events/);
        return rows();
      }
      if (sql.includes("b028_delivery_claim")) {
        if (!pending) return rows();
        pending = false;
        return rows([{ attempt_id: "attempt", token: "fixture", source_kind: "b028_event",
          source_id: "event", recipient_key: key, attempt: 1 }]);
      }
      if (sql.includes("f14_email_fallback_scope")) {
        trace.push("scope");
        return rows(noScope ? [] : [{ kind, personas: [persona], preference_suppressed: false }]);
      }
      if (sql.includes("b120_legacy_email_allowed")) {
        trace.push("policy");
        assert.deepEqual(params, ["org", "attempt", true]);
        return rows([{ ok: !policyOff }]);
      }
      if (sql.includes("b120_email_cancel") || sql.includes("f14_suppress_delivery_attempt")) {
        trace.push(String(params?.[3]));
        return rows();
      }
      if (sql.includes("b001s3a_generic_invite_suppressed")) return rows([{ suppressed: false }]);
      if (sql.includes("b028_delivery_complete")) { trace.push(String(params?.[2])); return rows(); }
      assert.fail("unexpected scheduled Email query");
    };
    const mod = load<typeof import("./notification-delivery")>("notification-delivery", {
      ...workerMocks(query), "./line/config": { readLineConfig: () => ({ platformEnabled: false }) },
      "./b129-invitation-mail": { prepareInvitationMail: async () => ({ state: "legacy" }) },
    });
    const email = mod.createCaptureAdapter("email");
    await mod.runDeliveryAttempts("org", email, 2, { env });
    assert.equal(await mod.runDeliveryAttempts("org", email, 2, { env }), 0);
    assert.deepEqual(email.captures.map(r => [r.sourceKind, r.sourceId, r.recipientKey]),
      expected === "capture" ? [["b028_event", "event", key]] : [], `S8 ${kind}/${persona}: ${expected}`);
    assert.deepEqual(trace, expected === "deny" ? ["scope", "first_release_event_denied"]
      : ["scope", "policy", expected === "cancel" ? "b120_policy_denied" : "captured"]);
  }
});
