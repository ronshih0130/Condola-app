import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { joinedContactSql, signingJoinedSql } from "./create-signing-state";
import type { EsignFlowV3 } from "./v3";
import type { Session } from "../types";

// MGT-158-AC11/AC14; local edge spec: 20-build/specs/B-001-s3-send-form-edge.md.
const session = { orgId: "org", userId: "user", role: "admin", kind: "staff",
  sessionId: "22222222-2222-4222-8222-222222222222" } as Session;
const leaseId = "11111111-1111-4111-8111-111111111111";
type Scenario = { createFlag?: "on" | "off" | "throws"; selected?: boolean; signed?: boolean; legacy?: boolean; admitted?: boolean; paper?: "live" | "none" | "denied" | "throws" };

function load(scenario: Scenario) {
  let admissions = 0, paperReads = 0, businessReads=0;
  const query = async (sql: string, args: unknown[]) => {
    // Emulate private-table privileges on a fresh DB, even for service_role.
    if (/app\.lease_paper_/.test(sql)) throw Object.assign(new Error("permission denied for table lease_paper_contracts"), { code: "42501" });
    let rows: unknown[];
    if (sql.includes("FROM auth_sessions")) rows = [{}];
    else if (sql.includes('c.is_tenant AND c.archived_at')) {
      businessReads++;
      assert.deepEqual(args,[session.orgId,leaseId]);
      rows=scenario.selected ? [{contactId:leaseId,name:"Tenant",joined:false}] : [];
    }
    else if (sql.includes("FROM property_owners po")) {
      businessReads++;
      assert.deepEqual(args,[session.orgId,leaseId]);
      rows=[{contactId:leaseId,name:"Owner",joined:true}];
    }
    else if (sql.includes("AS blocked")) {
      assert.match(sql, /l\.esign_status='fully_signed'/);
      assert.match(sql, /EXISTS \(SELECT 1 FROM lease_signed_pdfs/);
      assert.deepEqual(args, [session.orgId, leaseId]);
      rows = [{ blocked: !!(scenario.signed || scenario.legacy) }];
    } else if (sql.includes("AS v3")) rows = [{ v2: true, v3: true }];
    else if (sql.includes("AS paused")) rows = [{ role: "admin", paused: false }];
    else if (sql.includes("SELECT 1 FROM leases")) rows = [{}];
    else if (sql.includes("SELECT name, timezone")) rows = [{ name: "Example", timezone: "Asia/Taipei" }];
    else if (sql.includes("SELECT DISTINCT") || sql.includes("company_signer_ok") || sql.includes("b017_authorize")) rows = [];
    else throw new Error(`Unexpected SQL: ${sql}`);
    return { rows, rowCount: rows.length };
  };
  const mocks: Record<string, unknown> = {
    "./create-signing-state": { joinedContactSql, signingJoinedSql },
    "../portal-tenant-gate": { roomInviteEnabledOn: async (_c:unknown,orgId:string) => {
      assert.equal(orgId,session.orgId);
      if(scenario.createFlag==="throws")throw new Error("flag lookup");
      return scenario.createFlag==="on";
    }},
    "../record-archive-admission": { admitFreshLeaseAncestry: async (_c:unknown,orgId:string,target:string) => {
      businessReads++; assert.equal(orgId,session.orgId);assert.equal(target,leaseId);
      return {ancestry:{propertyId:leaseId}};
    }},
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
  return { flow: new exports.EsignFlowV3({ enabled: () => true }), counts: () => ({ admissions, paperReads, businessReads }) };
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

test("MGT-172 pre-create send form: OFF and failed probe do not read selection or business data",async()=>{
  for(const createFlag of ["off","throws"] as const){
    const {flow,counts}=load({createFlag});
    const selection=new Proxy({roomId:leaseId},{get:()=>assert.fail("selection read while OFF")});
    await assert.rejects(flow.sendFormForCreate(session,selection),/Unavailable/);
    assert.equal(counts().businessReads,0);
  }
});

test("MGT-172 pre-create send form resolves actual property owners and selected tenant; new tenant remains a draft",async()=>{
  const {flow}=load({createFlag:"on",selected:true});
  const data=await flow.sendFormForCreate(session,{roomId:leaseId,tenantContactId:leaseId});
  assert.deepEqual(data.tenants,[{contactId:leaseId,name:"Tenant",joined:false}]);
  assert.deepEqual(data.owners,[{contactId:leaseId,name:"Owner",joined:true}]);
  assert.equal(data.ownerOption,true);
  assert.equal(data.onlineSendBlocked,false);
  assert.equal(data.prospectiveTenant,null);
  const draft=await flow.sendFormForCreate(session,{roomId:leaseId,tenantName:"Draft Tenant"});
  assert.deepEqual(draft.tenants,[]);
  assert.deepEqual(draft.prospectiveTenant,{name:"Draft Tenant",joined:false});
  await assert.rejects(load({createFlag:"on"}).flow.sendFormForCreate(session,{roomId:leaseId,tenantContactId:leaseId}),/Unavailable/);
});
