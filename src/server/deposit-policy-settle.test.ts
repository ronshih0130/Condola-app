import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as rules from "./deposit-rules";

test("deposit resolution settles on success, null, rejection and timeout", async () => {
  const settle = (rules as typeof rules & { settleDepositPolicy?: (load: () => Promise<rules.DepositPolicy | null>, timeoutMs?: number) => Promise<rules.DepositPolicy | null> }).settleDepositPolicy;
  assert.ok(settle, "Deposit lookup has no bounded settlement");
  const policy: rules.DepositPolicy = { regionalEnabled: false, ruleId: null, maxMonths: null, enforcement: null };
  assert.deepEqual(await settle(async () => policy, 20), policy);
  assert.equal(await settle(async () => null, 20), null);
  assert.equal(await settle(async () => { throw Error("offline"); }, 20), null);
  assert.equal(await settle(() => new Promise(() => {}), 10), null);
  for (const file of ["lease-terms-form", "lease-wizard"]) {
    const source = readFileSync("src/components/" + file + ".tsx", "utf8");
    assert.match(source, /settleDepositPolicy\(\(\) => actionDepositPolicy/);
    assert.match(source, /policyLoading \? <p[^>]*>\{t\("deposit_policy_checking"\)\}/);
    assert.match(source, /leasesCopy\(locale\)\.failed/);
  }
});
