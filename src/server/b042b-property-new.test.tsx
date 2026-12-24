// B-042b 新增物件 unit and render tests (package r2; R2-UNIT-NEW). Each test names a unique failure token.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { b042bResizeRooms, b042bRoomLabels, b042bStepOneErrors, b042bUnitLabel } from "./b042b-property-new-rules";
import { b042bInputFrom } from "./b042b-property-new";
import { B042B_PENDING_COPY, propertyNewCopy } from "../i18n/lanes/brand-v3-property-new";
import { PropertyNewForm } from "../components/v3/m/properties/new-flow";
import { PropertyCreatedToast } from "../components/v3/m/properties/created-toast";
import { PropertyView } from "../components/v3/m/properties/property";

const requireHere = createRequire(import.meta.url);
const read = (path: string) => readFileSync(path, "utf8");
function compile(path: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(read(path), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}

test("B042B_RULES: required fields, 1–30 rooms with 房間 A… chips, and the OQ-B042-07 label rules", () => {
  const base = { name: "民生東路三段 25 號", existingPropertyId: null, unitLabel: "", rentalMode: "" as const, roomCount: 1, rooms: ["房間 A"] };
  assert.deepEqual(b042bStepOneErrors(base), { rentalMode: "required" }, "B042B_RULES u-new-err: only 出租方式; a blank 單位號碼 is no error");
  assert.deepEqual(b042bStepOneErrors({ ...base, name: " ", rentalMode: "whole_unit" }), { name: "required" }, "B042B_RULES name");
  assert.deepEqual(b042bStepOneErrors({ ...base, name: "", existingPropertyId: "p", rentalMode: "whole_unit" }), {}, "B042B_RULES a picked property needs no typed name");
  assert.deepEqual(b042bStepOneErrors({ ...base, rentalMode: "by_room", roomCount: 0, rooms: [] }), { roomCount: "range" });
  assert.deepEqual(b042bStepOneErrors({ ...base, rentalMode: "by_room", roomCount: 31, rooms: b042bRoomLabels(31, "房間") }), { roomCount: "range" });
  assert.deepEqual(b042bStepOneErrors({ ...base, rentalMode: "by_room", roomCount: 2, rooms: ["房間 A", "房間 A"] }), { rooms: "duplicate" });
  assert.deepEqual(b042bRoomLabels(5, "房間"), ["房間 A", "房間 B", "房間 C", "房間 D", "房間 E"], "B042B_RULES MGT-80-AC1 chips");
  assert.equal(b042bRoomLabels(30, "房間").at(-1), "房間 30");
  assert.deepEqual(b042bResizeRooms(["主臥", "房間 B"], 3, "房間"), ["主臥", "房間 B", "房間 C"], "B042B_RULES renamed chips survive a resize");
  assert.equal(b042bUnitLabel("", "whole_unit", "信義路"), "整戶");
  assert.equal(b042bUnitLabel("", "by_room", "信義路"), "信義路");
  assert.equal(b042bUnitLabel(" 3F ", "by_room", "信義路"), "3F");
  // The server rebuilds the input from known fields only.
  const parsed = b042bInputFrom({ name: "x", rentalMode: "x", owner: { mode: "self" }, orgId: "other", rooms: "A" });
  assert.deepEqual([parsed.rentalMode, parsed.owner, parsed.rooms, "orgId" in parsed], ["", { mode: "skip" }, [], false], "B042B_RULES untrusted input");
});

test("B042B_NEW_FLOW_V3 render: step 1 has the approved fields and strings, no electricity, address, rent or 房型 field", () => {
  const html = renderToStaticMarkup(<PropertyNewForm owners={[]} properties={[]} go={() => {}} submit={async () => ({ ok: false, error: "errors.generic" })} />);
  for (const text of [propertyNewCopy.name, propertyNewCopy.nameHelp, propertyNewCopy.unitLabel, propertyNewCopy.unitLabelHelp, propertyNewCopy.whole,
    propertyNewCopy.byRoom, propertyNewCopy.next, propertyNewCopy.summary, propertyNewCopy.summaryFoot, B042B_PENDING_COPY.stepperUnit, propertyNewCopy.stepperOwner])
    assert.ok(html.includes(text), `B042B_NEW_FLOW_V3 missing ${text}`);
  for (const absent of ["電", "地址", "月租", "房型（", "我自己就是屋主", "樓層（"]) assert.ok(!html.replace(propertyNewCopy.unitLabelHelp, "").includes(absent), `B042B_NEW_FLOW_V3 shows ${absent}`);
  assert.equal((html.match(/v3k-btn-solid/g) ?? []).length, 1, "B042B_NEW_FLOW_V3 one solid button");
  assert.deepEqual(B042B_PENDING_COPY, { stepLead: "先填物件名稱和出租方式，其他之後再補。", stepperUnit: "物件", createButton: "建立物件" },
    "B042B_NEW_FLOW_V3 package §5 copy card, approved 單位→物件");
  assert.ok(html.includes("1 物件") && html.includes("2 屋主"), "B042B_NEW_FLOW_V3 stepper 物件 / 屋主");
});

test("B042B_LEGACY_WHEN_V3_OFF: /m/properties/new is today's wizard when brand_v3 is OFF or the lookup fails, and the 3.0 flow when ON", async () => {
  const calls: string[] = [];
  const Wizard = () => null, V3 = () => null;
  const page = (flag: boolean | "throw") => compile("src/app/m/properties/new/page.tsx", {
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown, key: string) => { calls.push(`guard:${key}`); return s; } },
    "@/server/brand-v3": { brandV3EnabledForOrg: async () => { calls.push("flag"); if (flag === "throw") return false; return flag; } },
    "@/components/v3/m/properties/new-page": { PropertyNewV3Page: V3 },
    "@/server/consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
    "@/i18n": { makeT: () => (key: string) => key },
    "@/components/property-wizard": { PropertyWizard: Wizard },
    "@/components/ui": { ErrorBanner: () => null, PageHeader: () => null },
    "@/server/org-country": { loadOrgCountry: async () => ({ currency: "TWD", callingCode: "+886" }) },
    "@/server/queries": { listOwners: async () => { calls.push("owners"); return [{ id: "o", name: "林美華" }]; } },
    "@/server/session": { getSession: async () => ({ orgId: "org", role: "admin", locale: "zh-TW" }) },
  }).default as (p: { searchParams: Promise<{ error?: string }> }) => Promise<React.ReactElement>;
  const find = (node: unknown, type: unknown): React.ReactElement | null => {
    if (!node || typeof node !== "object") return null;
    const el = node as React.ReactElement<{ children?: unknown }>;
    if (el.type === type) return el;
    const kids = ([] as unknown[]).concat(el.props?.children ?? []);
    for (const kid of kids) { const hit = find(kid, type); if (hit) return hit; }
    return null;
  };
  for (const flag of [false, "throw"] as const) {
    calls.length = 0;
    const out = await page(flag)({ searchParams: Promise.resolve({}) });
    const wizard = find(out, Wizard);
    assert.ok(wizard, `B042B_LEGACY_WHEN_V3_OFF wizard (${flag})`);
    assert.deepEqual((wizard!.props as { owners: unknown }).owners, [{ id: "o", name: "林美華" }]);
    assert.equal(find(out, V3), null, "B042B_LEGACY_WHEN_V3_OFF no 3.0 flow");
    assert.deepEqual(calls, ["consent", "guard:props.edit", "flag", "owners"]);
  }
  calls.length = 0;
  const on = await page(true)({ searchParams: Promise.resolve({}) });
  assert.equal(on.type, V3, "B042B_LEGACY_WHEN_V3_OFF: brand_v3 ON opens the 3.0 flow");
  assert.equal(find(on, Wizard), null);
});

test("B042B_ACTION_FLAG_OFF: the create action is a 404 before any input or write when brand_v3 is OFF", async () => {
  const calls: string[] = [];
  const load = (on: boolean) => compile("src/server/b042b-actions.ts", {
    "next/cache": { revalidatePath: () => calls.push("revalidate") },
    "next/navigation": { notFound: () => { calls.push("notFound"); throw new Error("NEXT_NOT_FOUND"); } },
    "./brand-v3": { brandV3EnabledForOrg: async () => { calls.push("flag"); return on; } },
    "./consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
    "./errors": { FlowError: class extends Error {}, logServerError: () => calls.push("log") },
    "./b042b-property-new": { b042bInputFrom: (raw: unknown) => { calls.push("input"); return raw; }, createPropertyV3: async () => { calls.push("create"); return { propertyId: "p1" }; } },
    "./session": { getSession: async () => { calls.push("session"); return { orgId: "org" }; } },
  }).actionCreatePropertyV3 as (raw: unknown) => Promise<unknown>;
  await assert.rejects(load(false)({ name: "x" }), /NEXT_NOT_FOUND/);
  assert.deepEqual(calls, ["consent", "session", "flag", "notFound"], "B042B_ACTION_FLAG_OFF");
  calls.length = 0;
  assert.deepEqual(await load(true)({ name: "x" }), { ok: true, href: "/m/properties/p1?created=v3" }, "B042B_LANDS_R41_TOAST href");
  assert.deepEqual(calls, ["consent", "session", "flag", "input", "create", "revalidate"]);
  assert.equal(read("src/server/b017-entry-permissions.json").includes('"src/server/b042b-actions.ts#actionCreatePropertyV3": "props.edit"'), true);
});

test("B042B_LANDS_R41_TOAST: ?created=v3 shows 「已建立 {物件}」 on the property page", () => {
  assert.match(renderToStaticMarkup(<PropertyCreatedToast name="民生東路三段 25 號" />), /role="status"[^>]*>.*已建立 民生東路三段 25 號/, "B042B_LANDS_R41_TOAST toast");
  const data = { state: "ready" as const, id: "p1", name: "民生東路三段 25 號", archived: false, canInvite: false, rows: [], rooms: 0, occupied: 0, pending: 0, unknown: 0 };
  const view = (created: string) => renderToStaticMarkup(<PropertyView data={data} locale="zh-TW" id="p1" query={{ created }} />);
  assert.match(view("v3"), /已建立 民生東路三段 25 號/, "B042B_LANDS_R41_TOAST property view");
  assert.doesNotMatch(view("1"), /已建立 民生東路三段 25 號/);
  // R41 (MGT-173 overview) renders the same toast once the room_invite_v1 decoupling lands (feat/mac/r41-brand-v3-gate).
  assert.match(read("src/components/v3/m/properties/overview.tsx"), /query\.created==="v3" && <PropertyCreatedToast name=\{displaySampleName\(data\.name\)\}\/>/, "B042B_LANDS_R41_TOAST overview");
});

test("B042B_PAGE_TITLE: the 3.0 page title is 「新增物件」 with the lead sentence below it; non-admin/manager go to noperm", async () => {
  const Flow = () => null;
  const redirects: string[] = [];
  const mocks = {
    "@/components/link": { default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> },
    "next/navigation": { redirect: (href: string) => { redirects.push(href); throw new Error("NEXT_REDIRECT"); } },
    "../../../../i18n": { makeT: () => (key: string) => ({ s_aed91da: "新增物件", s_e03a6ec: "物件" } as Record<string, string>)[key] ?? key },
    "../../../../i18n/lanes/brand-v3-property-new": { propertyNewCopy },
    "../../../../server/b042b-actions": { actionCreatePropertyV3: async () => ({ ok: false, error: "errors.generic" }) },
    "../../../../server/b042b-property-new": { listB042bPropertyChoices: async () => [], listB042bOwners: async () => [] },
    "./new-flow": { PropertyNewFlow: Flow },
    "../../../../server/brand-v4": { pageBrandV4: async () => false }, "../../../v4/property-new": { PropertyNewV4: () => null },
  };
  const Page = compile("src/components/v3/m/properties/new-page.tsx", mocks).PropertyNewV3Page as (p: { session: unknown }) => Promise<React.ReactElement>;
  const html = renderToStaticMarkup(await Page({ session: { role: "manager", locale: "zh-TW" } }));
  assert.match(html, /<h1>新增物件<\/h1><p class="v3-property-new-lead">先填物件名稱和出租方式，其他之後再補。<\/p>/, "B042B_PAGE_TITLE");
  await assert.rejects(Page({ session: { role: "accountant", locale: "zh-TW" } }), /NEXT_REDIRECT/);
  assert.deepEqual(redirects, ["/m/noperm?need=props.edit"], "B042B_PAGE_TITLE noperm");
});
