import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { buildStoredConsent } from "../consent";
import { createDirectResponder } from "./direct";
import type { DirectContext } from "./direct-store";
import { HELPER_AI_KEY } from "./helper/ai-call";
import { createDirectReplyTransport } from "./helper/reply-transport";
import { answerEvents, providerUserHash, type WebhookEvent } from "./webhook";

const env = { LINE_PLATFORM_ENABLED: "true", CONDOLA_ENV: "staging", [HELPER_AI_KEY]: "local-fixture" };
const channel = { channelId: "00000000-0000-4000-8000-000000000011", providerId: "local-provider", destination: "local-bot", identityPepper: "local-pepper" };
const userId = "U" + "a".repeat(32), org = "00000000-0000-4000-8000-000000000022";
const event = (over: Partial<WebhookEvent> = {}): WebhookEvent => ({ type: "message", webhookEventId: "event-one", timestamp: Date.now(),
  source: { type: "user", userId }, replyToken: "reply-one", message: { type: "text", text: "房租繳了嗎" }, ...over });
const person: DirectContext = { locale: "zh-TW", consent: buildStoredConsent("portal"), liffId: "1234567890-local",
  companies: 1, personas: ["tenant"], allThreads: true, orgId: null, threadFlags: null, threadGlobal: null };
const rent = "tenant.rent.state", paid = "tenant.payment.report", contact = "company.contact";
const repairs = ["tenant.repair.report", "tenant.repair.state", "tenant.repair.time"];
const base = "https://liff.line.me/1234567890-local?portal=tenant&next=%2Ft%2F";
const view = base + "pay", submit = view + "%3Freport%3D1", repair = base + "repair%3Fnew%3D1", send = base + "messages";
const expected = {
  "zh-TW": {
    a: "租客登入後，可查看應繳金額、繳款期限、匯款帳戶，以及繳款是否已確認。",
    b: "在這裡傳訊息不會送出繳款回報。租客請登入，填寫金額和匯款日期後送出。",
    c: "小幫手目前無法回覆，管理方也看不到這裡的訊息。租客請登入後查看繳款、回報已繳或報修。",
    d: "管理方看不到這裡的訊息。請登入後，到「訊息」傳送給管理方。",
    d2: "管理方看不到這裡的訊息，請直接與管理方聯絡。",
    labels: ["查看繳款", "回報已繳", "報修", "傳訊息"],
  },
  en: {
    a: "Tenants can sign in to see the amount due, the due date, the account to pay into and the payment status.",
    b: "A message here doesn't report a payment. Tenants: please sign in and submit the amount and the payment date.",
    c: "The assistant can't reply right now, and your property manager can't see messages sent here. Tenants can sign in to view payments, report a payment or report a repair.",
    d: "Your property manager can't see messages sent here. Please sign in and write to them under Messages.",
    d2: "The property manager can't see messages sent here. Please contact them directly.",
    labels: ["View payments", "Submit details", "Report a repair", "Send a message"],
  },
};
type Card = { type: string; altText: string; contents: { body: { contents: { text: string }[] }; footer: { contents: { action: object }[] } } };
type Options = { person?: Partial<DirectContext> | null; env?: Record<string, string | undefined>; down?: boolean; cap?: boolean; hang?: boolean;
  closed?: boolean; context?: () => Promise<DirectContext | null> };
function harness(wishes: string[], options: Options = {}) {
  const requests: string[] = [], purposes: string[] = [], logs: string[] = [], calls: string[][] = [], urls: string[] = [], hooks: string[] = [];
  const sent: { replyToken: string; messages: Card[] }[] = [], settings = { ...env, ...options.env };
  const responder = createDirectResponder({
    env: settings, log: code => logs.push(code),
    context: async (id, hash) => {
      calls.push([id, hash]);
      if (options.context) return options.context();
      return options.person === null ? null : { ...person, ...options.person };
    },
    spend: { reserve: async purpose => { purposes.push(purpose); return options.cap ? null : "booking"; }, settle: async () => {} },
    fetch: (async (_url: unknown, init: RequestInit) => {
      requests.push(String(init.body));
      if (options.hang) return new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("late"))));
      if (options.down) return Response.json({ type: "error", error: { type: "api_error", message: "private detail" } }, { status: 529 });
      return Response.json({ id: "local", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: "end_turn", stop_sequence: null,
        content: [{ type: "text", text: JSON.stringify({ wishes, paid: null, month: null, repair: null }) }], usage: { input_tokens: 900, output_tokens: 80 } });
    }) as typeof fetch,
  });
  const transport = createDirectReplyTransport({ env: settings, resolveAccessToken: async () => "local", enabled: async () => !options.closed,
    fetchImpl: (async (url: unknown, init: RequestInit) => {
      urls.push(String(url)); sent.push(JSON.parse(String(init.body))); return new Response(null, { status: 200 });
    }) as typeof fetch });
  const deps = { direct: { responder, transport }, transport: { reply: async () => { hooks.push("other"); return { status: "accepted" as const }; } },
    replyMessages: () => { hooks.push("hook"); return [{ type: "text" as const, text: "fixture" }]; } };
  const run = async (e = event(), fresh = true) => { await answerEvents([{ e, fresh }], channel, deps); assert.deepEqual(hooks, []); };
  function check(sentence: string, buttons: [string, string][] = []) {
    assert.deepEqual(urls, ["https://api.line.me/v2/bot/message/reply"]);
    assert.equal(sent[0].replyToken, "reply-one"); assert.equal(sent[0].messages.length, 1);
    const [message] = sent[0].messages;
    if (!buttons.length) return assert.deepEqual(message, { type: "text", text: sentence });
    assert.equal(message.type, "flex"); assert.equal(message.altText, sentence);
    assert.deepEqual(message.contents.body.contents.map(one => one.text), [sentence]);
    assert.deepEqual(message.contents.footer.contents.map(one => one.action), buttons.map(([label, uri]) => ({ type: "uri", label, uri })));
  }
  return { deps, run, check, sent, requests, logs, purposes, calls, hooks };
}

for (const locale of ["zh-TW", "en"] as const) test("ASSISTANT one sentence and the exact tenant links in " + locale, async () => {
  const { a, b, c, d, d2, labels: [v, s, r, m] } = expected[locale];
  const ask = async (wishes: string[], over: Partial<DirectContext> = {}, down = false) => {
    const h = harness(wishes, { person: { locale, ...over }, down }); await h.run();
    assert.deepEqual([...new Set(h.purposes)], ["direct"]); assert.equal(h.requests.length, down ? 2 : 1); return h.check;
  };
  (await ask([rent]))(a, [[v, view]]);
  (await ask([paid]))(b, [[s, submit]]);
  (await ask([contact]))(d, [[m, send]]);
  (await ask([contact], { personas: ["owner"] }))(d2);
  (await ask([], {}, true))(c, [[v, view], [s, submit], [r, repair]]);
  (await ask([paid, rent]))(b, [[s, submit]]);
  (await ask([repairs[0], rent]))(a, [[v, view]]);
  (await ask([contact, paid], { companies: 2 }))(d2);
});

test("ASSISTANT only one tenant company with a box on every current lease gets Messages", async () => {
  const create = { orgId: org, allThreads: false, threadFlags: { tenant_thread_create: true }, threadGlobal: { enabled: true, allowed_org_ids: [org] } };
  const h = harness([contact], { person: create }); await h.run(); h.check(expected["zh-TW"].d, [["傳訊息", send]]);
  for (const change of [{ allThreads: null }, { threadFlags: {} }, { threadGlobal: { enabled: "true", allowed_org_ids: [org] } },
    { threadGlobal: { enabled: true, allowed_org_ids: ["elsewhere"] } }, { personas: ["tenant", "owner"] }, { personas: ["vendor"] }, { companies: 2 }]) {
    const no = harness([contact], { person: { ...create, ...change } }); await no.run(); no.check(expected["zh-TW"].d2);
  }
});

test("ASSISTANT only cleaned words go to the reader, with all tenant abilities for every persona", async () => {
  for (const role of ["owner", "vendor", "tenant"]) {
    const h = harness([rent], { person: { locale: null, personas: [role], orgId: org } });
    await h.run(event({ message: { type: "text", text: `我叫林大文，星雲路123號，Zuzu Homes，星芽物業有限公司，${userId}，房租匯了 45231` } }));
    h.check(expected["zh-TW"].a, [["查看繳款", view]]);
    const hash = providerUserHash(channel.providerId, userId, channel.identityPepper);
    assert.deepEqual(h.calls, [[channel.channelId, hash]]); assert.equal(h.requests.length, 1);
    const body = h.requests[0];
    for (const value of [...Object.values(channel), hash, org, userId, "event-one", "reply-one", person.liffId!, "林大文", "星雲", "123號", "Zuzu", "Homes", "星芽", "45231"])
      assert.ok(!body.includes(value), value);
    assert.match(body, /房租匯了/);
    assert.deepEqual(JSON.parse(body).output_config.format.schema.properties.wishes.items.enum, [rent, paid, ...repairs, contact]);
    assert.deepEqual(h.logs, []);
  }
});

test("ASSISTANT no reply for repairs, none or held", async () => {
  for (const wishes of [[], ...repairs.map(name => [name]), repairs.slice(1)]) {
    const h = harness(wishes); await h.run(); assert.equal(h.requests.length, 1); assert.deepEqual(h.sent, []);
  }
  const held = harness([rent]); await held.run(event({ message: { type: "text", text: "我不在也可以進來" } }));
  assert.deepEqual([held.requests, held.sent], [[], []]);
});

test("ASSISTANT only fresh personal text in staging reaches the gateway", async () => {
  const h = harness([rent]);
  for (const type of ["sticker", "image", "file", "location", "audio", "video"]) await h.run(event({ message: { type, text: "fixture" } }));
  for (const type of ["postback", "follow", "unfollow", "messageEdited"]) await h.run(event({ type }));
  for (const type of ["room", "group", "unknown", undefined]) await h.run(event({ source: { type, userId } }));
  await h.run(event(), false); await h.run(event({ deliveryContext: { isRedelivery: true } }));
  await h.run(event({ replyToken: undefined })); await h.run(event({ source: { type: "user" } }));
  assert.deepEqual([h.calls, h.purposes, h.requests, h.sent], [[], [], [], []]);
  for (const env of [{ CONDOLA_ENV: "production" }, { CONDOLA_ENV: "production", OWNER_GROUP_LIVE: "true", LINE_GROUP_CLEAN_UP: "true", LINE_RECIPIENT_ENCRYPTION_KEY: randomBytes(32).toString("base64") }, { CONDOLA_ENV: "staging " }, { LINE_PLATFORM_ENABLED: "false" }]) {
    const off = harness([rent], { env }); await off.run(); assert.deepEqual([off.calls, off.requests, off.sent], [[], [], []]);
  }
});

test("ASSISTANT no binding, identity or company approval, current consent or LIFF means no model and no reply", async () => {
  for (const denied of [null, { consent: null }, { consent: { ...buildStoredConsent("signup"), terms_version: "2020-01-01" } }, { liffId: null }, { liffId: "bad" }]) {
    const h = harness([contact], { person: denied }); await h.run();
    assert.equal(h.calls.length, 1); assert.deepEqual([h.purposes, h.requests, h.sent], [[], [], []]);
    assert.deepEqual(h.logs, denied && "liffId" in denied ? ["no_link"] : []);
  }
  const closed = harness([rent], { closed: true }); await closed.run(); assert.deepEqual(closed.sent, []);
});

test("ASSISTANT the reply endpoint checks staging and both switches at send time", async () => {
  let reads = 0, sends = 0;
  for (const settings of [{ ...env, CONDOLA_ENV: "production" }, { ...env, CONDOLA_ENV: "production", OWNER_GROUP_LIVE: "true", LINE_GROUP_CLEAN_UP: "true", LINE_RECIPIENT_ENCRYPTION_KEY: randomBytes(32).toString("base64") }, { ...env, LINE_PLATFORM_ENABLED: "false" }, { ...env }]) {
    const transport = createDirectReplyTransport({ env: settings, enabled: async () => false,
      resolveAccessToken: async () => { reads++; return "local"; }, fetchImpl: async () => { sends++; return new Response(); } });
    assert.deepEqual(Object.keys(transport), ["reply"]);
    assert.deepEqual(await transport.reply("fixture", [{ type: "text", text: "fixture" }], channel.channelId), { status: "failed" });
  }
  assert.equal(reads, 1); assert.equal(sends, 0);
  let tries = 0;
  const again = createDirectReplyTransport({ env, enabled: async () => { throw new Error("private detail"); }, resolveAccessToken: async () => { tries++; if (tries === 1) throw new Error("dropped"); return "local"; },
    fetchImpl: async () => { sends++; return new Response(); } });
  assert.deepEqual(await again.reply("fixture", [{ type: "text", text: "fixture" }], channel.channelId), { status: "failed" }); assert.deepEqual([tries, sends], [2, 0], "a switch that can't be read is off");
});

test("ASSISTANT the shared deadline, a slow answer and a full counter all give the three buttons", async () => {
  const h = harness([], { cap: true }); await h.run();
  h.check(expected["zh-TW"].c, [["查看繳款", view], ["回報已繳", submit], ["報修", repair]]);
  assert.deepEqual(h.requests, []); assert.deepEqual(h.logs, ["cap_or_closed"]);
  const slow = harness([rent], { hang: true });
  for (const left of [-1, 1, 350]) {
    const answer = await slow.deps.direct.responder.answer(event(), channel, true, performance.now() + left);
    assert.deepEqual(answer.messages, h.sent[0].messages);
  }
  assert.deepEqual(slow.purposes, ["direct"]);
  const deadlines: (number | undefined)[] = [], { responder } = h.deps.direct, before = performance.now();
  await answerEvents([event(), event()].map(e => ({ e, fresh: true })), channel, { ...h.deps, direct: { ...h.deps.direct,
    responder: { answer: async (e, ch, fresh, until) => { deadlines.push(until); return responder.answer(e, ch, fresh, until); } } } });
  assert.equal(deadlines.length, 2); assert.equal(deadlines[0], deadlines[1]); assert.ok(deadlines[0]! >= before + 15_000);
});

test("ASSISTANT a group in the same delivery is read before the messages of single people", async () => {
  const order: string[] = [], h = harness([rent]);
  const say = (name: string) => ({ answer: async (e: WebhookEvent) => { order.push(name + e.webhookEventId); return { messages: [] }; } });
  await answerEvents([event({ webhookEventId: "1" }), event({ webhookEventId: "2", source: { type: "group", userId } }), event({ webhookEventId: "3" })]
    .map(e => ({ e, fresh: true })), channel, { ...h.deps, helper: say("group ") as never, direct: { ...h.deps.direct, responder: say("one ") } });
  assert.deepEqual(order, ["group 2", "one 1", "one 3"]);
});

test("ASSISTANT the signed delivery returns 200 while the next event waits for its answer", { timeout: 5000 }, async () => {
  const ts = await import("typescript"), here = createRequire(import.meta.url), exports: Record<string, unknown> = {};
  const code = ts.transpileModule(readFileSync("src/server/line/webhook.ts", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const db = { query: async () => ({ rows: [{ id: channel.channelId, line_provider_id: channel.providerId, messaging_channel_secret_ref: "fixture", applied: true }] }) };
  new Function("require", "exports", code)((name: string) => name === "../db" ? { svc: (_: unknown, run: (client: typeof db) => unknown) => run(db) }
    : name === "./recipient" ? { rememberVerifiedRecipientOn: async () => 0 } : here(name), exports);
  const workers = globalThis as Record<symbol, unknown>, key = Symbol.for("__cloudflare-context__"), previous = workers[key], work: Promise<unknown>[] = [];
  let release!: () => void, first = true;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const h = harness([rent], { context: async () => { if (first) { first = false; throw new Error("private detail"); } await wait; return person; } });
  const secret = "local-fixture", body = JSON.stringify({ destination: channel.destination, events: [event({ webhookEventId: "other", replyToken: "other" }), event()] });
  const post = (exports.createWebhookPost as typeof import("./webhook").createWebhookPost)({ ...h.deps, env, resolveSecret: async () => ({ ...channel, secret }) });
  try {
    workers[key] = { ctx: { waitUntil: (task: Promise<unknown>) => work.push(task) } };
    const response = await post(new Request(`https://local.test/api/line/webhook?org=${org}&channel=${channel.channelId}`, {
      method: "POST", headers: { "x-line-signature": createHmac("sha256", secret).update(body).digest("base64") }, body }));
    assert.equal(response.status, 200); assert.equal(work.length, 1); assert.deepEqual(h.sent, []);
    release(); await Promise.all(work);
    h.check(expected["zh-TW"].a, [["查看繳款", view]]); assert.deepEqual(h.hooks, []); assert.equal(h.requests.length, 1);
  } finally { release(); if (previous === undefined) delete workers[key]; else workers[key] = previous; }
});
