import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { ManagerShellV3 } from "../components/v3/shell/manager-shell";
import { areasFor, tabsFor } from "./nav-v3";
import type { Session } from "./types";

(globalThis as { React?: typeof React }).React = React;
const session = { kind: "staff", role: "manager", orgId: "org", liveOrgId: "org", userId: "user", sessionId: "session", name: "陳安禾", email: "fixture@example.invalid", locale: "zh-TW", environment: "live" } as unknown as Session;

test("the bell follows the company's switches the shell has read; brand_v4 off and custom roles ask nothing", async () => {
  const source = ts.transpileModule(readFileSync("src/server/staff-bell-v4.ts", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const run = async (v4: boolean, on: boolean | Error, of: object = {}) => {
    const asked: unknown[] = [], exports = {} as { staffBellV4: (value: Session) => Promise<boolean> };
    const stubs: Record<string, unknown> = { "./brand-v4": { brandV4EnabledForOrg: async (org: string) => org === "org" && v4 },
      "./company-switches": { companySwitchOn: async (...args: unknown[]) => { asked.push(args); if (on instanceof Error) throw on; return on; } } };
    // Only these two modules: nothing here can open a transaction or take a lock.
    new Function("require", "exports", source)((name: string) => stubs[name] ?? assert.fail(name), exports);
    return [await exports.staffBellV4({ ...session, ...of } as Session), asked];
  };
  const read = [["org", "notification_center_v2"]];
  assert.deepEqual(await run(true, true), [true, read]); assert.deepEqual(await run(true, false), [false, read]); assert.deepEqual(await run(true, new Error("read")), [false, read]);
  assert.deepEqual(await run(false, true), [false, []]);
  assert.deepEqual(await run(true, true, { customRole: { assigned: true } }), [false, []]); assert.deepEqual(await run(true, true, { customRole: { assigned: false } }), [true, read]);
  assert.deepEqual(await run(true, true, { kind: "owner" }), [false, []]);
});

test("the shell: a named link to 通知 on the phone's bar and the computer's, and without the bell the shell is unchanged", () => {
  const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
  const shell = (extra: { bell?: boolean; locale?: "zh-TW" | "en" }) => renderToStaticMarkup(<AppRouterContext.Provider value={router}><PathnameContext.Provider value="/m"><ManagerShellV3 areas={areasFor(session)} tabs={tabsFor(session)} locale="zh-TW" name="陳安禾" role="manager" firm="示範公司"
    sandbox={false} showReset={false} hasLiveCompany canSwitchCompany={false} todayTitle="今天" buildSha="fixture" trialBanner={null} {...extra}><p>PAGE</p></ManagerShellV3></PathnameContext.Provider></AppRouterContext.Provider>);
  const bells = (out: string) => out.match(/<a[^>]*data-testid="shell-bell"[^>]*>.*?<\/a>/g) ?? [];
  const on = shell({ bell: true });
  assert.equal(bells(on).length, 2); for (const bell of bells(on)) { assert.match(bell, /href="\/m\/notifications"/); assert.match(bell, /aria-label="通知"/); }
  assert.match(bells(shell({ bell: true, locale: "en" })).join(), /aria-label="Notifications"/);
  assert.equal(bells(on).reduce((out, bell) => out.replace(bell, ""), on), shell({})); assert.equal(shell({ bell: false }), shell({}));
});
