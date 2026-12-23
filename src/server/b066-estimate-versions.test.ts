import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { formatEstimateAmount, parseEstimateAmount } from "../lib/b066-estimate-money";
import { estimateTime, parseCaseEstimate, parseManagerEstimateRows, parseVendorEstimateView, type CaseEstimate } from "../lib/b066-estimate";
import { estimateProps } from "../lib/b066-estimate-props";
import { blockedReturn, parseVendorCase, vendorCaseAdmitted, vendorCaseEstimate, vendorCaseReportReady, vendorCaseRevision, type VendorCase } from "./b105-vendor-case";
import { b066CaseProps, loadTicketEstimatesV3 } from "./b066-estimate-versions";
import { FlowError } from "./errors";
import type { Session } from "./types";

// B-066 (VF-2) unit tests: exact-copy migration proof, alias rule, strict decoders, RV-JOB stage rules, exact money,
// and the m-est gate. Story IDs: VEN-19-AC1, AC2, AC4, AC6, AC8, AC10, AC11, AC12; MGT-123-AC1, AC5, AC6, AC7.
const read = (path: string) => readFileSync(path, "utf8");
const MIGRATION = read("supabase/migrations/20261121180000_b066_estimate_versions.sql");
const B026 = read("supabase/migrations/20261106190000_b026_vendor_estimates.sql");
const B105 = read("supabase/migrations/20261116160000_b105_vendor_case.sql");

// The enumerated additions of design note r3.1 §2 (A1-A2, B1-B4, C1-C3), as literal text.
const ADD = {
  A1: ",'timezone',p.timezone",
  A2: ",\n 'versions',(SELECT coalesce(jsonb_agg(jsonb_build_object('jobVersionNo',(SELECT count(*) FROM app.b026_vendor_estimates xb2 JOIN app.b013_estimate_versions xv2 ON xv2.id=xb2.version_id WHERE xb2.vendor_job_id=xb.vendor_job_id AND xv2.org_id=xv.org_id AND xv2.ticket_id=xv.ticket_id AND xv2.version_no<=xv.version_no)::text,\n 'amountMinor',xv.amount_minor::text,'currency',btrim(xv.currency::text),'minorUnit',xv.minor_unit,\n 'workScope',xv.work_scope,'submittedAt',xv.submitted_at,'isCurrent',xh.current_version_id=xv.id,\n 'state',CASE WHEN xh.current_version_id<>xv.id THEN 'superseded' WHEN xd.decision IS NOT NULL THEN xd.decision\n WHEN xv.requires_owner_decision THEN 'pending_approval' ELSE 'policy_qualified' END,\n 'returnReason',CASE WHEN xh.current_version_id=xv.id AND xd.decision IN ('rejected','more_information') THEN xd.reason END)\n ORDER BY xv.version_no DESC),'[]'::jsonb)\n FROM app.b026_vendor_estimates xb JOIN app.b013_estimate_versions xv ON xv.id=xb.version_id\n JOIN app.b013_estimate_heads xh ON xh.org_id=xv.org_id AND xh.ticket_id=xv.ticket_id\n LEFT JOIN app.b013_estimate_decisions xd ON xd.org_id=xv.org_id AND xd.version_id=xv.id\n WHERE xb.vendor_job_id=j.id AND xv.org_id=j.org_id AND xv.ticket_id=j.ticket_id)",
  B1: ",'submittedAt',v.submitted_at",
  B2: ",\n 'timezone',(SELECT mp.timezone FROM public.properties mp WHERE mp.org_id=v.org_id AND mp.id=v.property_id)",
  B3: ",\n 'jobVersionNo',(SELECT count(*) FROM app.b026_vendor_estimates mb2 JOIN app.b013_estimate_versions mv2 ON mv2.id=mb2.version_id WHERE mb2.vendor_job_id=b.vendor_job_id AND mv2.org_id=v.org_id AND mv2.ticket_id=v.ticket_id AND mv2.version_no<=v.version_no)::text",
  B4: ",\n 'vendorJobId',b.vendor_job_id,'vendorName',(SELECT mj.vendor_name FROM public.repair_vendor_jobs mj\n WHERE mj.id=b.vendor_job_id AND mj.org_id=v.org_id)",
  C1: " est jsonb;",
  C2: " -- B-066: this job's own latest estimate version (open cases only; NULL when closed, EST off or none).\n IF NOT closed AND app.b026_estimates_enabled(j.org_id) THEN\n  SELECT jsonb_build_object('jobVersionNo',(SELECT count(*) FROM app.b026_vendor_estimates eb2 JOIN app.b013_estimate_versions ev2 ON ev2.id=eb2.version_id WHERE eb2.vendor_job_id=eb.vendor_job_id AND ev2.org_id=ev.org_id AND ev2.ticket_id=ev.ticket_id AND ev2.version_no<=ev.version_no)::text,\n   'isCurrent',eh.current_version_id=ev.id,\n   'state',CASE WHEN eh.current_version_id<>ev.id THEN 'superseded' WHEN ed.decision IS NOT NULL THEN ed.decision\n WHEN ev.requires_owner_decision THEN 'pending_approval' ELSE 'policy_qualified' END,\n   'amountMinor',ev.amount_minor::text,'currency',btrim(ev.currency::text),'minorUnit',ev.minor_unit,\n   'submittedAt',ev.submitted_at,\n   'timezone',(SELECT ep.timezone FROM public.properties ep WHERE ep.org_id=ev.org_id AND ep.id=ev.property_id),\n   'returnReason',CASE WHEN eh.current_version_id=ev.id AND ed.decision IN ('rejected','more_information') THEN ed.reason END,\n   'workAllowed',coalesce(app.b013_dispatch_allowed(ev.org_id,ev.id),false)) INTO est\n  FROM app.b026_vendor_estimates eb JOIN app.b013_estimate_versions ev ON ev.id=eb.version_id\n  JOIN app.b013_estimate_heads eh ON eh.org_id=ev.org_id AND eh.ticket_id=ev.ticket_id\n  LEFT JOIN app.b013_estimate_decisions ed ON ed.org_id=ev.org_id AND ed.version_id=ev.id\n  WHERE eb.vendor_job_id=j.id AND ev.org_id=j.org_id AND ev.ticket_id=j.ticket_id\n  ORDER BY ev.version_no DESC LIMIT 1;\n END IF;\n",
  C3: ",'estimate',est",
} as const;

const FUNCTIONS = [
  { name: "b026_vendor_estimate_context", source: B026, adds: ["A1", "A2"] as const },
  { name: "b026_manager_estimates", source: B026, adds: ["B1", "B2", "B3", "B4"] as const },
  { name: "b105_vendor_case", source: B105, adds: ["C1", "C2", "C3"] as const },
];
function block(sql: string, name: string, create: string) {
  const start = sql.indexOf(`${create} app.${name}(`);
  const grant = sql.indexOf(`GRANT EXECUTE ON FUNCTION app.${name}(`, start);
  assert.ok(start >= 0 && grant > start, name);
  assert.equal(sql.indexOf(`${create} app.${name}(`, start + 1), -1, `${name} is defined once`);
  return sql.slice(start, sql.indexOf("\n", grant) + 1);
}

test("B-066 migration: each function is its only definition copied byte for byte plus the enumerated additions, once each", () => {
  for (const fn of FUNCTIONS) {
    let copy = block(MIGRATION, fn.name, "CREATE OR REPLACE FUNCTION").replace("CREATE OR REPLACE FUNCTION", "CREATE FUNCTION");
    for (const key of fn.adds) {
      assert.equal(copy.split(ADD[key]).length, 2, `${fn.name}: ${key} occurs exactly once`);
      copy = copy.replace(ADD[key], "");
    }
    // The full definition, attributes, body, REVOKE and GRANT included, equals the source.
    assert.equal(copy, block(fn.source, fn.name, "CREATE FUNCTION"), fn.name);
  }
  // Nothing else: three replacements in one transaction; no table, policy, trigger, grant or flag change.
  assert.equal((MIGRATION.replace(/--.*$/gm, "").match(/CREATE OR REPLACE FUNCTION/g) ?? []).length, 3);
  assert.doesNotMatch(MIGRATION.replace(/--.*$/gm, ""), /\b(?:CREATE TABLE|ALTER TABLE|CREATE POLICY|DROP|INSERT|UPDATE|DELETE|platform_settings|CREATE TRIGGER)\b/i);
  assert.equal((MIGRATION.match(/^GRANT /gm) ?? []).length, 3);
  assert.match(MIGRATION, /^BEGIN;\nSET LOCAL lock_timeout='5s';\nSET LOCAL statement_timeout='60s';\n/m);
  assert.match(MIGRATION, /COMMIT;\n$/);
});

test("B-066 alias rule (Codex r3): new aliases never reuse a declared variable, parameter or existing alias", () => {
  const aliases = (sql: string) => new Set([...sql.matchAll(/\b(?:FROM|JOIN)\s+(?:public|app)\.[a-z0-9_]+\s+([a-z][a-z0-9_]*)/gi)].map(m => m[1]));
  const expected: Record<string, string[]> = {
    b026_vendor_estimate_context: ["xb", "xb2", "xd", "xh", "xv", "xv2"],
    b026_manager_estimates: ["mb2", "mj", "mp", "mv2"],
    b105_vendor_case: ["eb", "eb2", "ed", "eh", "ep", "ev", "ev2"],
  };
  for (const fn of FUNCTIONS) {
    const source = block(fn.source, fn.name, "CREATE FUNCTION");
    const declared = new Set([
      ...(/DECLARE([\s\S]*?)\nBEGIN/.exec(source)?.[1] ?? "").split(";").map(item => item.trim().split(/\s+/)[0]).filter(Boolean),
      ...[...(/\(([^)]*)\)/.exec(source)?.[1] ?? "").matchAll(/(p_[a-z0-9_]+)/g)].map(m => m[1]),
    ]);
    const existing = aliases(source);
    const added = aliases(fn.adds.map(key => ADD[key]).join("\n"));
    assert.deepEqual([...added].sort(), expected[fn.name], fn.name);
    for (const alias of added) {
      assert.ok(!declared.has(alias), `${fn.name}: alias ${alias} is a declared variable or parameter`);
      assert.ok(!existing.has(alias), `${fn.name}: alias ${alias} is already used`);
      assert.ok(!["head", "v", "d", "b", "h", "j", "t", "p"].includes(alias), `${fn.name}: ${alias}`);
    }
  }
  assert.equal(ADD.C1, " est jsonb;");
  // C2 is logic: guarded by NOT closed, reads only the four estimate tables and properties, and calls only these two.
  assert.match(ADD.C2, /^ -- B-066[^\n]*\n IF NOT closed AND app\.b026_estimates_enabled\(j\.org_id\) THEN\n/);
  assert.deepEqual([...new Set([...ADD.C2.matchAll(/\b(?:FROM|JOIN)\s+((?:public|app)\.[a-z0-9_]+)/g)].map(m => m[1]))].sort(),
    ["app.b013_estimate_decisions", "app.b013_estimate_heads", "app.b013_estimate_versions", "app.b026_vendor_estimates", "public.properties"]);
  assert.deepEqual([...new Set([...ADD.C2.matchAll(/\bapp\.(b[0-9a-z_]+)\(/g)].map(m => m[1]))].sort(), ["b013_dispatch_allowed", "b026_estimates_enabled"]);
  assert.match(ADD.C2, /WHERE eb\.vendor_job_id=j\.id AND ev\.org_id=j\.org_id AND ev\.ticket_id=j\.ticket_id/);
  assert.match(ADD.A2, /WHERE xb\.vendor_job_id=j\.id AND xv\.org_id=j\.org_id AND xv\.ticket_id=j\.ticket_id\)$/);
  // Never sent to the vendor: threshold, owner identity, ticket-level number, deciders, evidence; a reason only via REASON.
  for (const vendor of [ADD.A1 + ADD.A2, ADD.C2]) {
    assert.doesNotMatch(vendor, /threshold|designated_|submitted_by|decided_by|evidence_snapshot|'versionNo'/);
    const withoutReason = vendor.replace(/'returnReason',CASE WHEN [a-z]+\.current_version_id=[a-z]+\.id AND [a-z]+\.decision IN \('rejected','more_information'\) THEN [a-z]+\.reason END/, "");
    assert.doesNotMatch(withoutReason, /\.reason\b/);
  }
  assert.doesNotMatch(ADD.B1 + ADD.B2 + ADD.B3 + ADD.B4, /reason|threshold/);
});

const UUID1 = "00000000-0000-4000-8000-000000000001", UUID2 = "00000000-0000-4000-8000-000000000002";
const version = { jobVersionNo: "1", amountMinor: "760000", currency: "TWD", minorUnit: 2, workScope: "更換止水墊片",
  submittedAt: "2026-11-19T07:05:00+00:00", isCurrent: true, state: "pending_approval", returnReason: null };
const context = { headId: UUID1, currency: "TWD", minorUnit: 2, photos: [], timezone: "Asia/Taipei", versions: [version] };

test("VEN-19-AC2 / AC7: the vendor view decoder is strict; a reason is accepted only on a returned head", () => {
  assert.equal(parseVendorEstimateView(context).versions[0].jobVersionNo, 1);
  const bad: unknown[] = [null, [], { ...context, versions: null }, { ...context, timezone: "Mars/Base" }, { ...context, headId: "x" },
    { ...context, minorUnit: 5 }, { ...context, versions: [{ ...version, state: "maybe" }] }, { ...context, versions: [{ ...version, jobVersionNo: 1 }] },
    { ...context, versions: [{ ...version, jobVersionNo: "0" }] }, { ...context, versions: [{ ...version, amountMinor: "-1" }] },
    { ...context, versions: [{ ...version, amountMinor: "9223372036854775808" }] }, { ...context, versions: [{ ...version, returnReason: "R" }] },
    { ...context, versions: [{ ...version, state: "rejected", isCurrent: false, returnReason: "R" }] }, { ...context, versions: [{ ...version, workScope: "" }] },
    { ...context, versions: [{ ...version, submittedAt: "soon" }] }];
  for (const raw of bad) assert.throws(() => parseVendorEstimateView(raw), JSON.stringify(raw));
  assert.equal(parseVendorEstimateView({ ...context, versions: [{ ...version, state: "rejected", returnReason: "R-7731" }] }).versions[0].returnReason, "R-7731");
});

const caseEstimate = (patch: Partial<CaseEstimate> = {}): CaseEstimate => ({ jobVersionNo: 1, isCurrent: true, state: "policy_qualified",
  amountMinor: "760000", currency: "TWD", minorUnit: 2, submittedAt: "2026-11-19T07:05:00+00:00", timezone: "Asia/Taipei", returnReason: null,
  workAllowed: true, ...patch });
const base: VendorCase = { company: "安居物業", closed: false, decision: "accepted", agreedCompletionOn: null, scheduledOn: null,
  ownerWaitVersion: null, estimates: true, photos: [], estimate: null };
const before = [{ id: UUID2, name: "before.jpg", phase: "before" as const, viewable: true }];

test("vendor case decoder: estimate is required, strict, and never present on a closed case", () => {
  const raw = { ...base, estimate: { ...caseEstimate(), jobVersionNo: "1" } };
  assert.equal(parseVendorCase(raw).estimate?.jobVersionNo, 1);
  const { estimate: _drop, ...missing } = raw;
  void _drop;
  for (const bad of [missing, { ...raw, estimate: { ...raw.estimate, workAllowed: "yes" } }, { ...raw, closed: true },
    { ...raw, estimate: { ...raw.estimate, state: "rejected", returnReason: "x", isCurrent: false } }]) {
    assert.throws(() => parseVendorCase(bad), JSON.stringify(bad));
  }
  assert.equal(parseCaseEstimate(null), null);
});

test("VEN-19-AC8: 填估價 leads an open, accepted case with estimates on and no own estimate; it never gates", () => {
  assert.equal(vendorCaseEstimate(base, false), "fill");
  assert.equal(vendorCaseReportReady({ ...base, photos: before }), true);
  assert.equal(vendorCaseEstimate({ ...base, photos: before }, true), null, "a 處理前 photo goes straight to 回報完工");
  for (const off of [{ estimates: false }, { decision: null }, { decision: "declined" as const }, { closed: true }, { ownerWaitVersion: 2 }]) {
    assert.equal(vendorCaseEstimate({ ...base, ...off }, false), null, JSON.stringify(off));
  }
});

test("VEN-19-AC1 / AC11: approved lead with no solid; a returned head blocks report-ready unless an emergency allows work (T-EMG)", () => {
  assert.equal(vendorCaseEstimate({ ...base, estimate: caseEstimate() }, false), "approved");
  assert.equal(vendorCaseEstimate({ ...base, estimate: caseEstimate({ state: "approved" }) }, false), "approved");
  for (const state of ["rejected", "more_information"] as const) {
    const blocked = { ...base, photos: before, estimate: caseEstimate({ state, workAllowed: false, returnReason: "R" }) };
    assert.equal(blockedReturn(blocked.estimate), true);
    assert.equal(vendorCaseReportReady(blocked), false, "the guard refuses completion, so it is not offered");
    assert.equal(vendorCaseEstimate(blocked, vendorCaseReportReady(blocked)), "returned");
    assert.equal(vendorCaseRevision(blocked), "solid");
    const emergency = { ...blocked, estimate: caseEstimate({ state, workAllowed: true, returnReason: "R" }) };
    assert.equal(vendorCaseReportReady(emergency), true, "an emergency-authorised returned case keeps completion (T-EMG)");
    assert.equal(vendorCaseEstimate(emergency, true), null, "Q14 is not built: today's lead and primary");
    assert.equal(vendorCaseRevision(emergency), "other");
  }
});

test("VEN-19-AC10 (T-AC10b): the revision placement is independent of report-readiness, the lead and the primary", () => {
  for (const state of ["policy_qualified", "approved"] as const) {
    for (const photos of [[], before]) assert.equal(vendorCaseRevision({ ...base, photos, estimate: caseEstimate({ state }) }), "other");
  }
  assert.equal(vendorCaseRevision({ ...base, ownerWaitVersion: 1, estimate: caseEstimate({ state: "pending_approval", workAllowed: false }) }), "outline");
  assert.equal(vendorCaseRevision({ ...base, estimate: caseEstimate({ state: "pending_approval" }) }), "other", "an emergency-authorised pending head (Q10)");
  for (const value of [base, { ...base, estimate: caseEstimate({ state: "superseded", isCurrent: false }) }, { ...base, estimates: false, estimate: caseEstimate() },
    { ...base, decision: null, estimate: caseEstimate() }, { ...base, ownerWaitVersion: 3, estimate: null }]) {
    assert.equal(vendorCaseRevision(value), null, JSON.stringify(value));
  }
  assert.equal(vendorCaseEstimate({ ...base, estimate: caseEstimate({ state: "superseded", isCurrent: false }) }, false), null, "Q3s is not built");
});

test("MGT-123-AC6: RV-JOB-WAIT names this job's own version; another job's waiting head shows no link or revision", () => {
  const own = b066CaseProps({ ...base, ownerWaitVersion: 3, estimate: caseEstimate({ jobVersionNo: 1, state: "pending_approval", workAllowed: false }) });
  assert.equal(own.waitVersion, 1);
  assert.equal(own.revision, "outline");
  const other = b066CaseProps({ ...base, ownerWaitVersion: 3, estimate: null });
  assert.equal(other.waitVersion, null);
  assert.equal(other.revision, null);
  const returned = b066CaseProps({ ...base, estimate: caseEstimate({ jobVersionNo: 2, state: "rejected", workAllowed: false, returnReason: "想先看看只換墊片要多少。" }) });
  assert.deepEqual(returned.estimate, { kind: "returned", state: "rejected", reason: "想先看看只換墊片要多少。", jobVersionNo: 2, amount: "NT$7,600", day: "11/19" });
});

test("MGT-206-AC1: 回報完工 waits only for a 處理後 photo or an estimate that allows the work", () => {
  const need = (over: Partial<VendorCase>) => b066CaseProps({ ...base, ...over }).completion;
  const after = [{ ...before[0], phase: "after" as const }];
  assert.deepEqual(need({}), { need: "photo" });
  assert.deepEqual(need({ photos: before }), { need: "photo" }, "a 處理前 photo is neither needed nor enough");
  assert.deepEqual(need({ photos: after }), { need: null });
  assert.deepEqual(need({ photos: after, estimates: true, estimate: null }), { need: null }, "none sent in: the server allows it");
  assert.deepEqual(need({ photos: after, ownerWaitVersion: 1 }), { need: "pending_approval" });
  for (const state of ["rejected", "more_information"] as const) {
    assert.deepEqual(need({ photos: after, estimates: true, estimate: caseEstimate({ state, workAllowed: false }) }), { need: state });
    assert.deepEqual(need({ photos: after, estimates: true, estimate: caseEstimate({ state, workAllowed: true }) }), { need: null }, "authorised as an emergency");
  }
  for (const over of [{ closed: true, estimate: null }, { decision: null }, { decision: "declined" as const }]) assert.equal(need({ ...over, photos: after }), null);
});

test("VEN-19-AC6 / §5.6: exact amounts for minor units 0, 2 and 4 and the bigint bounds; never through Number", () => {
  const cases: [string, string, number, string][] = [["7600", "TWD", 0, "NT$7,600"], ["760000", "TWD", 2, "NT$7,600"], ["760050", "TWD", 2, "NT$7,600.50"],
    ["0", "TWD", 2, "NT$0"], ["76000000", "TWD", 4, "NT$7,600"], ["76000001", "TWD", 4, "NT$7,600.0001"], ["760050", "USD", 2, "USD 7,600.50"],
    ["9223372036854775807", "TWD", 2, "NT$92,233,720,368,547,758.07"], ["520000", "TWD ", 2, "NT$5,200"]];
  for (const [minor, currency, unit, label] of cases) assert.equal(formatEstimateAmount(minor, currency, unit), label);
  for (const [minor, unit] of [["-1", 2], ["01", 2], ["12345678901234567890", 2], ["9223372036854775808", 2], ["1", 5], ["1", 1.5]] as const) {
    assert.throws(() => formatEstimateAmount(minor, "TWD", unit), `${minor}/${unit}`);
  }
  for (const unit of [0, 2, 4]) for (const minor of ["0", "1", "7600", "760050", "9223372036854775807"]) {
    const label = formatEstimateAmount(minor, "USD", unit).replace("USD ", "");
    assert.equal(parseEstimateAmount(label, unit), minor, `${minor}/${unit}`);
  }
  assert.equal(parseEstimateAmount("7,600", 2), "760000");
  assert.equal(parseEstimateAmount("7600.5", 2), "760050");
  for (const [text, unit] of [["7,60,0", 2], ["7600.123", 2], ["7600.5", 0], ["", 2], ["-5", 2], ["1e3", 2], ["92233720368547758.08", 2]] as const) {
    assert.equal(parseEstimateAmount(text, unit), null, text);
  }
});

test("MGT-123-AC1 / R10-MEST-RO: 送出時間 is M/D HH:mm in the property's time zone", () => {
  assert.equal(estimateTime("2026-11-19T07:05:00+00:00", "Asia/Taipei"), "11/19 15:05");
  assert.equal(estimateTime("2026-11-19T07:05:00+00:00", "America/Los_Angeles"), "11/18 23:05");
});

test("estimate page props: oldest first, current marked, the latest state decides over / ok / returned; superseded is not drawn (Q3s)", () => {
  const v = (n: number, state: string, isCurrent: boolean, extra = {}) => ({ ...version, jobVersionNo: String(n), state, isCurrent, ...extra });
  const two = estimateProps(parseVendorEstimateView({ ...context, versions: [v(2, "pending_approval", true), v(1, "superseded", false)] }));
  assert.deepEqual(two.cards.map(card => [card.jobVersionNo, card.isCurrent, card.submittedAt]), [[1, false, "11/19 15:05"], [2, true, "11/19 15:05"]]);
  assert.deepEqual(two.latest, { kind: "over", jobVersionNo: 2, amount: "NT$7,600" });
  assert.equal(estimateProps(parseVendorEstimateView({ ...context, versions: [v(1, "policy_qualified", true)] })).latest?.kind, "ok");
  assert.equal(estimateProps(parseVendorEstimateView({ ...context, versions: [v(1, "more_information", true, { returnReason: "R" })] })).latest?.kind, "returned");
  assert.equal(estimateProps(parseVendorEstimateView({ ...context, versions: [] })).latest, null);
  assert.throws(() => estimateProps(parseVendorEstimateView({ ...context, versions: [v(1, "superseded", false)] })));
});

const admin: Session = { userId: UUID1, orgId: UUID1, liveOrgId: UUID1, sessionId: UUID2, email: "a@demo", name: "A", kind: "staff", role: "admin",
  environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
const row = { versionId: UUID1, versionNo: "1", jobVersionNo: "1", vendorJobId: UUID2, vendorName: "陳師傅", amountMinor: "760000", currency: "TWD",
  minorUnit: 2, workScope: "更換止水墊片", isCurrent: true, state: "pending_approval", photos: [], submittedAt: "2026-11-19T07:05:00+00:00", timezone: "Asia/Taipei" };

test("m-est gate (CEO 2026-11-21 16:55 PST): brand_v3 plus the reader's effective permission and the estimate/approval policy", async () => {
  const run = async (patch: Record<string, unknown> = {}, session: Session = admin) => {
    const calls: string[] = [];
    const deps = {
      brandV3: async () => { calls.push("brand"); return true; },
      guard: async (value: Session) => { calls.push("guard"); return value; },
      policy: async () => { calls.push("policy"); return { approvals: true, estimates: true }; },
      read: async () => { calls.push("read"); return [row]; },
      ...patch,
    } as unknown as Parameters<typeof loadTicketEstimatesV3>[2];
    return { result: await loadTicketEstimatesV3(session, UUID1, deps), calls };
  };
  const on = await run();
  assert.equal(on.result.state, "ready");
  assert.deepEqual(on.calls, ["brand", "guard", "policy", "read"], "one reader call, so one audit row");
  const brandOff = await run({ brandV3: async () => false });
  assert.deepEqual([brandOff.result.state, brandOff.calls], ["off", []], "brand_v3 OFF reads nothing more");
  for (const role of ["accountant", "maintenance", null] as const) {
    const out = await run({}, { ...admin, role });
    assert.deepEqual([out.result.state, out.calls], ["off", []], String(role));
  }
  assert.deepEqual((await run({}, { ...admin, kind: "owner", role: null })).calls, []);
  const denied = await run({ guard: async () => { throw new FlowError("errors.forbidden"); } });
  assert.deepEqual([denied.result.state, denied.calls.includes("read")], ["off", false], "brand_v3 alone never opens m-est");
  const custom = await run({ guard: async (value: Session) => ({ ...value, customRole: { keys: [], assigned: true } }) });
  assert.deepEqual([custom.result.state, custom.calls.includes("read")], ["off", false], "effective tickets.update missing");
  for (const policy of [{ approvals: false, estimates: true }, { approvals: true, estimates: false }]) {
    const out = await run({ policy: async () => policy });
    assert.deepEqual([out.result.state, out.calls.includes("read")], ["off", false], JSON.stringify(policy));
  }
  const throwing = await run({ policy: async () => { throw new Error("db"); } });
  assert.deepEqual([throwing.result.state, throwing.calls.includes("read")], ["off", false], "a failed gate check keeps today's v2 panel");
  assert.equal((await run({ read: async () => { throw new Error("db"); } })).result.state, "unavailable");
  assert.equal((await run({ read: async () => [{ ...row, state: "maybe" }] })).result.state, "unavailable");
  assert.equal(parseManagerEstimateRows([row])[0].vendorName, "陳師傅");
});

test("§4.1 probe: only a positive answer opens the 3.0 page; OFF, a refusal, a failure or a bad token stay legacy", async () => {
  const token = Buffer.alloc(32, 1).toString("base64url");
  const seen: string[] = [];
  const run = (answer: unknown) => async (sql: string) => { seen.push(sql); if (answer instanceof Error) throw answer; return answer; };
  assert.equal(await vendorCaseAdmitted(token, run(true)), true);
  for (const answer of [false, null, "true", new Error("db")]) assert.equal(await vendorCaseAdmitted(token, run(answer)), false);
  assert.ok(seen.every(sql => sql === "SELECT app.b105_vendor_case_admitted($1,$2) AS r"));
  const count = seen.length;
  assert.equal(await vendorCaseAdmitted("short", run(true)), false);
  assert.equal(seen.length, count, "no read for an unacceptable token");
});
