// PLT-60: an admin or manager connects a LINE account. The way there and back, and what the page says. The database's part is in staff-line.integration.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import React, { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { StaffLineProps } from "../components/v4/staff-line";
import { ownerGroupCopy } from "../i18n/lanes/line-owner-group";
import { staffLineCopy } from "../i18n/lanes/staff-line";

function load<T>(file: string, mocks: Record<string, unknown>): T {
  const fromFile = createRequire(resolve(file)), exports = {};
  const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  new Function("require", "exports", code)((name: string) => name in mocks ? mocks[name] : fromFile(name.replace(/^@\//, `${resolve("src")}/`)), exports);
  return exports as T;
}
const page = (said: string, panel = "line") => `/m/account?panel=${panel}&line=${said}`;
class Redirect extends Error { constructor(public to: string) { super(to); } }
const redirect = (to: string) => { throw new Redirect(to); };
const sentTo = async (run: () => Promise<unknown>) => { try { await run(); } catch (error) { if (error instanceof Redirect) return error.to; throw error; } return assert.fail("no redirect"); };

test("PLT-60 back from LINE: always on to the account page, with nothing of the address in it, and the browser's half is used up", async () => {
  let session: object | null = { kind: "staff" }, terms = false, result: string | Error = "ok"; const asked: unknown[] = [], logs: unknown[] = [];
  const { GET } = load<typeof import("../app/api/staff-line/callback/route")>("src/app/api/staff-line/callback/route.ts", {
    "next/navigation": { redirect }, "@/server/session": { readSession: async () => session }, "@/server/errors": { logServerError: (tag: string) => { logs.push(tag); } },
    "@/server/consent-gate": { requireCurrentConsent: async () => terms ? new Response(null, { status: 403 }) : null, resolveEntryLocation: async (next: string) => `/consent?next=${encodeURIComponent(next)}` },
    "@/server/line/staff-connect": { finishStaffLine: async (_who: unknown, back: object) => { asked.push(back); if (result instanceof Error) throw result; return result; } },
  });
  const go = () => GET(new Request("https://local.invalid/api/staff-line/callback?state=made-up-state&code=made-up-code", { headers: { cookie: "condola_staff_line=made-up-half; other=1" } }));
  for (const said of ["ok", "taken", "off", "failed"]) {
    result = said; const answer = await go(); assert.deepEqual([answer.status, answer.headers.get("location"), answer.headers.get("cache-control"), answer.headers.get("referrer-policy")], [303, page(said), "private, no-store", "no-referrer"]);
    assert.match(answer.headers.get("set-cookie")!, /condola_staff_line=;(?=.*Max-Age=0)(?=.*Path=\/api\/staff-line)(?=.*HttpOnly)(?=.*Secure)/i);
  }
  assert.deepEqual(asked[0], { state: "made-up-state", code: "made-up-code", keep: "made-up-half" });
  result = new Error("made-up-code"); assert.equal((await go()).headers.get("location"), page("failed")); assert.deepEqual(logs, ["staff-line-callback"]);
  asked.length = 0; terms = true; assert.equal((await go()).headers.get("location"), `/consent?next=${encodeURIComponent(page("failed"))}`, "new terms come first");
  session = null; assert.equal(await sentTo(go), `/login?next=${encodeURIComponent(page("failed"))}`, "another browser"); assert.deepEqual(asked, [], "and nothing is saved");
});
test("PLT-60 the two buttons: to LINE with a cookie only this path gets, and the end is said only when it is true", async () => {
  let begun: unknown = { url: "https://access.line.me/made-up", keep: "half" }, ends: (Error | null)[] = [], session = { kind: "staff", environment: "live", userId: "u", orgId: "o" }; const jar: unknown[][] = [], sql: unknown[][] = [];
  const { actionConnectStaffLine: connect, actionDisconnectStaffLine: end } = load<typeof import("./line/staff-connect-actions")>("src/server/line/staff-connect-actions.ts", {
    "next/headers": { cookies: async () => ({ set: (...all: unknown[]) => { jar.push(all); } }) }, "next/navigation": { redirect }, "../consent-gate": { requireCurrentConsent: async () => {} }, "../session": { getSession: async () => session },
    "../db": { tx: async (_user: string, run: (c: unknown) => unknown) => { const error = ends.shift(); if (error) throw error; return run({ query: async (...all: unknown[]) => { sql.push(all); } }); } },
    "./staff-connect": { beginStaffLine: async () => { if (begun instanceof Error) throw begun; return begun; } },
  });
  assert.equal(await sentTo(connect), "https://access.line.me/made-up"); assert.deepEqual(jar, [["condola_staff_line", "half", { httpOnly: true, secure: true, sameSite: "lax", path: "/api/staff-line", maxAge: 600 }]]);
  begun = null; assert.equal(await sentTo(connect), page("off")); begun = new Error("no database"); assert.equal(await sentTo(connect), page("failed")); assert.equal(jar.length, 1);
  assert.equal(await sentTo(end), page("ended")); assert.deepEqual(sql, [["SELECT app.staff_line_end($1)", ["o"]]]);
  ends = [new Error("lost")]; assert.equal(await sentTo(end), page("ended"), "asked again"); ends = [new Error("lost"), new Error("lost")]; assert.equal(await sentTo(end), page("failed", "line-end"));
  sql.length = 0; for (const other of [{ ...session, kind: "owner" }, { ...session, environment: "sandbox" }]) { session = other; assert.equal(await sentTo(end), page("failed", "line-end")); } assert.deepEqual(sql, []);
});
test("PLT-60 the panel: the state comes from the database, whatever the address says", () => {
  const { StaffLineRowV4: Row, StaffLinePanelV4: Panel } = load<typeof import("../components/v4/staff-line")>("src/components/v4/staff-line.tsx", {
    "@/components/link": { __esModule: true, default: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a> },
    "./sheet": { SheetV4: ({ title, children }: { title: string; children: ReactNode }) => <dialog aria-label={title}>{children}</dialog> } });
  const c = staffLineCopy["zh-TW"], none = { open: true, connected: false, company: "範例管理公司" }, on = { ...none, connected: true };
  const draw = (line: StaffLineProps["line"], panel?: string, said?: string) => renderToStaticMarkup(<Panel locale="zh-TW" line={line} panel={panel} said={said} connect={async () => {}} disconnect={async () => {}} />);
  assert.ok(renderToStaticMarkup(<Row locale="zh-TW" line={none} />).includes(c.none)); assert.ok(renderToStaticMarkup(<Row locale="zh-TW" line={on} />).includes(c.on));
  for (const panel of [undefined, "name", "x"]) assert.equal(draw(on, panel), "");
  const first = draw(none, "line"); for (const words of [c.about, c.limits, c.connect]) assert.ok(first.includes(words)); assert.doesNotMatch(first, /role="(alert|status)"/);
  for (const [said, words] of [["failed", c.failed], ["off", c.off], ["taken", "這個 LINE 帳號已由範例管理公司的另一位同事綁定。"]] as const) { const html = draw(none, "line", said); assert.ok(html.includes('role="alert"') && html.includes(words), said); assert.ok(html.includes("staff-line-connect")); }
  assert.ok(draw(none, "line", "ended").includes(c.ended)); assert.ok(!draw(none, "line", "ok").includes(c.connected), "an address alone claims nothing");
  const connected = draw(on, "line", "ok"); assert.ok(connected.includes(c.connected) && connected.includes(c.end)); assert.ok(!connected.includes("staff-line-connect")); for (const said of ["failed", "off", "ended", "x"]) assert.ok(!draw(on, "line", said).includes("role="), said);
  const ask = draw(on, "line-end"); assert.ok(ask.includes(c.askWhy) && ask.includes("staff-line-end-yes")); assert.ok(draw(on, "line-end", "failed").includes(c.endFailed)); assert.ok(!draw(none, "line-end").includes("staff-line-end-yes"), "nothing to end");
  const closed = draw({ ...none, open: false }, "line"); assert.ok(closed.includes(c.off)); assert.ok(!closed.includes("staff-line-connect"));
});
test("PLT-60 the sentences: both languages complete, and the button's name is the one in the group", () => {
  const { "zh-TW": zh, en } = staffLineCopy; assert.deepEqual(Object.keys(zh), Object.keys(en)); assert.doesNotMatch(JSON.stringify(staffLineCopy), /119|您|輪到|還沒/);
  for (const words of [zh.about, en.about]) assert.ok(words.includes(`「${ownerGroupCopy.startButton}」`)); for (const words of [zh.taken, en.taken]) assert.equal(words.split("{company}").length, 2);
});
