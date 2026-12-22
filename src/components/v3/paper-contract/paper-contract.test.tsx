import React from "react";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import { renderToStaticMarkup as render } from "react-dom/server";
import type { PaperContractView } from "../../../server/paper-contract-v3";
import * as views from "./views";
import { esignCopy } from "../../../i18n/lanes/brand-v3-esign";
import { EsignCardV3 } from "../m/leases/esign-card";
import * as requests from "./request";
import * as datesModule from "./dates";
import { paperCopy as c } from "./copy";

const dates = { timezone: "Asia/Taipei", calendar: "gregorian" as const, locale: "zh-TW" as const };
const id = "00000000-0000-4000-8000-000000000001";
const file = { id: "00000000-0000-4000-8000-000000000002", name: "租約.pdf", mime: "application/pdf", size: 123 };
const live: PaperContractView = { contract: { id, signedOn: "2026-11-23", uploadedAt: "2026-11-23T08:40:00+00:00", uploadedBy: { id, name: "王怡君" }, files: [file] }, legacy: [], voidedCount: 0, upload: "signed" };
const empty: PaperContractView = { contract: null, legacy: [], voidedCount: 0, upload: "allowed" };
const requireHere = createRequire(import.meta.url);
function compile(path: string, mocks: Record<string, unknown>) {
  const source = readFileSync(path, "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    if (name === "../m/leases/esign-card") return { EsignCardV3 };
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked ${name}`);
  }, exports);
  return exports;
}
const cardModule = compile("src/components/v3/paper-contract/card.tsx", {
  "next/navigation": { useRouter: () => ({ refresh() {} }) },
  "../../../i18n/lanes/brand-v3-esign": { esignCopy },
  "../../../server/esign/actions-v3": { actionEsignStep3() { throw new Error("unexpected write"); } },
  "./dates": datesModule, "./views": views, "./request": requests, "./copy": { paperCopy: c },
});
const PaperCard = cardModule.PaperCard as React.ComponentType<import("./card").PaperCardProps>;
const base = { dates, subtitle: "信義路 2 樓・陳怡君", leaseId: id, role: "admin" as const, today: "2026-11-24", canUpload: true, canVoid: false, online: null };

test("MGT-158-AC5/AC13 R14-SIGN-PAPER upload uses verbatim Round 15 strings, bounds and required date", () => {
  const html = render(<PaperCard {...base} view={empty} />);
  for (const text of [c.title, "尚未簽約。", c.uploadTitle, c.choose, c.limits, c.date, c.dateHint, c.visibility, c.cancel, c.upload]) assert.ok(html.includes(text), text);
  assert.match(html, /type="file"[^>]*multiple/);
  assert.match(html, /accept="application\/pdf,image\/jpeg,image\/png,image\/webp"/);
  assert.match(html, /type="date" required="" max="2026-11-24"/);
  assert.match(html, /type="submit" class="btn pri" disabled/);
});
test("MGT-158-AC5/AC11 R14 recorded paper is final: dates, uploader and files; no upload or send", () => {
  const html = render(<PaperCard {...base} canUpload={false} canVoid view={live} />);
  for (const text of [c.done, c.signed, c.date, c.upload, "王怡君", "11/23（一）", "11/23 16:40", file.name, c.download, c.voidEntry, c.voidTitle, c.voidBody]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /送出簽署|type="file"|改用紙本/);
  assert.match(html, new RegExp(`/api/paper-contract/${id}/${file.id}`));
});
test("MGT-158-AC14 R15-SIGN-LEGACY: missing date and old upload; never wire v3 void to a legacy file", () => {
  const html = render(<PaperCard {...base} canUpload={false} view={{ ...empty, legacy: [{ ...file, uploadedAt: "2026-11-01T16:00:00Z" }] }} />);
  for (const text of [c.signed, c.missing, "11/02（舊資料）", file.name, c.download]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /作廢此份紙本租約|確定作廢|type="file"/);
});
test("MGT-158-AC25 R22 entry: manager has the line, never the void button/dialog; accountant/maintenance nothing", () => {
  const html = render(<PaperCard {...base} role="manager" canUpload={false} view={live} />);
  assert.ok(html.includes(c.manager)); assert.doesNotMatch(html, /<button[^>]*>作廢此份紙本租約|確定作廢此份紙本租約/);
  for (const role of ["accountant", "maintenance", "tenant", "owner"]) {
    assert.equal(render(<views.PaperCardView dates={dates} leaseId={id} role={role} view={live} canUpload canVoid />), "");
  }
});
test("MGT-158-AC25 R22 dialog: reason is required, whitespace/over-limit cannot confirm", () => {
  for (const reason of ["", " \u3000\ufeff\n", "a".repeat(2001), "\0bad"]) {
    assert.equal(requests.validReason(reason), false);
    const html = render(<views.VoidFields reason={reason} busy={false} valid={requests.validReason(reason)} error={false} onReason={() => {}} onCancel={() => {}} onSubmit={() => {}} />);
    assert.match(html, /textarea required/); assert.match(html, /type="submit" class="btn pri" disabled/);
  }
  assert.equal(requests.validReason("a".repeat(2000)), true);
  assert.equal(requests.validReason("租".repeat(2000)), true);
  assert.equal(requests.validReason("😀".repeat(2000)), true);
});
test("MGT-158-AC25 R22 VOIDED and RECORD show count and all fields; re-upload enabled", () => {
  const html = render(<PaperCard {...base} view={{ ...empty, voidedCount: 2 }} />);
  for (const text of [c.history, "已作廢紙本租約 2 份", c.historyEntry, c.uploadTitle]) assert.ok(html.includes(text), text);
  const record = render(<views.PaperHistory dates={dates} leaseId={id} items={[{ contractId: id, voidedAt: "2026-11-24T02:05:00Z", voidedBy: { id, name: "陳志明" }, reason: "上傳錯誤", signedOn: "2026-11-23", recordedAt: "2026-11-23T08:40:00Z", files: [file] }]} />);
  for (const text of [c.voidedAt, c.voidedBy, c.reason, c.date, "陳志明", "上傳錯誤", c.download]) assert.ok(record.includes(text), text);
});
test("MGT-158-AC5/AC10 open and halted online signing block the upload form; role-specific handoff", () => {
  for (const halted of [false, true]) for (const role of ["admin", "manager"] as const) {
    const html = render(<PaperCard {...base} role={role} view={empty} online={{ caseId: id, versionId: id, halted, canVoid: role === "admin" }} />);
    assert.ok(html.includes(c.blocked)); assert.doesNotMatch(html, /type="file"/);
    assert.ok(html.includes(role === "admin" ? c.onlineVoid : c.onlineManager));
    if (halted) assert.ok(html.includes(c.halted));
    if (role === "manager") assert.doesNotMatch(html, /確定作廢此份簽署/);
  }
});
test("OWN-37-AC2/AC3 R15-OWN-FILES and TEN-60-AC9: party surface has only live files, never staff history or controls", () => {
  const html = render(<views.OwnerPaperView dates={dates} leaseId={id} view={{ ...live, voidedCount: 3 }} tenant="租客" period="2026-05-01～2027-04-30" />);
  for (const text of [c.ownerTitle, c.current, c.tenant, c.period, c.signed, c.date, file.name, c.download]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /作廢|上傳|王怡君/);
  const voided = render(<views.OwnerPaperView dates={dates} leaseId={id} view={{ ...empty, voidedCount: 3 }} tenant="租客" period="2026-05-01～2027-04-30" />);
  assert.doesNotMatch(voided, /已簽約|租約.pdf|作廢|\/api\/paper-contract/);
});
test("MGT-158-AC13 upload accepts 8 MiB exactly, rejects >8 MiB, empty, unsupported, and 21 files", () => {
  const make = (size: number, type = "application/pdf") => ({ size, type } as File);
  assert.equal(requests.validFiles([make(requests.MAX_BYTES)]), true);
  assert.equal(requests.validFiles(Array.from({ length: 20 }, () => make(1))), true);
  for (const files of [[], [make(0)], [make(requests.MAX_BYTES + 1)], [make(1, "image/heic")], Array.from({ length: 21 }, () => make(1))]) assert.equal(requests.validFiles(files), false);
});
test("MGT-158-AC5 raw PUT: exact bytes, encoded filename and stable request ID, no multipart or forbidden Content-Length", async () => {
  const blob = new File(["%PDF-synthetic"], "租約 #1.pdf", { type: "application/pdf" });
  let calls = 0;
  const send = async (url: unknown, init?: RequestInit) => {
    calls++; assert.equal(url, `/api/paper-contract/${id}`); assert.equal(init?.method, "PUT"); assert.equal(init.body, blob);
    assert.deepEqual(init.headers, { "Content-Type": "application/pdf", "x-file-name": encodeURIComponent(blob.name), "x-request-id": id });
    return Response.json({ ok: true, stagedId: file.id, replayed: calls > 1 });
  };
  assert.equal((await requests.stageFile(id, blob, id, send as typeof fetch)).ok, true);
  assert.equal((await requests.stageFile(id, blob, id, send as typeof fetch)).ok, true);
  await assert.rejects(requests.stageFile(id, blob, id, (async () => new Response("", { status: 404 })) as typeof fetch));
});
test("MGT-158-AC25 history follows keyset pages without truncating at 25/100", async () => {
  const urls: string[] = [];
  const send = async (url: unknown) => {
    urls.push(String(url)); return Response.json({ total: 2, items: [{ contractId: String(urls.length) }], next: urls.length === 1 ? { voidedAt: "2026-11-24T01:00:00Z", contractId: id } : null });
  };
  assert.equal((await requests.readHistory(id, send as typeof fetch)).length, 2);
  assert.match(urls[1], /beforeAt=2026-11-24T01%3A00%3A00Z&beforeId=/);
});

test("MGT-158-AC7 paper entry OFF/failed admission and non-native staff do not read data or render new UI", async () => {
  for (const role of ["admin", "manager", "accountant", "maintenance"]) {
    const calls: string[] = [];
    const { PaperContractEntry } = compile("src/components/v3/paper-contract/entry.tsx", {
      "../../../server/paper-contract-v3": { paperContractAvailableFor: async () => { calls.push("flag"); return false; }, paperContractView3: () => { throw new Error("read on OFF"); } },
      "../../../server/paper-contract-ui": {}, "../../../server/esign/access": {}, "../../../server/esign/v3": {},
      "./card": {}, "./views": views, "./copy": { paperCopy: c },
    });
    assert.equal(await (PaperContractEntry as (props: unknown) => Promise<unknown>)({ session: { kind: "staff", role }, leaseId: id }), null);
    assert.deepEqual(calls, role === "admin" || role === "manager" ? ["flag"] : []);
  }
});
test("MGT-158-AC7 old signing panel and appended v2 EsignSection are bypassed only with paper admission", () => {
  const page = readFileSync("src/app/m/leases/[id]/page.tsx", "utf8");
  assert.match(page, /tab === "sign" && !paperV3/);
  assert.match(page, /paperV3 && !signingV3 && \(tab === "summary" \|\| tab === "sign"\)/);
  assert.match(readFileSync("src/app/m/leases/[id]/layout.tsx", "utf8"), /if \(await paperContractAvailableFor\(session\)\) return children/);
});

test("MGT-158-AC5/AC10/AC11/AC25 admitted entry: current state determines upload/void; reader denial has no fallback", async () => {
  for (const scenario of [
    { view: live, status: "active", esign: "fully_signed", role: "admin", upload: false, void: true },
    { view: live, status: "active", esign: "fully_signed", role: "manager", upload: false, void: false },
    { view: live, status: "active", esign: "imported", role: "admin", upload: false, void: false },
    { view: live, status: "ended", esign: "fully_signed", role: "admin", upload: false, void: false },
    { view: { ...empty, voidedCount: 1 }, status: "active", esign: "not_sent", role: "admin", upload: true, void: false },
    { view: empty, status: "active", esign: "fully_signed", role: "admin", upload: false, void: false },
    { view: { ...empty, upload: "open" }, status: "pending_signature", esign: "sent", role: "manager", upload: false, void: false },
  ]) {
    let passed: Record<string, unknown> = {};
    const mod = compile("src/components/v3/paper-contract/entry.tsx", {
      "../../../server/paper-contract-v3": { paperContractAvailableFor: async () => true, paperContractView3: async () => scenario.view },
      "../../../server/paper-contract-ui": { paperDateContext: async () => ({ today: "2026-11-24", timezone: "Asia/Taipei" }) },
      "../../../server/esign/access": { esignAvailableFor: async () => false }, "../../../server/esign/v3": {},
      "./card": { PaperCard: (props: Record<string, unknown>) => { passed = props; return null; } }, "./views": views, "./copy": { paperCopy: c },
    });
    const entry = mod.PaperContractEntry as (props: unknown) => Promise<React.ReactNode>;
    render(await entry({ session: { kind: "staff", role: scenario.role }, leaseId: id, esign: scenario.esign, status: scenario.status, archived: false }));
    assert.equal(passed.canUpload, scenario.upload, JSON.stringify(scenario));
    assert.equal(passed.canVoid, scenario.void, JSON.stringify(scenario));
  }
  const mod = compile("src/components/v3/paper-contract/entry.tsx", {
    "../../../server/paper-contract-v3": { paperContractAvailableFor: async () => true, paperContractView3: async () => null },
    "../../../server/paper-contract-ui": { paperDateContext: () => { throw new Error("read after denial"); } },
    "../../../server/esign/access": {}, "../../../server/esign/v3": {}, "./card": {}, "./views": views, "./copy": { paperCopy: c },
  });
  const denied = render(await (mod.PaperContractEntry as (props: unknown) => Promise<React.ReactNode>)({ session: { kind: "staff", role: "admin" }, leaseId: id }));
  assert.match(denied, /role="alert"/); assert.ok(denied.includes(c.retry));
});

test("OWN-37-AC3 owner current-lease wiring is read-only, session-org scoped and matches RO-UNIT selection", async () => {
  const calls: unknown[] = [];
  const mod = compile("src/server/paper-contract-ui.ts", {
    "./b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => s },
    "./repair-rules": { isUuid: (s: string) => /^[0-9a-f-]{36}$/.test(s) },
    "./db": { tx: async (actor: string, fn: (client: unknown) => unknown, scope: unknown, options: unknown) => {
      calls.push({ actor, scope, options });
      return fn({ query: async (sql: string, values: unknown[]) => {
        assert.doesNotMatch(sql, /\bINSERT|\bUPDATE|\bDELETE/);
        assert.match(sql, /l\.org_id=\$1 AND l\.unit_id=\$2/);
        assert.match(sql, /l\.target_room_id IS NOT DISTINCT FROM \$3::uuid/);
        assert.match(sql, /l\.status IN \('active','pending_signature'\)/);
        assert.match(sql, /clock_timestamp\(\) AT TIME ZONE p\.timezone/);
        assert.match(sql, /ORDER BY l\.start_date DESC, l\.id LIMIT 1/);
        assert.deepEqual(values, [id, file.id, null]);
        return { rows: [{ id }] };
      } });
    } },
  });
  const read = mod.ownerPaperLease as (s: unknown, unitId: string, roomId: string | null) => Promise<string | null>;
  const owner = { kind: "owner", userId: id, orgId: id, environment: "live" };
  assert.equal(await read(owner, file.id, null), id);
  assert.deepEqual(calls, [{ actor: id, scope: { orgId: id, environment: "live" }, options: { readOnly: true } }]);
  assert.equal(await read({ ...owner, kind: "tenant" }, file.id, null), null);
  assert.equal(await read(owner, "bad", null), null);
  assert.equal(calls.length, 1);
});

test("MGT-158-AC5/AC25 post sends only intended operation fields and does not turn a refusal into success", async () => {
  const body = { op: "record", requestId: id, signedOn: "2026-11-23", stagedIds: [file.id] };
  const result = await requests.paperPost(id, body, "", (async (url: unknown, init?: RequestInit) => {
    assert.equal(url, `/api/paper-contract/${id}`);
    assert.equal(init?.method, "POST"); assert.deepEqual(JSON.parse(String(init?.body)), body);
    return Response.json({ ok: false, reason: "open" }, { status: 409 });
  }) as typeof fetch);
  assert.deepEqual(result, { ok: false, reason: "open" });
});

// Review B1/B2/S2/S5/N1: approved edge cases before implementation.
test("MGT-158-AC10 halted manager has no paper entry; GS-02 is the formal row", () => {
  const html = render(<views.PaperCardView dates={dates} leaseId={id} view={empty} role="manager" canUpload canVoid={false} halted />);
  assert.ok(html.includes(c.halted));
  assert.doesNotMatch(html, /<button/);
  assert.equal(c.readFailed, "目前無法載入，請再試一次。");
});
test("OWN-37-AC3 owner row says signing, with no duplicate tenant fallback", () => {
  const html = render(<views.OwnerPaperView dates={dates} leaseId={id} view={live} tenant="" period="" />);
  assert.match(html, /<span>簽署<\/span>/);
  assert.doesNotMatch(html, /<span>方式<\/span>|<span>租客<\/span><b>租客<\/b>/);
});

test("MGT-158-AC5/AC14/AC25 raw gateway timestamps use ORG timezone and session calendar", () => {
  assert.equal(datesModule.paperTime("2026-11-23T08:40:00+00:00", dates), "11/23 16:40");
  assert.equal(datesModule.paperDay("2026-11-01T16:00:00Z", dates), "11/02");
  const west = { ...dates, timezone: "America/Los_Angeles" };
  assert.equal(datesModule.paperTime("2026-11-23T01:05:00Z", west), "11/22 17:05");
  assert.equal(datesModule.paperSignedDay("2026-11-23", west), "11/23（一）");
  const roc = { ...dates, calendar: "roc" as const };
  assert.match(datesModule.paperTime("2026-11-23T08:40:00Z", roc), /115.*11.*23.*16:40/);
  assert.match(datesModule.paperSignedDay("2026-11-23", roc), /115.*11.*23.*（一）/);
  const html = render(<views.PaperHistory dates={dates} leaseId={id} items={[{
    contractId: id, voidedAt: "2026-11-24T02:05:00Z", voidedBy: { id, name: "陳志明" }, reason: "上傳錯誤",
    signedOn: "2026-11-23", recordedAt: "2026-11-23T08:40:00Z", uploadedBy: { id, name: "王怡君" }, files: [file],
  }]} />);
  for (const text of ["陳志明（管理員）", "11/24 10:05", "11/23（一）", "王怡君・11/23 16:40"]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /2026-|T02:|T08:|undefined|null/);
  const missing = render(<views.PaperHistory dates={dates} leaseId={id} items={[{
    contractId: id, voidedAt: "2026-11-24T02:05:00Z", voidedBy: { id, name: null }, reason: "上傳錯誤",
    signedOn: "2026-11-23", recordedAt: "2026-11-23T08:40:00Z", files: [file],
  }]} />);
  assert.match(missing, /<span>作廢人<\/span><b>管理員<\/b>/);
});

test("MGT-158-AC5/AC25 frame subtitles, file details, and blocked action order", () => {
  const upload = render(<PaperCard {...base} view={empty} />);
  assert.ok(upload.includes(base.subtitle));
  const recorded = render(<PaperCard {...base} canUpload={false} canVoid view={{ ...live, voidedCount: 1 }} />);
  assert.ok(recorded.includes(`${base.subtitle}・上傳於 11/23`));
  assert.match(recorded, /<small>PDF<\/small>/);
  assert.match(render(<views.PaperFiles leaseId={id} files={[{ ...file, mime: "image/jpeg" }]} />), /<small>1 張<\/small>/);
  const blocked = render(<views.PaperBlocked admin canVoid onCancel={() => {}} />);
  assert.match(blocked, /class="v3-paper-actions"><button[^>]*>取消<\/button><button[^>]*>作廢線上簽署/);
});

test("MGT-158-AC7 GS-02 retries failed signing reads; online admission OFF is not a read error", async () => {
  for (const failure of ["paper-null", "paper-throw", "date", "online", "off"] as const) {
    const mod = compile("src/components/v3/paper-contract/entry.tsx", {
      "../../../server/paper-contract-v3": { paperContractAvailableFor: async () => true, paperContractView3: async () => {
        if (failure === "paper-throw") throw Error("unavailable");
        return failure === "paper-null" ? null : failure === "online" ? { ...empty, upload: undefined } : empty;
      } },
      "../../../server/paper-contract-ui": { paperDateContext: async () => failure === "date" ? null : { today: "2026-11-24", timezone: dates.timezone } },
      "../../../server/esign/access": { esignAvailableFor: async () => failure !== "off" },
      "../../../server/esign/v3": { esignFlowV3: { view: async () => { throw Error("unavailable"); } } },
      "./card": { PaperCard: () => <div data-testid="normal-paper-state" /> }, "./views": views,
    });
    const html = render(await (mod.PaperContractEntry as (p: unknown) => Promise<React.ReactNode>)({
      session: { kind: "staff", role: "admin", calendar: "gregorian", locale: "zh-TW" }, leaseId: id,
      esign: "sent", status: "pending_signature", archived: false, place: "信義路 2 樓", tenant: "陳怡君",
    }));
    if (failure === "off") { assert.doesNotMatch(html, /role="alert"/); assert.match(html, /normal-paper-state/); }
    else { assert.match(html, /role="alert"/); assert.ok(html.includes(c.readFailed)); assert.ok(html.includes(c.retry)); assert.ok(html.includes(`action="/m/leases/${id}"`)); assert.match(html, /<button(?=[^>]*name="tab")(?=[^>]*value="sign")[^>]*>再試一次<\/button>/); }
  }
});

test("MGT-158-AC25 history uploader read is scoped to gateway-admitted IDs, org and lease, with no private-table read", async () => {
  const source = readFileSync("src/server/paper-contract-v3.ts", "utf8");
  const dependencies: Record<string, unknown> = Object.fromEntries([...source.matchAll(/from "([^"]+)"/g)].map(m => [m[1], {}]));
  dependencies.react = React;
  dependencies["@/server/b017-custom-role-governance"] = { guardEffectiveSession: async (session: unknown, permission: string) => {
    assert.equal(permission, "leases.edit"); return session;
  } };
  dependencies["./repair-rules"] = { isUuid: (s: unknown) => typeof s === "string" && /^[a-f0-9-]{36}$/.test(s) };
  dependencies["./errors"] = { FlowError: class extends Error {}, logServerError: () => assert.fail("unexpected read failure") };
  const { paperVoidHistory3 } = compile("src/server/paper-contract-v3.ts", dependencies);
  const read = paperVoidHistory3 as (session: unknown, lease: string, page: unknown, deps: unknown) => Promise<import("../../../server/paper-contract-v3").PaperVoidHistory | null>;
  const session = { kind: "staff", role: "admin", userId: id, sessionId: id, orgId: id, liveOrgId: id, environment: "live" };
  for (const admitted of [false, true]) {
    let attributionReads = 0;
    const result = await read(session, file.id, {}, { transaction: async (_actor: string, fn: (client: unknown) => unknown) => fn({
      query: async (sql: string, args: unknown[]) => {
        if (sql.includes("b001s3b_paper_void_history(")) return { rows: [{ result: admitted ? { status: "ok", total: 1, items: [{
          contractId: id, voidedAt: "2026-11-24T02:05:00Z", voidedBy: { id, name: null }, reason: "上傳錯誤", signedOn: "2026-11-23",
          recordedAt: "2026-11-23T08:40:00Z", files: [file],
        }] } : { status: "not_found" } }] };
        if (sql.includes("public.audit_log")) {
          attributionReads++; assert.deepEqual(args, [session.orgId, file.id, [id]]);
          assert.match(sql, /a.org_id=\$1.*a.new_row->>'leaseId'=\$2::text.*a.row_id=ANY\(\$3::text\[\]\)/);
          assert.match(sql, /paper_contract_recorded/); assert.match(sql, /a.action='insert'/);
          assert.doesNotMatch(sql, /FROM app\.lease_paper_contracts|\bINSERT\b|\bUPDATE\b|\bDELETE\b/);
          return { rows: [{ id, uploaded_by: id, name: "王怡君" }] };
        }
        assert.match(sql, /SET LOCAL|set_config/); return { rows: [] };
      },
    }) });
    assert.equal(attributionReads, admitted ? 1 : 0);
    if (admitted) assert.deepEqual(result?.items[0].uploadedBy, { id, name: "王怡君" });
    else assert.equal(result, null);
  }
});

test("AC7/AC10 composite has one signing card, paper action inside the send form, and keeps history", async () => {
  const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime");
  const electronic: import("../m/leases/esign-card").EsignCardProps = {
    leaseId: id, role: "admin", view: { mode: "none", canVoid: false }, log: [],
    send: async () => { throw Error("no mutation during rendering"); }, step: async () => { throw Error("no mutation during rendering"); },
    data: { organization: { name: "安居物業", timezone: "Asia/Taipei", today: "2026-11-24", maximum: "2026-12-24", firm_kind: "firm", created_by: id },
      onlineSendBlocked: false, tenants: [{ name: "租客", contactId: id, joined: true }], owners: [], ownerOption: false, companySigners: [{ id, name: "管理員" }], defaultCompanySigner: id },
  };
  const router = { refresh() {} } as NonNullable<React.ContextType<typeof AppRouterContext>>;
  const html = render(<AppRouterContext.Provider value={router}><PaperCard {...base} electronic={electronic} view={{ ...empty, voidedCount: 1 }} /></AppRouterContext.Provider>);
  assert.equal((html.match(/<h2>簽約<\/h2>/g) ?? []).length, 1);
  assert.match(html, /<form[^>]*class="v3-esign-send"[\s\S]*改用紙本：上傳已簽署的租約<\/button><\/form>/);
  assert.ok(html.includes("已作廢紙本租約 1 份"));
  assert.doesNotMatch(html, /needs copy/);
  for (const view of [live, { ...empty, legacy: [{ ...file, uploadedAt: "2026-11-01T16:00:00Z" }] }]) {
    const recorded = render(<AppRouterContext.Provider value={router}><PaperCard {...base} canUpload={false} electronic={electronic} view={view} /></AppRouterContext.Provider>);
    assert.equal((recorded.match(/<h2>簽約<\/h2>/g) ?? []).length, 1);
    assert.ok(recorded.includes("已簽約（紙本）"));
    assert.doesNotMatch(recorded, /v3-esign-send|送出簽署/);
  }
});

test("MGT-158-AC5/10 staff paper read checks every version in the same scoped statement, never exposes state to parties", async () => {
  const { paperContractView3 } = await import("../../../server/paper-contract-v3");
  const session = { kind: "staff", role: "admin", userId: id, sessionId: id, orgId: id, liveOrgId: id, environment: "live" } as const;
  for (const kind of ["staff", "tenant", "owner"] as const) {
    const calls: { sql: string; args: unknown[] }[] = [];
    const result = await paperContractView3({ ...session, kind } as import("../../../server/types").Session, file.id, {
      transaction: async (_user, work) => work({ query: async (sql: string, args: unknown[]) => {
        if (sql.startsWith("SET LOCAL") || sql.includes("set_config(")) return { rows: [] };
        calls.push({ sql, args });
        return { rows: [{ result: { status: "ok", contract: null, legacy: [] }, upload: "open" }] };
      } } as unknown as import("pg").Client),
    });
    assert.equal(calls.length, 1);
    const [{ sql, args }] = calls;
    assert.deepEqual(args, [id, id, "live", id, kind, file.id]);
    assert.match(sql, /b001s3b_paper_view/);
    assert.match(sql, /\$5 = 'staff' AND result->>'status' = 'ok'/);
    assert.match(sql, /esign_cases c ON c.org_id=l.org_id AND c.lease_id=l.id/);
    assert.match(sql, /esign_versions v ON v.case_id=c.id/);
    assert.match(sql, /l.org_id=\$1 AND l.id=\$6/);
    assert.match(sql, /'draft',\s*'sent',\s*'partially_signed'/);
    assert.match(sql, /sign_by IS NULL OR v.sign_by > clock_timestamp\(\)/);
    assert.match(sql, /'fully_signed',\s*'superseded'/);
    assert.doesNotMatch(sql, /LIMIT 1|v\.state|app\.lease_paper_/);
    assert.ok(result);
    assert.equal(result.upload, kind === "staff" ? "open" : undefined);
  }
});

test("MGT-158-AC28 paper activation never reads the ID policy or documents and issues the move-in bill", async () => {
  const calls: string[] = [];
  const target = { property_id: id, unit_id: id, target_room_id: null };
  const { recordPaperContract3 } = compile("src/server/paper-contract-v3.ts", {
    react: React, "node:crypto": requireHere("node:crypto"), "./brand-v3": {}, "./db": {},
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => s },
    "./errors": requireHere("../../../server/errors"), "./repair-rules": { isUuid: (s: string) => s === id || s === file.id },
    "./record-archive-admission": { admitLeaseArchiveAncestry: async () => target },
    "./record-archive-caller": { assertCurrentArchiveCaller: async () => {} },
    "./id-sign-gate": { identityRequiredForSigning: async () => { calls.push("policy"); return true; } },
    "./id-docs": { leaseIdentityReady: async () => { calls.push("photos"); return false; } },
    "./usage-events": { recordUsage: async () => {}, usageDedupeKey: () => "usage" },
    "./move-in-invoice": { validateFirstPeriodSource() {}, ensureThread: async () => {},
      issueMoveInInvoice: async () => { calls.push("invoice"); return file.id; } },
  }) as typeof import("../../../server/paper-contract-v3");
  const session = { kind: "staff", role: "manager", userId: id, sessionId: id, orgId: id, liveOrgId: id, environment: "live" } as import("../../../server/types").Session;
  const result = await recordPaperContract3(session, { requestId: id, leaseId: id, signedOn: "2026-11-23", stagedIds: [file.id] }, {
    transaction: async (_user, work) => work({ query: async (sql: string) => {
      if (sql.includes("b001s3b_paper_record")) return { rows: [{ result: { status: "saved", contractId: id, replayed: false, files: [file], recordedAt: "2026-11-24" } }] };
      if (sql.includes("FROM public.leases") && sql.includes("FOR UPDATE")) return { rows: [{ id, status: "pending_signature", esign: "sent" }] };
      if (sql.includes("UPDATE public.leases")) calls.push("activate");
      if (sql.includes("SELECT property_id")) return { rows: [target] };
      return { rows: [] };
    } } as unknown as import("pg").Client),
  });
  assert.deepEqual(calls, ["activate", "invoice"]);
  assert.ok(result.ok && result.activated && result.invoiceId === file.id);
});
