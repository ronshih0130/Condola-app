import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { helperDraftInput } from "@/server/b088-visit-rules";
import { helperTenantAudience } from "@/server/helper-report";
import { handoffReturnPath } from "@/server/line/handoff-return";
import { HELPER_PATHS, helperLinks, helperSheetPath } from "@/server/line/helper/links";
import { helperExplainCopy } from "@/i18n/lanes/line-helper";
import type { Session } from "@/server/types";
import { HelperExplainPage } from "./helper-explain";
import { NewRepairVisitForm } from "./repair-new-visit";

test("PLT-69 the page explains and asks nothing: no button, no form, nothing to save", () => {
  for (const [locale, us] of [["zh-TW", /Anthropic.*美國/], ["en", /Anthropic.*United States/]] as const) {
    const html = renderToStaticMarkup(<HelperExplainPage locale={locale} />).replaceAll("&#x27;", "'").replaceAll("&quot;", '"');
    const { title, say, steps, small, privacy } = helperExplainCopy[locale];
    for (const text of [title, ...say, ...steps, ...small, privacy, 'href="/privacy"']) assert.ok(html.includes(text), text);
    assert.match(html, us); assert.doesNotMatch(html, /119/, "PLT-65-AC1, amended 2026-12-23");
    assert.doesNotMatch(html, /<(button|form|input|select)\b|使用 AI 整理|改用自行填寫/);
  }
});
test("PLT-78-AC6 the page has no app navigation, and its frame asks for none of the shell's data", () => {
  const layout = readFileSync("src/app/t/layout.tsx", "utf8"), bare = layout.indexOf('if (path === "/t/helper" || path === "/t/repair/new")');
  for (const before of ["await requireCurrentConsent(", "await guardEffectiveSession(", "await brandV3EnabledForOrg("]) assert.ok(layout.indexOf(before) > 0 && layout.indexOf(before) < bare, before);
  for (const after of ["await tenantLineEntryEnabled(", "<TenantShellV3"]) assert.ok(layout.indexOf(after) > bare, after);
  assert.doesNotMatch(layout.slice(bare, layout.indexOf("</>;", bare)), /Link|nav|Shell/);
  assert.match(layout.slice(bare, layout.indexOf("</>;", bare)), /href="\/brand\/v3\/helper\.css"/);
  // The root layout draws the top bar and the footer around every page: directly beside the frame, so the frame's own style sheet can hide them.
  const root = readFileSync("src/app/layout.tsx", "utf8");
  for (const part of ['<header className="top">', '<footer className="foot site-foot"']) assert.ok(root.includes(part), part);
  assert.match(readFileSync("public/brand/v3/helper.css", "utf8"), /body:has\(> \.v3-tenant-repair-frame\) > :is\(header\.top, \.site-foot\) \{ display:none; \}/);
});
test("PLT-69 only a tenant, on staging, before the end of the test", () => {
  const now = new Date("2026-12-22T04:00:00Z"), env = { CONDOLA_ENV: "staging", HELPER_GROUP_TEST_UNTIL: "2026-12-29T00:00:00Z" };
  const person = (kind: string) => ({ kind }) as unknown as Session;
  assert.equal(helperTenantAudience(person("tenant"), env, now), true);
  for (const kind of ["staff", "owner"]) assert.equal(helperTenantAudience(person(kind), env, now), false);
  for (const over of [{ CONDOLA_ENV: "production" }, { HELPER_GROUP_TEST_UNTIL: undefined }, { HELPER_GROUP_TEST_UNTIL: "2026-12-21T00:00:00Z" }])
    assert.equal(helperTenantAudience(person("tenant"), { ...env, ...over }, now), false);
});
test("PLT-60 the button addresses: fixed, for tenants only, and naming nobody", () => {
  const org = "11111111-1111-4111-8111-111111111111";
  for (const path of Object.values(HELPER_PATHS)) {
    assert.equal(handoffReturnPath("tenant", path), path);
    assert.equal(handoffReturnPath("owner", path), null); assert.equal(handoffReturnPath("vendor", path), null);
    assert.equal(handoffReturnPath("tenant", `${path}${path.includes("?") ? "&" : "?"}x=1`), null);
  }
  for (const mode of ["unified", "legacy"] as const) for (const [name, url] of Object.entries(helperLinks({ mode, liffId: "1234567890-local" }, { orgId: org, setupId: org }))) {
    const params = new URL(url!).searchParams;
    assert.equal(params.get("next"), { ...HELPER_PATHS, form: helperSheetPath(org) }[name]);
    assert.deepEqual([...params.keys()].sort(), mode === "unified" ? ["next", "org", "portal"] : ["next", "org"]);
  }
  assert.deepEqual(helperLinks(null, { orgId: org, setupId: org }), { explain: null, form: null, repairs: null });
});
test("PLT-60 「修改」 fills the existing form without its error line, and never chooses how the visit happens", () => {
  const labels = { heading: "h", short: "s", titlePlaceholder: "", detail: "d", submit: "go", required: "r", visitLabel: "v", home: "home", entry: "entry",
    entryNote: "n", nobodyHome: "h", slotsLabel: "sl", slots: [{ value: "weekend", label: "週末" }, { value: "weekday_day", label: "平日白天" }], saveFailed: "f", retry: "t", movedOut: "m" };
  const html = renderToStaticMarkup(<NewRepairVisitForm leaseId="l" requestId="request" action={async state => state} labels={labels}
    prefill={{ repairCategory: "冷氣", category: "", title: "冷氣：不冷", description: "冷氣：不冷，昨天", visit: "", slots: ["weekend"], requestId: "" }} />);
  assert.match(html, /value="冷氣：不冷"/); assert.match(html, />冷氣：不冷，昨天<\/textarea>/); assert.match(html, /name="requestId" value="request"/);
  assert.match(html, /name="slots" checked="" value="weekend"|name="slots" value="weekend" checked=""/);
  assert.doesNotMatch(html, /role="alert"|name="visit"[^>]*checked/);
});
test("PLT-60 one repair per draft: both forms carry the draft they were opened from, and both actions pass it on", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const labels = { slots: [] } as never, action = async () => null;
  assert.match(renderToStaticMarkup(<NewRepairVisitForm leaseId="l" requestId="r" action={action} labels={labels} helperDraft={id} />), new RegExp(`type="hidden" name="helperDraft" value="${id}"`));
  const failed = { error: "errors.required", attempt: 1, draft: { category: "", title: "x", description: "", visit: "", slots: [], requestId: "r" } };
  assert.match(renderToStaticMarkup(<NewRepairVisitForm leaseId="l" requestId="r" action={action} labels={labels} helperDraft={id} initial={failed} />), /name="helperDraft"/, "also after a failed save");
  assert.doesNotMatch(renderToStaticMarkup(<NewRepairVisitForm leaseId="l" requestId="r" action={action} labels={labels} />), /helperDraft|name="from"/);
  assert.match(renderToStaticMarkup(<NewRepairVisitForm leaseId="l" requestId="r" action={action} labels={labels} fromHelper initial={failed} />), /name="from" value="helper"/);
  const form = new FormData(); assert.deepEqual(helperDraftInput(form), {});
  form.set("helperDraft", id); assert.deepEqual(helperDraftInput(form), { helperDraft: id });
  for (const [file, name] of [["src/server/actions.ts", "actionTicket"], ["src/server/b088-visit-actions.ts", "actionTenantRepairV3"]]) {
    const source = readFileSync(file, "utf8"), body = source.slice(source.indexOf(`export async function ${name}(`));
    assert.match(body.slice(0, body.indexOf("\n}\n")), /createTicket\(session, \{\s+\.\.\.repairCategoryInput\(formData\),[\s\S]*?\.\.\.helperDraftInput\(formData\)/, name);
  }
  assert.equal(readFileSync("src/components/v3/tenant/repair-route.tsx", "utf8").split("helperDraft={helper?.draftId}").length, 3);
});
