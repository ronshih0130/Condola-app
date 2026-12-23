import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { helperDraftInput } from "@/server/b088-visit-rules";
import { helperTenantAudience } from "@/server/helper-report";
import { handoffReturnPath } from "@/server/line/handoff-return";
import { HELPER_PATHS, helperLinks } from "@/server/line/helper/links";
import type { Session } from "@/server/types";
import { HelperConsentPage } from "./helper-consent";
import { NewRepairVisitForm } from "./repair-new-visit";

test("PLT-69-AC1 the page says what is read, kept, shared and where, then offers both choices", () => {
  const html = renderToStaticMarkup(<HelperConsentPage consent={{ choice: null }} locale="zh-TW" />);
  for (const text of ["AI 如何協助你", "資料使用說明", "我會讀取此群組的訊息，僅保存處理事項所需的內容。", "租多啦僅保存處理事項所需的內容。",
    "使用 AI 時，本次提供的訊息、必要的案件摘要或你選擇的轉帳截圖，可能交由第三方 AI 服務處理，以整理欄位或草擬回覆。",
    "資料可能傳至美國。供應商保存副本的時間依其政策而定。", "查看隱私權政策", 'href="/privacy"', "AI 僅協助整理，請核對後再確認。", "使用 AI 整理", "改用自行填寫"]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /aria-pressed="true"/, "nothing is chosen for the person");
  assert.match(renderToStaticMarkup(<HelperConsentPage consent={{ choice: "manual" }} locale="zh-TW" />), /aria-pressed="true"[^>]*data-testid="helper-manual"/);
});
test("PLT-69 only a tenant, on staging, before the end of the test", () => {
  const now = new Date("2026-12-22T04:00:00Z"), env = { CONDOLA_ENV: "staging", HELPER_GROUP_TEST_UNTIL: "2026-12-29T00:00:00Z" };
  const person = (kind: string) => ({ kind }) as unknown as Session;
  assert.equal(helperTenantAudience(person("tenant"), env, now), true);
  for (const kind of ["staff", "owner"]) assert.equal(helperTenantAudience(person(kind), env, now), false);
  for (const over of [{ CONDOLA_ENV: "production" }, { HELPER_GROUP_TEST_UNTIL: undefined }, { HELPER_GROUP_TEST_UNTIL: "2026-12-21T00:00:00Z" }])
    assert.equal(helperTenantAudience(person("tenant"), { ...env, ...over }, now), false);
});
test("PLT-60 the three button addresses: fixed, for tenants only, and naming nobody", () => {
  const org = "11111111-1111-4111-8111-111111111111";
  for (const path of Object.values(HELPER_PATHS)) {
    assert.equal(handoffReturnPath("tenant", path), path);
    assert.equal(handoffReturnPath("owner", path), null); assert.equal(handoffReturnPath("vendor", path), null);
    assert.equal(handoffReturnPath("tenant", `${path}${path.includes("?") ? "&" : "?"}x=1`), null);
  }
  for (const mode of ["unified", "legacy"] as const) for (const [name, url] of Object.entries(helperLinks({ mode, liffId: "1234567890-local" }, org))) {
    const params = new URL(url!).searchParams;
    assert.equal(params.get("next"), HELPER_PATHS[name as keyof typeof HELPER_PATHS]);
    assert.deepEqual([...params.keys()].sort(), mode === "unified" ? ["next", "org", "portal"] : ["next", "org"]);
  }
  assert.deepEqual(helperLinks(null, org), { explain: null, form: null, repairs: null });
});
test("PLT-60 after LINE sign-in the browser script opens each of the three buttons' pages, and no other version of them", async () => {
  const script = readFileSync("public/line-bootstrap.js", "utf8");
  // What the page does once the session answers with `next`; an address it does not know ends in the error line.
  const opened = async (persona: string, next: string) => {
    const navigations: string[] = [];
    const sandbox = { URL, URLSearchParams, document: { getElementById: () => null, querySelectorAll: () => [] }, window: {}, history: { replaceState() {} },
      location: { href: "https://local.test/liff", pathname: "/liff", origin: "https://local.test", assign: (path: string) => navigations.push(path) },
      fetch: async () => ({ ok: true, json: async () => ({ next }) }),
      config: { unified: true, persona, purpose: "login", csrf: "proof", flow: "opaque", liffId: "id" },
      sdk: { init: async () => {}, isLoggedIn: () => true, getIDToken: () => "memory-only" } };
    runInNewContext(script, sandbox);
    await runInNewContext("runLinePortal(config,sdk)", sandbox);
    return navigations;
  };
  for (const path of Object.values(HELPER_PATHS)) {
    const consent = `/consent/portal?next=${encodeURIComponent(path)}`;
    assert.deepEqual(await opened("tenant", path), [path]);
    assert.deepEqual(await opened("tenant", consent), [consent], "the terms page first, then the same page");
    for (const persona of ["owner", "vendor"]) assert.deepEqual(await opened(persona, path), []);
    for (const other of [`${path}${path.includes("?") ? "&" : "?"}x=1`, `${path}#x`, `/${path}`, `https://evil.test${path}`]) assert.deepEqual(await opened("tenant", other), [], other);
  }
});
test("PLT-60 「修改」 fills the existing form without its error line, and never chooses how the visit happens", () => {
  const labels = { heading: "h", short: "s", titlePlaceholder: "", detail: "d", submit: "go", required: "r", visitLabel: "v", home: "home", entry: "entry",
    entryNote: "n", slotsLabel: "sl", slots: [{ value: "weekend", label: "週末" }, { value: "weekday_day", label: "平日白天" }], saveFailed: "f", retry: "t" };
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
  assert.doesNotMatch(renderToStaticMarkup(<NewRepairVisitForm leaseId="l" requestId="r" action={action} labels={labels} />), /helperDraft/);
  const form = new FormData(); assert.deepEqual(helperDraftInput(form), {});
  form.set("helperDraft", id); assert.deepEqual(helperDraftInput(form), { helperDraft: id });
  for (const [file, name] of [["src/server/actions.ts", "actionTicket"], ["src/server/b088-visit-actions.ts", "actionTenantRepairV3"]]) {
    const source = readFileSync(file, "utf8"), body = source.slice(source.indexOf(`export async function ${name}(`));
    assert.match(body.slice(0, body.indexOf("\n}\n")), /createTicket\(session, \{\s+\.\.\.repairCategoryInput\(formData\),[\s\S]*?\.\.\.helperDraftInput\(formData\)/, name);
  }
  assert.equal(readFileSync("src/components/v3/tenant/repair-route.tsx", "utf8").split("helperDraft={helper?.draftId}").length, 3);
});
