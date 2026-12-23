import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import React from "react";
import { resolve } from "node:path";
import { makeT } from "../../../../i18n";
import type { LeaseTermsForm } from "../../../lease-terms-form";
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
  const first = { caseId: randomUUID(), id: randomUUID(), status: "sent", open: true, signed: 0, image: false, invitations: [] as string[] };
  const second = { ...first, caseId: randomUUID(), id: randomUUID(), invitations: [randomUUID()] };
  const offer = voidEditOffer("terms", [first, second])!;
  assert.equal(voidEditOffer("terms", []), undefined);
  assert.equal(voidEditOffer("terms", [first])?.invited, false);
  assert.equal(offer.invited, true);
  assert.deepEqual(Object.keys(offer).sort(), ["invited", "signing"]);
  assert.deepEqual(voidEditOffer("terms", [first, second]), offer);
  assert.notEqual(voidEditOffer("change", [first, second])?.signing, offer.signing);
  for (const change of [{ id: randomUUID() }, { caseId: randomUUID() }, { signed: 1 }, { image: true },
    { status: "partially_signed" }, { open: false }, { invitations: [] }, { invitations: [randomUUID()] }]) {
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

// Run the actual form and dialog handlers with separate hook state. Never use a
// browser, router, database, or real fetch, including on an unexpected submit.
function component<T>(file: string, mocks: Record<string, unknown> = {}, fetch?: typeof globalThis.fetch) {
  const here = createRequire(resolve(file));
  const cells: unknown[] = [], effects: (() => void)[] = [];
  let cursor = 0;
  const hooks = { ...React, useEffect(fn: () => void) { effects.push(fn); },
    useActionState: () => [{ error: "" }, () => assert.fail("unexpected action"), false],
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
  const api = {} as T;
  new Function("require", "exports", "fetch", code)((name: string) =>
    name === "react" ? hooks : mocks[name] ?? here(name), api, fetch);
  return { render() { cursor = 0; effects.length = 0; return api; }, flush() { effects.splice(0).forEach(fn => fn()); } };
}

const event = { preventDefault() {} };
type FormProps = React.ComponentProps<typeof LeaseTermsForm>;
const offer = { signing: "a".repeat(64), idempotencyKey: randomUUID(), invited: false,
  rentFrequency: "monthly" as const, depositMinor: "2400000", savedProrate: false };
async function termsForm(over: Partial<FormProps> = {}, failure: "network" | "html" = "network") {
  const requests: { path: string; body: unknown }[] = [];
  const form = component<{ LeaseTermsForm: typeof LeaseTermsForm }>("src/components/lease-terms-form.tsx", {
    "./locale": { useT: () => makeT("zh-TW"), useLocale: () => "zh-TW" },
    "next/navigation": { useRouter: () => ({}) },
    "@/server/actions": {},
    "@/server/deposit-rules-actions": { actionDepositPolicy: async () => ({ regionalEnabled: false }) },
  }, async (url, options) => {
    requests.push({ path: String(url), body: JSON.parse(String(options?.body)) });
    if (failure === "network") throw new TypeError("offline");
    return new Response("<html>unavailable</html>", { status: 502 });
  });
  const props: FormProps = { v3: true, voidOffer: offer, leaseId: "lease", updatedAt: "revision|1",
    rent: "12000", depositMonths: "2", depositReason: "", currency: "TWD", billingEnabled: true,
    startDate: "2030-06-16", endDate: "2031-06-15", ...over };
  const render = () => form.render().LeaseTermsForm(props).props.children;
  render();
  form.flush();
  await new Promise(resolve => setImmediate(resolve)); // settle the policy lookup
  function field(id: string) {
    function find(node: React.ReactNode): React.JSX.Element | undefined {
      if (Array.isArray(node)) return node.map(find).find(Boolean);
      if (!React.isValidElement(node)) return;
      const el = node as React.JSX.Element;
      return el.props.id === id || el.props["data-testid"] === id ? el : find(el.props.children);
    }
    const match = find(render()[0]);
    assert.ok(match, id);
    return match.props;
  }
  return { requests, field, change(id: string, value: string) { field(id).onChange({ target: { value }, currentTarget: { value } }); },
    submit() { render()[0].props.onSubmit(event); },
    html: () => renderToStaticMarkup(render()[0]), dialog: () => render()[1] as React.ReactElement<React.ComponentProps<typeof VoidEditDialog>> };
}

test("MGT-188-AC2 warn before the first field only for a void", async () => {
  const warning = "此租約已送出簽署。儲存新的金額時，需要作廢目前的簽署，所有人都要重新簽署。";
  for (const over of [{ v3: false }, { voidOffer: undefined }]) assert.ok(!(await termsForm(over)).html().includes(warning));
  const html = (await termsForm()).html();
  assert.equal(html.split(warning).length, 2);
  assert.ok(html.indexOf(warning) < html.indexOf('id="edit-rent"'));
});

test("MGT-188-AC2 reselecting either saved proration cannot open confirmation", async () => {
  for (const savedProrate of [true, false]) {
    const h = await termsForm({ voidOffer: { ...offer, savedProrate } });
    h.change("first-period-choice", String(savedProrate));
    assert.equal(h.field("save-lease-terms").disabled, true);
    h.submit();
    assert.ok(!h.dialog());
    h.change("first-period-choice", String(!savedProrate));
    assert.equal(h.field("save-lease-terms").disabled, false);
    h.submit();
    assert.ok(h.dialog());
    assert.doesNotMatch(renderToStaticMarkup(h.dialog()), /NT\$|月租|押金|→/);
  }
});

test("MGT-188-AC2 confirmation compares only changed amounts, using the stored deposit and server frequency rounding", async () => {
  const monthly = await termsForm();
  monthly.change("edit-rent", "13500");
  monthly.submit();
  const html = renderToStaticMarkup(monthly.dialog());
  assert.match(html, /改好後請重新送出。.*月租 NT\$12,000 .*aria-label="改為".*→.* NT\$13,500.*押金 NT\$24,000 .*aria-label="改為".*→.* NT\$27,000.*原因/);
  for (const [currency, rentFrequency, rent, depositMinor, expected] of [
    ["TWD", "quarterly", "12001", "800000", /押金 NT\$8,000 .*→.* NT\$6,001/],
    ["USD", "yearly", "120.04", "2001", /押金 .*20\.01 .*→.*15\.01/],
  ] as const) {
    const h = await termsForm({ currency, rent, billingEnabled: false, voidOffer: { ...offer, rentFrequency, depositMinor } });
    h.change("edit-deposit", "1.5");
    h.submit();
    const summary = renderToStaticMarkup(h.dialog());
    assert.match(summary, expected);
    assert.doesNotMatch(summary, /月租/);
  }
  const quarterly = await termsForm({ billingEnabled: false, voidOffer: { ...offer, rentFrequency: "quarterly", depositMinor: "800000" } });
  quarterly.change("edit-rent", "13500");
  quarterly.submit();
  assert.match(renderToStaticMarkup(quarterly.dialog()), /租金 NT\$12,000／季 .*→.* NT\$13,500／季.*押金 NT\$8,000 .*→.* NT\$9,000/);
  const sameDeposit = await termsForm();
  sameDeposit.change("edit-rent", "16000");
  sameDeposit.change("edit-deposit", "1.5");
  sameDeposit.submit();
  const rentOnly = renderToStaticMarkup(sameDeposit.dialog());
  assert.match(rentOnly, /月租 NT\$12,000 .*→.* NT\$16,000/);
  assert.doesNotMatch(rentOnly, /押金/);
});

for (const failure of ["network", "html"] as const) test("MGT-188-AC2/7 form fetch " + failure + " permits retry and cancel preserves fields", async () => {
  const h = await termsForm({}, failure);
  const draft = { "edit-rent": "13500", "edit-deposit": "3", "first-period-choice": "true", "edit-reason": "Deposit exception" };
  for (const [id, value] of Object.entries(draft)) h.change(id, value);
  h.submit();
  assert.equal(h.requests.length, 0);
  const dialog = component<{ VoidEditDialog: typeof VoidEditDialog }>("src/components/v3/m/leases/mgt188-void-edit.tsx");
  const render = () => dialog.render().VoidEditDialog(h.dialog().props).props.children;
  const reason = () => render().props.children.find((el: React.JSX.Element) => el?.type === "label").props.children[1];
  reason().props.onChange({ target: { value: "Correction" } });
  for (let count = 1; count <= 2; count++) {
    await render().props.onSubmit(event);
    assert.equal(h.requests.length, count);
    assert.equal(reason().props.value, "Correction");
    assert.equal(render().props["aria-busy"], false);
    assert.match(renderToStaticMarkup(render()), /role="alert"[^>]*>沒有存成功，請再試一次。/);
  }
  assert.deepEqual(h.requests[0], { path: "/api/flows/updateLease", body: { leaseId: "lease", updatedAt: "revision|1",
    rentMajor: "13500", depositMonths: "3", firstPeriodProrate: true, depositReason: "Deposit exception",
    voidAndSave: { signing: offer.signing, idempotencyKey: offer.idempotencyKey, reason: "Correction" } } });
  assert.deepEqual(h.requests[1], h.requests[0]);
  const cancel = render().props.children.at(-1).props.children[0];
  assert.equal(cancel.props.children, "取消");
  cancel.props.onClick();
  assert.ok(!h.dialog());
  for (const [id, value] of Object.entries(draft)) assert.equal(h.field(id).value, value);
  assert.equal(h.requests.length, 2);
});

// Execute the real dialog callbacks with isolated hooks, as in esign-interactions.
test("MGT-188-AC7 a duplicate click and Escape cannot interrupt save, failure keeps the reason and focuses the error", async () => {
  const api = component<{ VoidEditDialog: typeof VoidEditDialog }>("src/components/v3/m/leases/mgt188-void-edit.tsx");
  let calls = 0, closes = 0, focused = false, scrolled = false;
  const stale = "狀態已變更，請重新整理。";
  const render = () => {
    const dialog = api.render().VoidEditDialog({ invited: true, onClose() { closes++; },
      async onConfirm(reason) { calls++; assert.equal(reason, "Correction"); return stale; } });
    const form = dialog.props.children;
    const [label, error] = form.props.children.slice(-3);
    if (error) error.props.ref.current = { focus() { focused = true; }, scrollIntoView() { scrolled = true; } };
    api.flush();
    return { dialog, form, input: label.props.children[1], error };
  };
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
    const plan = planMoveInSource({ lease: corrected, allocation: null, deposit: { agreedMinor: Number(corrected.deposit_amount_minor), paidMinor: 0, dueMinor: Number(corrected.deposit_amount_minor) } });
    assert.deepEqual(plan.lines.map(({ type, amount }) => [type, amount]), [["rent", prorate ? 750000 : 1500000], ["deposit", 2250000]]);
  }
});
