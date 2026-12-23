import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { VendorLinkDetails } from "../../../components/vendor-link-details";
import { makeT } from "../../../i18n";

(globalThis as { React?: unknown }).React ??= React;
const source = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");
// Run by path: node --import tsx "src/app/v/[token]/vendor-job-off.test.ts". `tsx --test` reads [token] as a pattern and finds no test.
/** The page's own condition for the closed page, which stands before everything else. */
const refusal = source.match(/\n  if \((!job\?\.vendorLink \|\| [^\n]*)\) \{/)?.[1] ?? "";
const controls = readFileSync(new URL("./vendor-job-controls.tsx", import.meta.url), "utf8");

test("resolver only runs after the existing invalid-job return", () => {
  const loaded = source.indexOf("const job = await loadVendorJob(token);");
  // Spec-Change: VEN-01, a job without what staff shared is refused here too, so nothing below reads one.
  const rejected = source.indexOf(`if (${refusal})`);
  const resolved = source.indexOf("const vendorState = ");
  assert.ok(refusal && loaded >= 0 && rejected > loaded && resolved > rejected);
  const refused = new Function("job", `return Boolean(${refusal});`);
  for (const job of [null, {}, { vendorLink: undefined }, { vendorLink: { sharingApproved: true, capability: "invalid" } }]) assert.equal(refused(job), true);
  for (const capability of ["write", "read_only"]) assert.equal(refused({ vendorLink: { sharingApproved: false, capability } }), false);
  assert.match(source.slice(rejected, resolved), /return \([\s\S]*?data-testid="vendor-closed"[\s\S]*?\n  \}/);
});

test("OFF returns no added controls and every new testid is gated on vendorState", () => {
  const start = source.indexOf("  function renderVendorJobControls() {");
  // Spec-Change: VEN-01, there is one page body, for both designs, so the controls are drawn in one place.
  const end = source.indexOf("\n  function wrapTokenPage(", start);
  assert.ok(start >= 0 && end > start);
  const block = source.slice(start, end);
  const guard = block.indexOf("if (vendorState === null) return null;");
  assert.ok(guard >= 0);
  const locked = block.match(/if \(vendorState\.locked\) \{([\s\S]*?)\n    \}/);
  assert.ok(locked);
  assert.match(locked[1], /return <p data-testid="vendor-pending-approval"/);
  assert.doesNotMatch(locked[1], /<form|VendorJobControls|renderReportControls|actionVendorReport|vendor-submit/);
  const open = block.indexOf("<VendorJobControls");
  assert.ok(open > block.indexOf(locked[0]) + locked[0].length);
  for (const marker of ["vendor-pending-approval", "vendor-propose", "vendor-reject", "vendor-complete"]) {
    const matches = [...source.matchAll(new RegExp(`data-testid="${marker}"`, "g"))];
    assert.equal(matches.length, 1);
    const position = matches[0].index!;
    assert.ok(position > start + guard && position < end);
    if (marker !== "vendor-pending-approval") assert.ok(position > start + open);
  }
  assert.equal((source.match(/\{renderVendorJobControls\(\)\}/g) ?? []).length, 1);
});

test("classic reporting markers and the actionVendorReport form remain", () => {
  for (const marker of ['data-testid="vendor-job"', 'data-testid="vendor-submit"', 'action={actionVendorReport}']) {
    assert.ok(source.includes(marker));
  }
  assert.match(source, /<form action=\{actionVendorReport\}[\s\S]*?name="done"[\s\S]*?name="cost"[\s\S]*?data-testid="vendor-submit"[\s\S]*?<\/form>/);
});

// Spec-Change: VEN-01, the page has one body for both designs. The report is drawn there and nowhere else, and never while
// approval is locked, nothing is shared or the job is read only.
test("the page body, in both designs, draws the report only for a shared, writable job that is not locked", () => {
  const reportStart = source.indexOf("  function renderReportControls(");
  const reportEnd = source.indexOf("  function renderVendorJobControls()", reportStart);
  assert.ok(reportStart >= 0 && reportEnd > reportStart);
  const report = source.slice(reportStart, reportEnd);
  const branches = [...source.matchAll(/\{([^\n]*\brenderReportControls\(\)[^\n]*)\}/g)];
  assert.equal(branches.length, 1);
  // Both designs get this same body: the current one inside its frame, the earlier one as it is.
  const body = source.indexOf("  return wrapTokenPage(\n    <VendorLinkDetails");
  assert.ok(body > 0 && branches[0].index! > body);
  assert.equal((source.match(/return wrapTokenPage\(/g) ?? []).length, 1);
  assert.match(source, /function wrapTokenPage\(content: ReactNode\) \{\n    if \(!tokenBrand\) return content;/);
  const render = new Function("vendorState", "job", "renderReportControls", `return (${branches[0][1]});`);
  let calls = 0;
  const reportControls = () => { calls++; return report; };
  const job = { vendorLink: { sharingApproved: true, capability: "write" } };
  assert.equal(render({ locked: true }, job, reportControls), null);
  for (const state of [null, { locked: false }]) for (const vendorLink of [
    { sharingApproved: false, capability: "write" }, { sharingApproved: true, capability: "read_only" }, { sharingApproved: false, capability: "read_only" },
  ]) assert.equal(render(state, { vendorLink }, reportControls), null);
  assert.equal(calls, 0);
  for (const state of [null, { locked: false }]) {
    const visible = render(state, job, reportControls);
    assert.equal(visible, report);
    assert.match(visible, /actionVendorReport/);
    assert.match(visible, /data-testid="vendor-submit"/);
  }
  assert.equal(calls, 2);
});

test("VEN-01: while nothing is shared the page body is the waiting page and nothing it was given", () => {
  const job = { title: "word", description: "word", address: "word", place: "word", window: "word", currency: "TWD", reported: false,
    issuePhotos: [{ id: "word", name: "word" }], donePhotos: [{ id: "word", name: "word" }] };
  const page = (sharingApproved: boolean) => renderToStaticMarkup(createElement(VendorLinkDetails, {
    job, vendorLink: { sharingApproved, capability: "write", typeFields: [] }, token: "synthetic", locale: "zh-TW", t: makeT("zh-TW"),
  }, createElement("form", { "data-testid": "vendor-submit" })));
  assert.match(page(false), /data-testid="vendor-sharing-waiting"/);
  assert.doesNotMatch(page(false), /word|<form|<img|vendor-submit/);
  assert.doesNotMatch(page(true), /vendor-sharing-waiting/);
  assert.match(page(true), /word[\s\S]*vendor-submit/);
});

test("forms retain the server requestId and versionId across HTTP retries", () => {
  assert.equal((source.match(/name="requestId" value=\{vendorState\.requestId\}/g) ?? []).length, 3);
  assert.equal((source.match(/name="versionId" value=\{vendorState\.versionId\}/g) ?? []).length, 3);
  assert.match(source, /<VendorJobControls key=\{vendorState\.requestId\}/);
  assert.match(controls, /const requestId = data\.get\("requestId"\)/);
  assert.match(controls, /const versionId = data\.get\("versionId"\)/);
  assert.equal((controls.match(/\{ requestId, versionId, token,/g) ?? []).length, 2);
  assert.doesNotMatch(controls, /randomUUID|name="requestId"/);
  assert.match(controls, /body: JSON\.stringify\(payload\)/);
});


test("enhanced read-only or unapproved views never resolve mutation controls", () => {
  const expression = source.match(/const vendorState = ([\s\S]*?);/);
  assert.ok(expression);
  const resolve = new Function("job", "resolveVendorJobState", "token",
    `return (${expression[1].replace("await ", "")});`);
  let calls = 0;
  const resolver = () => { calls++; return { locked: false }; };
  for (const capability of ["read_only", "invalid"]) {
    assert.equal(resolve({ vendorLink: { sharingApproved: true, capability } }, resolver, "fixture"), null);
  }
  assert.equal(resolve({ vendorLink: { sharingApproved: false, capability: "write" } }, resolver, "fixture"), null);
  assert.equal(calls, 0);
  // Spec-Change: VEN-01, a job without vendorLink never gets here: the first test shows that it is refused.
  resolve({ vendorLink: { sharingApproved: true, capability: "write" } }, resolver, "fixture");
  assert.equal(calls, 1);
});
