// Approved frames: MGT-158-AC1…4, AC6…10, AC12, AC16…19, AC22/24; MGT-159-AC6.
import React from "react";
import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import { SigningReadError } from "../../paper-contract/views";
import { esignCopy } from "../../../../i18n/lanes/brand-v3-esign";
import { signingOwnerInviteTarget } from "./esign-invite-target";
import { EsignCardV3 } from "./esign-card";
import { SigningAlert, SigningSendForm, WizardSigningFields, SigningStatus, SigningVoidForm, SigningDocumentForm, SigningLogContent } from "./esign-views";
import { esignV3PresentationFor } from "../../../../server/esign/ui-v3";
import { deadlineHelp, pickedSigningDate, refusalSentence, sendRefusal, signingLead, type OnlineSigning, type SendForm } from "./esign-model";

const data: SendForm = { onlineSendBlocked: false, organization: { name: "測試公司", timezone: "Asia/Taipei", firm_kind: "firm", created_by: "admin", today: "2026-11-24", maximum: "2026-12-24" },
  tenants: [{ contactId: "tenant-contact", name: "測試租客", joined: true }], owners: [{ contactId: "owner-contact", name: "測試屋主", joined: false }], ownerOption: true,
  companySigners: [{ id: "admin", name: "測試管理員" }, { id: "manager", name: "測試經理" }], defaultCompanySigner: "admin" };
const signer = { userId: "tenant", contactId: "tenant-contact", name: "測試租客", role: "tenant" as const, represents: null,
  status: "pending", signedAt: null, foreign: false, documentCheckPending: false, haltedBy: false };
const view: OnlineSigning = { mode: "online", caseId: "case", versionId: "version", v3: true, state: "open", halted: null, pair: "company_tenant", signBy: "2026-12-24T16:00:00.000Z",
  signers: [{ ...signer, userId: "admin", contactId: null, name: "測試管理員", role: "company", represents: "測試公司", status: "signed" }, signer], selfSign: false, canVoid: true, resend: null };
const render = renderToStaticMarkup;
const send = (overrides: Partial<Parameters<typeof SigningSendForm>[0]> = {}) => render(<SigningSendForm data={data} leaseId="lease" pair="" companySigner="admin" date={data.organization.maximum} foreign={[]} {...overrides} />);
const status = (v: OnlineSigning = view, overrides: Partial<Parameters<typeof SigningStatus>[0]> = {}) => render(<SigningStatus view={v} role="admin" timezone="Asia/Taipei" ownerSelf={false} {...overrides} />);

test("R14-SIGN-SEND AC1: no signing pair default; formal approved copy, only one solid action", () => {
  const html = send();
  for (const text of ["送出前請先確認租客資料", "簽約方式", "管理公司與租客簽署", "屋主與租客簽署", "請先選擇簽約方式", "租約檔案", "送出簽署"]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /checked=""/);
  assert.match(html, /type="submit" disabled="">送出簽署/);
  assert.equal((html.match(/btn pri/g) ?? []).length, 1);
  assert.doesNotMatch(html, /依序簽|進階|預設為 7 天/);
  assert.match(html, /type="file"[^>]*required=""[^>]*name="pdf"/);
});
test("R14-SIGN-SEND AC1/6/9: eligible staff choice, default sender and foreign checkbox per selected signer", () => {
  const html = send({ pair: "company_tenant" });
  for (const text of ["代表測試公司", "更換簽署人", "測試經理", "外籍人士（以護照或居留證核對）", "所有簽署人同時簽署，不分先後。"]) assert.ok(html.includes(text), text);
  assert.match(html, /value="admin" selected=""/);
  assert.equal((html.match(/name="foreign"/g) ?? []).length, 2);
  assert.ok(!html.includes("代表測試公司簽署，請改選"));
});
test("R22-SIGN deadline AC22: DATE default equals max, inclusive local today; verbatim help", () => {
  const html = send();
  assert.match(html, /type="date" min="2026-11-24" max="2026-12-24"[^>]*name="signBy" value="2026-12-24"/);
  assert.ok(html.includes("預設為 30 天，亦為最長期限；可改為較早的日期。期限過後，尚未簽署的人即無法簽署。"));
  assert.equal(deadlineHelp, "預設為 30 天，亦為最長期限；可改為較早的日期。期限過後，尚未簽署的人即無法簽署。");
});
test("AC22: picked date display subtracts exclusive instant in org timezone, across DST and year/leap boundaries", () => {
  assert.equal(pickedSigningDate("2026-12-24T16:00:00Z", "Asia/Taipei"), "2026-12-24");
  assert.equal(pickedSigningDate("2026-03-09T07:00:00Z", "America/Los_Angeles"), "2026-03-08");
  assert.equal(pickedSigningDate("2026-11-02T08:00:00Z", "America/Los_Angeles"), "2026-11-01");
  assert.equal(pickedSigningDate("2027-01-01T00:00:00Z", "UTC"), "2026-12-31");
  assert.equal(pickedSigningDate("2028-03-01T00:00:00Z", "UTC"), "2028-02-29");
});
test("R18-SIGN-NOJOIN AC17: tenant not joined remains sendable with joint invitation sentence", () => {
  const html = send({ pair: "company_tenant", data: { ...data, tenants: [{ ...data.tenants[0], joined: false }] } });
  assert.ok(html.includes("尚未加入"));
  assert.ok(html.includes("測試租客尚未加入租多啦。送出後，邀請連結將一併用於簽署；加入後即可簽署。"));
  assert.doesNotMatch(html, /type="submit" disabled/);
});
test("R19-SIGN-OWNJOIN AC19: owner option remains enabled, every owner and tenant is included", () => {
  const html = send({ pair: "owner_tenant" });
  assert.ok(html.includes("測試屋主尚未加入租多啦。送出後，邀請連結將一併用於簽署；加入後即可簽署。"));
  assert.doesNotMatch(html, /value="owner_tenant"[^>]*disabled/);
  assert.equal((html.match(/name="foreign"/g) ?? []).length, 2);
  assert.ok(!html.includes("更換簽署人"));
});
test("R19-SELF-SIGN / R22-OWNERSELF-SIGNING MGT-159-AC6: company pair, lessor copy, no reassignment", () => {
  const html = send({ pair: "company_tenant", data: { ...data, organization: { ...data.organization, firm_kind: "self" } } });
  for (const text of ["出租人與租客簽署", "由你以出租人身分簽署。", "出租人"]) assert.ok(html.includes(text));
  assert.match(html, /name="pair" value="company_tenant"/);
  assert.doesNotMatch(html, /更換簽署人|代表測試公司|屋主與租客簽署/);
  const running = status(view, { ownerSelf: true });
  assert.ok(running.includes("線上簽署・出租人與租客")); assert.ok(!running.includes("代表測試公司"));
});
for (const [reason, text] of [
  ["open", "此租約已有一份進行中的簽署。如需重新送出，請先作廢該份簽署。"],
  ["tenant", "此租約尚無租客，無法送出簽署。請先在租約中加入租客。"],
  ["owner", "此租約尚無屋主，無法送出簽署。請先在租約中加入屋主。"],
  ["company", "測試管理員目前無法代表測試公司簽署，請改選其他簽署人。"],
  ["deadline", "簽署期限最長為送出後 30 天，請重新選擇日期。"],
] as const) test(`R22-SIGN-REFUSED AC24 ${reason}: verbatim, exactly one alert below send`, () => {
  assert.equal(refusalSentence(reason, "測試管理員", "測試公司"), text);
  const html = send({ error: text });
  assert.equal((html.match(/role="alert"/g) ?? []).length, 1);
  assert.ok(html.includes(text)); assert.ok(html.indexOf('role="alert"') > html.indexOf("送出簽署</button>"));
});
test("AC24 preflight identifies facts only; default/max allowed, +31 refused", () => {
  const none = { mode: "none" as const, canVoid: false };
  assert.equal(sendRefusal(data, "company_tenant", "admin", "2026-12-24", none), null);
  assert.equal(sendRefusal(data, "company_tenant", "admin", "2026-12-25", none), "deadline");
  assert.equal(sendRefusal(data, "company_tenant", "admin", "2026-12-24", view), "open");
  assert.equal(sendRefusal({ ...data, tenants: [] }, "company_tenant", "admin", "2026-12-24", none), "tenant");
  assert.equal(sendRefusal({ ...data, owners: [] }, "owner_tenant", "admin", "2026-12-24", none), "owner");
  assert.equal(sendRefusal(data, "company_tenant", "removed", "2026-12-24", none), "company");
  assert.equal(render(<SigningAlert />), "");
});
test("R14-SIGN-STATUS / R15-SIGN-MULTI AC2/12: pending names, rows, converted deadline and downloads", () => {
  const html = status({ ...view, pair: "owner_tenant", signers: [view.signers[0], signer, { ...signer, userId: "other", name: "另一租客" }] });
  assert.ok(html.includes("待測試租客、另一租客簽署・期限 12/24（四）"));
  assert.ok(html.includes("線上簽署・屋主與租客"));
  for (const text of ["已簽署", "待簽署", "簽署紀錄", "下載租約"]) assert.ok(html.includes(text), text);
  assert.equal((html.match(/<li /g) ?? []).length, 3);
  const completed = status({ ...view, state: "completed", canVoid: false });
  assert.ok(completed.includes("租約已完成簽署。"));
  assert.match(completed, /href="\/api\/esign\/case\/version\?final=1"/);
  assert.ok(completed.includes("下載已簽署的租約")); assert.ok(!completed.includes("作廢此份簽署"));
});
test("R15-SIGN-ME AC6: company signer lead and actual supplied destination; absent destination does not invent a route", () => {
  const own = { ...view, selfSign: true };
  assert.ok(status(own).includes("請代表測試公司簽署租約。"));
  assert.doesNotMatch(status(own), /前往簽署|needs copy/);
  assert.match(status(own, { signerHref: "/approved-staff-signing" }), /href="\/approved-staff-signing">前往簽署/);
});
test("R18-SIGN-WAITJOIN AC17/19: tenant and owner names, invitation controls slot, no document action before join", () => {
  for (const role of ["tenant", "owner"] as const) {
    const html = status({ ...view, signers: [{ ...signer, role, userId: null, status: "pending_join", documentCheckPending: true }] },
      { invitations: <div><button>複製連結</button><button>顯示 QR</button><button>再寄一次</button></div> });
    assert.ok(html.includes("待測試租客加入並簽署・期限 12/24（四）"));
    for (const text of ["待加入並簽署", "複製連結", "顯示 QR", "再寄一次"]) assert.ok(html.includes(text), text);
    assert.ok(!html.includes(">核對證件</button>"));
  }
});
test("R15-SIGN-HALT AC10: names from evidence, exact leads, no signing/document action, admin void only", () => {
  const halted = { ...view, state: "halted", halted: "objection" as const, selfSign: true, signers: [{ ...signer, haltedBy: true, documentCheckPending: true }] };
  const html = status(halted, { paperReady: true });
  assert.ok(html.includes("測試租客不同意以電子方式簽署。"));
  assert.ok(html.includes("此份簽署已暫停，須先作廢，才能改用紙本或重新送出。"));
  assert.ok(html.includes("作廢並改用紙本"));
  assert.ok(!status(halted, { role: "manager", paperReady: true }).includes("作廢並改用紙本"));
  assert.doesNotMatch(html, /前往簽署|>核對證件<|下載租約/);
  assert.equal(signingLead({ ...halted, halted: "identity_failed" }, "Asia/Taipei", false), "測試租客的身分驗證未通過。");
});
test("R15-SIGN-EXP AC8: expired lead, already signed row retained, resend and no void", () => {
  const html = status({ ...view, state: "expired", canVoid: false });
  for (const text of ["簽署已過期（期限 12/24（四））。", "已過期", "已簽署", "重新送出"]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /作廢此份簽署|前往簽署|下載租約/);
  assert.doesNotMatch(send({ reusePdf: true }), /type="file"[^>]*required=""[^>]*name="pdf"/);
});
test("R14-SIGN-VOID AC3: admin only, required trimmed reason <=2000, approved dialog copy", () => {
  assert.ok(status().includes("作廢此份簽署")); assert.ok(!status(view, { role: "manager" }).includes("作廢此份簽署"));
  const form = (reason: string) => render(<SigningVoidForm reason={reason} busy={false} />);
  for (const text of ["確定作廢此份簽署？", "作廢後，此份簽署即失效，已完成的簽名亦不生效。如需重新簽署，請重新送出。", "取消"]) assert.ok(form("").includes(text), text);
  assert.match(form(""), /name="reason" required="" maxLength="2000"/);
  for (const reason of ["", "   ", "a".repeat(2001)]) assert.match(form(reason), /type="submit" disabled="">作廢/);
  assert.doesNotMatch(form("a".repeat(2000)), /type="submit" disabled/);
});
test("R15-SIGN-DOC AC9: row and dialog, no upload, selection required", () => {
  const html = status({ ...view, signers: [{ ...signer, foreign: true, documentCheckPending: true }] }, { role: "manager" });
  for (const text of ["待核對證件", "核對證件"]) assert.ok(html.includes(text));
  const form = render(<SigningDocumentForm name="測試租客" documentType="" busy={false} />);
  for (const text of ["核對測試租客的證件", "護照", "居留證", "請核對證件正本與簽署人相符後再確認。", "確認已核對"]) assert.ok(form.includes(text));
  assert.match(form, /type="submit" disabled="">確認已核對/); assert.doesNotMatch(form, /type="file"/);
});
test("R14-SIGN-LOG AC4/16: readable names and labels, identity mapping, no hashes/raw session evidence", () => {
  const html = render(<SigningLogContent log={[
    { userId: "tenant", role: "tenant", openedAt: null, identity: "line", signedAt: null, ip: null, device: null },
    { userId: "admin", role: "company", openedAt: null, identity: "email", signedAt: null, ip: "127.0.0.1", device: "session:must-not-leak" },
  ]} view={view} timezone="Asia/Taipei" />);
  for (const text of ["測試租客", "測試管理員", "開啟時間", "身分驗證", "簽署時間", "IP", esignCopy().line, "Email 驗證碼", "關閉"]) assert.ok(html.includes(text));
  assert.doesNotMatch(html, /session:|must-not-leak|<pre|digest|hash|裝置|needs copy/);
});
test("accountant / maintenance have no card actions or evidence", () => {
  for (const role of ["accountant", "maintenance", null] as const) assert.equal(status(view, { role }), "");
});

const requireHere = createRequire(import.meta.url);
function compile(file: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, (props: unknown) => Promise<React.ReactElement>> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    if (name === "react/jsx-runtime") return requireHere(name);
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}
test("AC7 layout boundary: flag OFF skips all signing readers, v2 unchanged, v3 replaces old section", async () => {
  for (const mode of ["envOff", "orgOff", "accountant", "maintenance", "v2", "v3"] as const) {
    const calls: string[] = [];
    const role = mode === "accountant" || mode === "maintenance" ? mode : "admin";
    const Legacy = () => <div>legacy</div>;
    const api = compile("src/app/m/leases/[id]/layout.tsx", {
      "next/navigation": { notFound: () => { throw new Error("404"); } },
      "@/server/consent-gate": { requireCurrentConsent: async () => calls.push("consent") },
      "@/server/session": { getSession: async () => ({ role, kind: "staff", orgId: "org" }) },
      "@/server/esign/access": { EsignUnavailable: class extends Error {}, esignEnabled: () => mode !== "envOff", management: (s: { role: string }) => s.role === "admin", esignAvailableFor: async () => mode !== "orgOff" },
      "@/server/esign/flow": { esignFlow: { list: async () => { calls.push("legacy-read"); return {}; } } },
      "@/server/brand-v3": { brandV3EnabledForOrg: async () => mode === "v3" },
      "@/components/esign-section": { EsignSection: Legacy },
      "@/server/paper-contract-v3": { paperContractAvailableFor: async () => false },
      // B-071 S2: not the renewal route here; the renewal branch has its own composition test (b071-renewal-ui.test.tsx).
      "@/server/b071-renewal-lane": { renewalLayoutBypass: async () => false },
    });
    const result = await api.default({ children: <p>child</p>, params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }) });
    const html = render(result);
    if (mode === "v3") { assert.equal(html, "<p>child</p>"); assert.ok(!calls.includes("legacy-read")); }
    else if (mode === "v2") { assert.equal(html, "<p>child</p><div>legacy</div>"); assert.ok(calls.includes("legacy-read")); }
    else { assert.equal(html, "<p>child</p>"); assert.deepEqual(calls, ["consent"]); }
  }
});
test("AC7 legacy sign-tab suppression is gated by both brand and e-sign; v2 section source unchanged", () => {
  const source = readFileSync("src/app/m/leases/[id]/page.tsx", "utf8");
  assert.match(source, /const signingV3 = await esignV3PresentationFor\(session\)/);
  assert.match(source, /tab === "sign" && !paperV3/);
  assert.match(source, /signingV3 \|\| lease.esign === "imported"/);
  assert.match(source, /signingV3 \? null : lease.esign/);
});

test("AC7 presentation gate covers only admitted management cards, only with both flags", async () => {
  for (const mode of ["on", "envOff", "brandOff", "orgOff", "brandThrows", "orgThrows"]) {
    const calls: string[] = [];
    const result = await esignV3PresentationFor({ orgId: "session-org", kind: "staff", role: "admin" } as import("../../../../server/types").Session, {
      enabled: () => mode !== "envOff",
      brand: async id => { assert.equal(id, "session-org"); calls.push("brand"); if (mode === "brandThrows") throw Error(); return mode !== "brandOff"; },
      org: async session => { assert.equal(session.orgId, "session-org"); calls.push("org"); if (mode === "orgThrows") throw Error(); return mode !== "orgOff"; },
    });
    assert.equal(result, mode === "on");
    if (mode === "envOff") assert.deepEqual(calls, []);
    if (mode === "brandOff" || mode === "brandThrows") assert.deepEqual(calls, ["brand"]);
  }
});

test("AC11/14: no online send form for a recorded contract; paper rendering is left to its slice", () => {
  const never = async () => { throw Error("must not mutate"); };
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) {
    assert.equal(render(<EsignCardV3 leaseId="lease" role={role} data={{ ...data, onlineSendBlocked: true }}
      view={{ mode: "none", canVoid: false }} log={[]} send={never} step={never} />), "");
  }
  for (const role of ["accountant", "maintenance"] as const) {
    assert.equal(render(<EsignCardV3 leaseId="lease" role={role} data={data} view={view} log={[]} send={never} step={never} />), "");
  }
});

test("read wiring: org-local bounds/self signup/recorded-contract bit use session org and SELECT only", async () => {
  const { EsignFlowV3 } = await import("../../../../server/esign/v3");
  const { buildStoredConsent } = await import("../../../../server/consent");
  const calls: { sql: string; values: unknown[] }[] = [];
  const session = { userId: "admin", orgId: "session-org", consent: buildStoredConsent("reconsent") } as import("../../../../server/types").Session;
  const flow = new EsignFlowV3({ enabled: () => true, run: async (_actor, work) => work({ query: async (sql: string, values: unknown[]) => {
    calls.push({ sql, values });
    if (sql.includes("company_signer_ok")) return { rows: data.companySigners, rowCount: 2 };
    if (sql.includes("firm_kind")) return { rows: [{ ...data.organization, firm_kind: "self" }], rowCount: 1 };
    if (sql.includes("AS blocked")) return { rows: [{ blocked: true }], rowCount: 1 };
    throw Error("Unexpected SQL");
  } } as unknown as import("../../../../server/esign/repo").Connection) });
  // This test isolates the projection; existing admission/flag tests exercise the authority boundary.
  Reflect.set(flow, "staffRead", async (c: unknown, s: unknown, id: string) => { assert.equal(s, session); assert.equal(id, "lease"); });
  Reflect.set(flow, "parties", async () => []);
  const form = await flow.sendForm(session, "lease");
  assert.equal(form.organization.firm_kind, "self");
  assert.equal(form.organization.maximum, "2026-12-24");
  assert.equal(form.onlineSendBlocked, true);
  assert.ok(calls.every(c => /^SELECT/.test(c.sql.trim()) && c.values[0] === "session-org"));
  assert.match(calls.find(c => c.sql.includes("firm_kind"))!.sql, /AT TIME ZONE timezone/);
  assert.match(calls.find(c => c.sql.includes("firm_kind"))!.sql, /date \+ 30/);
  assert.deepEqual(calls.find(c => c.sql.includes("AS blocked"))!.values, ["session-org", "lease"]);
});

test("read wiring AC10/8: only the signer who exhausted identity is named; resend preserves foreign flags", async () => {
  const { EsignFlowV3 } = await import("../../../../server/esign/v3");
  const { buildStoredConsent } = await import("../../../../server/consent");
  const session = { userId: "admin", orgId: "session-org", consent: buildStoredConsent("reconsent") } as import("../../../../server/types").Session;
  const signers = [
    { id: "one", role: "tenant", status: "pending_identity", documentCheckRequired: false, identity: { method: "email", result: "failed", attempts: 1 }, emailChallenge: { attempts: 1, attemptCap: 5 } },
    { id: "two", role: "tenant", status: "pending_identity", documentCheckRequired: true, contactId: "two-contact", identity: { method: "email", result: "failed", attempts: 5 } },
  ];
  let expired = false;
  const flow = new EsignFlowV3({ enabled: () => true, run: async (_actor, work) => work({ query: async (sql: string) => {
    if (sql.includes("esign_versions")) return { rows: [{ case_id: "case", id: "version", status: "sent", expired,
      state: { v3: true, halted: "identity_failed", signers, pendingSigners: [{ contactId: "pending-contact", role: "owner", documentCheckRequired: true }] } }], rowCount: 1 };
    if (sql.includes("profiles")) return { rows: [{ id: "one", name: "One" }, { id: "two", name: "Two" }], rowCount: 2 };
    if (sql.includes("contacts")) return { rows: [{ id: "pending-contact", name: "Pending" }], rowCount: 1 };
    throw Error("Unexpected SQL");
  } } as unknown as import("../../../../server/esign/repo").Connection) });
  Reflect.set(flow, "staffRead", async () => {});
  const halted = await flow.view(session, "lease");
  assert.equal(halted.mode, "online");
  if (halted.mode !== "online") return;
  assert.deepEqual(halted.signers.filter(s => s.haltedBy).map(s => s.name), ["Two"]);
  expired = true;
  const stale = await flow.view(session, "lease");
  if (stale.mode !== "online") assert.fail("expected online");
  assert.equal(stale.state, "expired");
  assert.deepEqual(stale.resend?.foreign, ["two-contact", "pending-contact"]);
});

test("send/loading/failure states keep approved labels; pending disables controls and unknown errors use the approved save failure", () => {
  const html = send({ pair: "company_tenant", busy: true, error: "沒有存成功，請再試一次。" });
  assert.match(html, /aria-busy="true"/);
  assert.match(html, /<fieldset disabled="">/);
  assert.match(html, /type="submit" disabled="">送出簽署/);
  assert.equal((html.match(/role="alert"/g) ?? []).length, 1);
  assert.ok(html.includes("沒有存成功，請再試一次。"));
  assert.ok(!html.includes("needs copy"));
  assert.ok(!html.includes("errors.forbidden"));
  assert.match(render(<SigningVoidForm reason="測試原因" busy />), /type="submit" disabled="">作廢/);
  assert.match(render(<SigningDocumentForm name="測試租客" documentType="passport" busy />), /type="submit" disabled="">確認已核對/);
});

test("R18-SIGN-WAITJOIN / AC19 owner invitation uses owner action from the exact lease host only", () => {
  const lease = "10000000-0000-4000-8000-000000000001", contact = "20000000-0000-4000-8000-000000000001";
  assert.deepEqual(signingOwnerInviteTarget(`/m/leases/${lease}`, contact, lease), { kind: "owner", pageId: contact });
  assert.equal(signingOwnerInviteTarget(`/m/leases/${lease}`, contact), null);
  assert.equal(signingOwnerInviteTarget(`/m/leases/${lease}`, contact, "other-lease"), null);
  assert.equal(signingOwnerInviteTarget(`/m/owners/${contact}`, contact, lease), null);
  assert.equal(signingOwnerInviteTarget(`/m/leases/${lease}`, "", lease), null);
});

test("AC4/10/16 incomplete identity and parsed device use approved frame copy", () => {
  assert.equal(signingLead({ ...view, state: "halted", signers: [] }, "Asia/Taipei", false), "");
  const html = render(<SigningLogContent log={[{ userId: "tenant", role: "tenant", openedAt: null, identity: "unknown", signedAt: null, ip: null, device: "Safari on iPhone" }]} view={view} timezone="Asia/Taipei" />);
  assert.ok(html.includes("iPhone・Safari"));
  assert.ok(html.includes("<dt>身分驗證</dt><dd>尚未完成</dd>"));
  assert.doesNotMatch(html, /needs copy|Safari on iPhone/);
});

test("AC22 dates use the paper helper in org timezone and preserve the calendar preference", async () => {
  const { signingTime } = await import("./esign-model");
  assert.equal(signingTime("2026-11-23T07:20:00Z", "Asia/Taipei"), "11/23 15:20");
  assert.match(signingTime("2026-11-23T07:20:00Z", "Asia/Taipei", "roc"), /115/);
  assert.equal(signingLead({ ...view, signBy: "2026-12-01T16:00:00Z" }, "Asia/Taipei", false), "待測試租客簽署・期限 12/01（二）");
});

test("AC17 inline invitation actions belong to the pending signer row", () => {
  const html = status({ ...view, signers: [{ ...signer, status: "pending_join" }] }, {
    signerInvitations: { "tenant:tenant-contact": <button>複製連結</button> },
  });
  assert.match(html, /<li[^>]*>[\s\S]*待加入並簽署[\s\S]*複製連結<\/button><\/li>/);
});

test("AC16 log reader uses recorded user-agent evidence and strips session identifiers before RSC", async () => {
  const { EsignFlowV3 } = await import("../../../../server/esign/v3");
  const { buildStoredConsent } = await import("../../../../server/consent");
  const session = { kind: "staff", role: "admin", consent: buildStoredConsent("reconsent") } as import("../../../../server/types").Session;
  const flow = new EsignFlowV3({ enabled: () => true, run: async (_actor, work) => work({ query: async () => ({ rows: [], rowCount: 0 }) } as unknown as import("../../../../server/esign/repo").Connection) });
  Reflect.set(flow, "load", async () => ({ state: { signers: [
    { id: "one", role: "tenant", signature: { userAgent: "Safari on iPhone", device: "session:private" } },
    { id: "two", role: "company", signature: { device: "session:private2" } },
    { id: "three", role: "owner", signature: { device: "Chrome on Mac" } },
  ] } }));
  Reflect.set(flow, "staff", async () => {});
  const rows = await flow.log(session, "case", "version");
  assert.deepEqual(rows.map(row => row.device), ["Safari on iPhone", null, "Chrome on Mac"]);
  assert.doesNotMatch(JSON.stringify(rows), /session:|private/);
});

// Spec reference for r2 corrections: 07-brand/brand-3.0-1113 stories MGT-158-AC4/7/10,
// screens R14-SIGN-LOG and brand-3.0.html R14-SIGN-LOG / GS read-error wording.
test("MGT-158-AC4 R14-SIGN-LOG parses common device/browser families and omits unknown evidence", () => {
  const agents = [
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1", "iPhone・Safari"],
    ["Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 CriOS/131.0 Mobile/15E148 Safari/604.1", "iPad・Chrome"],
    ["Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36", "Android・Chrome"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15", "Mac・Safari"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36 Edg/131.0", "Windows・Edge"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0", "Windows・Firefox"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1 Line/14.0", `iPhone・${esignCopy().lineBrowser}`],
    ["Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 FxiOS/132.0 Safari/605.1.15", "iPhone・Firefox"],
    ["Mozilla/5.0 (iPad) AppleWebKit/605.1.15 EdgiOS/131.0 Safari/605.1.15", "iPad・Edge"],
    ["Mozilla/5.0 (Linux; Android 14) Chrome/131.0 Safari/537.36 EdgA/131.0", "Android・Edge"],
    ["session:private", null], ["unknown", null], ["iPhone", null], ["Safari/604.1", null], [null, null],
  ];
  for (const [device, label] of agents) {
    const html = render(<SigningLogContent log={[{ userId: "tenant", role: "tenant", openedAt: null, identity: "unknown", signedAt: null, ip: null, device }]} view={view} timezone="Asia/Taipei" />);
    if (label) assert.ok(html.includes(`<dt>裝置</dt><dd>${label}</dd>`), label);
    else assert.doesNotMatch(html, /裝置/);
    assert.doesNotMatch(html, /Mozilla|session:|private/);
  }
});

test("MGT-158-AC7 paper OFF keeps both legacy paper paths behind the ID gate", async () => {
  const source = ts.createSourceFile("page.tsx", readFileSync("src/app/m/leases/[id]/page.tsx", "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let expression = "";
  function visit(node: ts.Node) {
    if (ts.isConditionalExpression(node) && node.condition.getText(source) === 'tab === "sign" && !paperV3') expression = node.getText(source);
    ts.forEachChild(node, visit);
  }
  visit(source); assert.ok(expression);
  const code = ts.transpileModule(`export async function renderSign({tab, paperV3, idBlocked, signingV3, lease, session}) {
    const id = "lease", t = (key) => key, tenantSig = null, managerSig = null;
    const actionUploadSignedPdf = () => {}, actionSign = () => {}, actionSimulateSign = () => {};
    const archiveCopy = () => ({}), staffRoleMayDownloadSignedPdf = () => false;
    return (${expression});
  }`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  for (const signingV3 of [false, true]) for (const idBlocked of [false, true]) for (const versioned of [false, true]) {
    let reads = 0;
    const api = {} as { renderSign: (props: unknown) => Promise<React.ReactElement> };
    new Function("require", "exports", code)((name: string) => {
      if (name === "react/jsx-runtime") return requireHere(name);
      if (name === "@/server/paper-lease-versions-panel") return { paperLeaseVersionPanel: async () => { reads++; return versioned ? <p>paper-version-panel</p> : null; } };
      throw Error(name);
    }, api);
    const html = render(await api.renderSign({ tab: "sign", paperV3: false, idBlocked, signingV3, lease: { esign: "not_sent", archiveState: "active" }, session: { role: "admin" } }));
    assert.equal(reads, idBlocked ? 0 : 1);
    assert.equal(html.includes('data-testid="idv-sign-wait"'), idBlocked);
    assert.equal(html.includes("paper-version-panel"), !idBlocked && versioned);
    assert.equal(html.includes('data-testid="upload-signed-pdf"'), !idBlocked && !versioned);
  }
});

test("MGT-191-AC5 GS-02 panel read failures stay in the card with the approved retry button", async () => {
  const { EsignUnavailable } = await import("../../../../server/esign/access");
  for (const reader of ["view", "sendForm", "log"] as const) for (const failure of [new EsignUnavailable("disabled"), Error("private read failure")]) {
    const read = (name: string, result: unknown) => async () => { if (name === reader) throw failure; return result; };
    const api = compile("src/components/v3/m/leases/esign-panel.tsx", {
      react: React, "node:crypto": { randomUUID: () => "request" },
      "../../../../server/esign/v3": { esignFlowV3: { view: read("view", view), sendForm: read("sendForm", data), log: read("log", []) } },
      "../../../../server/esign/actions-v3": {}, "../../../../server/invite-card": {},
      "../../../../i18n/lanes/brand-v3-invite-card": {}, "../invite-card": {},
      "../../paper-contract/entry": {}, "../../paper-contract/views": { SigningReadError }, "../../../../server/paper-contract-v3": {}, "./esign-card": {},
      "../../../../server/paper-contract-ui": {}, // B-126: imported-day reader, never reached after a failed read.
      "../../../../server/esign/access": { management: () => true },
      "../../../../i18n/lanes/brand-v3-esign": { esignCopy: (await import("../../../../i18n/lanes/brand-v3-esign")).esignCopy },
    });
    const html = render(<><p>lease page remains</p>{await api.EsignPanelV3({ session: { role: "admin", locale: "zh-TW" }, leaseId: "lease/id", paper: {} })}</>);
    assert.ok(html.includes("lease page remains"));
    assert.match(html, /role="alert">目前無法載入，請再試一次。/);
    assert.match(html, /<form(?=[^>]*method="get")(?=[^>]*action="\/m\/leases\/lease%2Fid")[^>]*><button(?=[^>]*name="tab")(?=[^>]*value="sign")[^>]*>再試一次<\/button>/);
    assert.doesNotMatch(html, /private read failure|送出簽署|v3-esign-send|type="file"/);
  }
});

// CoS decision A, 12/07: a committed lease with a refused signing attempt
// must land on exactly the same signing tab as the frame-4 no-file branch.
test("MGT-172 frame 4: unavailable without a version lands on the same send-form tab as no file", () => {
  const wizard = readFileSync("src/components/lease-wizard.tsx", "utf8");
  const navigate = wizard.match(/const timer = window\.setTimeout\(\(\) => \{([\s\S]*?)\}, 2_000\);/)?.[1];
  assert.ok(navigate);
  const push = new Function("signingOn", "state", "router", navigate.replaceAll("state.leaseHref!", "state.leaseHref"));
  for (const signing of [undefined, { state: "unavailable" }, { state: "unavailable", versionId: "version" }, { state: "email" }, { state: "send_failed", versionId: "version" }]) {
    const href = "/m/leases/lease?created=1" + (signing ? `&signing=${signing.state}` : "");
    const paths: string[] = [];
    push(true, { leaseHref: href, signing }, { push: (path: string) => paths.push(path) });
    const tab = new URL(paths[0], "https://example.invalid").searchParams.get("tab");
    assert.equal(tab, !signing || (signing.state === "unavailable" && !signing.versionId) ? "sign" : null, signing?.state ?? "no file");
  }
});

test("MGT-172 frame 4: lease page renders leaseCreated and today's send form, never the sent banners", async () => {
  const locale = "zh-TW";
  const id = "00000000-0000-4000-8000-000000000001";
  const session = { role: "admin", kind: "staff", locale, orgId: "org", calendar: "gregorian", environment: "live" };
  const lease = { archiveState: "active", tenant: "測試租客", place: "測試單位", status: "pending_signature", esign: "sent", currency: "TWD", rent_frequency: "monthly", rent: 9000, deposit: 18000 };
  const never = async () => { throw Error("No send on page render"); };
  const receiptReads: string[] = [];
  let outcome = "unavailable", emailEnabled = false, signingOn = true;
  const i18n = await import("../../../../i18n");
  const { mgt172Copy } = await import("../../../../i18n/lanes/brand-v3-mgt172");
  const { CreateInviteBanner } = await import("./create-invite-banner");
  const { createInviteBannerData } = await import("./create-invite-banner-rules");
  const { InviteCardV3 } = await import("../invite-card");
  const { inviteCardCopy } = await import("../../../../i18n/lanes/brand-v3-invite-card");
  const { AppRouterContext } = requireHere("next/dist/shared/lib/app-router-context.shared-runtime");
  const empty = () => null, off = async () => false;
  const panel = compile("src/components/v3/m/leases/esign-panel.tsx", {
    react: React, "node:crypto": { randomUUID: () => "request" },
    "../../../../server/esign/v3": { esignFlowV3: {
      view: async () => ({ mode: "none", canVoid: false }),
      sendForm: async () => data,
      log: never,
    } },
    "../../../../server/esign/actions-v3": { actionEsignSend3: never, actionEsignStep3: never },
    "../../../../server/invite-card": {}, "../../../../i18n/lanes/brand-v3-invite-card": {},
    "../invite-card": {}, "../../paper-contract/entry": {}, "../../paper-contract/views": { SigningReadError }, "../../../../server/paper-contract-v3": { paperContractAvailableFor: off },
    "../../../../server/paper-contract-ui": {}, "./esign-card": { EsignCardV3 },
    "../../../../server/esign/access": { management: () => true },
    "../../../../i18n/lanes/brand-v3-esign": { esignCopy },
  });
  const signingPanel = await panel.EsignPanelV3({ session, leaseId: id, paper: { esign: lease.esign } });
  const page = compile("src/app/m/leases/[id]/page.tsx", {
    // MGT-180: this test drives the shipped host below the 3.0 page (which yields null here), as before.
    "@/components/v3/m/leases/mgt180-page": { mgt180LeasePage: async () => null },
    "@/components/v3/m/leases/create-invite-banner": { CreateInviteBanner },
    "@/components/v3/m/leases/create-invite-banner-rules": { createInviteBannerData },
    "@/i18n/lanes/brand-v3-mgt172": { mgt172Copy },
    "@/server/room-invite": { roomInviteEnabledForOrg: async () => true },
    "@/server/waiting-report-rows": { waitingReportRows: async () => [] },
    "@/server/esign/create-signing-state": { readCreateSigningBannerState: async (_session: unknown, leaseId: string) => { receiptReads.push(leaseId); return outcome; } },
    "@/server/real-email-lane": { realEmailLaneEnabled: (orgId: string) => { assert.equal(orgId, session.orgId); return emailEnabled; } },
    "@/components/v3/settlement-r3mo/entry": { SettlementEntry: empty },
    "@/server/b011-receipts": { receiptsEnabled: off },
    "@/components/v3/m/leases/esign-panel": { EsignPanelV3: () => signingPanel },
    "@/server/esign/ui-v3": { esignV3PresentationFor: async () => signingOn },
    "@/components/v3/paper-contract/entry": { PaperContractEntry: empty },
    "@/server/paper-contract-v3": { paperContractAvailableFor: off },
    "node:crypto": { randomUUID: () => "request" },
    "@/i18n/record-archive": {}, "@/components/v3/m/invite-card": { InviteCardV3 },
    "@/i18n/lanes/brand-v3-invite-card": { inviteCardCopy },
    "@/server/brand-v3": { brandV3EnabledForOrg: async () => true },
    "@/server/invite-card": { leaseInviteCardsV3: async () => [{ contactId: "tenant-contact", name: lease.tenant, role: "primary", data: outcome === "email" ? { state: "pending", inviteId: "invite", sentAt: "12/22 12:00", to: "s***@example.invalid", channel: "email", resend: null, delivery: "accepted" } : { state: "none" } }] },
    "@/components/handover-entry": { HandoverEntry: empty },
    "@/components/v3/m/renewal/entry": { RenewalEntry: empty },
    "@/server/consent-gate": { requireCurrentConsent: async () => {} },
    "@/server/signed-pdf-http": {},
    "@/components/link": { default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> },
    "next/navigation": { notFound: () => assert.fail("Lease exists") },
    "@/i18n": i18n,
    "@/components/audit-log": { AuditHistory: empty },
    "@/components/actual-moveout": {}, "@/components/dialogs": {}, "@/i18n/copy-limits": {},
    "@/components/idv-card": {}, "@/components/lease-terms-form": { LeaseTermsForm: empty },
    "@/components/first-period-summary": { FirstPeriodSummary: empty },
    "@/components/move-in-invoice-preview": {}, "@/server/move-in-preview": { moveInPreview: async () => null },
    "@/components/pdf-download-button": { PdfDownloadButton: empty },
    "@/components/portal-resend-entry": {}, "@/components/portal-invite-button": {},
    "@/components/ui": { PageHeader: empty, ErrorBanner: empty, statusClass: () => "", statusKey: () => "i_status" },
    "@/server/actions": { actionUploadSignedPdf: never }, "@/server/demo": { showDemoLineCopy: () => false },
    "@/server/db": { tx: off }, "@/server/format": { formatDate: () => "", moneyLabel: () => "" },
    "@/server/id-crypto": {}, "@/server/id-docs": { canReviewId: () => false },
    "@/server/lease-rules": { leaseTermsEditable: () => false },
    "@/server/portal-invite": { portalLoginReady: off }, "@/server/move-out-notice": {},
    "@/server/perms": { can: () => false }, "@/server/portfolio": {},
    "@/server/repair-rules": { isUuid: () => true },
    "@/server/queries": { leaseDetail: async () => ({ lease, signatures: [] }) },
    "@/server/sandbox-data": { displaySampleName: (name: string) => name },
    "@/server/session": { getSession: async () => session },
    "@/server/billing-preview-rules": {}, "@/server/payment-request-status": {}, "@/i18n/lanes/reminders": {},
    "@/server/b124-lease-end": {}, "@/i18n/lanes/b124-lease-end": {},
    "@/server/rent-reminder-left-out": {}, "@/i18n/lanes/rent-reminder-left-out": {},
    "@/server/paper-lease-versions-panel": { paperLeaseVersionPanel: async () => <div /> },
  });
  for (const tab of ["summary", "sign"]) {
    const element = await page.default({ params: Promise.resolve({ id }), searchParams: Promise.resolve({ created: "1", signing: "unavailable", tab }) });
    const html = render(<AppRouterContext.Provider value={{}}>{element}</AppRouterContext.Provider>);
    assert.match(html, /data-testid="lease-created">租約已建立。<\/div>/);
    assert.match(html, /class="v3-esign-send"/);
    assert.match(html, /type="file"[^>]*name="pdf"/);
    assert.match(html, /type="submit" disabled="">送出簽署/);
    for (const banned of ["邀請已寄到", "已通知租客簽署", "已送出簽署"]) assert.ok(!html.includes(banned), banned);
    assert.doesNotMatch(html, /data-testid="mgt172-lease-created"/);
  }
  assert.deepEqual(receiptReads, [id]); // Summary reads the receipt; signing tab has no invite banner.
  outcome = "email";
  for (const language of ["zh-TW", "en"] as const) {
    session.locale = language;
    for (const enabled of [false, true]) {
      emailEnabled = enabled;
      const element = await page.default({ params: Promise.resolve({ id }), searchParams: Promise.resolve({ created: "1", tab: "summary" }) });
      const html = render(<AppRouterContext.Provider value={{}}>{element}</AppRouterContext.Provider>);
      const c = mgt172Copy(language);
      assert.ok(html.includes(enabled ? c.emailCreated.replace("{email}", "s***@example.invalid") : c.linkCreated));
      assert.equal(html.includes('data-testid="mgt172-banner-copy"'), !enabled);
    }
  }
  // MGT-172-AC8, walk finding W8: online signing off. There is no signing link, so the page asks for the invitation link.
  signingOn = emailEnabled = false;
  for (const language of ["zh-TW", "en"] as const) for (outcome of ["email", "unavailable"]) {
    session.locale = language;
    const element = await page.default({ params: Promise.resolve({ id }), searchParams: Promise.resolve({ created: "1", tab: "summary" }) });
    const html = render(<AppRouterContext.Provider value={{}}>{element}</AppRouterContext.Provider>);
    assert.ok(html.includes(mgt172Copy(language).linkCreated));
    assert.doesNotMatch(html, /簽署連結|signing link/);
  }
});

test("MGT-172: lease-page SigningSendForm byte-identical to pre-round-4 source", () => {
  const source = execFileSync("git", ["show", "3273ca68095eaf347a17a0af5a3318397647c51f:src/components/v3/m/leases/esign-views.tsx"], {encoding:"utf8"});
  const code = ts.transpileModule(source, {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;
  const previous = {} as {SigningSendForm:typeof SigningSendForm};
  new Function("require","exports",code)(requireHere,previous);
  for (const pair of ["","company_tenant","owner_tenant"]) for (const locale of ["zh-TW","en"] as const) {
    const props = {data,leaseId:"lease",pair,companySigner:"admin",date:data.organization.maximum,foreign:["tenant-contact"],locale};
    assert.equal(render(<SigningSendForm {...props}/>),render(<previous.SigningSendForm {...props}/>));
  }
});
test("MGT-172 step 8: PDF-only without file, PDF first with file, no separate submit", () => {
  for(const joined of [true,false]) for(const contactId of ["tenant-contact","wizard:tenant"]) {
    const options={...data,tenants:[{contactId, name:"測試租客",joined}]};
    const props={data:options,leaseId:"",pair:"company_tenant",companySigner:"admin",date:data.organization.maximum,foreign:[contactId]};
    const empty=render(<WizardSigningFields {...props}/>);
    assert.match(empty,/租約檔案/); assert.doesNotMatch(empty,/簽約方式|簽署人|簽署期限|name="pdf"|送出簽署/);
    const filled=render(<WizardSigningFields {...props} fileSelected/>);
    assert.ok(filled.indexOf("租約檔案") < filled.indexOf("簽約方式"));
    assert.match(filled,new RegExp('name="foreign"[^>]*value="'+contactId+'"'));
    assert.doesNotMatch(filled,/type="submit"|確認租客資料/);
    assert.equal(filled.includes("尚未加入租多啦"),!joined);
  }
});

test("MGT-172: wizard multipart fields match shared parser, no-file sends none", async()=>{
  const {writeWizardSigningFields}=await import("./esign-model");
  const {parseSigningForm}=await import("../../../../server/esign/send-form-input");
  const {PDFDocument}=await import("pdf-lib");
  const pdf=await PDFDocument.create(); pdf.addPage();
  const bytes=await pdf.save(), file=new File([Buffer.from(bytes)],"fixture.pdf",{type:"application/pdf"});
  const form=new FormData();
  form.set("roomId","fixture-room");
  const company="11111111-1111-4111-8111-111111111111";
  writeWizardSigningFields(form,file,"company_tenant",company,"2026-12-24",["wizard:tenant"]);
  assert.deepEqual(await parseSigningForm(form),{pdf:bytes,pair:"company_tenant",companySignerId:company,signBy:"2026-12-24",foreign:["wizard:tenant"]});
  writeWizardSigningFields(form,null,"company_tenant",company,"2026-12-24",["wizard:tenant"]);
  assert.deepEqual([...form.keys()],["roomId"]);
});

test("TEN-62: a company signer waiting for ID sees why the last signature cannot proceed", () => {
  const html = status({ ...view, selfSign: true, waitingForId: true }, { signerHref: "/sign" });
  assert.match(html, /租客尚未上傳身分證件與手持證件自拍，上傳後才能簽署。/);
  assert.doesNotMatch(html, /前往簽署|開始拍攝/);
});
