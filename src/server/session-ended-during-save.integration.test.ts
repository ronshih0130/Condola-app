// A payment is being recorded and its database session ends: nothing is lost and nothing is recorded twice. The real recordPayment
// on a cloned disposable database, over a relay that stops at a chosen statement. This shows what the app and PostgreSQL do, not Hyperdrive.
// Then the same through the route and the form of 「記錄收到的錢」: an answer that gets lost never leads to a second payment.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import test, { type TestContext } from "node:test";
import nextHeaders from "next/headers";
import { Client } from "pg";
import { POST } from "@/app/api/flows/[action]/route";
import { paymentRequestCopy } from "@/i18n/lanes/reminders";
import { cookieName } from "@/lib/cookie-names";
import { SESSION_COOKIE } from "./auth";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { recordPayment } from "./domain";
import { USERS } from "./ids";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";
import { sessionTokenHash } from "./session";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const org = randomUUID(), IDLE_MS = 1500, ROUNDS = 200, SEED = 20261226;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, staff: Session, today: string;
const q = async <T extends object = { id: string }>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const later = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Every wait has its own limit, and says what it waited for. */
async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([work, new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error(`Not within ${ms / 1000} s: ${what}`)), ms); })]); }
  finally { clearTimeout(timer); }
}

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url }); await db.connect();
  await q("INSERT INTO organizations(id,name,country_code,default_currency,timezone,environment,feature_flags) VALUES($1,'Synthetic','TW','TWD','Asia/Taipei','live','{\"brand_v2\":true,\"brand_v3\":true,\"payment_results_v2\":true,\"notification_center_v2\":true}')", [org]);
  for (const key of ["payment_results_v2", "notification_center_v2"]) await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, org]);
  await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [org, USERS.manager]);
  staff = await decisionSession(db, USERS.manager, "staff", "manager", org);
  today = (await q<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date::text d"))[0].d;
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

/** A lease with one open bill of NT$1,000, and the payment of NT$400 that is recorded for it. */
async function payment() {
  const property = (await q("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic','TW','TWD','Asia/Taipei') RETURNING id::text", [org]))[0].id;
  const unit = (await q("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'3F') RETURNING id::text", [org, property]))[0].id;
  const contact = (await q("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true) RETURNING id::text", [org]))[0].id;
  const leaseId = (await q("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2025-01-01','2032-12-31','TWD',100000) RETURNING id::text", [org, property, unit]))[0].id;
  await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, leaseId, contact]);
  const invoice = (await q("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,period_start,due_date,status) VALUES($1,$2,$3,$4,'TWD',(date_trunc('month',$5::date)-interval '1 month')::date,$5::date-20,'open') RETURNING id::text", [org, property, leaseId, randomUUID(), today]))[0].id;
  await q("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',100000,100000)", [org, invoice]);
  return { leaseId, amountMajor: 400, paidOn: today, method: "cash" as const, last5: "", reference: "", requestId: randomUUID() };
}
type Input = Awaited<ReturnType<typeof payment>>;
/** What the database holds of it: payment, allocation, ledger transaction, ledger entries, stored request; then the bill. */
async function kept({ leaseId, requestId }: Input) {
  const [row] = await q<{ n: number[]; bill: number[] }>(`WITH p AS (SELECT id FROM payments WHERE lease_id=$1), l AS (SELECT id FROM ledger_transactions WHERE lease_id=$1)
    SELECT ARRAY[(SELECT count(*) FROM p),(SELECT count(*) FROM payment_allocations WHERE payment_id IN (SELECT id FROM p)),(SELECT count(*) FROM l),
      (SELECT count(*) FROM ledger_entries WHERE transaction_id IN (SELECT id FROM l)),(SELECT count(*) FROM app.b010_payment_commands WHERE org_id=$3 AND request_id=$2)]::int[] n,
      (SELECT ARRAY[paid_minor,balance_minor]::int[] FROM invoices WHERE lease_id=$1) bill`, [leaseId, requestId, org]);
  return row;
}
const NOTHING = { n: [0, 0, 0, 0, 0], bill: [0, 100000] }, ONCE = { n: [1, 1, 1, 2, 1], bill: [40000, 60000] };

type Stop = {
  /** Which connection of this save, counted from 0, and which of its statements. */ connection: number; statement: number;
  /** Before the statement reaches the database, or once it was answered; that answer never comes back. */ when: "before" | "answered";
  /** What happens meanwhile. `port`: the session's, as the database sees it. */ meanwhile?: (port: number) => Promise<void>;
};
/** A line to the database that knows the statements passing through it and can stop at one of them. */
async function relay(url: string, stop?: Stop) {
  const to = new URL(url), own = new URL(url), sockets: Socket[] = [], seen: string[][] = [], trouble: unknown[] = [];
  let stopped: string | undefined;
  const server = createServer((app) => {
    const nth = seen.push([]) - 1, texts = seen[nth], base = connect(Number(to.port || 5432), to.hostname.replace(/^\[|\]$/g, ""));
    sockets.push(app, base);
    for (const socket of [app, base]) socket.on("error", () => {});
    let rest = Buffer.alloc(0), first = true, waits = false, up = Promise.resolve(), down = Promise.resolve();
    const drop = (error: unknown) => { trouble.push(error); app.destroy(); base.destroy(); };
    const send = async (message: Buffer, kind: string) => {
      const body = message.subarray(5);
      // A statement starts with a simple query (Q) or with Parse (P: its name, then its text).
      if (kind === "Q" || kind === "P") {
        const from = kind === "P" ? body.indexOf(0) + 1 : 0, text = body.subarray(from, body.indexOf(0, from)).toString();
        const statement = texts.push(text) - 1;
        if (stop?.connection === nth && stop.statement === statement) { stopped = text; if (stop.when === "answered") waits = true; else await stop.meanwhile?.(base.localPort!); }
      }
      if (!base.destroyed) base.write(message);
    };
    app.on("data", (part) => {
      rest = Buffer.concat([rest, part]);
      for (;;) {
        const head = first ? 0 : 1; // Only the first message has no letter in front of its length.
        if (rest.length < head + 4 || rest.length < head + rest.readUInt32BE(head)) return;
        const message = Buffer.from(rest.subarray(0, head + rest.readUInt32BE(head)));
        rest = rest.subarray(message.length); first = false;
        up = up.then(() => send(message, head ? String.fromCharCode(message[0]) : "")); up.catch(drop);
      }
    });
    base.on("data", (part) => {
      down = down.then(async () => {
        if (!waits) { if (!app.destroyed) app.write(part); return; }
        // ReadyForQuery ends the answer: the statement has taken effect.
        if (part.length < 6 || part[part.length - 6] !== 0x5a || part.readUInt32BE(part.length - 5) !== 5) return;
        await stop!.meanwhile?.(base.localPort!);
        app.destroy(); base.destroy();
      });
      down.catch(drop);
    });
    base.on("close", () => { void down.finally(() => app.end()); });
    app.on("close", () => { void up.finally(() => base.destroy()); });
  });
  await within(10_000, "the relay listens", new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)));
  own.hostname = "127.0.0.1"; own.port = String((server.address() as AddressInfo).port);
  return { url: own.href, seen, stopped: () => stopped, trouble,
    close: async () => { for (const socket of sockets) socket.destroy(); await within(10_000, "the relay closes", new Promise((resolve) => server.close(resolve))); } };
}

/** Work that reaches the database over such a line. */
async function over<T>(work: () => Promise<T>, stop?: Stop, idleMs?: number) {
  const url = new URL(clone!.url);
  if (idleMs) url.searchParams.set("options", `-c idle_session_timeout=${idleMs}`);
  const line = await relay(url.href, stop);
  process.env.DATABASE_URL = line.url;
  try {
    const answer = await within(60_000, "an answer to the save", work());
    assert.deepEqual(line.trouble, []);
    return { answer, seen: line.seen, stopped: line.stopped() };
  } finally {
    process.env.DATABASE_URL = clone!.url;
    await line.close();
  }
}
/** One press on 「儲存」, answered by recordPayment itself. */
async function press(input: Input, stop?: Stop, idleMs?: number) {
  const { answer, ...line } = await over(() => recordPayment(staff, input).then(() => undefined, (error: { key?: string }) => error.key ?? String(error)), stop, idleMs);
  return { error: answer, ...line };
}
/** The same request once more, over a sound line: recorded exactly once, whatever happened before. */
async function again(input: Input, hint: string) {
  const { paymentId } = await within(60_000, "an answer to the second try", recordPayment(staff, input));
  assert.deepEqual([await kept(input), await q("SELECT id::text FROM payments WHERE lease_id=$1", [input.leaseId])], [ONCE, [{ id: paymentId }]], hint);
}

const session = async (port: number) => (await q<{ pid: number; state: string }>("SELECT pid,state FROM pg_stat_activity WHERE client_port=$1 AND datname=current_database()", [port]))[0];
async function gone(port: number, ms: number) {
  await within(ms, "the session has ended", (async () => { for (const end = Date.now() + ms; Date.now() < end && await session(port); await later(5)); })());
  assert.equal(await session(port), undefined);
}
async function endSession(port: number) {
  const { pid } = await session(port);
  assert.deepEqual(await q("SELECT pg_terminate_backend($1) ok", [pid]), [{ ok: true }]);
  await gone(port, 20_000);
}

type Plan = { connection: number; statements: string[] };
/** The connection that saves the payment, and its statements from BEGIN to COMMIT, as an undisturbed save sends them. */
async function undisturbed(send: (input: Input) => Promise<unknown>): Promise<Plan> {
  let plan: Plan | undefined;
  for (let n = 0; n < 2; n++) { // The second one: whatever is read only once per process has been read by then.
    const input = await payment(), { answer, seen } = await over(() => send(input));
    assert.deepEqual(await kept(input), ONCE, JSON.stringify(answer));
    const connection = seen.findIndex((texts) => texts.some(inserts));
    plan = { connection, statements: seen[connection] };
  }
  assert.deepEqual([plan!.statements[0], plan!.statements.at(-1)], ["BEGIN", "COMMIT"]);
  return plan!;
}
let direct: Plan | undefined;
const saving = async () => direct ??= await undisturbed((input) => recordPayment(staff, input));
const at = async (find: (text: string) => boolean) => { const { connection, statements } = await saving(); return { connection, statement: statements.findIndex(find) }; };
const inserts = (text: string) => text.startsWith("INSERT INTO payments ("), commits = (text: string) => text === "COMMIT";

test("the session ends while it is idle, before the save begins: nothing is saved, the same request saves once", async () => {
  const input = await payment();
  const first = await press(input, { ...await at((text) => text === "BEGIN"), when: "before", meanwhile: (port) => gone(port, 30_000) }, IDLE_MS);
  assert.deepEqual([first.stopped, first.error, await kept(input)], ["BEGIN", "errors.generic", NOTHING]);
  await again(input, "after the idle limit");
});

test("the session is ended as the payment is written: nothing is saved, the same request saves once", async () => {
  const input = await payment(), first = await press(input, { ...await at(inserts), when: "before", meanwhile: endSession });
  assert.deepEqual([inserts(first.stopped!), first.error, await kept(input)], [true, "errors.generic", NOTHING]);
  await again(input, "after the insert");
});

test("the session is ended before COMMIT reaches it: nothing is saved, the same request saves once", async () => {
  const input = await payment(), first = await press(input, { ...await at(commits), when: "before", meanwhile: endSession });
  assert.deepEqual([first.stopped, first.error, await kept(input)], ["COMMIT", "errors.generic", NOTHING]);
  await again(input, "before COMMIT");
});

test("COMMIT is done and its answer gets lost: saved once although the answer is an error, and the same request finds that payment", async () => {
  const input = await payment(), first = await press(input, { ...await at(commits), when: "answered" });
  assert.deepEqual([first.stopped, first.error, await kept(input)], ["COMMIT", "errors.generic", ONCE]);
  await again(input, "after COMMIT");
});

test("a transaction that stays open for three times the idle limit is saved", async () => {
  const input = await payment();
  const first = await press(input, { ...await at(inserts), when: "before", meanwhile: async (port) => { await later(3 * IDLE_MS); assert.equal((await session(port))?.state, "idle in transaction"); } }, IDLE_MS);
  assert.deepEqual([inserts(first.stopped!), first.error, await kept(input)], [true, undefined, ONCE]);
  await again(input, "after a long transaction");
});

test(`${ROUNDS} saves, each ended at a random statement: saved exactly when COMMIT was done, and once after the same request again`, { timeout: 480_000 }, async (t) => {
  // The moments are statements, not times, and come from a fixed seed: the same rounds on every machine.
  let state = SEED;
  const random = (below: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return Math.floor(state / 2 ** 32 * below); };
  const { connection, statements } = await saving(), quiet = t.mock.method(console, "error", () => {}), count = { before: 0, answered: 0, saved: 0 };
  for (let round = 0; round < ROUNDS; round++) {
    const statement = random(statements.length), when = random(2) ? "answered" as const : "before" as const, input = await payment();
    const hint = `round ${round}: ${when} ${statement}: ${statements[statement].slice(0, 60)}`, first = await press(input, { connection, statement, when, meanwhile: endSession });
    const saved = when === "answered" && statements[statement] === "COMMIT";
    assert.deepEqual([first.stopped, first.error, await kept(input)], [statements[statement], "errors.generic", saved ? ONCE : NOTHING], hint);
    await again(input, hint);
    count[when]++; if (saved) count.saved++;
  }
  quiet.mock.restore();
  t.diagnostic(`${statements.length} statements; ${JSON.stringify(count)}`);
});

/** Somebody of this company who is signed in, as the route reads it from the cookie. */
async function signedIn(t: TestContext) {
  const user = randomUUID(), token = randomUUID();
  await q("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.invalid`]);
  await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [org, user]);
  const { sessionId } = await decisionSession(db, user, "staff", "manager", org);
  await q("UPDATE auth_sessions SET token_hash=$2 WHERE id=$1", [sessionId, sessionTokenHash(token)]);
  const jar: Record<string, string> = { [cookieName(SESSION_COOKIE)]: token, condola_env: "live" };
  t.mock.method(nextHeaders, "cookies", async () => ({ get: (name: string) => jar[name] ? { value: jar[name] } : undefined }));
  t.mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/m/payments/record" }));
}
/** The route's answer to what the form sends. */
async function route(body: unknown) {
  const response = await POST(new Request("https://app.example.invalid/api/flows/recordPayment", { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({ action: "recordPayment" }) });
  return { status: response.status, body: await response.json() as { ok: boolean; error?: string; result?: { paymentId: string } } };
}
const lostCommit = async (): Promise<Stop> => { const { connection, statements } = await undisturbed(route); return { connection, statement: statements.length - 1, when: "answered" }; };

test("the route: a lost answer to COMMIT is the general error, never one of the refusals, and the same request is then answered with the saved payment", async (t) => {
  await signedIn(t);
  const input = await payment(), first = await over(() => route(input), await lostCommit());
  assert.deepEqual([first.stopped, first.answer, await kept(input)], ["COMMIT", { status: 400, body: { ok: false, error: "errors.generic" } }, ONCE]);
  const second = await route(input), [{ id }] = await q("SELECT id::text FROM payments WHERE lease_id=$1", [input.leaseId]);
  assert.deepEqual([second.status, second.body.ok, second.body.result?.paymentId, await kept(input)], [200, true, id, ONCE]);
});

for (const [design, from, name] of [["3.0", "./src/components/v3/m/record-money/form", "RecordMoneyForm"], ["4.0", "./src/components/v4/record-money", "RecordMoneyFormV4"]]) {
  test(`${design}, the form and the route: an answer that gets lost keeps the request and what was typed, and the second press records nothing twice`, { timeout: 240_000 }, async (t) => {
    if (!await mountedBrowserAvailable()) return t.skip("no browser");
    await signedIn(t);
    const commit = await lostCommit(), { build } = await import("esbuild");
    const js = (await build({ stdin: { contents: `import React from "react"; import { createRoot } from "react-dom/client"; import { ${name} as Form } from "${from}";
      window.show = leaseId => createRoot(document.getElementById("root")).render(<Form choices={[{ leaseId, tenant: "甲", spaceLabel: "3F", propertyName: "示範公寓", currency: "TWD", balanceMinor: 100000, paidMinor: 0 }]} today="${today}" cancelHref="/m/payments" endpoint="/api/flows/recordPayment" />);`, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, format: "iife", platform: "browser", jsx: "automatic", tsconfig: "tsconfig.json", define: { "process.env.NODE_ENV": '"production"' }, logLevel: "silent",
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /^next\/navigation$|recording-question-actions$|components\/link$/ }, ({ path }) => ({ path, namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const useRouter = () => ({ refresh() {} }), recordingQuestionAction = async () => null, sameAsRecordedAction = async () => ({ ok: true }); export default 'a';" }));
    } }] })).outputFiles[0].text;
    const browser = await launchMountedBrowser(); t.after(() => browser.close());

    type Sent = { requestId: string; amountMajor: number };
    /** The form on a lease of its own. `answers`: what happens to each press, in turn; the route is always the real one. */
    const open = async (...answers: ((body: Sent) => Promise<{ status: number; body: unknown } | "lost">)[]) => {
      const { leaseId } = await payment(), sent: Sent[] = [], page = await browser.newPage({ viewport: { width: 390, height: 800 } });
      page.setDefaultTimeout(20_000);
      await page.route("**/*", async (request) => {
        const { pathname } = new URL(request.request().url());
        if (pathname === "/") return request.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
        if (pathname === "/api/payments/report-month") return request.fulfill({ json: { late: null } });
        if (pathname !== "/api/flows/recordPayment") return request.fulfill({ contentType: "text/css", body: "" });
        const body = request.request().postDataJSON() as Sent; sent.push(body);
        const answer = await answers[sent.length - 1](body);
        return answer === "lost" ? request.abort("connectionreset") : request.fulfill({ status: answer.status, json: answer.body });
      });
      await page.goto("http://127.0.0.1/"); await page.addScriptTag({ content: js });
      await page.evaluate((id) => (window as unknown as { show: (id: string) => void }).show(id), leaseId);
      const amount = page.getByLabel("金額（必填）");
      await amount.fill("400"); await page.getByLabel("備註（選填）").fill("note");
      return { sent, amount, page, save: page.getByRole("button", { name: "儲存" }), retry: page.getByRole("button", { name: "再試一次" }), done: page.getByText("已記下此筆款項。"),
        unknown: page.getByText(paymentRequestCopy["zh-TW"].unknown), kept: () => kept({ leaseId, requestId: sent[0].requestId } as Input) };
    };
    const overLine = (stop: Stop) => async (body: Sent) => (await over(() => route(body), stop)).answer;
    for (const [what, first, saved] of [
      ["COMMIT is done, its answer gets lost", overLine(commit), ONCE],
      ["the session is ended before COMMIT", overLine({ ...commit, when: "before", meanwhile: endSession }), NOTHING],
      ["the phone never gets the answer", async (body: Sent) => { assert.equal((await route(body)).status, 200); return "lost" as const; }, ONCE],
    ] as const) {
      const form = await open(first, route);
      await form.save.click(); await form.unknown.waitFor();
      assert.deepEqual([await form.kept(), await form.amount.inputValue(), await form.amount.isDisabled(), await form.page.getByLabel("備註（選填）").inputValue()], [saved, "400", true, "note"], what);
      await form.retry.click(); await form.done.waitFor();
      assert.equal(form.sent.length, 2); assert.deepEqual(form.sent[1], form.sent[0], what);
      assert.deepEqual(await form.kept(), ONCE, what);
      assert.equal(await form.page.getByText("已繳 NT$400・還差 NT$600").count(), 1, what);
      await form.page.close();
    }
    // A clear refusal: nothing is saved, the fields stay open, and the corrected try is a new request.
    const form = await open(route, route);
    await form.amount.fill("1001"); await form.save.click(); await form.page.getByText("金額超過待收金額。").waitFor();
    assert.deepEqual([await form.kept(), await form.amount.isDisabled()], [NOTHING, false]);
    await form.amount.fill("400"); await form.save.click(); await form.done.waitFor();
    assert.notEqual(form.sent[1].requestId, form.sent[0].requestId);
    assert.deepEqual((await form.kept()).n, [1, 1, 1, 2, 0], "recorded once, under the second request");
  });
}
