import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ownerGroupCopy } from "../i18n/lanes/line-owner-group";
import { ownerGroupSetupCopy } from "../i18n/lanes/owner-group-setup";
import { areasFor, navLabel } from "./nav-v3";
import type { Session } from "./types";

test("PLT-60 the page's sentences: both languages complete, and nothing that must not stand there", () => {
  const { "zh-TW": zh, en } = ownerGroupSetupCopy, slots = (value: string | readonly string[]) => [...new Set([value].flat().join("").match(/\{\w+\}/g) ?? [])].sort();
  assert.deepEqual(Object.keys(zh), Object.keys(en)); for (const key of Object.keys(zh) as (keyof typeof zh)[]) assert.deepEqual(slots(zh[key]), slots(en[key]), key);
  assert.doesNotMatch(JSON.stringify([ownerGroupSetupCopy, ownerGroupCopy]), /119|您|輪到|還沒/); assert.doesNotMatch(zh.bad + zh.badNext + en.bad + en.badNext, /過期|24|expired|不存在|其他公司|another company/, "the bad link gives no reason"); assert.match(ownerGroupCopy.startButton, /屋主群組/);
});
test("PLT-60 the menu: only where the layout says so", () => {
  const session = { kind: "staff", role: "manager", locale: "zh-TW", userId: "u", orgId: "o", environment: "live", permissions: null } as unknown as Session, links = (ownerGroups?: boolean) => JSON.stringify(areasFor(session, ownerGroups === undefined ? {} : { ownerGroups }));
  assert.ok(links(true).includes("/m/owner-groups")); assert.ok(!links(false).includes("/m/owner-groups")); assert.ok(!links().includes("/m/owner-groups")); assert.deepEqual([navLabel("ownerGroups.nav", "zh-TW"), navLabel("ownerGroups.nav", "en")], ["屋主群組", "Owner groups"]);
});
test("PLT-60 the token stays in the open page: the browser keeps it nowhere else", () => {
  assert.doesNotMatch(readFileSync("src/components/v4/owner-groups.tsx", "utf8"), /localStorage|sessionStorage|document\.cookie|console\.|dangerouslySet/); assert.match(readFileSync("next.config.ts", "utf8"), /source: "\/m\/owner-groups", headers: INVITE_HEADERS/);
});
