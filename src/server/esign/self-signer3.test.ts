// MGT-159-AC6; enforce the signup admin before any invitation or send.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { requireSelfManagingSigner } from "./self-signer3";
import type { Connection } from "./repo";
import type { Session } from "../types";
import type { SendInput3 } from "./v3";
const session = { orgId: "session-org", userId: "signup-admin" } as Session;
const input = { pair: "company_tenant", companySignerId: "signup-admin" } as SendInput3;
const connection = (firm_kind: string, admin = true) => ({ query: async (sql: string, args: unknown[]) => {
  assert.deepEqual(args, [session.orgId]);
  assert.match(sql, /m\.role='admin' AND m\.status='active'/);
  return { rows: [{ firm_kind, created_by: "signup-admin", admin }], rowCount: 1 };
} }) as unknown as Connection;
test("self account accepts only company/tenant with active signup admin", async () => {
  await requireSelfManagingSigner(connection("self"), session, input);
  await requireSelfManagingSigner(connection("self"), session, { ...input, companySignerId: undefined });
  for (const change of [{ pair: "owner_tenant" as const }, { companySignerId: "other-admin" }, { companySignerId: "manager" }]) {
    await assert.rejects(requireSelfManagingSigner(connection("self"), session, { ...input, ...change }), { reason: "Self managing signer required" });
  }
  await assert.rejects(requireSelfManagingSigner(connection("self", false), session, input), { reason: "Self managing signer required" });
  await requireSelfManagingSigner(connection("firm"), session, { ...input, pair: "owner_tenant" });
});
test("both send entry paths enforce AC6 before their first effect", () => {
  const preflight = readFileSync("src/server/esign/send3.ts", "utf8");
  assert.ok(preflight.indexOf("await requireSelfManagingSigner(c, session, input)") < preflight.indexOf("await invite(session"));
  const locked = readFileSync("src/server/esign/v3.ts", "utf8").split("async send(session")[1];
  assert.ok(locked.indexOf("await lockSigningLeaseForCreate") < locked.indexOf("await requireSelfManagingSigner"));
  assert.ok(locked.indexOf("await requireSelfManagingSigner") < locked.indexOf("await repo.createCase3"));
});
