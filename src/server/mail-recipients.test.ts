/** TEN-60 / OWN-37 / PLT-59 / PLT-55. Final send policy with fake providers and pg. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { dispatchMail3, MailDispatchError3, requireListedSigners3, reserveNotices3 } from "./esign/mail-v3";
import { refusalSentence } from "../components/v3/m/leases/esign-model";
import { deliverJoinCode } from "./line/invite-email-code";
import { mailReady, reserveMailRecipients, sendMail, testMailWithheld, useEmailBinding as setBinding, type MailKind } from "./mail";
import { resetFlashCookie, resetFlashDisplay } from "./reset-flash";
import { deliverReminders, type ReminderPlan } from "./reminders";
import { startSignup, supabaseResend } from "./signup";
import { deliverSignupMail } from "./signup-mail";
import { SIGNUP_ENTRY_CHECKED } from "./signup-admission";

const listed = "kit@example.invalid";
const other = "other@example.invalid";
const message = { to: listed, subject: "Test", html: "", text: "Test" };
const refused = { ok: false, skipped: true, reason: "recipient not allowed", outcome: "rejected" };
const saved = process.env;
const now = Date.parse("2028-02-20T12:00:00Z");
const until = new Date(now + 86_400_000).toISOString();
let reservations: unknown[][];
let reserve: (values: unknown[]) => unknown[];
let events: string[];
let failCommit: boolean;

test.beforeEach(t => {
  assert.ok("mock" in t);
  process.env = { ...saved, CONDOLA_ENV: "staging", MAIL_PROVIDER: "cloudflare", MAIL_ALLOWED_RECIPIENTS: listed,
    MAIL_ALLOWED_UNTIL: until, MAIL_DAILY_LIMIT: "2", HYPERDRIVE_ENABLED: "false", DATABASE_URL: "mock" };
  reservations = [];
  events = [];
  failCommit = false;
  reserve = () => [{ attempts: 1 }];
  t.mock.method(Date, "now", () => now);
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "end", async () => {});
  t.mock.method(Client.prototype, "query", async (sql: string, values: unknown[]) => {
    if (sql.includes("INSERT INTO app.b033_line_limits")) {
      reservations.push(values);
      events.push("reserve");
      return { rows: reserve(values) };
    }
    if (sql === "COMMIT") {
      if (failCommit) throw new Error(listed);
      events.push("commit");
    }
    return { rows: [] };
  });
});
test.afterEach(() => {
  setBinding(undefined);
  process.env = saved;
});

for (const provider of ["cloudflare", "brevo", "resend"]) {
  test(`${provider} checks the final recipient and leaves production requests unchanged`, async t => {
    process.env.MAIL_PROVIDER = provider;
    process.env.BREVO_API_KEY = process.env.RESEND_API_KEY = "synthetic";
    const calls: unknown[] = [];
    setBinding({ async send(payload) { calls.push(payload); return { messageId: "capture" }; } });
    const capture: typeof fetch = async (url, init) => {
      calls.push([url, init]);
      return Response.json({ messageId: "capture", id: "capture" });
    };
    const send = (to: string) => sendMail({ ...message, to }, "signing_notice", capture);
    const logs: unknown[] = [];
    for (const level of ["info", "warn", "error", "log"] as const) t.mock.method(console, level, (...args: unknown[]) => logs.push(args));
    assert.deepEqual(await send(other), refused);
    assert.deepEqual(calls, []);
    assert.deepEqual(logs, [["mail skipped: recipient not allowed"]]);
    process.env.MAIL_ALLOWED_RECIPIENTS = " another@example.invalid, KIT@EXAMPLE.INVALID ";
    const success = { ok: true, provider, messageId: "capture" };
    assert.deepEqual(await sendMail(message, "reminder", capture), refused);
    assert.deepEqual(reservations, []);
    reserve = () => [];
    assert.deepEqual(await send(listed), refused);
    assert.deepEqual(calls, []);
    reserve = () => [{ attempts: 1 }];
    assert.deepEqual(await send(listed), success);
    assert.equal(calls.length, 1);
    process.env.CONDOLA_ENV = "production";
    const raw = "Other+Tag@Example.invalid";
    for (const list of [undefined, listed, "invalid"]) {
      for (const key of ["MAIL_ALLOWED_RECIPIENTS", "MAIL_DAILY_LIMIT", "MAIL_ALLOWED_UNTIL"]) {
        if (list === undefined) delete process.env[key];
        else process.env[key] = list;
      }
      assert.deepEqual(await send(raw), success);
    }
    assert.equal(calls.length, 4);
    assert.ok(JSON.stringify(calls[1]).includes(raw));
    assert.deepEqual(calls[2], calls[1]);
    assert.deepEqual(calls[3], calls[1]);
    for (const kind of ["signup_verification", "future", undefined]) {
      assert.deepEqual(await sendMail({ ...message, to: raw }, kind as MailKind, capture), success);
      assert.deepEqual(calls.at(-1), calls[1]);
    }
    assert.equal(reservations.length, 2);
    assert.doesNotMatch(JSON.stringify(logs), /@/);
  });
}

test("policy settings are checked in order and a missing transport spends nothing", async () => {
  const reads: string[] = [];
  const settings = process.env;
  process.env = new Proxy(settings, {
    get(target, name: string) {
      if (["CONDOLA_ENV", "MAIL_ALLOWED_UNTIL", "MAIL_ALLOWED_RECIPIENTS", "MAIL_DAILY_LIMIT"].includes(name)) reads.push(name);
      return target[name];
    },
  });
  setBinding({ async send() { throw new Error("unexpected send"); } });
  settings.CONDOLA_ENV = "preview";
  assert.deepEqual(await sendMail(message, "joining_code"), refused);
  assert.deepEqual(reads.splice(0), ["CONDOLA_ENV"]);
  settings.CONDOLA_ENV = "staging";
  settings.MAIL_ALLOWED_UNTIL = "expired";
  assert.deepEqual(await sendMail(message, "joining_code"), refused);
  assert.deepEqual(reads.splice(0), ["CONDOLA_ENV", "MAIL_ALLOWED_UNTIL"]);
  settings.MAIL_ALLOWED_UNTIL = until;
  assert.deepEqual(await sendMail(message, "report"), refused);
  assert.deepEqual(reads.splice(0), ["CONDOLA_ENV", "MAIL_ALLOWED_UNTIL"]);
  assert.deepEqual(await sendMail({ ...message, to: other }, "joining_code"), refused);
  assert.deepEqual(reads.splice(0), ["CONDOLA_ENV", "MAIL_ALLOWED_UNTIL", "MAIL_ALLOWED_RECIPIENTS"]);
  setBinding(null);
  assert.deepEqual(await sendMail(message, "joining_code"), refused);
  assert.deepEqual(reservations, []);
});

test("a bad entry closes the entire list and only exact single mailboxes match", async t => {
  const calls: string[] = [];
  setBinding({ async send({ to }) { calls.push(to); return { messageId: "capture" }; } });
  t.mock.method(console, "warn", () => {});
  delete process.env.MAIL_ALLOWED_RECIPIENTS;
  assert.deepEqual(await mailReady(), { ok: true, provider: "cloudflare" });
  assert.deepEqual(await sendMail(message, "signing_notice"), refused);
  for (const entry of ["", "  ", "*@example.invalid", "example.invalid", "@example.invalid", "a@x",
    "a..b@example.invalid", "a@-example.invalid", "a@x..invalid", "a@@x.invalid", "a@x.invalid\n",
    "Kit@example.invalid", "Kit <kit@example.invalid>", "a@x.invalid;b@y.invalid"]) {
    process.env.MAIL_ALLOWED_RECIPIENTS = listed + "," + entry;
    assert.deepEqual(await sendMail(message, "signing_notice"), refused);
  }
  process.env.MAIL_ALLOWED_RECIPIENTS = "";
  assert.deepEqual(await sendMail(message, "signing_notice"), refused);
  process.env.MAIL_ALLOWED_RECIPIENTS = listed + "," + other;
  for (const to of [`Kit <${listed}>`, `${listed}, ${other}`, "a@x, b@y", listed + "\n",
    listed + "\r\nBcc: " + other, "Kit@example.invalid", "kit+tag@example.invalid", "ki.t@example.invalid"]) {
    assert.deepEqual(await sendMail({ ...message, to }, "signing_notice"), refused);
  }
  assert.deepEqual(calls, []);
  process.env.MAIL_ALLOWED_RECIPIENTS = "kit+tag@example.invalid";
  assert.equal((await sendMail({ ...message, to: "Kit+Tag@example.invalid" }, "signing_notice")).ok, true);
  assert.deepEqual(await sendMail(message, "signing_notice"), refused);
  assert.equal(calls.length, 1);
});

test("unknown or missing Worker environment refuses even with a list, production build and injected binding", async () => {
  process.env = { ...process.env, NODE_ENV: "production" };
  let calls = 0;
  setBinding({ async send() { calls++; return { messageId: "capture" }; } });
  for (const name of ["preview", "prod", "Production", "production ", "", undefined]) {
    if (name === undefined) delete process.env.CONDOLA_ENV;
    else process.env.CONDOLA_ENV = name;
    assert.deepEqual(await sendMail(message, "signing_notice"), refused);
  }
  assert.equal(calls, 0);
  for (const name of ["local", "development", "test", "staging-real"]) {
    process.env.CONDOLA_ENV = name;
    assert.equal((await sendMail(message, "signing_notice")).ok, true);
    assert.deepEqual(await sendMail({ ...message, to: other }, "signing_notice"), refused);
  }
  assert.equal(calls, 4);
});

test("Cloudflare sends only the checked mailbox even if the caller reuses the message", async () => {
  const calls: string[] = [];
  setBinding({ async send({ to }) { calls.push(to); return { messageId: "capture" }; } });
  const mutable = { ...message };
  const pending = sendMail(mutable, "signing_notice");
  mutable.to = other;
  assert.equal((await pending).ok, true);
  assert.deepEqual(calls, [listed]);
});

test("staging mail says in its subject that it is a test, and production mail is unchanged", async () => {
  for (const [environment, subject] of [["staging", "[測試] Test"], ["staging-real", "[測試] Test"], ["production", "Test"]]) {
    process.env.CONDOLA_ENV = environment;
    const sent: string[] = [];
    setBinding({ async send({ subject }) { sent.push(subject); return { messageId: "id" }; } });
    assert.equal((await sendMail(message, "password_reset")).ok, true);
    assert.deepEqual(sent, [subject], environment);
  }
  assert.equal(message.subject, "Test");
});

test("reminders are suppressed without retry even for a listed recipient", async () => {
  const events: string[] = [];
  setBinding({ async send({ to }) { events.push(to); return { messageId: "capture" }; } });
  const plan: ReminderPlan = { orgId: "org", kind: "lease_expiry_admin", targetId: "lease", threshold: 7,
    messages: [{ ...message, to: other }] };
  const io = {
    claim: async () => "claim", release: async () => { events.push("retry"); },
    complete: async (_id: string, id: string) => { events.push(id); }, send: sendMail,
  };
  assert.equal(await deliverReminders([plan], io), 0);
  assert.deepEqual(events, []);
  plan.messages.push(message);
  assert.equal(await deliverReminders([plan], io), 0);
  assert.deepEqual(events, []);
  assert.deepEqual(reservations, []);
  process.env.CONDOLA_ENV = "production";
  assert.equal(await deliverReminders([plan], io), 2);
  assert.deepEqual(events, [other, listed, "capture,capture"]);
});

test("signup, LINE join code and signing treat refusal as a definite failure and log once", async t => {
  let calls = 0;
  const logs: unknown[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => logs.push(args));
  setBinding({ async send() { calls++; return { messageId: "capture" }; } });
  const denied = { ...message, to: other };
  assert.equal(await deliverSignupMail(other, "synthetic", "https://staging.condola.app"), false);
  assert.equal(await deliverJoinCode(denied), "failed");
  process.env.ESIGN_V3_MAIL_ENABLED = "true";
  const session = { environment: "live", orgId: "org", liveOrgId: "org" } as Parameters<typeof dispatchMail3>[0];
  await assert.rejects(dispatchMail3(session, "signing", denied),
    e => e instanceof MailDispatchError3 && e.outcome === "rejected");
  assert.equal(calls, 0);
  assert.deepEqual(logs, Array(3).fill(["mail skipped: recipient not allowed"]));
});

test("GoTrue signup and resend follow the same list and count", async t => {
  process.env.SIGNUP_MAIL_VIA = "supabase";
  process.env.SUPABASE_URL = "https://auth.example.invalid";
  process.env.SUPABASE_ANON_KEY = "synthetic";
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const path = new URL(input).pathname;
    calls.push(path);
    // Stop before persistence even on permitted signup.
    return new Response("{}", { status: path.endsWith("/signup") ? 503 : 200 });
  });
  const origin = "https://staging.condola.app";
  const signup = (email: string) => startSignup({ email, origin, entryCheck: SIGNUP_ENTRY_CHECKED,
    consent: true, meta: { ip: null, ua: null }, password: "Synthetic123", confirm: "Synthetic123", partnerCode: "" });
  // Unlisted: no account is asked for, and the next page says that nothing was sent.
  assert.deepEqual(await signup(other), { ok: true, status: "verify", email: other, devToken: null, mail: "failed" });
  assert.equal(await supabaseResend(other, origin), false);
  assert.equal(await deliverSignupMail(other, "synthetic", origin), false);
  assert.deepEqual(calls, []);
  assert.deepEqual(reservations, []);
  // Listed: each GoTrue mail takes one slot; with none left, nothing is asked for.
  await signup(listed);
  assert.equal(await supabaseResend(listed, origin), true);
  assert.deepEqual(calls.splice(0), ["/auth/v1/signup", "/auth/v1/resend"]);
  assert.equal(reservations.length, 2);
  reserve = () => [];
  assert.equal((await signup(listed)).ok, false);
  assert.equal(await supabaseResend(listed, origin), false);
  assert.deepEqual(calls, []);
  process.env.CONDOLA_ENV = "production";
  for (const key of ["MAIL_ALLOWED_RECIPIENTS", "MAIL_DAILY_LIMIT", "MAIL_ALLOWED_UNTIL"]) delete process.env[key];
  await signup(listed);
  assert.equal(await supabaseResend(listed, origin), true);
  process.env.MAIL_ALLOWED_RECIPIENTS = process.env.MAIL_ALLOWED_UNTIL = process.env.MAIL_DAILY_LIMIT = "invalid";
  await signup(other);
  assert.equal(await supabaseResend(other, origin), true);
  assert.deepEqual(calls, ["/auth/v1/signup", "/auth/v1/resend", "/auth/v1/signup", "/auth/v1/resend"]);
});

test("provider bindings and APIs stay in mail.ts and GoTrue sends stay in the two guarded signup calls", () => {
  const endpoints: string[] = [];
  const files = [...readdirSync("."),
    ...["src", "scripts", "supabase", "public"].flatMap(dir =>
      readdirSync(dir, { recursive: true }).map(path => dir + "/" + path))];
  const provider = /(?<!-)\bEMAIL\b|api\.(?:brevo|resend|sendgrid|mailgun)\.|cloudflare:email|nodemailer|@getbrevo\/|@sendgrid\/mail|\.emails\.send\b/;
  const auth = /\.auth\.(?:signUp|resend|signInWithOtp|resetPasswordForEmail|admin\.inviteUserByEmail)\b/;
  for (const path of files) {
    if (!/\.(?:[cm]?[jt]sx?|sh|py|sql)$/.test(path) || path.includes(".test.") || path === "src/server/mail.ts") continue;
    const source = readFileSync(path, "utf8");
    assert.equal(provider.test(source) || auth.test(source), false, path);
    // Spec-Change: rent reminder mail (Ron 2026-12-22). The delivery runner has one caller, for the two rent reminders only
    // (b124-dunning-inventory.test.ts). The mock adapter has none. Revisit the policy before wiring another one.
    assert.equal(/(?<!function )\bcreateStaffEmailMockAdapter\s*\(/.test(source), false, path);
    assert.equal(/(?<!function )\brunDeliveryAttempts\s*\(/.test(source), path === "src/server/rent-reminder-mail.ts", path);
    for (const [endpoint] of source.matchAll(/\/auth\/v1\/(?:signup|resend|recover|invite|otp|magiclink)\b/g)) endpoints.push(path + endpoint);
  }
  assert.deepEqual(endpoints.sort(), ["src/server/signup.ts/auth/v1/resend", "src/server/signup.ts/auth/v1/signup"]);
});

test("only the seven explicit kinds may reserve, including through the V3 and join adapters", async t => {
  const calls: string[] = [];
  setBinding({ async send({ to }) { calls.push(to); return { messageId: "capture" }; } });
  t.mock.method(console, "warn", () => {});
  // @ts-expect-error A new sender must name its kind. Untyped callers also fail closed.
  assert.deepEqual(await sendMail(message), refused);
  // @ts-expect-error Adding a new kind requires an explicit change to MailKind.
  assert.deepEqual(await sendMail(message, "future"), refused);
  for (const kind of ["team_invitation", "reminder", "report",
    "SIGNING_CODE", "signing_notice ", null, undefined]) {
    assert.deepEqual(await sendMail(message, kind as MailKind), refused);
  }
  assert.deepEqual(reservations, []);
  assert.deepEqual(calls, []);
  process.env.MAIL_DAILY_LIMIT = "200";
  // Spec-Change: rent reminder mail (Ron 2026-12-22) adds rent_due and rent_overdue. The older "reminder" kind stays refused.
  for (const kind of ["signing_notice", "signing_code", "joining_code", "signup_verification", "password_reset", "rent_due", "rent_overdue"] as const) {
    assert.equal((await sendMail(message, kind)).ok, true);
  }
  process.env.ESIGN_V3_MAIL_ENABLED = "true";
  const session = { environment: "live", orgId: "org", liveOrgId: "org" } as Parameters<typeof dispatchMail3>[0];
  const kinds: string[] = [];
  const mail: typeof sendMail = async (m, kind) => { kinds.push(kind); return sendMail(m, kind); };
  await dispatchMail3(session, "signing", message, { mail });
  await dispatchMail3(session, "signing", message, { mail, pending: true });
  await dispatchMail3(session, "code", message, { mail, secret: "synthetic-only-mail-secret-32-bytes-long" });
  assert.equal(await deliverJoinCode(message, mail), "accepted");
  assert.deepEqual(kinds, ["signing_notice", "signing_notice", "signing_code", "joining_code"]);
  assert.equal(calls.length, 11);
  assert.equal(reservations.length, 11);
});

test("end date requires a real ISO instant with offset in (now, now + 31 days]", async t => {
  let calls = 0;
  setBinding({ async send() { calls++; return { messageId: "capture" }; } });
  t.mock.method(console, "warn", () => {});
  const edge = now + 31 * 86_400_000;
  for (const value of [undefined, "", "invalid", "2028-02-21", "2028-02-21T12:00:00", "2028-02-21 12:00:00Z",
    "2028-02-30T12:00:00Z", "2028-02-21T24:00:00Z", "2028-02-21T12:61:00Z", "2028-02-21T12:00:00+15:01",
    "2028-02-20T19:59:59+08:00", until + "\n", new Date(now).toISOString(), new Date(edge + 1).toISOString()]) {
    if (value === undefined) delete process.env.MAIL_ALLOWED_UNTIL;
    else process.env.MAIL_ALLOWED_UNTIL = value;
    assert.deepEqual(await sendMail(message, "signing_code"), refused, value);
  }
  assert.deepEqual(reservations, []);
  assert.equal(calls, 0);
  for (const value of ["2028-02-20T20:00:01+08:00", "2028-02-20T05:30:00-07:00", new Date(edge).toISOString()]) {
    process.env.MAIL_ALLOWED_UNTIL = value;
    assert.equal((await sendMail(message, "signing_code")).ok, true, value);
  }
  assert.equal(calls, 3);
});

test("daily limit accepts only integers 1..200 and fails closed on unreadable or ambiguous counters", async t => {
  let calls = 0;
  const logs: unknown[] = [];
  for (const level of ["info", "warn", "error", "log"] as const) t.mock.method(console, level, (...args: unknown[]) => logs.push(args));
  setBinding({ async send() { calls++; throw new Error(listed); } });
  for (const limit of [undefined, "", "0", "-2", "+1", "01", "200.0", " 2", "2\n", "3e1", "0x20", "201", "1x"]) {
    if (limit === undefined) delete process.env.MAIL_DAILY_LIMIT;
    else process.env.MAIL_DAILY_LIMIT = limit;
    assert.deepEqual(await sendMail(message, "joining_code"), refused);
  }
  assert.deepEqual(reservations, []);
  process.env.MAIL_DAILY_LIMIT = "1";
  delete process.env.DATABASE_URL;
  assert.deepEqual(await sendMail(message, "joining_code"), refused);
  assert.deepEqual(reservations, []);
  process.env.DATABASE_URL = "mock";
  failCommit = true;
  assert.deepEqual(await sendMail(message, "joining_code"), refused);
  failCommit = false;
  for (const rows of [[], [{}], [{ attempts: 0 }], [{ attempts: 2 }], [{ attempts: "1" }]]) {
    reserve = () => rows;
    assert.deepEqual(await sendMail(message, "joining_code"), refused);
  }
  reserve = () => { throw new Error(listed); };
  assert.deepEqual(await sendMail(message, "joining_code"), refused);
  assert.equal(calls, 0);
  process.env.MAIL_DAILY_LIMIT = "200";
  reserve = () => [{ attempts: 200 }];
  assert.deepEqual(await sendMail(message, "joining_code"), { ok: false, skipped: true, reason: "send failed", outcome: "unknown" });
  assert.equal(calls, 1);
  assert.equal(reservations.at(-1)?.[1], 200);
  assert.doesNotMatch(JSON.stringify([logs, reservations]), /@/);
});

test("one shared budget commits before I/O, counts provider failure and resets at midnight Taipei", async t => {
  let clock = Date.parse("2028-02-29T15:59:59.999Z");
  t.mock.method(Date, "now", () => clock);
  process.env.MAIL_ALLOWED_UNTIL = "2028-03-01T00:01:00+08:00";
  process.env.MAIL_ALLOWED_RECIPIENTS = [listed, other].join(",");
  process.env.MAIL_DAILY_LIMIT = "1";
  const days = new Set();
  reserve = ([, , day]) => {
    if (days.has(day)) return [];
    days.add(day);
    return [{ attempts: 1 }];
  };
  setBinding({ async send() { events.push("send"); return { rejected: true }; } });
  assert.equal((await sendMail({ ...message, to: "no@example.invalid" }, "signing_code")).ok, false);
  assert.deepEqual(await sendMail(message, "reminder"), refused);
  assert.deepEqual(reservations, []);
  assert.deepEqual(await sendMail(message, "signing_code"),
    { ok: false, skipped: true, reason: "cloudflare rejected", outcome: "rejected" });
  assert.deepEqual(events, ["reserve", "commit", "send"]);
  assert.deepEqual(await sendMail({ ...message, to: other }, "signing_notice"), refused);
  clock++;
  assert.equal(await deliverJoinCode(message), "failed");
  assert.deepEqual([...days], ["2028-02-29", "2028-03-01"]);
  assert.equal(new Set(reservations.map(row => row[0])).size, 1);
  assert.equal(events.filter(value => value === "send").length, 2);
});

test("do not dispatch a stale reservation after a wait crosses expiry or Taipei midnight", async t => {
  let clock = Date.parse("2028-02-29T15:59:59.999Z");
  t.mock.method(Date, "now", () => clock);
  let calls = 0;
  setBinding({ async send() { calls++; return { messageId: "capture" }; } });
  reserve = () => { clock++; return [{ attempts: 1 }]; };
  process.env.MAIL_ALLOWED_UNTIL = "2028-03-01T00:00:00.001+08:00";
  assert.deepEqual(await sendMail(message, "joining_code"), refused);
  assert.deepEqual(await sendMail(message, "joining_code"), refused);
  assert.equal(calls, 0);
});

test("a send to several signers is refused as a whole before anything is created or spent, and says why", async () => {
  process.env.MAIL_ALLOWED_RECIPIENTS = "kit+one@example.invalid,kit+two@example.invalid";
  process.env.ESIGN_V3_MAIL_ENABLED = "true";
  setBinding({ async send() { throw new Error("unexpected send"); } });
  const session = { environment: "live", orgId: "org", liveOrgId: "org" } as Parameters<typeof dispatchMail3>[0];
  await requireListedSigners3(session, ["kit+one@example.invalid", "Kit+Two@example.invalid"]);
  for (const unlisted of ["kit@example.invalid", "kit+three@example.invalid", "kit+one@example.invalid, kit+two@example.invalid"]) {
    const list = ["kit+one@example.invalid", unlisted];
    const says = (e: unknown) => e instanceof MailDispatchError3 && e.outcome === "rejected" && e.recipient;
    await assert.rejects(requireListedSigners3(session, list), says);
    await assert.rejects(reserveNotices3(session, list.map(to => ({ ...message, to }))), says);
  }
  assert.deepEqual(reservations, []);
  process.env.ESIGN_V3_MAIL_ENABLED = "false"; // Paused mail keeps its own answer.
  await requireListedSigners3(session, [other]);
  process.env.CONDOLA_ENV = "production";
  process.env.ESIGN_V3_MAIL_ENABLED = "true";
  await requireListedSigners3(session, [other]);
  assert.deepEqual(reservations, []);
  assert.match(refusalSentence("recipient"), /測試環境只能寄信到指定的信箱，這次沒有送出/);
});

test("a send to several signers takes all its slots at once, and each held slot sends one Email", async () => {
  process.env.ESIGN_V3_MAIL_ENABLED = "true";
  const sent: string[] = [];
  setBinding({ async send({ to }) { sent.push(to); return { messageId: "capture" }; } });
  const session = { environment: "live", orgId: "org", liveOrgId: "org" } as Parameters<typeof dispatchMail3>[0];
  const notices = [{ ...message }, { ...message }];
  reserve = values => [{ attempts: values[4] }];
  await reserveNotices3(session, notices);
  assert.deepEqual(reservations.map(values => values[4]), [2]);
  for (const notice of notices) await dispatchMail3(session, "signing", notice);
  assert.equal(reservations.length, 1);
  await dispatchMail3(session, "signing", notices[0]);
  assert.equal(reservations.length, 2, "a held slot is good for one Email");
  assert.equal(sent.length, 3);
  // The day has one slot left and two are needed: nothing leaves, and it is not called an address problem.
  reserve = () => [];
  await assert.rejects(reserveNotices3(session, [{ ...message }, { ...message }]),
    e => e instanceof MailDispatchError3 && e.outcome === "rejected" && !e.recipient);
  assert.equal(sent.length, 3);
});

test("a held slot still needs a listed address and a live period when the Email leaves", async () => {
  setBinding({ async send() { throw new Error("unexpected send"); } });
  const changes: Record<string, string>[] = [{ MAIL_ALLOWED_RECIPIENTS: other }, { MAIL_ALLOWED_UNTIL: new Date(now - 1).toISOString() }];
  for (const change of changes) {
    const held = { ...message };
    process.env = { ...process.env, MAIL_ALLOWED_RECIPIENTS: listed, MAIL_ALLOWED_UNTIL: until };
    assert.equal(await reserveMailRecipients([held], "signing_notice"), "ok");
    Object.assign(process.env, change);
    assert.deepEqual(await sendMail(held, "signing_notice"), refused);
  }
});

test("a withheld address is told so from settings alone, and production can never be limited", () => {
  for (const kind of ["signup_verification", "password_reset"] as const) {
    assert.equal(testMailWithheld(listed, kind), false);
    assert.equal(testMailWithheld(other, kind), true);
  }
  for (const value of ["invalid", listed, "1"]) {
    process.env = { ...process.env, CONDOLA_ENV: "production", MAIL_ALLOWED_RECIPIENTS: value, MAIL_ALLOWED_UNTIL: value, MAIL_DAILY_LIMIT: value };
    assert.equal(testMailWithheld(other, "password_reset"), false);
    assert.equal(testMailWithheld(other, "signup_verification"), false);
  }
  delete process.env.CONDOLA_ENV;
  assert.equal(testMailWithheld(other, "password_reset"), false);
  assert.equal(resetFlashDisplay(resetFlashCookie(true).value).withheld, true);
  assert.equal(resetFlashDisplay(resetFlashCookie().value).withheld, false);
});
