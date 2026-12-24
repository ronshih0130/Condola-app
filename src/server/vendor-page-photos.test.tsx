import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { POST as removeRoute } from "../app/api/vendor-jobs/case-photos/remove/route";
import { CaseDecision } from "../components/v3/vendor/vendor-case-decision";
import { VendorCaseView, type VendorCaseViewProps } from "../components/v3/vendor/vendor-case";
import { VendorCasePhotos } from "../components/v3/vendor/vendor-case-photos";
import { VendorSharedPhoto } from "../components/v3/vendor/vendor-shared-photo";
import { VendorDoneForm } from "../components/v3/vendor/vendor-done";
import { createPhotoRemover } from "../components/v3/vendor/vendor-photo-remove";
import { VendorTokenShell } from "../components/v3/vendor/token-shell";
import { VendorTokenTabs } from "../components/v3/vendor/token-tabs";
import type { VendorCase } from "./b105-vendor-case";
import { newVendorToken } from "./vendor-repair-rules";

const PHOTO = "0f0e0d0c-0b0a-4909-8807-060504030201", SENT = "1f0e0d0c-0b0a-4909-8807-060504030202";
const messages = { size: "", type: "", heic: "", limit: "" };
const value: VendorCase = { company: "測試公司", closed: false, decision: "accepted", agreedCompletionOn: null, scheduledOn: "2026-12-24", ownerWaitVersion: null, estimates: false, estimate: null,
  photos: [{ id: PHOTO, name: "新.jpg", phase: "after", viewable: true, removable: true }, { id: SENT, name: "舊.jpg", phase: "after", viewable: true }] };

test("VEN-29-AC4a: 「移除」 stands beside each photo of the finished work that isn't sent, in both places, and is said with the photo's name", () => {
  for (const html of [
    renderToStaticMarkup(<VendorCasePhotos locale="zh-TW" token="t" heading="h" phase="after" value={value} messages={messages} />),
    renderToStaticMarkup(<VendorDoneForm locale="zh-TW" token="t" company="測試公司" messages={messages}
      photos={value.photos.map(({ id, name, removable }) => ({ id, name, removable }))} />)]) {
    assert.equal((html.match(/data-testid="vendor-photo-remove"/g) ?? []).length, 1);
    assert.match(html, new RegExp(`aria-describedby="vendor-photo-${PHOTO}"[^>]*>移除</button>`));
    assert.match(html, new RegExp(`<span id="vendor-photo-${PHOTO}">新\\.jpg</span>`));
    assert.doesNotMatch(html, new RegExp(`aria-describedby="vendor-photo-${SENT}"`));
  }
  const last = renderToStaticMarkup(<VendorDoneForm locale="zh-TW" token="t" company="測試公司" photos={[]} messages={messages} />);
  assert.match(last, /<button type="submit"[^>]* disabled=""[^>]*>送出完工<\/button>/, "without a photo nothing can be sent");
  assert.match(renderToStaticMarkup(<VendorCasePhotos locale="en" token="t" heading="h" phase="after" value={value} messages={messages} />), />Remove<\/button>/);
});

test("one request at a time; the page loads again once the photo is gone or a report has sent it, and a failure keeps it", async () => {
  const calls: { url: string; body: unknown }[] = [];
  let reloads = 0, answer: () => Promise<Response> = async () => Response.json({ status: "removed" });
  const remover = createPhotoRemover({ reload: () => { reloads++; }, fetch: async (url, init) => { calls.push({ url, body: JSON.parse(String(init.body)) }); return answer(); } });
  const [first, second] = await Promise.all([remover.remove("t", PHOTO), remover.remove("t", PHOTO)]);
  assert.deepEqual([first, second, reloads], ["done", "busy", 1]);
  assert.deepEqual(calls, [{ url: "/api/vendor-jobs/case-photos/remove", body: { token: "t", photoId: PHOTO } }]);
  answer = async () => Response.json({ status: "rejected_state" }, { status: 409 });
  assert.equal(await remover.remove("t", PHOTO), "done"); assert.equal(reloads, 2);
  for (const failure of [async () => new Response(null, { status: 404 }), async () => Response.json({ status: "busy" }, { status: 503 }), async () => { throw new Error("offline"); }]) {
    answer = failure as () => Promise<Response>;
    assert.equal(await remover.remove("t", PHOTO), "failed");
  }
  assert.equal(reloads, 2);
});

test("the route takes one small same-origin JSON body and refuses the rest before any read", async () => {
  const url = "http://127.0.0.1/api/vendor-jobs/case-photos/remove", json = { "content-type": "application/json" };
  const send = (body: string, headers: Record<string, string> = json) => removeRoute(new Request(url, { method: "POST", headers, body })).then(response => response.status);
  assert.equal(await send("{}", { ...json, origin: "https://example.test" }), 403);
  assert.equal(await send("{}", { "content-type": "text/plain" }), 415);
  assert.equal(await send("x".repeat(5000)), 413);
  const link = newVendorToken();
  for (const body of ["", "[]", "{}", JSON.stringify({ token: link, photoId: "1" }), JSON.stringify({ token: "short", photoId: PHOTO })]) assert.equal(await send(body), 400, body);
});

type Element = React.ReactElement<Record<string, unknown>>;
/** What the browser part of a page gets: the props of its browser components, found without running those. */
function handedOver(node: React.ReactNode, browser: ReadonlySet<unknown>): Record<string, unknown>[] {
  if (Array.isArray(node)) return node.flatMap(child => handedOver(child, browser));
  if (!React.isValidElement(node)) return [];
  const element = node as Element;
  if (browser.has(element.type)) return [element.props];
  return Object.values(element.props).flatMap(child => handedOver(child as React.ReactNode, browser));
}

test("VEN-01: shell and case are drawn on the server, so the page's data has only what is shown", () => {
  for (const file of ["token-shell.tsx", "vendor-case.tsx", "vendor-case-photos.tsx"]) {
    assert.doesNotMatch(readFileSync(new URL(`../components/v3/vendor/${file}`, import.meta.url), "utf8"), /^\s*["']use client["']/m, file);
  }
  const browser = new Set<unknown>([CaseDecision, VendorTokenTabs, VendorSharedPhoto]);
  // useId only exists while something is rendered.
  const parts = <P,>(Component: (props: P) => React.ReactNode, props: P) => {
    let found: Record<string, unknown>[] = [];
    function Probe() { const tree = Component(props); found = handedOver(tree, browser); return null; }
    renderToStaticMarkup(<Probe />);
    return found;
  };
  const shell = parts(VendorTokenShell, { locale: "zh-TW", context: { name: "陳師傅", company: "測試公司", property: "測試公寓", status: "assigned", accounts: true }, title: "標題", address: "地址", window: "時段",
    status: "狀態", reported: false, canReport: false, caseView: <p>內容</p>, children: null });
  assert.deepEqual(shell.map(props => Object.keys(props).filter(key => props[key] !== undefined).sort()), [["locale"]]);
  const base: VendorCaseViewProps = { locale: "zh-TW", token: "t", heading: "測試公寓", sharedDescription: "說明", company: "測試公司", stage: "accept", presetDate: null, scheduledOn: "2026-12-24",
    ownerWaitVersion: null, estimates: false };
  assert.deepEqual(parts(VendorCaseView, base), [{ locale: "zh-TW", token: "t", stage: "accept", presetDate: null, scheduledOn: "2026-12-24" }]);
  assert.deepEqual(parts(VendorCaseView, { ...base, stage: "open", proxy: { recordedOn: "2026-12-20" } }), [{ locale: "zh-TW", token: "t", stage: "open", presetDate: null, scheduledOn: null }]);
  assert.deepEqual(parts(VendorCaseView, { ...base, sharedPhotos: [{ id: PHOTO, name: "證件.jpg" }] as unknown as VendorCaseViewProps["sharedPhotos"] })[0],
    { src: `/api/vendor-jobs/t/photos/${PHOTO}`, label: "照片 1" }, "a photo's file name never goes to the browser");
  const declined = renderToStaticMarkup(<VendorCaseView {...base} stage="declined" dispatch={{ address: "地址", contactWindow: "時段", status: "已指派" }} />);
  for (const text of ["測試公寓", "說明", "地址", "時段"]) assert.ok(!declined.includes(text), `after a decline: ${text}`);
});
