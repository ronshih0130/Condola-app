import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as ts from "typescript";
import { areaForPath, areasFor, tabsFor, type NavV3Extra } from "./nav-v3";
import { can } from "./perms";
import type { Session } from "./types";

const staff = (role: string, more: object = {}) => ({ kind: "staff", role, orgId: "org", liveOrgId: "org", userId: "user", sessionId: "session", locale: "zh-TW", environment: "live", ...more }) as unknown as Session;
const ids = (session: Session, extra?: NavV3Extra) => areasFor(session, extra).map(area => area.id);

test("租約 leaves both menus of whoever the lease list refuses; nothing else moves, and one lease still belongs to 租約", () => {
  const accountant = staff("accountant"), before = ids(accountant);
  assert.ok(before.includes("leases"));
  assert.deepEqual(ids(accountant, { leasesOff: false }), before);
  assert.deepEqual(ids(accountant, { leasesOff: true }), before.filter(id => id !== "leases"));
  // The phone: five areas are left, so all of them fit and nothing waits under 更多.
  assert.deepEqual(tabsFor(accountant, { leasesOff: true }).map(tab => tab.id), ["today", "properties", "money", "maintenance", "settings"]);
  assert.equal(areaForPath("/m/leases/some-lease")?.id, "leases");
});

test("it asks for the page's own right, not for a role, and reads only the switches the shell already has", async () => {
  const source = ts.transpileModule(readFileSync("src/server/lease-menu.ts", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const run = async (session: Session, on: boolean | Error = true) => {
    const asked: unknown[] = [], exports = {} as { leaseListClosed: (value: Session) => Promise<boolean> };
    const stubs: Record<string, unknown> = { "./perms": { can }, "./company-switches": { companySwitchOn: async (...args: unknown[]) => { asked.push(args); if (on instanceof Error) throw on; return on; } } };
    new Function("require", "exports", source)((name: string) => stubs[name] ?? assert.fail(name), exports);
    return [await exports.leaseListClosed(session), asked];
  };
  const read = [["org", "daily_ops_panel"]];
  assert.deepEqual(await run(staff("accountant")), [true, read]);
  assert.deepEqual(await run(staff("accountant"), false), [false, read], "the older list opens for everyone who sees properties");
  assert.deepEqual(await run(staff("accountant"), new Error("read")), [false, read], "a failed read takes no entry away");
  for (const role of ["admin", "manager"]) assert.deepEqual(await run(staff(role)), [false, []], role);
  const custom = (...keys: string[]) => staff("manager", { customRole: { nativeRole: "manager", assigned: true, orgId: "org", userId: "user", sessionId: "session", keys } });
  assert.deepEqual(await run(custom("props.view")), [true, read]);
  assert.deepEqual(await run(custom("props.view", "leases.edit")), [false, []]);
  assert.deepEqual(await run({ kind: "owner", role: null, orgId: "org" } as unknown as Session), [false, []]);
  assert.match(readFileSync("src/server/mgt175-lists.ts", "utf8"), /if \(kind==="leases"\) assertPerm\(session,"leases\.edit"\);/);
});

test("the side bar, the bottom menu and 更多 get the same answer", () => {
  assert.match(readFileSync("src/app/m/layout.tsx", "utf8"), /const nav = \{[^;]*, leasesOff: await leaseListClosed\(session\), /);
  assert.match(readFileSync("src/app/m/more/page.tsx", "utf8"), /const nav = \{[^;]*, \.\.\.\(await leaseListClosed\(session\) \? \{ leasesOff: true \} : \{\}\), /);
  // The word above one lease follows the same rule, in both versions.
  const page = readFileSync("src/components/v3/m/leases/mgt180-page.tsx", "utf8");
  assert.match(page, /noList = await leaseListClosed\(session\);/); assert.equal(page.match(/current=\{route\.tab\} noList=\{noList\}/g)?.length, 2);
});
