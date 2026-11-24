import React from "react";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import { renderToStaticMarkup as render } from "react-dom/server";
import type { PaperContractView } from "../../../server/paper-contract-v3";
import * as views from "./views";
import * as requests from "./request";
import { paperCopy as c } from "./copy";

const id = "00000000-0000-4000-8000-000000000001";
const file = { id: "00000000-0000-4000-8000-000000000002", name: "租約.pdf", mime: "application/pdf", size: 123 };
const live: PaperContractView = { contract: { id, signedOn: "2026-11-23", uploadedAt: "2026-11-23 16:40", uploadedBy: { id, name: "王怡君" }, files: [file] }, legacy: [], voidedCount: 0 };
const empty: PaperContractView = { contract: null, legacy: [], voidedCount: 0 };
const requireHere = createRequire(import.meta.url);
function compile(path: string, mocks: Record<string, unknown>) {
  const source = readFileSync(path, "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked ${name}`);
  }, exports);
  return exports;
}
const cardModule = compile("src/components/v3/paper-contract/card.tsx", {
  "next/navigation": { useRouter: () => ({ refresh() {} }) },
  "../../../server/esign/actions-v3": { actionEsignStep3() { throw new Error("unexpected write"); } },
  "./views": views, "./request": requests, "./copy": { paperCopy: c },
});
const PaperCard = cardModule.PaperCard as React.ComponentType<import("./card").PaperCardProps>;
const base = { leaseId: id, role: "admin" as const, today: "2026-11-24", canUpload: true, canVoid: false, online: null };

test("MGT-158-AC5/AC13 R14-SIGN-PAPER upload uses verbatim Round 15 strings, bounds and required date", () => {
  const html = render(<PaperCard {...base} view={empty} />);
  for (const text of [c.title, c.entry, c.uploadTitle, c.choose, c.limits, c.date, c.dateHint, c.visibility, c.cancel, c.upload]) assert.ok(html.includes(text), text);
  assert.match(html, /type="file"[^>]*multiple/);
  assert.match(html, /accept="application\/pdf,image\/jpeg,image\/png,image\/webp"/);
  assert.match(html, /type="date" required="" max="2026-11-24"/);
  assert.match(html, /type="submit" class="btn pri" disabled/);
});
test("MGT-158-AC5/AC11 R14 recorded paper is final: dates, uploader and files; no upload or send", () => {
  const html = render(<PaperCard {...base} canUpload={false} canVoid view={live} />);
  for (const text of [c.done, c.signed, c.date, c.upload, "王怡君", "2026-11-23", file.name, c.download, c.voidEntry, c.voidTitle, c.voidBody]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /送出簽署|type="file"|改用紙本/);
  assert.match(html, new RegExp(`/api/paper-contract/${id}/${file.id}`));
});
test("MGT-158-AC14 R15-SIGN-LEGACY: missing date and old upload; never wire v3 void to a legacy file", () => {
  const html = render(<PaperCard {...base} canUpload={false} view={{ ...empty, legacy: [{ ...file, uploadedAt: "2026-11-02" }] }} />);
  for (const text of [c.signed, c.missing, "2026-11-02（舊資料）", file.name, c.download]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /作廢此份紙本租約|確定作廢|type="file"/);
});
test("MGT-158-AC25 R22 entry: manager has the line, never the void button/dialog; accountant/maintenance nothing", () => {
  const html = render(<PaperCard {...base} role="manager" canUpload={false} view={live} />);
  assert.ok(html.includes(c.manager)); assert.doesNotMatch(html, /<button[^>]*>作廢此份紙本租約|確定作廢此份紙本租約/);
  for (const role of ["accountant", "maintenance", "tenant", "owner"]) {
    assert.equal(render(<views.PaperCardView leaseId={id} role={role} view={live} canUpload canVoid />), "");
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
  for (const text of [c.history, "已作廢紙本租約 2 份", c.historyEntry, c.entry]) assert.ok(html.includes(text), text);
  const record = render(<views.PaperHistory leaseId={id} items={[{ contractId: id, voidedAt: "2026-11-24 10:05", voidedBy: { id, name: "陳志明" }, reason: "上傳錯誤", signedOn: "2026-11-23", recordedAt: "2026-11-23", files: [file] }]} />);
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
  const html = render(<views.OwnerPaperView leaseId={id} view={{ ...live, voidedCount: 3 }} tenant="租客" period="2026-05-01～2027-04-30" />);
  for (const text of [c.ownerTitle, c.current, c.tenant, c.period, c.signed, c.date, file.name, c.download]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /作廢|上傳|王怡君/);
  const voided = render(<views.OwnerPaperView leaseId={id} view={{ ...empty, voidedCount: 3 }} tenant="租客" period="2026-05-01～2027-04-30" />);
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
  assert.match(page, /paperV3 && \(tab === "summary" \|\| tab === "sign"\)/);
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
    { view: empty, status: "pending_signature", esign: "sent", role: "manager", upload: false, void: false },
  ]) {
    let passed: Record<string, unknown> = {};
    const mod = compile("src/components/v3/paper-contract/entry.tsx", {
      "../../../server/paper-contract-v3": { paperContractAvailableFor: async () => true, paperContractView3: async () => scenario.view },
      "../../../server/paper-contract-ui": { paperToday: async () => "2026-11-24" },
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
    "../../../server/paper-contract-ui": { paperToday: () => { throw new Error("read after denial"); } },
    "../../../server/esign/access": {}, "../../../server/esign/v3": {}, "./card": {}, "./views": views, "./copy": { paperCopy: c },
  });
  assert.equal(await (mod.PaperContractEntry as (props: unknown) => Promise<unknown>)({ session: { kind: "staff", role: "admin" }, leaseId: id }), null);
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
