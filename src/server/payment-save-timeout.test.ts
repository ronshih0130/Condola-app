import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type { FormEvent } from "react";
import ts from "typescript";
import { paymentRequestCopy } from "../i18n/lanes/reminders";

const file = "src/components/v3/m/record-money/form.tsx";
const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
} }).outputText;
const real = createRequire(`${process.cwd()}/${file}`);
const unknownResult = paymentRequestCopy["zh-TW"].unknown;
const event = { preventDefault() {} } as FormEvent<HTMLFormElement>;

// Keep the hook slots between renders, as in owner-rent-form.test.tsx.
function form(owner = false) {
  const slots: unknown[] = [];
  let cursor = 0, refreshes = 0;
  function state(initial: unknown) {
    const i = cursor++;
    if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
    return [slots[i], (value: unknown) => { slots[i] = value; }];
  }
  const hooks = {
    useState: state, useRef: (value: unknown) => state({ current: value })[0],
    useEffect() {},
  };
  const stubs: Record<string, unknown> = {
    react: hooks, "next/navigation": { useRouter: () => ({ refresh: () => refreshes++ }) },
    "../../../../server/recording-question-actions": {}, "../../../waiting-reports": {},
  };
  let now = 0;
  const timers = new Map<() => void, number>();
  const schedule = (run: () => void, ms: number) => { timers.set(run, now + ms); return run; };
  const advance = (ms: number) => {
    now += ms;
    for (const [run, due] of timers) if (due <= now) { timers.delete(run); run(); }
  };
  const calls: { body: string; signal: AbortSignal; headers(): void; answer(): void; reading: boolean }[] = [];
  const post = async (_url: string, { body, signal }: { body: string; signal: AbortSignal }) => {
    const call = { body, signal, reading: false, headers() {}, answer() {} };
    calls.push(call);
    const wait = (part: "headers" | "answer") => new Promise<void>((resolve, reject) => {
      call[part] = resolve;
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    await wait("headers");
    return { status: 200, async json() { call.reading = true; await wait("answer"); return { ok: true }; } };
  };
  const mod = {} as typeof import("../components/v3/m/record-money/form");
  new Function("require", "exports", "fetch", "setTimeout", "clearTimeout", code)(
    (name: string) => stubs[name] ?? real(name), mod, post, schedule, timers.delete.bind(timers));
  const lease = { leaseId: "a", tenant: "A", spaceLabel: "101", propertyName: "Synthetic", currency: "TWD", balanceMinor: 100000, paidMinor: 0 };
  const direct = { ...lease, ownerName: "Owner", ownerContactId: "owner", payeeBankAccountId: "bank",
    beforeDepositMinor: 100000, depositMinor: 0, custodian: "company" as const, depositByHand: false, position: 0 };
  const render = () => {
    cursor = 0;
    return mod.useRecordMoney({ choices: [owner ? direct : lease], today: "2026-12-22", endpoint: "/save" });
  };
  render().setAmount("400");
  return { calls, render, advance, timers, refreshes: () => refreshes };
}

for (const scenario of ["missing headers", "missing body", "owner confirmation"] as const) {
  test(`MGT-120 With ${scenario}, the same payment can be retried at twenty seconds`, async () => {
    const proxy = scenario === "owner confirmation";
    const f = form(proxy);
    if (proxy) await f.render().submit(event);
    const press = () => proxy ? f.render().dialog!.confirm() : f.render().submit(event);
    const saving = press(), first = f.calls[0];
    f.advance(10_000);
    if (scenario === "missing body") {
      first.headers();
      await setImmediate();
      assert.equal(first.reading, true);
    }
    f.advance(9_999);
    assert.deepEqual([f.render().saving, f.render().error, f.render().pending], [true, "", null]);
    assert.ok(!first.signal?.aborted);
    f.advance(1);
    assert.equal(first.signal?.aborted, true, "the save is aborted at twenty seconds");
    await saving;
    const frozen = f.render();
    assert.deepEqual([frozen.saving, frozen.error], [false, unknownResult]);
    assert.ok(frozen.pending?.requestId);
    assert.deepEqual(frozen.pending, JSON.parse(first.body));
    if (proxy) {
      assert.deepEqual([frozen.dialog?.retry, frozen.dialog?.busy, frozen.dialog?.error], [true, true, unknownResult]);
      assert.deepEqual([frozen.pending.proxyOwnerConfirmed, frozen.pending.proxyOwnerContactId, frozen.pending.proxyPayeeBankAccountId], [true, "owner", "bank"]);
      frozen.dialog!.cancel();
      assert.deepEqual(f.render().dialog?.payload, frozen.pending);
    }
    const retry = press();
    assert.deepEqual(f.calls.map(call => call.body), [first.body, first.body]);
    f.advance(15_000);
    first.headers();
    first.answer();
    await setImmediate();
    assert.deepEqual([f.render().saving, f.render().done, f.refreshes()], [true, null, 0]);
    const second = f.calls[1];
    assert.equal(second.signal.aborted, false);
    second.headers();
    await setImmediate();
    second.answer();
    await retry;
    assert.ok(f.render().done);
    assert.equal(f.refreshes(), 1);
    assert.equal(f.timers.size, 0);
  });
}

test("MGT-120 An answer after fifteen seconds saves once and clears the timer", async () => {
  const f = form(), saving = f.render().submit(event), first = f.calls[0];
  f.advance(15_000);
  assert.equal(f.render().error, "");
  first.headers();
  await setImmediate();
  first.answer();
  await saving;
  assert.equal(f.timers.size, 0);
  f.advance(30_000);
  assert.ok(f.render().done);
  assert.deepEqual([first.signal?.aborted ?? false, f.render().error, f.refreshes()], [false, "", 1]);
});
