import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import ts from "typescript";
import { middleware } from "../../../../middleware";
import { buildStoredConsent } from "../../../../server/consent";
import { updateLease } from "../../../../server/domain";
import { signerLeaseUI3, signerVoidedUI3, type SignerReadDeps } from "../../../../server/esign/signer-ui";
import { planMoveInSource, validateFirstPeriodSource } from "../../../../server/move-in-plan";
import { voidEditOffer } from "../../../../server/lease-terms";
import type { Session } from "../../../../server/types";
import { SignerVoidedNotice3 } from "../../../esign-signer-v3-route";
import { VoidEditDialog } from "./mgt188-void-edit";

const read = (path: string) => readFileSync(path, "utf8");

test("MGT-188-AC6 B-008 differs from the latest pause-aware body only at signer and image evidence", () => {
  const base = read("supabase/migrations/20261114000000_b056_pr3a_pause_predicate.sql");
  const start = base.indexOf("CREATE OR REPLACE FUNCTION app.b008_capture_first_period");
  const end = "END $function$;";
  const original = base.slice(start, base.indexOf(end, start) + end.length);
  const sql = read("supabase/migrations/20261231234930_mgt188_voided_signing_first_period.sql");
  assert.equal(sql.split("AND v.status <> 'voided'").length, 3);
  assert.equal(sql.replace(/^--.*$/gm, "").trim(), original.replaceAll(
    "WHERE c.org_id=v_org AND c.lease_id=p_lease AND s.signed_at",
    "WHERE c.org_id=v_org AND c.lease_id=p_lease AND v.status <> 'voided' AND s.signed_at"
  ).replace("i.version_id=v.id WHERE c.org_id=v_org AND c.lease_id=p_lease)",
    "i.version_id=v.id WHERE c.org_id=v_org AND c.lease_id=p_lease AND v.status <> 'voided')"));
});

test("MGT-188-AC2/4 exact warning only adds the invitation sentence for an affected link", () => {
  for (const invited of [true, false]) {
    const html = renderToStaticMarkup(<VoidEditDialog invited={invited} onClose={() => {}} onConfirm={async () => ""} />);
    assert.match(html, /此租約已送出簽署。修改後，目前的簽署會作廢，已完成的簽名亦不生效，改好後請重新送出。/);
    assert.equal(html.includes("尚未加入的人，原本的邀請也會失效，重新送出簽署時會建立新的邀請。"), invited);
    assert.match(html, /原因<textarea[^>]*required/);
    assert.match(html, /type="submit"[^>]*disabled[^>]*>作廢並修改/);
    assert.match(html, /type="button"[^>]*>取消/);
  }
  assert.match(read("public/brand/v3/esign.css"), /v3-esign-dialog\) \.btn .*min-height:44px/);
});

test("MGT-188-AC2/7 bind every open version, signature, image, pending link and displayed terms", () => {
  const first = { caseId: randomUUID(), id: randomUUID(), status: "sent", signed: 0, image: false, invitations: [] as string[] };
  const second = { ...first, caseId: randomUUID(), id: randomUUID(), invitations: [randomUUID()] };
  const offer = voidEditOffer("terms", [first, second])!;
  assert.equal(voidEditOffer("terms", []), undefined);
  assert.equal(voidEditOffer("terms", [first])?.invited, false);
  assert.equal(offer.invited, true);
  assert.deepEqual(Object.keys(offer).sort(), ["invited", "signing"]);
  assert.deepEqual(voidEditOffer("terms", [first, second]), offer);
  assert.notEqual(voidEditOffer("change", [first, second])?.signing, offer.signing);
  for (const change of [{ id: randomUUID() }, { caseId: randomUUID() }, { signed: 1 }, { image: true },
    { status: "partially_signed" }, { invitations: [] }, { invitations: [randomUUID()] }]) {
    assert.notEqual(voidEditOffer("terms", [first, { ...second, ...change }])?.signing, offer.signing);
  }
});

test("MGT-188-AC2/7 invalid corrections stop before connecting", async () => {
  const orgId = randomUUID();
  const admin = { userId: randomUUID(), orgId, liveOrgId: orgId, kind: "staff", role: "admin", consent: buildStoredConsent("reconsent") } as Session;
  const voidAndSave = { reason: "Correction", signing: "a".repeat(64), idempotencyKey: randomUUID() };
  const input = { leaseId: randomUUID(), rentMajor: 12000, depositMonths: 2, depositReason: "", updatedAt: "2030-01-01|0", voidAndSave };
  await assert.rejects(updateLease({ ...admin, role: "manager" }, input), { key: "errors.leaseSigningOpenAskAdmin" });
  for (const kind of ["owner", "tenant"] as const)
    await assert.rejects(updateLease({ ...admin, kind, role: null }, input), { key: "errors.forbidden" });
  for (const reason of ["  ", "a".repeat(2001)])
    await assert.rejects(updateLease(admin, { ...input, voidAndSave: { ...voidAndSave, reason } }), { key: "errors.required" });
  await assert.rejects(updateLease(admin, { ...input, voidAndSave: { ...voidAndSave, signing: "" } }), { key: "errors.staleLease" });
  const previous = process.env.ESIGN_ENABLED;
  process.env.ESIGN_ENABLED = "true";
  try {
    await assert.rejects(updateLease(admin, { ...input, updatedAt: "2030-01-01" }), { key: "errors.staleLease" });
    for (const rentMajor of [null, "", -1, "NaN", Infinity])
      await assert.rejects(updateLease(admin, { ...input, rentMajor }), { key: "errors.amount" });
  } finally {
    if (previous === undefined) delete process.env.ESIGN_ENABLED;
    else process.env.ESIGN_ENABLED = previous;
  }
});

test("MGT-188-AC2 old mail links select a company notice for current parties without opening the document", async () => {
  const caseId = randomUUID(), versionId = randomUUID(), leaseId = randomUUID();
  const header = (path: string) => middleware(new NextRequest("https://example.com" + path, {
    headers: { "x-esign-link": "spoofed" },
  })).headers.get("x-middleware-request-x-esign-link");
  assert.equal(header("/t/lease?caseId=invalid&versionId=" + versionId), null);
  assert.equal(header("/t/lease"), null);
  let reads = 0;
  for (const kind of ["tenant", "owner"] as const) {
    const path = kind === "tenant" ? "/t/lease" : "/o/leases/" + leaseId + "/esign";
    const link = header(path + "?caseId=" + caseId + "&versionId=" + versionId);
    assert.equal(link, caseId + "/" + versionId);
    const deps: SignerReadDeps = {
      enabled: () => true, brand: async () => true, available: async () => true, link: async () => link,
      flow: {
        signerLeaseVersion: async (_s, id, selected) => {
          assert.deepEqual([id, selected], [leaseId, link]);
          return { caseId, versionId, voidedCompany: "公司" };
        },
        signerView: async () => { reads++; throw Error("unexpected document read"); }, tasks: async () => [],
      },
    };
    const session = { kind, orgId: randomUUID() } as Session;
    assert.equal(await signerLeaseUI3(session, leaseId, deps), null);
    const view = await signerVoidedUI3(session, leaseId, deps);
    assert.ok(view);
    assert.match(renderToStaticMarkup(<SignerVoidedNotice3 view={view} />), /此份簽署已由公司作廢，你無需再簽署。/);
  }
  assert.equal(reads, 0);
});

// Execute the real dialog callbacks with isolated hooks, as in esign-interactions.
test("MGT-188-AC7 a duplicate click and Escape cannot interrupt save, failure keeps the reason and focuses the error", async () => {
  const file = "src/components/v3/m/leases/mgt188-void-edit.tsx";
  const here = createRequire(import.meta.url);
  const cells: unknown[] = [], effects: (() => void)[] = [];
  let cursor = 0, calls = 0, closes = 0, focused = false, scrolled = false;
  const hooks = { ...React, useEffect(fn: () => void) { effects.push(fn); },
    useState(initial: unknown) {
      const i = cursor++;
      if (!(i in cells)) cells[i] = initial;
      return [cells[i], (value: unknown) => { cells[i] = value; }];
    },
    useRef(initial: unknown) {
      const i = cursor++;
      return cells[i] ??= { current: initial };
    } };
  const code = ts.transpileModule(read(file), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText;
  const api = {} as { VoidEditDialog: typeof VoidEditDialog };
  new Function("require", "exports", code)((name: string) => name === "react" ? hooks : here(name), api);
  const stale = "狀態已變更，請重新整理。";
  const render = () => {
    cursor = 0;
    const dialog = api.VoidEditDialog({ invited: true, onClose() { closes++; },
      async onConfirm(reason) { calls++; assert.equal(reason, "Correction"); return stale; } });
    const form = dialog.props.children;
    const [, , , label, error] = form.props.children;
    if (error) error.props.ref.current = { focus() { focused = true; }, scrollIntoView() { scrolled = true; } };
    effects.splice(0).forEach(fn => fn());
    return { dialog, form, input: label.props.children[1], error };
  };
  const event = { preventDefault() {} };
  render().input.props.onChange({ target: { value: "Correction" } });
  const submit = render().form.props.onSubmit;
  const pending = submit(event);
  const duplicate = submit(event);
  const busy = render();
  assert.equal(busy.input.props.disabled, true);
  busy.dialog.props.onCancel(event);
  assert.equal(closes, 0);
  assert.equal(calls, 1);
  await Promise.all([pending, duplicate]);
  const failed = render();
  assert.equal(failed.input.props.value, "Correction");
  assert.equal(failed.error.props.children, stale);
  assert.ok(focused && scrolled);
  failed.dialog.props.onCancel(event);
  assert.equal(closes, 1);
});

test("MGT-188-AC6 activation rejects the old calculation and the move-in plan uses both corrected amounts", () => {
  for (const prorate of [true, false]) {
    const basis = { version: "monthly-30-v1", monthlyRentMinor: 1200000, currency: "TWD", rentFrequency: "monthly",
      startDate: "2030-06-16", endDate: "2031-06-15", actor: randomUUID(), capturedAt: new Date().toISOString(), prorateFirstPeriod: prorate };
    const lease = { property_id: randomUUID(), org_id: randomUUID(), first_period_basis: basis, currency: basis.currency,
      start_date: basis.startDate, end_date: basis.endDate, prorate_first_period: prorate, rent_frequency: basis.rentFrequency,
      rent_amount_minor: "1500000", deposit_amount_minor: "2250000" };
    assert.throws(() => validateFirstPeriodSource(lease, true), { key: "errors.staleLease" });
    const corrected = { ...lease, first_period_basis: { ...basis, monthlyRentMinor: 1500000 } };
    validateFirstPeriodSource(corrected, true);
    const plan = planMoveInSource({ lease: corrected, allocation: null });
    assert.deepEqual(plan.lines.map(({ type, amount }) => [type, amount]), [["rent", prorate ? 750000 : 1500000], ["deposit", 2250000]]);
  }
});
