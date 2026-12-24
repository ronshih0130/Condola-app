import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { ownerReminderPropertyLabel, runOwnerPaymentReminderPushes } from "./line/owner-payment-reminder-pushes";
import { createLiveLineTransport } from "./line/live-transport";
import { providerUserHash } from "./line/identity-hash";
import { submitOwnerReminderPush } from "./line/quota";

const sql = readFileSync(new URL("../../supabase/migrations/20261231184000_owner_payment_reminders.sql", import.meta.url), "utf8");

test("OPR-AC2 SQL uses elapsed hours and only two stable logical stages", () => {
  assert.match(sql, /stage IN \('reported','day3'\)/);
  assert.match(sql, /UNIQUE\(org_id,report_id,stage\)/);
  assert.match(sql, /reported\+interval '72 hours'/);
  assert.match(sql, /now_at<r.due_at/);
  assert.match(sql, /now_at>=r.reported_at\+interval '72 hours'/);
  assert.doesNotMatch(sql, /interval '3 days'|\bcurrent_date\b/i);
});

test("OPR-AC5 claimed stage requires reconciliation before retry", () => {
  assert.match(sql, /r.state<>'pending'/);
  assert.match(sql, /FOR UPDATE SKIP LOCKED/);
  assert.match(sql, /p_outcome='pre_send_failure' THEN clock_timestamp\(\)\+interval '5 minutes'/);
  assert.match(sql, /q.claim_id=p_claim AND q.state='claimed'/);
});

test("OPR-AC1/AC2 F15: use only a safe property display label", () => {
  assert.equal(ownerReminderPropertyLabel("  Synthetic 5F  "), "Synthetic 5F");
  assert.equal(ownerReminderPropertyLabel("測試公寓 3G"), "測試公寓 3G");
  for (const label of ["Synthetic 000000", "Synthetic A123456789", "Synthetic a223456789",
    "Synthetic person@example.invalid", "Synthetic ０９００００００００", "Synthetic 0900-000-000",
    "Synthetic 000\u200b000", "Synthetic\nproperty", "Synthetic {month}", "https://example.invalid", " "]) {
    assert.equal(ownerReminderPropertyLabel(label), null, "OPR_UNSAFE_PROPERTY: unsafe label must be suppressed");
  }
});

test("PLT-55 the usual ways to write a road with a number, and the usual links, stay out of a message; a building's name stays in", () => {
  for (const label of ["信義路五段七號三樓", "信義路五段", "中山北路二段 12 號", "民生街八巷", "市民大道三段", "和平東路１００", "十二巷之家", "光復大樓 3樓",
    "12 Main Street", "Xinyi Rd 5", "example.com/x", "https://example.com", "www.example", "example．com", "Synthetic home.example.tw", "a.b/c", "lin.ee/abc", "加入 lin.ee", "line://ti/p/x", "LINE:ti", "12 Main Ln", "5 Shifu Drive", "老街一號", "光復大樓 3楼"]) {
    assert.equal(ownerReminderPropertyLabel(label), null, label);
  }
  for (const label of ["光復大樓 3F", "信義松仁", "五路財神大樓", "路易十六", "三民大樓 A 棟", "第一街區", "一品院 12F", "St. Mary 3F", "Main Street Lofts", "No.12 B", "段家大院"]) {
    assert.equal(ownerReminderPropertyLabel(label), label, label);
  }
});

test("PLT-55 one real address (the Taipei City Hall's) stays out in each of these ways to write it; its road alone is a name", () => {
  for (const label of ["臺北市信義區市府路1號", "台北市市府路１號", "市府路 1 號", "市府路1號3樓", "市府路1號之2", "市府路1-1號", "市府路 1", "市府路1F", "市府路，1號", "市府路·1", "市府路(1)", "市府路：1", "市府路/1", "市府路 #1", "市府路No.1", "市府路 no 1", "市府路第1號",
    "市府路 B1", "市府路1号", "市府路一号", "市府路門牌1", "市府路臨1", "市府路附 1", "市府路之1", "市府路一號", "市府路壹號", "市府路 第一號", "市府路\u30001號", "市府路 1 號（市政大樓）", "市政大樓 市府路1號", "市政大樓 1號", "1 Shifu Road, Taipei", "No. 1, Shifu Rd.", "Shifu Rd No 1"]) {
    assert.equal(ownerReminderPropertyLabel(label), null, label);
  }
  for (const label of ["市政大樓", "市府路", "市府路公寓 3A", "Skyline: A", "Online 3"]) assert.equal(ownerReminderPropertyLabel(label), label, label);
});

test("OPR-AC1/AC2 F15: reject address-like display labels", () => {
  for (const label of ["信義路五段7號3樓", "7號", "大安街１２", "２樓花園", "5巷", "3弄"]) {
    assert.equal(ownerReminderPropertyLabel(label), null, "OPR_ADDRESS_LABEL: address-like label must be suppressed");
  }
  assert.equal(ownerReminderPropertyLabel("信義大樓"), "信義大樓");
  assert.equal(ownerReminderPropertyLabel("測試公寓 3G"), "測試公寓 3G");
});

test("OPR-AC5 / F14: the send migration pins the 3A finish gateway and preserves outstanding holds", () => {
  const send = readFileSync(new URL("../../supabase/migrations/20261231216000_owner_payment_reminder_send.sql", import.meta.url), "utf8");
  const original = sql.split("CREATE FUNCTION app.owner_payment_reminder_finish(")[1].split("AS $$")[1].split("$$;")[0];
  const hash = createHash("md5").update(original).digest("hex");
  assert.ok(send.split("END $preflight$;")[0].includes(`IS DISTINCT FROM '${hash}'`));
  assert.match(send, /IF p_outcome='first_release_event_denied' AND r.line_quota_claim_id IS NOT NULL THEN RETURN false/);
});

test("OPR-AC5: the settle-once migration pins the 216000 finish body it replaces", () => {
  const send = readFileSync(new URL("../../supabase/migrations/20261231216000_owner_payment_reminder_send.sql", import.meta.url), "utf8");
  const once = readFileSync(new URL("../../supabase/migrations/20261231220000_owner_payment_reminder_settle_once.sql", import.meta.url), "utf8");
  const prior = send.split("CREATE OR REPLACE FUNCTION app.owner_payment_reminder_finish(")[1].split("AS $$")[1].split("$$;")[0];
  const hash = createHash("md5").update(prior).digest("hex");
  assert.ok(once.split("END $preflight$;")[0].includes(`IS DISTINCT FROM '${hash}'`), "preflight must pin the exact 216000 finish body");
  const body = once.split("AS $$")[1].split("$$;")[0];
  assert.equal((body.match(/IF NOT FOUND THEN RAISE EXCEPTION 'owner reminder hold missing after settlement'/g) ?? []).length, 1);
});

test("OPR-AC1,2 / F14: the final guard admits both owner stages for prepared and direct pushes", async () => {
  const request = { channelId: "channel", to: "fixture", messages: [], headers: { "X-Line-Retry-Key": "stage" } };
  let calls = 0;
  const push = async () => { calls++; return { status: "accepted" as const }; };
  for (const kind of ["owner_receipt_confirmation_requested", "owner_receipt_confirmation_reminder"]) {
    assert.deepEqual(await submitOwnerReminderPush({ push }, request, kind), { status: "accepted" });
    assert.deepEqual(await submitOwnerReminderPush({ push }, request, kind, { status: "ready", submit: push }), { status: "accepted" });
  }
  assert.equal(calls, 4);
});

test("OPR-AC1,2 / F14: the final guard denies unlisted or wrong-persona owner events", async () => {
  const request = { channelId: "channel", to: "fixture", messages: [], headers: { "X-Line-Retry-Key": "stage" } };
  let calls = 0;
  const push = async () => { calls++; return { status: "accepted" as const }; };
  for (const kind of ["repair_approval_requested", "payment_confirmed", null]) {
    assert.deepEqual(await submitOwnerReminderPush({ push }, request, kind), { status: "suppressed" });
    assert.deepEqual(await submitOwnerReminderPush({ push }, request, kind, { status: "ready", submit: push }), { status: "suppressed" });
  }
  assert.equal(calls, 0);
});

for (const [scenario, expected, expectedResult, http] of [
  ["credential failure", "pre_send_failure", "retry", false],
  ["switch off", "suppressed", "suppressed", false],
  [429, "pre_send_failure", "retry", true],
  [503, "pre_send_failure", "retry", true],
  ["timeout", "unknown", "unknown", true],
  [200, "delivered", "sent", true],
] as const) {
  test(`OPR-AC5: runner records ${expected} for ${scenario} with the proper reservation order`, async t => {
    const env = { B137_LINE_PUSH_ENABLED: "true", LINE_PLATFORM_ENABLED: "true", LINE_LIVE_TRANSPORT: "true", LINE_PUSH_QUOTA_GUARD: "true", LINE_PUSH_MONTHLY_LIMIT: "50" };
    const claim = { stage_id: "stage", payment_id: "payment", owner_contact_id: "owner", claim_id: "claim", stage: "reported" };
    const to = "U" + "a".repeat(32), identityPepper = "synthetic-pepper";
    const context = { status: "ready", contactId: "owner", stage: "reported", channelId: "channel", linkId: "link",
      providerId: "provider", providerHash: providerUserHash("provider", to, identityPepper), propertyLabel: "測試公寓", month: 12, amountMinor: "10000" };
    const events: string[] = [];
    t.mock.method(Client.prototype, "connect", async () => {});
    t.mock.method(Client.prototype, "end", async () => {});
    t.mock.method(Client.prototype, "query", async (query: string, args: unknown[]) => {
      if (query.includes("owner_payment_reminder_line_due")) return { rows: [{ id: claim.stage_id }] };
      if (query.includes("owner_payment_reminder_line_reconcile")) return { rows: [{ done: false }] };
      if (query.includes("owner_payment_reminder_claim")) return { rows: [claim] };
      if (query.includes("owner_payment_reminder_line_context")) return { rows: [{ context }] };
      if (query.includes("owner_payment_reminder_line_reserve")) {
        events.push("reserve");
        return { rows: [{ status: "reserved" }] };
      }
      if (query.includes("owner_payment_reminder_finish")) {
        events.push(String(args[3]));
        return { rows: [{ ok: true }] };
      }
      return { rows: [] };
    });
    const transport = createLiveLineTransport({ env, timeoutMs: 10,
      resolveAccessToken() {
        events.push("credentials");
        if (scenario === "credential failure") throw new Error("synthetic credentials unavailable");
        if (scenario === "switch off") env.LINE_LIVE_TRANSPORT = "false";
        return "synthetic-token";
      },
      async fetchImpl(_url, init) {
        events.push("http");
        assert.equal(new Headers(init?.headers).get("X-Line-Retry-Key"), claim.stage_id);
        if (scenario === "timeout") return new Promise<never>(() => {});
        return new Response(null, { status: typeof scenario === "number" ? scenario : 200 });
      },
    });
    const result = await runOwnerPaymentReminderPushes("org", { env, transport, origin: "https://staging.condola.app",
      resolveRecipient: async () => ({ to, identityPepper }), limit: 1, deadline: Date.now() + 1000 });
    assert.deepEqual(events, http ? ["credentials", "reserve", "http", expected] : ["credentials", expected],
      "OPR_RUNNER_OUTCOME: reservation or settlement order is wrong");
    assert.deepEqual(result, { claimed: 1, results: [expectedResult] });
  });
}
