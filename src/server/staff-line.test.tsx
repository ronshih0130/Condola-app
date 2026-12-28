// PLT-60: an admin or manager connects a LINE account. The way there and back, and what the page says. The database's part is in staff-line.integration.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import React, { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { entryText } from "../components/v3/m/settings/audit";
import { ownerGroupCopy } from "../i18n/lanes/line-owner-group";
import { staffLineCopy } from "../i18n/lanes/staff-line";
import { presentAuditV3 } from "./b073-audit";
import type { StaffLine } from "./line/staff-connect";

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
    result = said; const answer = await go(); assert.deepEqual([answer.status, answer.headers.get("location"), answer.headers.get("cache-control"), answer.headers.get("referrer-policy")], [303, said === "ok" ? "/m/account?line=ok" : page(said), "private, no-store", "no-referrer"]);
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
  assert.equal(await sentTo(end), "/m/account?line=ended"); assert.deepEqual(sql, [["SELECT app.staff_line_end($1)", ["o"]]]);
  ends = [new Error("lost")]; assert.equal(await sentTo(end), "/m/account?line=ended", "asked again"); ends = [new Error("lost"), new Error("lost")]; assert.equal(await sentTo(end), page("failed", "line-end"));
  sql.length = 0; for (const other of [{ ...session, kind: "owner" }, { ...session, environment: "sandbox" }]) { session = other; assert.equal(await sentTo(end), page("failed", "line-end")); } assert.deepEqual(sql, []);
});
test("PLT-82-AC18 the panel: the state comes from the database, whatever the address says", () => {
  const { StaffLineSectionV4: Section, StaffLinePanelV4: Panel, StaffLineNoticeV4: Notice } = load<typeof import("../components/v4/staff-line")>("src/components/v4/staff-line.tsx", {
    "@/components/link": { __esModule: true, default: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a> },
    "./sheet": { SheetV4: ({ title, children }: { title: string; children: ReactNode }) => <dialog aria-label={title}>{children}</dialog> } });
  const c = staffLineCopy["zh-TW"], none: StaffLine = { may: true, open: true, connected: null, several: false }, on: StaffLine = { ...none, connected: "2026-12-27T17:00:00+00:00" };
  const draw = (line: StaffLine, panel?: string, said?: string) => renderToStaticMarkup(<Panel locale="zh-TW" line={line} panel={panel} said={said} connect={async () => {}} disconnect={async () => {}} />);
  const has = (html: string, yes: string[], no: string[], why = "") => { for (const words of yes) assert.ok(html.includes(words), `${why} ${words}`); for (const words of no) assert.ok(!html.includes(words), `${why} not ${words}`); };
  const row = (line: StaffLine) => renderToStaticMarkup(<Section locale="zh-TW" line={line} />); has(row(none), [c.section, c.row, c.none], [c.on]); has(row(on), [c.row, c.on], [c.none]);
  for (const panel of [undefined, "name", "x"]) assert.equal(draw(on, panel), "");
  has(draw(none, "line"), [c.title, c.direct, c.limits, c.kept, "staff-line-connect", c.cancel], [c.several, 'role="alert"', 'role="status"']); has(draw({ ...none, several: true }, "line"), [c.several, c.limits], [c.direct]);
  for (const [said, words] of [["failed", c.failed], ["off", c.off], ["taken", c.taken]] as const) has(draw(none, "line", said), ['role="alert"', words, "staff-line-connect"], [], said);
  const told = (line: StaffLine, said?: string) => renderToStaticMarkup(<Notice locale="zh-TW" line={line} said={said} />); has(told(on, "ok"), ['role="status"', c.linked], []); has(told(none, "ended"), [c.unlinked], []);
  for (const [line, said] of [[none, "ok"], [on, "ended"], [on, "failed"], [none, "x"], [none, undefined]] as const) assert.equal(told(line, said), "", "an address alone claims nothing");
  has(draw(on, "line"), ["已連結，2026/12/28", c.again, c.end], ["staff-line-connect", c.role, c.several]); for (const said of ["ok", "failed", "off", "ended", "x", undefined]) has(draw(on, "line", said), [], ["role="], said);
  has(draw({ ...on, several: true }, "line"), [c.several], [c.again]); has(draw({ ...on, may: false, open: false }, "line"), [c.role, c.end], [c.again]); has(draw({ ...on, open: false }, "line"), [c.end], [c.again, c.role, c.several], "a switch is off");
  has(draw(on, "line-end"), [c.ask, c.askWhy, c.keep, "staff-line-end-yes"], ['role="alert"']); has(draw(on, "line-end", "failed"), [c.endFailed], []); has(draw(none, "line-end"), [], ["staff-line-end-yes"], "nothing to end");
  const gone = { ...none, may: false, open: false }; assert.deepEqual([row(gone), draw(gone, "line"), draw(gone, "line-end")], ["", "", ""], "no row for them"); assert.ok(told(gone, "ended").includes(c.unlinked), "what they just did is said");
  for (const said of ["off", "failed"]) has(draw(gone, "line", said), [c.off], ["staff-line-connect", c.failed], said);
});
test("PLT-82-AC18 the sentences: both languages complete, and the button's name is the one in the group", () => {
  const { "zh-TW": zh, en } = staffLineCopy; assert.deepEqual(Object.keys(zh), Object.keys(en)); assert.doesNotMatch(JSON.stringify(staffLineCopy), /119|您|輪到|還沒|綁定/);
  for (const words of [zh.direct, zh.again, en.direct, en.again]) assert.ok(words.includes(`「${ownerGroupCopy.startButton}」`)); for (const words of [zh.since, en.since]) assert.equal(words.split("{date}").length, 2);
});
test("PLT-82-AC18 the log says who linked or unlinked LINE, with the time alone beside it", () => {
  const session = { locale: "zh-TW", calendar: "gregorian" } as const, now = Date.parse("2026-12-28T00:00:00Z"), row = (event_type: string, table_name = "staff_line_accounts") => ({ id: "1", occurred_us: "1", occurred_taipei: "2026-12-27 15:02", action: "insert", event_type, table_name, row_id: "00000000-0000-4000-8000-000000000001", changed_cols: null, actor_name: "範例經理" }) as unknown as Parameters<typeof presentAuditV3>[0];
  const said = (event: string) => { const entry = presentAuditV3(row(event), null, session, now); return [entryText("zh-TW", entry), entryText("en", entry), entry.legacy]; };
  assert.deepEqual(said("staff_line_connected"), ["範例經理連結了 LINE", "範例經理 linked LINE", null]); assert.deepEqual(said("staff_line_disconnected"), ["範例經理取消了 LINE 連結", "範例經理 unlinked LINE", null]);
  assert.equal(presentAuditV3(row("staff_line_connected", "contacts"), null, session, now).event ?? null, null, "only this table's row");
});
