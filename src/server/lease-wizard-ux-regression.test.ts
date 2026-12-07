import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { normalizePhone, phoneInputInvalid } from "./lease-rules";
import { leaseInputFromForm } from "./lease-form";

const read = (path: string) => readFileSync(path, "utf8");
test("national number under Taiwan picker is accepted consistently", () => {
  assert.equal(normalizePhone("912000099", "+886"), "+886912000099", "Taiwan picker national number rejected");
  assert.equal(normalizePhone("0912000099", "+886"), "+886912000099");
  assert.equal(phoneInputInvalid("912000099", "+886"), false);
  const form = new FormData();
  form.set("tenantPhone", "912000099");
  form.set("phoneCountry", "+886");
  assert.equal(leaseInputFromForm(form).tenantPhone, "+886912000099");
  form.set("tenantPhone", "4155552671");
  form.set("phoneCountry", "+1");
  assert.equal(leaseInputFromForm(form).tenantPhone, "+14155552671");
  assert.equal(phoneInputInvalid("91200009", "+886"), true);
  assert.equal(normalizePhone("4155552671", "+1"), "+14155552671");
  const wizard = read("src/components/lease-wizard.tsx");
  assert.match(wizard, /normalizePhone\(phone, phoneCode\)/);
  assert.match(wizard, /onCallingCode=\{setPhoneCode\}/);
  assert.match(read("src/server/lease-form.ts"), /normalizePhone\(raw, calling\)/);
});

test("a committed lease survives a demo notice failure", async () => {
  const domain = read("src/server/domain.ts");
  const start = domain.indexOf("  if (!renewal && !result.reused) {", domain.indexOf("export async function createLease("));
  const end = domain.indexOf("\n  return result;", start);
  assert.ok(start >= 0 && end > start);
  const saved = { leaseId: "created", reused: false, utilityKept: true };
  const logs: string[] = [];
  const notices: string[] = [];
  const finish = new Function("renewal", "result", "session", "svc", "queueDemoNotice", "logServerError",
    "return (async () => {" + domain.slice(start, end) + "\nreturn result; })();");
  const run = (renewal: boolean, reused: boolean) => finish(renewal, { ...saved, reused }, { userId: "staff" },
    async (_user: string, fn: (client: object) => Promise<void>) => fn({}),
    async (_client: object, leaseId: string, kind: string) => { notices.push(`${leaseId}:${kind}`); throw new Error("notice failed"); },
    (tag: string) => logs.push(tag));
  await assert.doesNotReject(async () => assert.deepEqual(await run(false, false), saved), "Committed lease notice can mask success");
  assert.deepEqual(notices, ["created:lease_to_sign"]);
  assert.deepEqual(logs, ["lease_to_sign_notice"]);
  assert.deepEqual(await run(true, false), saved);
  assert.deepEqual(await run(false, true), { ...saved, reused: true });
  assert.equal(notices.length, 1);
});

test("R19-L3 final submit uses the existing create-only label", () => {
  const wizard = read("src/components/lease-wizard.tsx");
  const submit = wizard.slice(wizard.indexOf('data-testid="submit-lease" disabled='));
  assert.match(submit, /\{creating \? t\("i_lease_creating"\) : t\("s_f426ede"\)\}/, "Final submit label must be create-only");
  assert.equal(JSON.parse(read("src/i18n/zh-TW.json")).s_f426ede, "建立租約");
  assert.equal(JSON.parse(read("src/i18n/en.json")).s_f426ede, "Create lease");
});

test("queued duplicate preserves the created lease and retries carry the same key", async () => {
  const source = read("src/components/lease-wizard.tsx");
  const start = source.indexOf("async (prev: ActionState, formData: FormData) => {");
  assert.ok(start >= 0, "Wizard has no success-preserving action wrapper");
  const end = source.indexOf("\n    },\n    { error:", start);
  assert.ok(end > start);
  const code = ts.transpileModule("const submit = " + source.slice(start, end + 6) + ";", {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const { callSubmitAction, ensureIdempotencyKey } = await import("../components/submit-once");
  const key = "00000000-0000-4000-8000-000000000001";
  const keys: unknown[] = [];
  const saved = { error: "", leaseHref: "/m/leases/created?created=1" };
  const submit = new Function("renewal", "actionCreateLease", "callSubmitAction", "ensureIdempotencyKey", "submitGuard", "idempotencyKey", "wizardSigningOn", code + "\nreturn submit;")(
    undefined, async (_prev: unknown, data: FormData) => {
      keys.push(data.get("idempotencyKey"));
      if (keys.length === 1) throw new TypeError("lost reply");
      return saved;
    }, callSubmitAction, ensureIdempotencyKey, { current: true }, { current: key }, false,
  ) as (prev: { error: string; leaseHref?: string }, form: FormData) => Promise<{ error: string; leaseHref?: string }>;
  const lost = await submit({ error: "" }, new FormData());
  assert.equal(lost.error, "errors.leaseNetwork");
  const result = await submit(lost, new FormData());
  assert.deepEqual(result, saved);
  assert.deepEqual(await submit(result, new FormData()), saved);
  assert.deepEqual(keys, [key, key], "Duplicate after success must not reach the server");
});

test("UX 12/07: property wizard server parser requires an explicit split (including owner pays)", async () => {
  const source = read("src/server/actions.ts");
  const start = source.indexOf("function propertyInput("), end = source.indexOf("\nfunction actionError(", start);
  assert.ok(start >= 0 && end > start);
  const code = ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const { FlowError } = await import("./errors");
  const parse = new Function("text", "num", "postedRooms", "typedStreet", "submittedPhone", "FlowError", code + "\nreturn propertyInput;")(
    (v: unknown) => String(v ?? ""), Number, () => [], () => "", () => "", FlowError);
  const form = new FormData();
  const required = (e: unknown) => e instanceof FlowError && e.key === "errors.required" && e.vars?.field === "i_split" && e.vars?.step === 4;
  assert.throws(() => parse(form), required);
  for (const split of ["", "unknown"]) {
    form.set("electricSplit", split);
    assert.throws(() => parse(form), required);
  }
  for (const split of ["owner", "even", "sub", "reading", "days"]) {
    form.set("electricSplit", split);
    assert.equal(parse(form).electric.split, split);
  }
});

test("MGT-172 confirmation preserves the whole sentence if no separator is present",()=>{
  const source=read("src/components/lease-wizard.tsx");
  const start=source.indexOf('  const confirmSentence = t("i_confirm_lease");');
  const end=source.indexOf("  const signingBlocked =",start);
  assert.ok(start>=0&&end>start);
  const tail=new Function("locale","t",source.slice(start,end)+"\nreturn confirmTail;") as
    (locale:string,t:()=>string)=>string;
  assert.equal(tail("en",()=>"One sentence"),"One sentence");
  assert.equal(tail("en",()=>"First. Second."),"Second.");
  const zh=JSON.parse(read("src/i18n/zh-TW.json")).i_confirm_lease;
  assert.equal(tail("zh-TW",()=>zh),zh.slice(zh.indexOf("。")+1));
});

test("MGT-172 frame 4 redirect uses the same non-renewal predicate as the toast",()=>{
  const source=read("src/components/lease-wizard.tsx");
  const start=source.indexOf("    const timer = window.setTimeout(() => {",source.indexOf("if (!state.leaseHref || pending) return;"));
  const end=source.indexOf("    return () => window.clearTimeout(timer);",start);
  assert.ok(start>=0&&end>start);
  assert.match(source,/const signingOn = wizardSigningOn && !renewal && Boolean\(tenant\.trim\(\)\)/);
  const code=ts.transpileModule(source.slice(start,end),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
  const run=new Function("signingOn","state","router","window",code);
  for(const [signingOn,signing,signTab] of [
    [false,undefined,false], [true,undefined,true],
    [true,{state:"unavailable"},true], [true,{state:"unavailable",versionId:"id"},false],
    [true,{state:"email",versionId:"id"},false],
  ] as const){
    const href="/m/leases/created?created=1";
    const paths:string[]=[];
    run(signingOn,{leaseHref:href,signing},{push:(path:string)=>paths.push(path)},{setTimeout:(fn:()=>void)=>fn()});
    assert.deepEqual(paths,[href+(signTab?"&tab=sign":"")]);
  }
});
