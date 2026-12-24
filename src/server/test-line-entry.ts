import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { GET as openOwner } from "../app/(line)/o/liff/route";
import { GET as openShared } from "../app/(line)/liff/route";
import { GET as openTenant } from "../app/(line)/t/liff/route";
import { GET as openVendor } from "../app/(line)/v/liff/route";
import { GET as links } from "../app/api/line/links/route";
import { POST as entry } from "../app/api/line/entry/route";
import { POST as flows } from "../app/api/line/flows/route";
import { POST as session } from "../app/api/line/session/route";
import { ORG_ID } from "./ids";
import { db, it, linkIsWell, orgFlags, ON, setPlatform } from "./test-line-now";

// PLT-55 / G4, for tests only: what happens between the button of a message and the page. LINE opens our entry page; its own
// script (public/line-bootstrap.js) runs and asks our own endpoints, with the cookies they set. LINE's file is the stand-in.
const SITE = "https://staging.condola.app", SHARED = "1234567890-Shared";
const PAGES: Record<string, string> = { "local-tenant": "/t/liff", "local-vendor": "/v/liff", "local-owner": "/o/liff", [SHARED]: "/liff" };
const ROUTES: Record<string, (request: Request) => Promise<Response>> = { "GET /liff": openShared, "GET /t/liff": openTenant, "GET /v/liff": openVendor, "GET /o/liff": openOwner,
  "GET /api/line/links": links, "POST /api/line/entry": entry, "POST /api/line/flows": flows, "POST /api/line/session": session };

/** LINE's proof of who is reading. */
function idToken(person: string) {
  const now = Math.floor(Date.now() / 1000);
  const content = [{ alg: "HS256" }, { iss: "https://access.line.me", aud: "local-login", sub: person, iat: now - 1, exp: now + 300, jti: randomUUID() }]
    .map(part => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
  return `${content}.${createHmac("sha256", "synthetic").update(content).digest("base64url")}`;
}

/** This person presses the button in LINE: the first address of ours that is no entry page any more. It fails if the entry
 * page stays open, and says what the endpoints answered. `jar` holds the browser's cookies, before and after. */
export async function throughLine(link: string, person: string, jar: Map<string, string>): Promise<string> {
  // These tests press more buttons in a minute than a company's people may in a quarter of an hour.
  await db.query("DELETE FROM app.b033_line_limits");
  const answers: string[] = [], open = () => new Error(`the entry page stays open: ${answers.join(", ")}`);
  const ask = async (path: string, init: RequestInit = {}) => {
    const url = new URL(path, SITE), route = ROUTES[`${init.method ?? "GET"} ${url.pathname}`];
    assert.ok(route, `the entry asks for ${init.method ?? "GET"} ${url.pathname}`);
    const answer = await route(new Request(url, { method: init.method, body: init.body, headers: { ...init.headers as Record<string, string>, origin: SITE,
      cookie: [...jar].map(([key, value]) => `${key}=${value}`).join("; ") } }));
    answers.push(`${init.method ?? "GET"} ${url.pathname} ${answer.status}${answer.ok ? "" : ` ${(await answer.clone().text()).slice(0, 100)}`}`);
    for (const set of answer.headers.getSetCookie()) {
      const [, key, value] = /^([^=]+)=([^;]*)/.exec(set)!;
      if (value && !/Max-Age=0/i.test(set)) jar.set(key, value); else jar.delete(key);
    }
    return answer;
  };
  const pressed = new URL(link);
  if (pressed.origin === SITE) return pressed.pathname + pressed.search;
  assert.equal(pressed.origin, "https://liff.line.me");
  let next = PAGES[pressed.pathname.slice(1)] + pressed.search;
  for (let i = 0; i < 5; i++) {
    if (!Object.values(PAGES).includes(new URL(next, SITE).pathname)) return next;
    const page = await ask(next), moved = page.headers.get("location");
    if (moved) { const to = new URL(moved, SITE); assert.equal(to.origin, SITE); next = to.pathname + to.search; continue; }
    const config = /<script type="application\/json" id="line-bootstrap">([\s\S]*?)<\/script>/.exec(await page.text())?.[1];
    if (!config) throw open();
    const here = new URL(next, SITE), kept = new Map<string, string>(), went: string[] = [], move = (to: string) => { went.push(to); };
    const liff = { init: async () => {}, isLoggedIn: () => true, isInClient: () => true, getIDToken: () => idToken(person), getFriendship: async () => ({ friendFlag: true }),
      login: () => { throw new Error("no second sign-in"); }, logout: () => { throw new Error("no sign-out"); } };
    const panel = { innerHTML: "" }, status = { dataset: {}, hidden: true, textContent: "" };
    // The page loads LINE's file by its address. Here it is the stand-in.
    const script = readFileSync("public/line-bootstrap.js", "utf8").split('(await import("/line-liff-sdk.js")).default');
    assert.equal(script.length, 2);
    await runInNewContext(script.join("window.liff"), { URL, URLSearchParams, setTimeout, clearTimeout, performance, fetch: ask, window: { liff },
      document: { cookie: "", querySelectorAll: () => [], getElementById: (id: string) => id === "line-bootstrap" ? { textContent: config } : id === "line-panel" ? panel : id === "line-status" ? status : null },
      sessionStorage: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => kept.set(key, value), removeItem: (key: string) => kept.delete(key) },
      history: { replaceState: (_state: unknown, _title: string, to: string) => { here.href = new URL(to, here).href; } },
      location: { origin: SITE, get href() { return here.href; }, get pathname() { return here.pathname; }, get search() { return here.search; }, assign: move, replace: move } });
    if (!went.length) throw open();
    assert.equal(went.length, 1, `one way on: ${went}`);
    const to = new URL(went[0], SITE);
    assert.equal(to.origin, SITE);
    next = to.pathname + to.search;
  }
  throw new Error("the entry leads round and round");
}

/** For the time of `work` every kind of person comes in through one page (`line_unified_entry`). The database forgets every
 * address with another setup, so these people have signed in again. */
export async function oneEntry<T>(contacts: string[], work: () => Promise<T>): Promise<T> {
  const again = async () => { await db.query("SELECT app.b033_channel_verify($1)", [it.channel]); for (const contact of contacts) await linkIsWell(contact); };
  await db.query("SELECT app.b033_liff_configure_unified($1,$2)", [it.channel, SHARED]);
  await orgFlags({ line_unified_entry: true });
  await setPlatform("line_unified_entry", { ...ON, expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString().replace(/\.\d+Z$/, "Z") });
  try {
    await again();
    assert.equal((await db.query("SELECT app.b033_unified_enabled($1) yes", [ORG_ID])).rows[0].yes, true);
    return await work();
  } finally {
    await db.query("DELETE FROM platform_settings WHERE key='line_unified_entry'");
    await orgFlags({ line_unified_entry: false });
    await db.query("SELECT app.b033_liff_configure($1,'local-tenant','local-vendor','local-owner')", [it.channel]);
    await again();
  }
}
