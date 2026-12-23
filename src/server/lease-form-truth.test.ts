import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";
import { makeT, type Locale } from "@/i18n";
import { leasesCopy } from "@/i18n/lanes/brand-v3-leases";
import { mgt172Copy } from "@/i18n/lanes/brand-v3-mgt172";
import { FlowError } from "./errors";

// MGT-130 / MGT-172 / TEN-56 edge cases: no implied dates, sends or future notices.
// Run the actual handlers with local state and inert actions, without a DOM or DB.
function compile(path: string, mocks: Record<string, unknown>) {
  const url = new URL(path, import.meta.url);
  const requireHere = createRequire(url);
  const code = ts.transpileModule(readFileSync(url, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", "HTMLButtonElement", code)(
    (name: string) => name in mocks ? mocks[name] : requireHere(name), exports, SubmitButton);
  return exports;
}
class SubmitButton { dataset = { testid: "submit-lease" }; }

const start = "2028-02-29";
const badTerms = ["", "0", "1.5", "text", "-1", "01", "1e2", "10000", "9".repeat(100)];
const t = makeT("zh-TW");
const messages = { "start-date": "請填寫起租日。", "term-months": "請填寫租期。", rent: t("i_step_incomplete", { field: t("i_base_rent") }) };
const fields = { "start-date": "s_28aabc4", "term-months": "s_02229b6", rent: "i_base_rent" };

function wizard(initial: Record<string, unknown> = {}, locale: Locale = "zh-TW") {
  const source = readFileSync(new URL("../components/lease-wizard.tsx", import.meta.url), "utf8");
  const names = [...source.matchAll(/const \[(\w+),\s*\w+\] = useState(?:<[^\n]*?>)?\(/g)].map(m => m[1]);
  const values: Record<string, unknown> = { step: 3, start, months: "1", rent: "100", tenant: "Fixture",
    roomId: "room", policyLoading: false, submitReady: true, seeded: true, ...initial };
  let index = 0;
  type Props = {
    children: unknown; "data-testid"?: string; id?: string; role?: string; "aria-describedby"?: string; "aria-invalid"?: boolean;
    onClick(): void; onChange(event: unknown): void; onSubmit(event: unknown): void;
  };
  const nodes = new Map<string, Props>();
  function capture(tag: unknown, props: Props) {
    if (props["data-testid"]) nodes.set(props["data-testid"], props);
    if (tag === "form") nodes.set("form", props);
    if (props.children === leasesCopy(locale).failed) nodes.set("load-error", props);
  }
  const { LeaseWizard } = compile("../components/lease-wizard.tsx", {
    "react/jsx-runtime": { jsx: capture, jsxs: capture },
    react: {
      useState(value: unknown) {
        const name = names[index++];
        return [name in values ? values[name] : value, (next: unknown) => { values[name] = next; }];
      },
      useActionState: () => [values.result ?? { error: "" }, () => {}, false],
      useMemo: (fn: () => unknown) => fn(), useRef: (current: unknown) => ({ current }), useEffect: () => {},
    },
    "./locale": { useLocale: () => locale, useT: () => makeT(locale) },
    "next/navigation": { useRouter: () => ({}) }, "next/link": {}, "./ui": {}, "./phone-field": {},
    "./v3/m/leases/esign-views": {}, "@/server/actions": {}, "@/server/deposit-rules-actions": {}, "@/server/mgt172-actions": {},
  }) as { LeaseWizard(props: unknown): void };
  function render() {
    index = 0;
    nodes.clear();
    LeaseWizard({ rooms: [], tenants: [{ id: "fixture", name: "Fixture" }], firmLocale: locale, wizardSigningOn: values.signingOn, invitationEmailEnabled: values.invitationEmailEnabled, renewal: values.renewal });
    return nodes;
  }
  return { values, render };
}

test("step 3 shows all invalid fields together and clears only the edited hint", () => {
  const { render, values } = wizard({ start: "", months: "", rent: "" });
  render().get("wizard-next")!.onClick();
  assert.equal(values.step, 3);
  for (const [id, message] of Object.entries(messages)) {
    const input = render().get(id)!;
    const error = render().get(id + "-error")!;
    assert.equal(error.children, message);
    assert.equal(error.role, "alert");
    assert.equal(input["aria-invalid"], true);
    assert.equal(input["aria-describedby"], error.id);
    input.onChange({ target: { value: id === "start-date" ? start : "1" } });
    assert.ok(!render().has(id + "-error"));
    assert.equal(render().get(id)!["aria-invalid"], undefined);
  }
  render().get("wizard-next")!.onClick();
  assert.equal(values.step, 4);
});

test("step 3 checks calendar dates and canonical 1–9999 month terms before computing the end", () => {
  const { render, values } = wizard();
  for (const date of ["", "2027-02-29", "2026-13-01"]) {
    values.start = date;
    render().get("wizard-next")!.onClick();
    assert.equal(values.step, 3);
    assert.ok(render().has("start-date-error"));
  }
  values.start = start;
  for (const months of badTerms) {
    values.months = months;
    render().get("wizard-next")!.onClick();
    assert.equal(values.step, 3, months);
    assert.ok(render().has("term-months-error"));
  }
  values.months = "9999";
  render().get("wizard-next")!.onClick();
  assert.equal(values.step, 4);
});

test("final submit returns to step 3 with all hints, even with an invalid deposit", () => {
  const { render, values } = wizard({ tenantMode: "existing", tenantContactId: "fixture" });
  for (const [date, term, rent, deposit, errors] of [
    ["", "1", "100", "2", ["start-date"]],
    [start, "1.5", "100", "2", ["term-months"]],
    ["", "0", "", "", Object.keys(fields)],
  ] as const) {
    Object.assign(values, { step: 8, start: date, months: term, rent, depositMonths: deposit });
    let prevented = false;
    render().get("form")!.onSubmit({ nativeEvent: { submitter: new SubmitButton() }, preventDefault() { prevented = true; } });
    assert.ok(prevented);
    assert.equal(values.step, 3);
    assert.deepEqual(Object.keys(fields).filter(id => render().has(id + "-error")), errors);
  }
});

test("a missing date is silent on step 4, a settled policy failure is visible", () => {
  const { render, values } = wizard({ step: 4, start: "" });
  assert.ok(!render().has("load-error"));
  values.start = start;
  assert.ok(render().has("load-error"));
});

test("ordinary form rejects missing or invalid terms before create, with field keys", async () => {
  const { createLeaseFromForm } = compile("./lease-form.ts", {
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async () => ({}) },
    "./room-invite": { roomInviteEnabledForOrg: async () => false },
    "./domain": { createLease: async (_session: unknown, input: unknown) => input },
  }) as { createLeaseFromForm(session: unknown, form: FormData): Promise<{ endDate: string }> };
  const form = new FormData();
  form.set("roomId", "room");
  const submit = () => createLeaseFromForm({}, form);
  const required = (field: string) => (e: unknown) => e instanceof FlowError && e.key === "errors.required" && e.vars?.field === field;
  await assert.rejects(submit, required(fields["start-date"]));
  for (const date of ["", "2027-02-29"]) {
    form.set("startDate", date);
    await assert.rejects(submit, required(fields["start-date"]));
  }
  form.set("startDate", start);
  for (const term of badTerms) {
    form.set("months", term);
    await assert.rejects(submit, required(fields["term-months"]));
  }
  for (const term of ["1", " 1", "1 "]) {
    form.set("months", term);
    assert.equal((await submit()).endDate, "2028-03-28");
  }
});

for (const locale of ["zh-TW", "en"] as const) {
  test("MGT-172 only an accepted send gets the sent toast in " + locale, () => {
    const { render, values } = wizard({ step: 8, signingOn: true, signingFile: new File([], "fixture.pdf"), invitationEmailEnabled: true }, locale);
    const toast = () => render().get("lease-created-toast")?.children;
    const created = mgt172Copy(locale).leaseCreated;
    for (const state of [undefined, "link", "notified", "send_failed", "unavailable", "email"]) {
      values.result = { leaseHref: "/m/leases", signing: state && { state } };
      assert.equal(toast(), state === "email" ? makeT(locale)("i_lease_created_sent") : created, String(state));
    }
    values.invitationEmailEnabled = false;
    assert.equal(toast(), mgt172Copy(locale).linkCreated);
    values.invitationEmailEnabled = true;
    values.signingOn = false;
    assert.equal(toast(), created);
    values.signingOn = true;
    values.renewal = {};
    assert.equal(toast(), created);
    values.renewal = undefined;
    values.signingFile = null;
    assert.equal(toast(), created);
  });
}

test("TEN-56 repair success points to progress in both locales", () => {
  assert.equal(t("i_repair_success_hint"), "你可以在「報修」查看進度。");
  assert.equal(t("i_repair_success_alone"), "報修已送出，你可以在「報修」查看進度。");
  assert.equal(makeT("en")("i_repair_success_hint"), "You can check the progress under “Maintenance requests”.");
});
