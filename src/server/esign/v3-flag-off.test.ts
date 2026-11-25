// B001-S3a flag-OFF table for the 3.0 e-sign server actions (AGENTS.md §7, REVIEW-CHECKLIST 13): with e-sign OFF, org
// e-sign OFF, brand_v3 OFF or a throwing brand lookup, each action 404s (NEXT_NOT_FOUND) after consent → session → flags,
// with no form read, no flow call, no write and no audit.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";

const requireHere = createRequire(import.meta.url);
const FILE = "src/server/esign/actions-v3.ts";
const ACTIONS = ["actionEsignSend3", "actionEsignStep3", "actionEsignSign3", "actionEsignEmail3"];
type Mode = "esignOff" | "orgOff" | "v3Off" | "v3Throws" | "mailOff" | "mailThrows" | "on";

function load(mode: Mode, calls: string[], sends: unknown[] = [], step = async (): Promise<{ leaseId: string; emailOutcome?: 'sent' | 'unknown' }> => ({ leaseId: 'l' })) {
  const code = ts.transpileModule(readFileSync(FILE, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: Record<string, (arg: unknown) => Promise<unknown>> = {};
  const notFound = () => { calls.push("notFound"); throw new Error("NEXT_NOT_FOUND"); };
  const mocks: Record<string, unknown> = {
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => { calls.push("guard"); return s; } },
    "next/headers": { headers: async () => { calls.push("headers"); return new Map(); } },
    "next/navigation": { notFound },
    "next/cache": { revalidatePath: () => calls.push("revalidate") },
    "../brand-v3": { brandV3ReadForOrg: async () => { calls.push("v3"); if (mode === "v3Throws") throw new Error("lookup"); return mode !== "v3Off"; } },
    "../consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
    "../session": { getSession: async () => { calls.push("session"); return { orgId: "o", userId: "u", kind: "staff", role: "admin" }; } },
    "./access": {
      EsignUnavailable: class EsignUnavailable extends Error {},
      esignEnabled: () => { calls.push("esign"); return mode !== "esignOff"; },
      esignAvailableFor: async () => { calls.push("org"); return mode !== "orgOff"; },
    },
    "./send3": { sendSigning3: async (_session: unknown, input: unknown) => { sends.push(input); calls.push("flow"); return step(); } },
    "./v3": { esignFlowV3: { signingMailAvailable: async () => { calls.push("noticeGate"); return mode !== "mailOff"; }, emailAvailable: async () => { calls.push("mailGate"); if (mode === "mailThrows") throw new Error("lookup"); return mode !== "mailOff"; }, step: async () => { calls.push("flow"); return step(); } } },
  };
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    return requireHere(name);
  }, exports);
  return exports;
}
const poison = () => new Proxy({}, { get: (_t, key) => { if (key === "then") return undefined; throw new Error("input read: " + String(key)); } });

test("3.0 e-sign actions: e-sign OFF, org e-sign OFF, brand_v3 OFF and a failed brand lookup are a 404 before any input read", async () => {
  const exported = [...readFileSync(FILE, "utf8").matchAll(/^export async function (\w+)/gm)].map((m) => m[1]).sort();
  assert.deepEqual(exported, [...ACTIONS].sort(), "every 3.0 e-sign action is in this flag-OFF table");
  for (const mode of ["esignOff", "orgOff", "v3Off", "v3Throws"] as const) {
    for (const name of ACTIONS) {
      const calls: string[] = [];
      const actions = load(mode, calls);
      await assert.rejects(actions[name](poison()), /NEXT_NOT_FOUND/, `${name} ${mode}`);
      assert.ok(!calls.includes("flow") && !calls.includes("headers") && !calls.includes("revalidate"), `${name} ${mode}: ${calls.join(",")}`);
      assert.equal(calls.at(-1), "notFound", `${name} ${mode}`);
    }
  }
});

test("3.0 e-sign actions: ON reaches the flow after consent → e-sign → session → org → brand_v3", async () => {
  const calls: string[] = [];
  const actions = load("on", calls);
  const form = new FormData();
  for (const [k, v] of Object.entries({ caseId: "c", versionId: "v", step: "consent" })) form.set(k, v);
  await actions.actionEsignStep3(form);
  assert.deepEqual(calls.slice(0, 6), ["consent", "esign", "session", "guard", "org", "v3"]);
  assert.ok(calls.includes("flow"));
});

// Spec: MGT-158-AC22. Omitted is distinct from invalid/empty; validation belongs to both send phases.
test("3.0 send action passes an optional DATE without inventing a UTC instant", async () => {
  for (const date of [undefined, "2026-12-24", ""]) {
    const sends: unknown[] = [], actions = load("on", [], sends), form = new FormData();
    form.set("leaseId", "l"); form.set("pair", "company_tenant");
    form.set("pdf", new File(["%PDF-"], "contract.pdf", { type: "application/pdf" }));
    if (date !== undefined) form.set("signBy", date);
    assert.deepEqual(await actions.actionEsignSend3(form), { ok: true, leaseId: "l" });
    assert.equal((sends[0] as { signBy?: string }).signBy, date);
  }
});

// TEN-60-AC5 / B001-S3a-mail: the new mail endpoint is also in the complete action inventory above.
test("mail OFF rejects poisoned FormData, generic email step is refused, consent remains available", async () => {
  const calls: string[] = [];
  await assert.rejects(load("mailOff", calls).actionEsignEmail3(poison()), /NEXT_NOT_FOUND/);
  assert.ok(!calls.includes("flow") && !calls.includes("headers") && !calls.includes("revalidate"));
  const form = new FormData();
  form.set("caseId", "c"); form.set("versionId", "v"); form.set("step", "email");
  await assert.rejects(load("on", calls).actionEsignStep3(form), /NEXT_NOT_FOUND/);
  assert.ok(!calls.includes("flow"));
  form.set("step", "consent");
  await load("mailOff", calls).actionEsignStep3(form);
  assert.ok(calls.includes("flow"));
});

test('retired generic email command refuses before case/version ID reads', async () => {
  const calls: string[] = [];
  const form = { get: (key: string) => { if (key === 'step') return 'email'; throw new Error('business input read'); } };
  await assert.rejects(load('on', calls).actionEsignStep3(form), /NEXT_NOT_FOUND/);
  assert.ok(!calls.includes('flow'));
});


// Amendment 3: disabling mail must preserve the pre-mail send action.
test('mail OFF still sends the signing in app', async () => {
  const calls: string[] = [], sends: unknown[] = [];
  const form = new FormData(); form.set('leaseId', 'l'); form.set('pair', 'company_tenant');
  form.set('pdf', new File(['%PDF-'], 'contract.pdf'));
  assert.deepEqual(await load('mailOff', calls, sends).actionEsignSend3(form), { ok: true, leaseId: 'l' });
  assert.equal(sends.length, 1);
});

// TEN-60-AC12: the real action maps transaction outcomes to the UI's explicit send states.
test('Email action reports definite rejection/paused and committed sent/unknown outcomes', async () => {
  const { MailDispatchError3 } = requireHere('./mail-v3') as typeof import('./mail-v3');
  const form = new FormData(); form.set('caseId', 'c'); form.set('versionId', 'v');
  for (const outcome of ['rejected', 'paused'] as const) {
    const calls: string[] = [];
    const actions = load('on', calls, [], async () => { throw new MailDispatchError3(outcome); });
    assert.deepEqual(await actions.actionEsignEmail3(form), { ok: false, error: 'errors.generic', emailOutcome: outcome });
    assert.ok(calls.includes('flow')); assert.ok(!calls.includes('notFound') && !calls.includes('revalidate'));
  }
  for (const outcome of ['sent', 'unknown'] as const) {
    const calls: string[] = [];
    const actions = load('on', calls, [], async () => ({ leaseId: 'l', emailOutcome: outcome }));
    assert.deepEqual(await actions.actionEsignEmail3(form), { ok: true, leaseId: 'l', emailOutcome: outcome });
    assert.equal(calls.filter(call => call === 'flow').length, 1);
    assert.ok(calls.includes('revalidate'));
  }
});

// MGT-158-AC24: mail failure is a generic save failure, not a 404 or success.
test('send action surfaces rejected, unknown and paused phase-2 notices', async () => {
  const { MailDispatchError3 } = requireHere('./mail-v3') as typeof import('./mail-v3');
  for (const outcome of ['rejected', 'unknown', 'paused'] as const) {
    const calls: string[] = [];
    const form = new FormData(); form.set('leaseId', 'l'); form.set('pair', 'company_tenant');
    form.set('pdf', new File(['%PDF-'], 'contract.pdf'));
    const actions = load('on', calls, [], async () => { throw new MailDispatchError3(outcome); });
    assert.deepEqual(await actions.actionEsignSend3(form), { ok: false, error: 'errors.generic', emailOutcome: outcome });
    assert.ok(!calls.includes('revalidate') && !calls.includes('notFound'));
  }
});
