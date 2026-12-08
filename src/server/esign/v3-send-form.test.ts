import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import type { EsignFlowV3, SendInput3 } from "./v3";
import type { sendSigning3 } from "./send3";
import type { Session } from "../types";
import { roomInviteEnabledOn } from "../portal-tenant-gate";

// MGT-158-AC11/AC14; local edge spec: 20-build/specs/B-001-s3-send-form-edge.md.
const session = { orgId: "org", userId: "user", role: "admin", kind: "staff",
  sessionId: "22222222-2222-4222-8222-222222222222" } as Session;
const leaseId = "11111111-1111-4111-8111-111111111111";
type Scenario = { signed?: boolean; legacy?: boolean; admitted?: boolean; paper?: "live" | "none" | "denied" | "throws"; roomInvite?: boolean; parties?: boolean };
const joinedSql = "app.mgt172_contact_joined(c.org_id,c.id)";
const joiningMocks = {
  "../portal-tenant-gate": { roomInviteEnabledOn },
  "./create-signing-state": { joinedContactSql: (alias: string) => `app.mgt172_contact_joined(${alias}.org_id,${alias}.id)` },
};

function load(scenario: Scenario) {
  let admissions = 0, paperReads = 0;
  const query = async (sql: string, args: unknown[]) => {
    // Emulate private-table privileges on a fresh DB, even for service_role.
    if (/app\.lease_paper_/.test(sql)) throw Object.assign(new Error("permission denied for table lease_paper_contracts"), { code: "42501" });
    let rows: unknown[];
    if (sql.includes("AS blocked")) {
      assert.match(sql, /l\.esign_status='fully_signed'/);
      assert.match(sql, /EXISTS \(SELECT 1 FROM lease_signed_pdfs/);
      assert.deepEqual(args, [session.orgId, leaseId]);
      rows = [{ blocked: !!(scenario.signed || scenario.legacy) }];
    } else if (sql.includes("rs.key='room_invite_v1'")) {
      assert.deepEqual(args, [session.orgId]);
      rows = [{ enabled: scenario.roomInvite === true }];
    } else if (sql.includes("AS v3")) rows = [{ v2: true, v3: true }];
    else if (sql.includes("AS paused")) rows = [{ role: "admin", paused: false }];
    else if (sql.includes("SELECT 1 FROM leases")) rows = [{}];
    else if (sql.includes("SELECT name, timezone")) rows = [{ name: "Example", timezone: "Asia/Taipei" }];
    else if (scenario.parties && sql.includes("SELECT DISTINCT")) {
      assert.deepEqual(args, [session.orgId, leaseId]);
      const role = sql.includes("FROM lease_parties") ? "tenant" : "owner";
      rows = [
        { contact_id: role + "-joined", name: "Joined", user_id: role + "-joined-user", email: null },
        { contact_id: role + "-provisioned", name: "Provisioned", user_id: sql.includes(joinedSql) ? null : role + "-provisioned-user", email: null },
      ];
    } else if (scenario.parties && (sql.includes("b001s3a_signer_facts") || sql.includes("SELECT 1 FROM org_members"))) rows = [];
    else if (sql.includes("SELECT DISTINCT") || sql.includes("company_signer_ok") || sql.includes("b017_authorize")) rows = [];
    else throw new Error(`Unexpected SQL: ${sql}`);
    return { rows, rowCount: rows.length };
  };
  const mocks: Record<string, unknown> = {
    ...joiningMocks,
    "../brand-v3": { brandV3ReadForOrg: async (orgId: string, _unused: unknown, read: (id: string) => Promise<{ v2: boolean; v3: boolean }>) => {
      const flags = await read(orgId); return flags.v2 && flags.v3;
    } },
    "./failure-v3": { preserveSigningFailure: (error: unknown) => { throw error; } },
    "../db": { svc: async (_actor: string, work: (c: unknown) => unknown) => work({ query }) },
    "./access": {
      requireEsign() {}, requireEsignOrganization() {}, requireManagement() {},
      EsignDenied: Error, EsignUnavailable: Error,
    },
    "../paper-contract-v3": {
      paperContractAvailableFor: async (s: Session) => { assert.equal(s, session); admissions++; return scenario.admitted === true; },
      paperContractView3: async (s: Session, id: string) => {
        assert.equal(s, session); assert.equal(id, leaseId); paperReads++;
        if (scenario.paper === "throws") throw Object.assign(new Error("denied"), { code: "42501" });
        if (scenario.paper === "denied") return null;
        return { contract: scenario.paper === "live" ? { id: "paper" } : null, legacy: [] };
      },
    },
  };
  const code = ts.transpileModule(readFileSync("src/server/esign/v3.ts", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {} as { EsignFlowV3: typeof EsignFlowV3 };
  new Function("require", "exports", code)((name: string) => mocks[name] ?? {}, exports);
  return { flow: new exports.EsignFlowV3({ enabled: () => true }), counts: () => ({ admissions, paperReads }) };
}

// MGT-172 / MGT-158-AC17/AC19: provisioning is not evidence of joining.
for (const enabled of [true, false]) {
  test(`room_invite_v1 ${enabled ? "ON" : "OFF"}: send form tenant and owner join badges`, async () => {
    const { flow } = load({ roomInvite: enabled, parties: true });
    const form = await flow.sendForm(session, leaseId);
    for (const [role, parties] of [["tenant", form.tenants], ["owner", form.owners]] as const) {
      assert.deepEqual(parties, [
        { contactId: role + "-joined", name: "Joined", joined: true },
        { contactId: role + "-provisioned", name: "Provisioned", joined: !enabled },
      ]);
    }
  });

  test(`room_invite_v1 ${enabled ? "ON" : "OFF"}: ordinary send selects only unjoined parties`, async () => {
    const calls: unknown[] = [];
    const query = async (sql: string, args: unknown[]) => {
      if (sql.includes("rs.key='room_invite_v1'")) {
        assert.deepEqual(args, [session.orgId]);
        return { rows: [{ enabled }] };
      }
      if (sql.includes("AS v3")) return { rows: [{ v3: true }] };
      if (sql.includes("AS open")) return { rows: [{ open: false, signed: false, paper: false, tenants: 3, owners: 3 }] };
      if (sql.includes("SELECT DISTINCT")) {
        assert.deepEqual(args, [session.orgId, leaseId, true]);
        // Emulate both sides of the UNION independently.
        const rows = sql.split("UNION").flatMap((part, index) => {
          const role = index === 0 ? "tenant" : "owner";
          const realJoin = part.includes(`NOT ${joinedSql}`);
          assert.ok(realJoin || part.includes("c.user_id IS NULL"));
          return [
            { contact_id: role + "-userless", role },
            ...(realJoin ? [{ contact_id: role + "-provisioned", role }] : []),
          ];
        });
        return { rows };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    };
    const mocks: Record<string, unknown> = {
      ...joiningMocks,
      "../b017-custom-role-governance": { guardEffectiveSession: async () => session },
      "pdf-lib": { PDFDocument: { load: async () => ({ getPageCount: () => 1 }) } },
      "../db": { svc: async (_actor: string, work: (c: unknown) => unknown) => work({ query }) },
      "./access": { requireEsign() {}, requireManagement() {}, EsignDenied: Error, EsignUnavailable: Error },
      "./self-signer3": { requireSelfManagingSigner() {} },
      "./deadline3": { signingDeadline3() {} },
      "../portal-invite": { issuePortalInvite: async (_session: Session, input: unknown) => { calls.push(input); } },
      "./v3": { esignFlowV3: { send: async () => "sent" } },
    };
    const code = ts.transpileModule(readFileSync("src/server/esign/send3.ts", "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports = {} as { sendSigning3: typeof sendSigning3 };
    new Function("require", "exports", code)((name: string) => mocks[name] ?? {}, exports);
    const input: SendInput3 = { leaseId, pair: "owner_tenant", foreign: [], pdf: new TextEncoder().encode("%PDF-") };
    assert.equal(await exports.sendSigning3(session, input, "https://example.invalid", { enabled: () => true }), "sent");
    assert.deepEqual(calls, ["tenant", "owner"].flatMap(kind =>
      (enabled ? ["userless", "provisioned"] : ["userless"]).map(state => {
        const contactId = kind + "-" + state;
        return kind === "tenant"
          ? { kind, contactId, pageId: leaseId, leaseId, signing: true }
          : { kind, contactId, pageId: contactId, signing: true };
      })));
  });
}

for (const [name, scenario, blocked, reads] of [
  ["fully signed", { signed: true }, true, 0],
  ["legacy PDF", { legacy: true }, true, 0],
  ["live paper", { admitted: true, paper: "live" }, true, 1],
  ["no paper", { admitted: true, paper: "none" }, false, 1],
  ["paper not admitted", { admitted: false, paper: "live" }, false, 0],
  ["paper read denied", { admitted: true, paper: "denied" }, false, 1],
  ["paper read rejects", { admitted: true, paper: "throws" }, false, 1],
] satisfies [string, Scenario, boolean, number][]) {
  test(`MGT-158-AC11/AC14 sendForm blocked bit: ${name}`, async () => {
    const { flow, counts } = load(scenario);
    assert.equal((await flow.sendForm(session, leaseId)).onlineSendBlocked, blocked);
    assert.equal(counts().paperReads, reads);
    if (!scenario.signed && !scenario.legacy) assert.equal(counts().admissions, 1);
  });
}
