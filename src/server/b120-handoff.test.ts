import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { b120Copy, b120Message, renderB120Copy } from "../i18n/b120-handoff";
import { renderToStaticMarkup } from "react-dom/server";
import { NotificationListV3 } from "../components/v3/notifications/notifications";
import { sessionLanding } from "./b064-notification-landing";
import type { CenterOpened } from "./notification-center";
import type { Session } from "./types";
import { handoffContent, handoffLiffUrl, runHandoffPushes, type HandoffContext } from "./line/handoff-pushes";
import { handoffReturnPath } from "./line/handoff-return";
import { returnPath } from "./line/login-token";
import { createCapturedLineTransport } from "./line/transport";
import { createCaptureAdapter, runDeliveryAttempts } from "./notification-delivery";
import { legacyLineAllowed } from "./line/handoff-policy";

const id = "11111111-1111-4111-8111-111111111111";
const ctx: HandoffContext = { kind: "handover_published", persona: "tenant", contactId: id, claimId: id,
 notificationId: id, channelId: null, linkId: null, liffId: null, email: "synthetic@example.invalid", locale: "zh-TW",
 company: "測試公司", vars: { phase: "move_in" }, destination: `/t/handover/${id}?phase=move_in&version=${id}` };
const sql = readFileSync("supabase/migrations/20261124160000_b120_handoff_notifications.sql", "utf8");

test("PLT-55 amendments 5/6: dispatch uniqueness belongs only to B120 rows", () => {
 assert.doesNotMatch(sql, /CREATE UNIQUE INDEX b120_center_legacy_job_once/);
 assert.match(sql, /CREATE UNIQUE INDEX b120_center_dispatch_once ON app\.b028_center_events\(org_id,job_id\) WHERE b120_dispatch_owned/);
 assert.match(sql, /b120_dispatch_owned boolean NOT NULL DEFAULT false/);
});

test("PLT-55 AC3 amendment 10: only approved copy, formal R16, gaps and en fail closed", () => {
 assert.equal(renderB120Copy("tenant_joined", "zh-TW", { tenant: "測試租客" }), "測試租客已加入");
 assert.equal(renderB120Copy("payment_report_edited", "zh-TW", {}), "租客已修改回報");
 assert.equal(renderB120Copy("payment_report_withdrawn", "zh-TW", {}), "租客已撤回回報");
 assert.equal(handoffContent(ctx)?.text, "測試公司已留下入住點交紀錄，請查看。");
 for (const kind of ["payment_rejected", "visit_agreed", "esign_sign_requested", "payment_report_submitted", "rent_due", "ticket_status", "approval_reminder_24h", "rescheduled"])
  assert.equal(renderB120Copy(kind, "zh-TW", {}), null, kind);
 for (const kind of Object.keys(b120Copy)) assert.equal(renderB120Copy(kind, "en", {}), null);
 assert.equal(renderB120Copy("handover_published", "zh-TW", { company: "x" }), null);
 assert.equal(renderB120Copy("tenant_joined", "zh-TW", { tenant: "x\nextra" }), null);
});

test("PLT-55 AC3 target survives LIFF; persona, duplicate query and redirect forgery denied", () => {
 const target = ctx.destination;
 assert.equal(handoffReturnPath("tenant", target), target);
 assert.equal(returnPath("tenant", target), target);
 assert.equal(new URL(handoffLiffUrl("test-liff", id, target)).searchParams.get("next"), target);
 for (const bad of ["//evil.test", "/t/pay?next=https://evil.test", target+"&version="+id, target+"#https://evil.test", target.replace("/t/", "/o/"), target+"&org="+id])
  assert.equal(handoffReturnPath("tenant", bad), null, bad);
 assert.equal(handoffReturnPath("owner", target), null);
});

function mockDb(t: TestContext, answer: (sql: string, args: unknown[]) => unknown[]) {
 t.mock.method(Client.prototype, "connect", async () => undefined);
 t.mock.method(Client.prototype, "end", async () => undefined);
 t.mock.method(Client.prototype, "query", async (query: string, args: unknown[] = []) => ({ rows: answer(query, args), rowCount: 1 }));
 t.mock.method(globalThis, "fetch", () => { throw new Error("B120 unexpected network"); });
}

test("PLT-55 AC2/5 amendment 6: flag OFF has zero LINE/resolver/Email calls", async t => {
 mockDb(t, () => []);
 const line = createCapturedLineTransport({ mode: "accepted" }); let resolved = 0;
 const result = await runHandoffPushes(id, { transport: line, resolveRecipient: async () => { resolved++; return null; }, env: { BRAND_V2: "true" } });
 assert.deepEqual(result, []); assert.equal(line.calls.length, 0); assert.equal(resolved, 0);
 const email = createCaptureAdapter("email"); assert.equal(await runDeliveryAttempts(id, email, 1), 0); assert.equal(email.captures.length, 0);
});
for (const env of [{ BRAND_V2: "true", LINE_PLATFORM_ENABLED: "false" }, { BRAND_V2: "true", LINE_PLATFORM_ENABLED: "true" }]) {
 test(`PLT-55 AC2 amendment 13: LINE ${env.LINE_PLATFORM_ENABLED}, no link -> direct B028 Email`, async t => {
  let emails = 0;
  mockDb(t, query => {
   if (query.includes("app.b120_pending")) return [{ claim_id: id, recipient_id: id }];
   if (query.includes("app.b120_context")) return [{ context: ctx }];
   if (query.includes("app.b120_email(")) emails++;
   return [];
  });
  const line = createCapturedLineTransport({ mode: "accepted" });
  await runHandoffPushes(id, { transport: line, resolveRecipient: async () => { throw new Error("no link"); }, env });
  assert.equal(emails, 1); assert.equal(line.calls.length, 0);
 });
}
for (const result of ["failed", "unknown"] as const) test(`PLT-55 AC6 amendment 3: ${result} Email makes exactly one provider call`, async t => {
 let claimed = false, started = false;
 mockDb(t, query => {
  if (query.includes("app.b028_delivery_claim")) { if (claimed) return []; claimed = true; return [{ attempt_id: id, token: "synthetic", source_kind: "b120_handoff", source_id: id, recipient_key: "handoff:"+id, attempt: 1 }]; }
  if (query.includes("app.b120_email_start")) { assert.equal(started, false); started = true; return [{ context: ctx }]; }
  return [];
 });
 let calls = 0;
 const adapter = { channel: "email" as const, async deliver() { assert.equal(started, true); calls++; return { result }; } };
 await runDeliveryAttempts(id, adapter, 3); await runDeliveryAttempts(id, adapter, 3);
 assert.equal(calls, 1);
});
test("PLT-55 AC2: revoked provider-start returns zero Email calls", async t => {
 mockDb(t, query => query.includes("app.b028_delivery_claim") ? [{ attempt_id: id, token: "synthetic", source_kind: "b120_handoff", source_id: id, recipient_key: "handoff:"+id, attempt: 1 }] : query.includes("app.b120_email_start") ? [{ context: null }] : []);
 const adapter = createCaptureAdapter("email"); await runDeliveryAttempts(id, adapter, 1);
 assert.equal(adapter.captures.length, 0);
});
test("amendment 1: brand lookup failure never assumes v2", async t => {
 mockDb(t, query => { if (query.includes("app.b120_brand")) throw new Error("unavailable"); return []; });
 assert.equal(await legacyLineAllowed(id, { BRAND_V2: "true" }), false);
});
test("PLT-55 migration guardrails: savepoints, source whitelists, live, one-attempt, actor, scoped staff", () => {
 assert.match(sql, /EXCEPTION WHEN query_canceled OR OTHERS THEN RAISE LOG 'b120_source_skip sqlstate=%',SQLSTATE/);
 assert.match(sql, /o.environment='live' AND o.live_org_id IS NULL/);
 assert.match(sql, /app\.b059_flag_on\(p_org\)/);
 assert.match(sql, /app\.b017_effective\(m.org_id,m.user_id\)/);
 assert.match(sql, /NOT app\.b056_member_paused\(m.org_id,m.user_id\)/);
 assert.match(sql, /m.user_id IS DISTINCT FROM actor/);
 assert.match(sql, /b120_provider_started_at IS NOT NULL/);
 assert.match(sql, /p_result='failed'[\s\S]*source_kind='b120_handoff'/);
 assert.doesNotMatch(sql, /CREATE (?:OR REPLACE )?FUNCTION app\.(?:b001|esign)/);
 assert.doesNotMatch(sql, /CREATE TRIGGER b120.*ON app\.b095_time_agreements/);
 assert.match(sql, /CREATE TRIGGER b120_binding AFTER INSERT ON app.unit_bindings/);
 assert.match(sql, /CREATE TRIGGER b120_invitation AFTER INSERT OR UPDATE OF status ON public.invitations/);
});

test('PLT-55 bell is separate from outbound admission and preserves the old Email lanes',()=>{
 const emit=sql.split('CREATE FUNCTION app.b120_emit(')[1].split('END $$;')[0];
 assert.match(emit,/app\.b120_flag\(p_org,'notification_center_v2'\)/);
 assert.match(emit,/WHERE r.event_id=e AND app\.b120_enabled\(p_org,p_env_v2\)/);
 assert.match(emit,/PERFORM app\.b120_bell_emit/);
 const claim=sql.split('CREATE OR REPLACE FUNCTION app.b028_delivery_claim(')[1].split('END $$;')[0];
 assert.doesNotMatch(claim,/a.source_kind='b028_event' AND app\.b120_legacy_allowed/);
 assert.match(claim,/a.source_kind='line_notification' AND app\.b120_legacy_allowed/);
 assert.match(sql,/CREATE FUNCTION app\.b120_flag/,'own registry: the B028 helper rejects foreign flag keys');
});

test('PLT-55 B064: approved sentence renders; handover open selects its phase and version',async()=>{
 const title=b120Message('handover_published','zh-TW',{company:'測試公司',phase:'move_out'});assert.ok(title);
 const opened:CenterOpened={item:{recipient_id:id,kind:'handover_published',occurred_at:'2026-11-24T12:00:00Z',read_at:null,place:'測試物件',unit_label:null,org_timezone:'Asia/Taipei',title},destination:{kind:'handover_out',ref:id,lease:id,unit:null,room:null,property:null,month:null}};
 const html=renderToStaticMarkup(NotificationListV3({page:{items:[opened.item],continuation:null},locale:'zh-TW',party:'t',action:'/t/notifications/open',now:new Date('2026-11-24T12:01:00Z'),empty:null}));
 assert.ok(html.includes('測試公司已留下退租點交紀錄，請查看。'));assert.ok(!html.includes('{phase}'));
 const landing=await sessionLanding({kind:'tenant',leaseId:id} as Session,opened,{billCursor:async()=>{throw new Error('not a money destination');}});
 const target=new URL(landing.location,'https://example.invalid');assert.equal(target.pathname,`/t/handover/${id}`);assert.equal(target.searchParams.get('phase'),'move_out');assert.equal(target.searchParams.get('version'),id);
 assert.equal(b120Message('handover_published','en',{company:'Synthetic',phase:'move_out'}),null);
});
