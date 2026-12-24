import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

// PLT-55: the page inside LINE. The real script in a sandbox; LINE and our server are stand-ins.
const script = readFileSync("public/line-bootstrap.js", "utf8");
type Call = { path: string; body: Record<string, unknown>; keepalive?: boolean };
function page(getFriendship: unknown, over: Record<string, unknown> = {}, loggedIn = true) {
  /** The two clocks of the page, in milliseconds. */
  const clock = { ticks: 5, time: 1_800_000_000_000 };
  const form = { elements: { consent: { checked: true } }, onsubmit: undefined as undefined | ((event: { preventDefault(): void }) => Promise<void>) };
  const calls: Call[] = [], next: string[] = [], timers: (() => void)[] = [];
  const config = { unified: true, liffId: "local", orgId: "org", flow: null, csrf: "proof", persona: "vendor", askFriend: true, ...over };
  const sandbox = {
    URL, URLSearchParams, console: { log: () => assert.fail("no log"), warn: () => assert.fail("no log"), error: () => assert.fail("no log") },
    performance: { now: () => clock.ticks }, Date: { now: () => clock.time },
    document: { getElementById: (id: string) => id === "line-confirm" ? form : null, querySelectorAll: () => [] }, window: {}, history: { replaceState: () => {} },
    location: { origin: "https://local.test", href: "https://local.test/liff", pathname: "/liff", search: "", hash: "", assign: (value: string) => next.push(value) },
    setTimeout: (work: () => void) => { timers.push(work); return 1; },
    fetch: async (path: string, options: { body?: string; keepalive?: boolean } = {}) => {
      calls.push({ path, body: options.body ? JSON.parse(options.body) : {}, ...(options.keepalive ? { keepalive: true } : {}) });
      if (path.endsWith("friendship")) throw new Error("our server is down");
      return { ok: true, json: async () => path.endsWith("flows") ? { flow: "opaque" } : { next: "/vendor-account" } };
    },
    config, sdk: { isLoggedIn: () => loggedIn, getIDToken: () => "local-id-token", login: () => next.push("login"), getFriendship,
      getProfile: () => assert.fail("never asked for the profile") },
  };
  runInNewContext(script, sandbox);
  const run = async () => { await runInNewContext("runLinePortal(config,sdk)", sandbox); await new Promise(resolve => setImmediate(resolve)); };
  const send = async () => { await form.onsubmit!({ preventDefault() {} }); await new Promise(resolve => setImmediate(resolve)); };
  return { clock, send, calls, next, timers, run, reports: () => calls.filter(call => call.path === "/api/line/friendship") };
}

test("PLT-55 LINE's yes or no goes to our server with the ID token, after the sign-in and without holding it up", async () => {
  for (const friendFlag of [true, false]) {
    const at = page(async () => ({ friendFlag }));
    await at.run();
    assert.deepEqual(at.reports(), [{ path: "/api/line/friendship", keepalive: true, body: { flow: "opaque", csrf: "proof", idToken: "local-id-token", friend: String(friendFlag), age: "0" } }]);
    assert.ok(at.calls.findIndex(call => call.path.endsWith("session")) < at.calls.findIndex(call => call.path.endsWith("friendship")));
    assert.deepEqual(at.next, ["/vendor-account"], "our own server's failure changes nothing either");
  }
});

test("PLT-55 no clear answer sends nothing, and the sign-in is the same", async () => {
  const never = (): Promise<unknown> => new Promise(() => {});
  for (const [name, ask] of Object.entries({ refused: async () => { throw new Error("no permission"); }, thrown: () => { throw new Error("no permission"); },
    empty: async (): Promise<unknown> => undefined, words: async () => ({ friendFlag: "true" }), number: async () => ({ friendFlag: 1 }), slow: never, missing: undefined })) {
    const at = page(ask);
    await at.run();
    assert.deepEqual(at.reports(), [], name);
    assert.deepEqual(at.next, ["/vendor-account"], name);
    // The three seconds are over.
    for (const over of at.timers) over();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(at.reports(), [], name);
  }
});

test("PLT-55 the page asks only when the server said so, and only a person LINE has signed in", async () => {
  for (const askFriend of [undefined, false, "true"]) await page(() => assert.fail("not asked"), { askFriend }).run();
  const out = page(() => assert.fail("not asked"), {}, false);
  await out.run();
  assert.deepEqual(out.reports(), []);
  assert.deepEqual(out.next, ["login"]);
});

test("PLT-55 the helper's sheet belongs to the same LINE channel: it asks once and reports the same way", async () => {
  let asked = 0;
  const at = page(async () => { asked += 1; return { friendFlag: true }; }, { entry: "sheet" });
  await at.run();
  assert.equal(asked, 1);
  assert.deepEqual(at.reports(), [{ path: "/api/line/friendship", keepalive: true, body: { flow: "opaque", csrf: "proof", idToken: "local-id-token", friend: "true", age: "0" } }]);
  assert.equal(at.next.length, 1);
});

test("PLT-55 the answer goes with the time since the question, also when one of the two clocks stands still or was set back", async () => {
  for (const [ticks, time, age] of [[2500.2, 2000, "2501"], [0, 40_000, "40000"], [900, -3_600_000, "900"]] as const) {
    const at = page(async () => { at.clock.ticks += ticks; at.clock.time += time; return { friendFlag: true }; });
    await at.run();
    assert.deepEqual(at.reports().map(call => call.body.age), [age]);
  }
});

test("PLT-55 a page with a form asks when the form is sent, not when it opens", async () => {
  for (const over of [{ purpose: "manage" }, { purpose: "bind", flow: "opaque" }, { purpose: "invite", flow: "opaque" }, { purpose: "invite", flow: "opaque", persona: "owner" }]) {
    let asked = 0, friendFlag = true;
    const at = page(async () => { asked += 1; return { friendFlag }; }, { persona: "tenant", ...over });
    await at.run();
    assert.equal(asked, 0, JSON.stringify(over));
    // They leave the account while the form is open, and send it five minutes later.
    friendFlag = false; at.clock.ticks += 300_000; at.clock.time += 300_000;
    await at.send();
    assert.equal(asked, 1);
    assert.deepEqual(at.reports().map(call => [call.body.friend, call.body.age, call.body.flow]), [["false", "0", "opaque"]], JSON.stringify(over));
  }
});

test("PLT-55 our own code never asks LINE for a profile", () => {
  // The bundled SDK contains the function; nothing of ours calls it.
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "src", "public"], { encoding: "utf8" }).split("\0")
    .filter(file => /\.(?:[cm]?[jt]sx?)$/.test(file) && !/\.test\.tsx?$/.test(file) && file !== "public/line-liff-sdk.js");
  assert.ok(files.includes("public/line-bootstrap.js") && files.includes("src/server/line/login-link.ts"));
  for (const file of files) assert.doesNotMatch(readFileSync(file, "utf8"), /getProfile|v2\/profile|bot\/profile|oauth2\/v2\.1\/userinfo|getDecodedIDToken/, file);
});
/** The ID token carries the name and the picture. Our page code hands it to our server unopened: every use is the request's own field. */
function opensIdToken(source: string) {
  const rest = source.replace(/\bidToken: (?:sdk\.isLoggedIn\(\) \? )?(?:sdk|liff)\.getIDToken\(\)(?: \|\| "")?(?: : "")?(?=,| ?\})/g, "");
  return /getIDToken|idToken|IDToken|LIFF_STORE|\batob\b|base64|jwt/i.test(rest);
}
test("PLT-55 our own page code never opens LINE's ID token", () => {
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "public"], { encoding: "utf8" }).split("\0")
    .filter(file => /\.(?:[cm]?js)$/.test(file) && file !== "public/line-liff-sdk.js" && /line-liff-sdk|getIDToken|\bliff\b/.test(readFileSync(file, "utf8")));
  assert.ok(files.includes("public/line-bootstrap.js") && files.includes("public/helper-sheet-done.js"));
  for (const file of files) assert.equal(opensIdToken(readFileSync(file, "utf8")), false, file);
  for (const line of ['JSON.parse(atob(liff.getIDToken().split(".")[1])).exp', "const token = sdk.getIDToken();", "send({ idToken: liff.getIDToken().split('.')[1] })",
    'localStorage.getItem("LIFF_STORE:id:IDToken")', "const { idToken } = body;", 'liff["getIDToken"]()'])
    assert.equal(opensIdToken(script + "\n" + line), true, line);
});
