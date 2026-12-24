import assert from "node:assert/strict";
import { inspect } from "node:util";
import test, { type TestContext } from "node:test";
import { Client } from "pg";
import { lineNowHold, lineNowOrigin, runLineNow, runLineNowFor } from "./line-now";
import { createLiveLineTransport } from "./live-transport";
import { openButtonMessage } from "./open-button";
import { openRequest, sealRequest } from "./sealed-request";
import type { LineAnswer, PushRequest } from "./transport";

const claim = "30000000-0000-4000-8000-000000000003", other = "30000000-0000-4000-8000-000000000004";
const to = `U${"a".repeat(32)}`;
const key = Buffer.alloc(32, 7).toString("base64");
const ready = { LINE_PLATFORM_ENABLED: "true", B137_LINE_PUSH_ENABLED: "true", LINE_LIVE_TRANSPORT: "true", LINE_PUSH_QUOTA_GUARD: "true",
  LINE_PUSH_MONTHLY_LIMIT: "50", CONDOLA_SITE_URL: "https://staging.condola.app", CONDOLA_ENV: "staging", LINE_RECIPIENT_ENCRYPTION_KEY: key };

function environment(t: TestContext, env: Record<string, string | undefined>) {
  const saved = process.env;
  process.env = { ...saved, ...env } as NodeJS.ProcessEnv;
  for (const [name, value] of Object.entries(env)) if (value === undefined) delete process.env[name];
  t.after(() => { process.env = saved; });
}

test("PLT-55 C13 what was sent comes back exactly, for this message only and with this key only", async () => {
  const request = { to, message: openButtonMessage("王小明，您好", "zh-TW", "https://liff.line.me/1-a?x=1") }, sealed = await sealRequest(claim, request, ready);
  assert.ok(sealed);
  assert.match(sealed, /^v1:[A-Za-z0-9_-]{40,16000}$/); // What app.line_now_texts takes.
  assert.deepEqual(await openRequest(claim, sealed, ready), request);
  assert.notEqual(await sealRequest(claim, request, ready), sealed);
  assert.equal(await openRequest(other, sealed, ready), null);
  assert.equal(await openRequest(claim, sealed, { LINE_RECIPIENT_ENCRYPTION_KEY: Buffer.alloc(32, 8).toString("base64") }), null);
  for (const broken of ["", "v1:", sealed.slice(0, -2), sealed.replace("v1:", "v2:")]) assert.equal(await openRequest(claim, broken, ready), null);
  for (const missing of [undefined, "", "short"]) assert.equal(await sealRequest(claim, request, { LINE_RECIPIENT_ENCRYPTION_KEY: missing }), null);
  assert.equal(JSON.stringify((await openRequest(claim, sealed, ready))!.message), JSON.stringify(request.message), "byte for byte");
  // LINE's longest preview still fits, and the address behind it.
  assert.ok((await sealRequest(claim, { to, message: openButtonMessage("字".repeat(1500), "zh-TW", `https://liff.line.me/${"x".repeat(900)}`) }, ready))!.length <= 16_003);
});
/** Stored as before the button: the address and the text, nothing else. */
async function sealedBefore(claimId: string, text: string) {
  const secret = await crypto.subtle.importKey("raw", Buffer.from(key, "base64"), "AES-GCM", false, ["encrypt"]), iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(JSON.stringify(["v1:", "line_now", claimId])), tagLength: 128 },
    secret, new TextEncoder().encode(JSON.stringify([to, text])));
  return "v1:" + Buffer.concat([iv, Buffer.from(sealed)]).toString("base64url");
}
test("PLT-55-AC3 a message is one sentence and one button; the preview is the sentence without the address", () => {
  const url = "https://liff.line.me/1-a?org=o&next=%2Ft%2Fpay";
  for (const [locale, label] of [["zh-TW", "開啟租多啦"], ["en", "Open Condola"]]) {
    const message = openButtonMessage("和樂公寓的到場時間 1/6 14:00 已確認。", locale, url), all = JSON.stringify(message);
    assert.equal(message.altText, "和樂公寓的到場時間 1/6 14:00 已確認。");
    assert.deepEqual([all.split(url).length, all.split(label).length, all.split('"button"').length], [2, 2, 2]);
    assert.ok(all.includes(JSON.stringify({ type: "uri", label, uri: url })));
    assert.equal(all, JSON.stringify(openButtonMessage(message.altText, locale, url)), "the same bytes each time");
  }
  assert.equal(openButtonMessage("字".repeat(2000), "zh-TW", url).altText.length, 1500);
});
test("PLT-55 C13 a repeat is the same bytes: with the button, and as plain text when it was stored before the button", async t => {
  environment(t, ready);
  const text = "測試公司已確認你 1 月的繳款 NT$10。\n開啟租多啦\nhttps://liff.line.me/1-a", message = openButtonMessage("測試公司已確認你 1 月的繳款 NT$10。", "zh-TW", "https://liff.line.me/1-a");
  for (const [sealed, wanted] of [[await sealedBefore(claim, text), { type: "text", text }], [await sealRequest(claim, { to, message }, ready), message]] as const) {
    const db = database(t, sql => sql.includes("line_now_of(") ? [{ claim_id: claim }] : sql.includes("line_now_prepare(")
      ? [{ state: "again", org_id: "o", recipient_id: "r", kind: "payment_confirmed", persona: "tenant", contact_id: "c", link_id: "l", channel_id: "ch", sealed }]
      : sql.includes("line_now_start(") ? [{ state: "go" }] : undefined);
    const bodies: string[] = [];
    await runLineNowFor("payment", other, { deadline: Date.now() + 8000, transport: { push: async () => { throw new Error("push isn't used"); },
      ask: async req => { bodies.push(JSON.stringify({ to: req.to, messages: req.messages }), req.headers["X-Line-Retry-Key"]); return "accepted"; } } });
    assert.deepEqual(bodies, [JSON.stringify({ to, messages: [wanted] }), claim]);
    assert.equal(db.of("b120_context").length, 0, "no new message is made");
    t.mock.restoreAll();
  }
});

const request: PushRequest = { channelId: "channel", to, messages: [{ type: "text", text: "x" }], headers: { "X-Line-Retry-Key": claim } };
function transport(answer: () => Promise<Response>, over: { env?: Record<string, string | undefined>; token?: () => Promise<string | null>; timeoutMs?: number } = {}) {
  let sent = 0;
  const live = createLiveLineTransport({ env: over.env ?? ready, timeoutMs: over.timeoutMs ?? 200, resolveAccessToken: over.token ?? (async () => "token"),
    fetchImpl: (async () => { sent++; return answer(); }) as typeof fetch });
  return { ask: () => live.ask!(request), sent: () => sent };
}

test("PLT-55 what LINE's answer means: yes, no, too many, or unclear", async () => {
  const say = (status: number, body: string | null = null) => async () => new Response(status === 204 ? null : body, { status });
  const cases: [number, string | null, LineAnswer][] = [
    [200, "{}", "accepted"], [409, "{}", "accepted"],
    ...[400, 401, 403, 404, 405, 413, 415, 422].map((status): [number, string, LineAnswer] => [status, "{}", "refused"]),
    [500, "{}", "unclear"], [503, null, "unclear"], [302, null, "unclear"],
    // Only LINE's two documented texts are about the account.
    [429, JSON.stringify({ message: "You have reached your monthly limit." }), "line_month"],
    [429, JSON.stringify({ message: "The API rate limit has been exceeded. Try again later." }), "line_rate"],
    [429, JSON.stringify({ message: "you have reached your monthly limit" }), "line_person"],
    [429, JSON.stringify({ message: "toString" }), "line_person"], [429, "not json", "line_person"], [429, null, "line_person"], [429, "null", "line_person"],
  ];
  for (const [status, body, wanted] of cases) assert.equal(await transport(say(status, body)).ask(), wanted, `${status} ${body}`);
  assert.equal(await transport(async () => { throw new Error("reset"); }).ask(), "unclear");
  assert.equal(await transport(() => new Promise(() => {}), { timeoutMs: 20 }).ask(), "unclear");
  // A 429 whose text never ends is still a 429: LINE took nothing.
  assert.equal(await transport(async () => new Response(new ReadableStream({}), { status: 429 }), { timeoutMs: 20 }).ask(), "line_person");
});

test("PLT-55 F3 a closed switch or a missing setting is told apart, and nothing leaves", async () => {
  const yes = async () => new Response("{}", { status: 200 });
  for (const [over, wanted] of [
    [{ env: { ...ready, LINE_LIVE_TRANSPORT: "false" } }, "switch"], [{ env: { ...ready, LINE_PLATFORM_ENABLED: undefined } }, "switch"],
    [{ env: { ...ready, LINE_PUSH_MONTHLY_LIMIT: undefined } }, "settings"], [{ env: { ...ready, LINE_PUSH_QUOTA_GUARD: "false" } }, "settings"],
    [{ token: async () => null }, "settings"], [{ token: async () => { throw new Error("no key"); } }, "settings"],
    [{ token: () => new Promise<null>(() => {}), timeoutMs: 20 }, "settings"],
  ] as const) {
    const line = transport(yes, over);
    assert.equal(await line.ask(), wanted, inspect(over));
    assert.equal(line.sent(), 0);
  }
});

test("PLT-55 D9 each missing setting holds back, each switch stops", t => {
  environment(t, ready);
  assert.equal(lineNowHold(process.env), null);
  assert.equal(lineNowOrigin(), "https://staging.condola.app");
  for (const name of ["LINE_PLATFORM_ENABLED", "B137_LINE_PUSH_ENABLED", "LINE_LIVE_TRANSPORT"]) assert.equal(lineNowHold({ ...process.env, [name]: "false" }), "switch", name);
  for (const [name, value] of [["LINE_PUSH_MONTHLY_LIMIT", undefined], ["LINE_PUSH_MONTHLY_LIMIT", "many"], ["LINE_PUSH_QUOTA_GUARD", undefined]] as const) {
    assert.equal(lineNowHold({ ...process.env, [name]: value }), "settings", name);
  }
  delete process.env.CONDOLA_SITE_URL; process.env.CONDOLA_ENV = "local";
  assert.equal(lineNowHold(process.env), "settings");
});

/** The database's part, answered from a list. Records what the app asks and whether a transaction is open meanwhile. */
function database(t: TestContext, reply: (sql: string, values: unknown[]) => Record<string, unknown>[] | undefined) {
  const calls: { sql: string; values: unknown[] }[] = [], state = { open: false };
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "end", async () => {});
  t.mock.method(Client.prototype, "query", async (sql: string, values: unknown[] = []) => {
    if (/^BEGIN/.test(sql)) state.open = true;
    if (/^(COMMIT|ROLLBACK)$/.test(sql)) state.open = false;
    calls.push({ sql, values });
    const rows = reply(sql, values) ?? [];
    return { rows, rowCount: rows.length };
  });
  return { calls, state, of: (name: string) => calls.filter(call => call.sql.includes(`app.${name}(`)).map(call => call.values) };
}
const row = (id: string, over: Record<string, unknown> = {}) => ({ claim_id: id, org_id: "o1", contact_id: `c-${id}`, channel_id: "ch", needs_place: true, ...over });

/** A run over messages that are asked again, so that no text has to be made. */
async function run(t: TestContext, rows: ReturnType<typeof row>[], answers: (id: string) => LineAnswer | "month_limit" | "day_limit" | "budget") {
  environment(t, ready);
  const sealed = new Map<string, string>();
  for (const { claim_id } of rows) sealed.set(claim_id, (await sealRequest(claim_id, { to, message: { type: "text", text: claim_id } }, ready))!);
  const noPlace = new Set(["month_limit", "day_limit", "budget"]);
  const db = database(t, (sql, values) => {
    if (sql.includes("app.line_now_due(")) return [{ due: true }];
    if (sql.includes("app.line_now_close(")) return [{ n: 0 }];
    if (sql.includes("app.line_now_next(")) return rows;
    const id = String(values[0]);
    if (sql.includes("app.line_now_prepare(")) return [{ state: "again", org_id: "o1", recipient_id: "r", kind: "payment_confirmed", persona: "tenant",
      contact_id: "c", link_id: "l", channel_id: rows.find(r => r.claim_id === id)!.channel_id, sealed: sealed.get(id) }];
    if (sql.includes("app.line_now_start(")) return [{ state: noPlace.has(answers(id)) ? answers(id) : "go" }];
  });
  const asked: string[] = [];
  const result = await runLineNow({ transport: { push: async () => { throw new Error("push isn't used"); }, ask: async req => {
    assert.equal(db.state.open, false, "no transaction is open while LINE is asked");
    const id = req.headers["X-Line-Retry-Key"];
    assert.deepEqual(req, { channelId: rows.find(r => r.claim_id === id)!.channel_id, to, messages: [{ type: "text", text: id }], headers: { "X-Line-Retry-Key": id } });
    asked.push(id);
    return answers(id) as LineAnswer;
  } } });
  return { result, asked, db };
}
const many = (n: number, over: (i: number) => Record<string, unknown> = () => ({})) => Array.from({ length: n }, (_, i) => row(`m${i}`, over(i)));

test("PLT-55 J4 one run asks LINE twenty-five times at most and hands every answer back with its token", async t => {
  const { result, asked, db } = await run(t, many(30), () => "accepted");
  assert.deepEqual([asked.length, result.asked, result.outcomes], [25, 25, { accepted: 25 }]);
  const starts = db.of("line_now_start"), answers = db.of("line_now_answer");
  assert.deepEqual(answers, starts.map(values => [values[0], values[1], "accepted"]));
  assert.equal(new Set(starts.map(values => values[1])).size, 25);
});
test("PLT-55 C15 three requests in a row without an answer end the run, one answer in between doesn't", async t => {
  assert.equal((await run(t, many(10), () => "unclear")).asked.length, 3);
  t.mock.restoreAll();
  assert.equal((await run(t, many(10), id => id === "m2" ? "refused" : "unclear")).asked.length, 6);
});
test("PLT-55 E6 three answers about the account leave that account, a company on another one goes on", async t => {
  const { asked, db } = await run(t, [...many(5), row("else", { channel_id: "ch2" })], id => id === "else" ? "accepted" : "line_rate");
  assert.deepEqual(asked, ["m0", "m1", "m2", "else"]);
  assert.deepEqual(db.of("line_now_hold"), [[["m3", "m4"], "line_rate"]]);
});
test("PLT-55 E6 too many to one person holds back that person only and never the account", async t => {
  const { asked, db } = await run(t, many(8, i => ({ contact_id: i < 4 ? "loud" : `c${i}` })), id => ["m0", "m4", "m5", "m6"].includes(id) ? "line_person" : "accepted");
  assert.deepEqual(asked, ["m0", "m4", "m5", "m6", "m7"]);
  assert.deepEqual(db.of("line_now_hold"), [[["m1", "m2", "m3"], "line_person"]]);
});
test("PLT-55 E4 without a place the others wait too and are noted; a repeat needs none", async t => {
  const rows = [...many(3), row("repeat", { needs_place: false }), row("other", { org_id: "o2" })];
  const full = await run(t, rows, id => id === "repeat" ? "accepted" : "day_limit");
  assert.deepEqual(full.asked, ["repeat"]);
  assert.deepEqual(full.db.of("line_now_hold"), [[["m1", "m2", "other"], "day_limit"]]);
  assert.equal(full.result.asked, 1);
  t.mock.restoreAll();
  // The budget is the company's: another company on the same account goes on.
  const budget = await run(t, rows, id => /^m/.test(id) ? "budget" : "accepted");
  assert.deepEqual(budget.asked, ["repeat", "other"]);
  assert.deepEqual(budget.db.of("line_now_hold"), [[["m1", "m2"], "budget"]]);
});

test("PLT-55 F5 with a switch off the run closes and never sends; with nothing due it stops after one question", async t => {
  environment(t, { ...ready, B137_LINE_PUSH_ENABLED: "false" });
  let due = true;
  const db = database(t, sql => sql.includes("line_now_due(") ? [{ due }] : sql.includes("line_now_close(") ? [{ n: 4 }] : undefined);
  const never = { push: async () => { throw new Error("sent"); }, ask: async () => { throw new Error("sent"); } };
  assert.deepEqual(await runLineNow({ transport: never }), { due: true, closed: 4, asked: 0, outcomes: {} });
  assert.deepEqual(db.of("line_now_close"), [[200, "switch"]]);
  delete process.env.LINE_PUSH_MONTHLY_LIMIT; process.env.B137_LINE_PUSH_ENABLED = "true";
  await runLineNow({ transport: never });
  assert.deepEqual(db.of("line_now_close")[1], [200, "settings"]);
  due = false;
  await runLineNow({ transport: never });
  assert.equal(db.of("line_now_close").length, 2);
  assert.equal(db.of("line_now_next").length, 0);
});

test("PLT-55 D9 after a save with a setting missing the message is only noted as held back", async t => {
  environment(t, { ...ready, LINE_PUSH_MONTHLY_LIMIT: undefined });
  const db = database(t, sql => sql.includes("line_now_of(") ? [{ claim_id: claim }] : undefined);
  assert.deepEqual(await runLineNowFor("payment", other, { deadline: Date.now() + 8000 }), ["held"]);
  assert.deepEqual(db.of("line_now_hold"), [[[claim], "settings"]]);
  assert.equal(db.of("line_now_prepare").length, 0);
});

test("PLT-55 C10 a stored request that can't be read is never sent again", async t => {
  environment(t, ready);
  const db = database(t, sql => sql.includes("line_now_of(") ? [{ claim_id: claim }] : sql.includes("line_now_prepare(")
    ? [{ state: "again", org_id: "o", recipient_id: "r", kind: "payment_confirmed", persona: "tenant", contact_id: "c", link_id: "l", channel_id: "ch", sealed: "v1:broken" }] : undefined);
  assert.deepEqual(await runLineNowFor("payment", other, { deadline: Date.now() + 8000, transport: { push: async () => { throw new Error("sent"); } } }), ["ended"]);
  assert.deepEqual(db.of("line_now_unreadable"), [[claim]]);
  assert.equal(db.of("line_now_start").length, 0);
});

test("PLT-55 H3 only go asks LINE", async t => {
  environment(t, ready);
  const sealed = await sealRequest(claim, { to, message: { type: "text", text: "x" } }, ready);
  let state: string | null = null;
  database(t, sql => sql.includes("line_now_of(") ? [{ claim_id: claim }] : sql.includes("line_now_prepare(")
    ? [{ state: "again", org_id: "o", recipient_id: "r", kind: "payment_confirmed", persona: "tenant", contact_id: "c", link_id: "l", channel_id: "ch", sealed }]
    : sql.includes("line_now_start(") ? (state === null ? [] : [{ state }]) : undefined);
  let asked = 0;
  const now = () => runLineNowFor("payment", other, { deadline: Date.now() + 8000, transport: { push: async () => { throw new Error("push isn't used"); }, ask: async () => { asked++; return "accepted"; } } });
  for (const [answer, result] of [[null, "error"], ["ended", "ended"], ["held", "held"], ["busy", "later"], ["later", "later"], ["", "later"], ["GO", "later"], ["budget", "no_place"]] as const) {
    state = answer;
    assert.deepEqual(await now(), [result], String(answer));
  }
  assert.equal(asked, 0);
  state = "go";
  assert.deepEqual(await now(), ["accepted"]);
  assert.equal(asked, 1);
});

test("PLT-55 M2 an error of the database never reaches a log", async t => {
  environment(t, ready);
  const logs = [t.mock.method(console, "error", () => {}), t.mock.method(console, "warn", () => {}), t.mock.method(console, "log", () => {})];
  database(t, sql => {
    if (sql.includes("line_now_of(")) return [{ claim_id: claim }];
    if (sql.includes("line_now_prepare(")) throw new Error(`private ${to} 王小明`);
  });
  assert.deepEqual(await runLineNowFor("payment", other, { deadline: Date.now() + 8000 }), ["error"]);
  const all = logs.flatMap(log => log.mock.calls.map(call => inspect(call.arguments, { depth: null }))).join("\n");
  assert.ok(all.includes("line_now_skip"));
  assert.doesNotMatch(all, /private|王小明|Uaaaa/);
});
