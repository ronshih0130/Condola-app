import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { parseEvidenceObject, prepareSettlementEvidenceUpload, uploadSettlementEvidenceBytes, openSettlementEvidence } from "./deposit-settlement-evidence";
import { attachEvidence, changeEvidence } from "./deposit-settlement";
import { captureHandoverBeforeDemoReset } from "./handover-demo-reset";
import type { Session } from "./types";
const id = "10000000-0000-4000-8000-000000000001";
const session = { kind: "staff", role: "manager", orgId: id, liveOrgId: id, sessionId: id, userId: id, environment: "live" } as Session;
const target = { leaseId: id, settlementId: id, lineId: id, intentId: id };
const path = `org/${id}/settlements/${id}/lines/${id}/${id}/sealed`;
const bytes = Buffer.from("%PDF-test");
const hash = createHash("sha256").update(bytes).digest("hex");
const meta = { status: "ready", path, fileName: "x.pdf", mime: "application/pdf", size: bytes.length, sha256: null as string | null };
function stub(answers: unknown[]) {
  const calls: { sql: string; args: unknown[] }[] = [];
  const transaction = (async (_: unknown, fn: (c: unknown) => unknown) => fn({ query: async (sql: string, args: unknown[] = []) => {
    calls.push({ sql, args }); return { rows: [{ result: (sql.includes("set_config") || sql.startsWith("SET ")) ? null : answers.shift() }] };
  } })) as never;
  return { transaction, calls };
}
test("MGT-107-AC7: verify received bytes before sealing and repeat authorization after I/O", async () => {
  const s = stub([meta, { ...meta, sha256: hash }]); let sealed = 0;
  const result = await uploadSettlementEvidenceBytes(session, target, bytes, { ...s, seal: async (p, b, m, h) => {
    sealed++; assert.equal(p, path); assert.deepEqual(b, bytes); assert.equal(m, meta.mime); assert.equal(h, hash);
  } });
  assert.equal(result.status, "uploaded"); assert.equal(sealed, 1); assert.equal(s.calls.at(-1)?.args.at(-1), hash);
  for (const bad of [Buffer.from("nope"), Buffer.from("%PDF-wrong-length")]) {
    await assert.rejects(uploadSettlementEvidenceBytes(session, target, bad, { ...stub([meta]), seal: async () => { assert.fail("unverified bytes sealed"); } }));
  }
});
test("E10: disabled upload/read makes zero storage calls", async () => {
  const storage = async () => { assert.fail("OFF storage call"); };
  assert.equal((await uploadSettlementEvidenceBytes(session, target, bytes, { ...stub([{ status: "disabled" }]), seal: storage })).status, "disabled");
  assert.equal(await openSettlementEvidence(session, { ...target, evidenceId: id, versionNo: 1 }, { ...stub([null]), read: storage }), null);
});
test("OWN-22/TEN-48: recheck after byte retrieval and reject corrupt or cross-org objects", async () => {
  await assert.rejects(openSettlementEvidence(session, { ...target, evidenceId: id, versionNo: 1 }, { ...stub([{ ...meta, sha256: hash }, null]), read: async () => bytes }));
  assert.equal(parseEvidenceObject({ ...meta, path: path.replace(id, "20000000-0000-4000-8000-000000000001") }, id), null);
  assert.equal(parseEvidenceObject({ ...meta, path: `${path}/../x` }, id), null);
  assert.equal(parseEvidenceObject({ ...meta, size: 5242881 }, id), null);
});
test("E04/E08: prepare pins session scope; attach calls real gateway and preserves limit", async () => {
  const s = stub([{ status: "prepared", intentId: id, replayed: false }]);
  assert.equal((await prepareSettlementEvidenceUpload(session, { ...target, requestId: id, expectedRevision: "1", fileName: "x.pdf", mime: meta.mime, size: bytes.length }, s)).status, "prepared");
  assert.deepEqual(s.calls.at(-1)?.args.slice(0, 4), [id, id, "live", id]);
  const a = stub([{ status: "limit" }]);
  assert.deepEqual(await attachEvidence(session, { ...target, requestId: id, expectedRevision: "1", evidenceId: id, source: { kind: "settlement_upload", completedUploadId: id } }, a), { ok: false, reason: "limit" });
  assert.match(a.calls.at(-1)!.sql, /b011_attach_evidence/);
});
test("1124b #320 (Split by duty): an accountant (pay.record, no leases.edit) is refused evidence prepare and byte upload before any database call; reading stays allowed", async () => {
  const accountant = { ...session, role: "accountant" } as Session;
  const s = stub([{ status: "prepared", intentId: id, replayed: false }]);
  await assert.rejects(prepareSettlementEvidenceUpload(accountant, { ...target, requestId: id, expectedRevision: "1", fileName: "x.pdf", mime: meta.mime, size: bytes.length }, s), (e: unknown) => e instanceof Error && /forbidden/.test(String((e as { key?: string }).key ?? e.message)), "split by duty: accountant evidence prepare reached the gateway");
  await assert.rejects(uploadSettlementEvidenceBytes(accountant, target, bytes, s as never), (e: unknown) => e instanceof Error && /forbidden/.test(String((e as { key?: string }).key ?? e.message)));
  assert.equal(s.calls.length, 0, "no SQL before the TS refusal");
});

test("E11: demo reset tombstones settlement paths and deletes links/assets/intents before handover", async () => {
  const previous = process.env.DEMO_MODE; process.env.DEMO_MODE = "true";
  const calls: string[] = [];
  try {
    await captureHandoverBeforeDemoReset({ query: async (sql: string) => { calls.push(sql); return { rows: [{ present: true }] }; } } as never);
    const index = (s: string) => calls.findIndex(q => q.includes(s));
    assert.ok(index("SELECT storage_path,'demo_reset'") < index("DELETE FROM app.deposit_settlement_evidence"));
    assert.ok(index("DELETE FROM app.deposit_settlement_evidence") < index("DELETE FROM app.b011_evidence_assets"));
    assert.ok(index("DELETE FROM app.b011_evidence_assets") < index("DELETE FROM app.handover_attachments"));
  } finally { if (previous === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = previous; }
});

test("TEN-48: legacy descriptors normalize to []; malformed source tuples fail closed", async () => {
  const { parseSettlementEvidenceList } = await import("./deposit-settlement-evidence");
  assert.deepEqual(parseSettlementEvidenceList(undefined), []);
  assert.throws(() => parseSettlementEvidenceList(null));
  const v = { evidenceId: id, assetId: id, originLineId: id, createdBy: id, createdAt: "2026-11-25T00:00:00Z", kind: "settlement_upload", fileName: "x.pdf", mime: "application/pdf", size: 9, handoverRecordId: null, handoverVersionId: null, handoverAttachmentId: null };
  assert.equal(parseSettlementEvidenceList([v]).length, 1);
  assert.throws(() => parseSettlementEvidenceList([{ ...v, kind: "handover_attachment" }]));
  assert.equal("path" in parseSettlementEvidenceList([{ ...v, path: "/private" }])[0], false);
});

test("E04: attach returns the stable existing evidence identity on duplicate-source success", async () => {
  const out = await attachEvidence(session, { ...target, requestId: id, expectedRevision: "2", evidenceId: id, source: { kind: "settlement_upload", completedUploadId: id } },
    stub([{ status: "saved", settlementId: id, lineId: id, evidenceId: id, assetId: id, revision: "2", draftVersion: 1, replayed: false }]));
  assert.ok(out.ok); assert.equal(out.evidenceId, id); assert.equal(out.assetId, id);
});

test("LPQ-75 MGT-168-AC3: handover re-attach maps restored identity and replay without using the proposed ID", async () => {
  const existingId = "10000000-0000-4000-8000-000000000002";
  for (const replayed of [false, true]) {
    const out = await attachEvidence({ ...session, role: "admin" }, {
      ...target, requestId: id, expectedRevision: "3", evidenceId: id,
      source: { kind: "handover_attachment", recordId: id, versionId: id, attachmentId: id },
    }, stub([{ status: "saved", settlementId: id, lineId: id, evidenceId: existingId, assetId: existingId, revision: 4, draftVersion: 1, replayed }]));
    assert.ok(out.ok); assert.equal(out.evidenceId, existingId); assert.equal(out.assetId, existingId);
    assert.equal(out.revision, "4"); assert.equal(out.replayed, replayed);
  }
});

test("E11: reset awaits original handover admission before any private or parent lock", async () => {
  const previous = process.env.DEMO_MODE; process.env.DEMO_MODE = "true";
  const calls: string[] = [];
  let release!: () => void;
  const admission = new Promise<void>(resolve => { release = resolve; });
  const reset = captureHandoverBeforeDemoReset({ query: async (sql: string) => {
    calls.push(sql);
    if (calls.length === 1) await admission;
    return { rows: [{ present: true }] };
  } } as never);
  try {
    await Promise.resolve();
    assert.deepEqual(calls, ["LOCK TABLE public.platform_settings IN SHARE ROW EXCLUSIVE MODE"]);
    release(); await reset;
    assert.equal(calls[1], "LOCK TABLE public.platform_settings IN EXCLUSIVE MODE");
    assert.equal(calls.filter(q => q.startsWith("LOCK TABLE app.")).length, 1);
    const locks = calls.filter(q => q.startsWith("LOCK TABLE app.deposit_settlement_records"));
    assert.equal(locks.length, 1);
    for (const table of ["deposit_settlement_versions", "deposit_settlement_lines", "deposit_settlement_evidence", "b011_evidence_assets", "b011_settlement_upload_intents", "handover_records", "handover_versions", "handover_attachments"]) assert.ok(locks[0].includes(`app.${table}`));
    // MGT-236: what a settlement counted in the owner's report is locked with it and deleted before it.
    assert.ok(locks[0].includes("app.deposit_report_entries"));
    assert.ok(calls.indexOf("DELETE FROM app.deposit_report_entries") < calls.indexOf("DELETE FROM app.deposit_settlement_records"));
    assert.ok(calls.includes("DELETE FROM app.deposit_report_entries"));
    assert.ok(!calls.includes("LOCK TABLE public.platform_settings IN ACCESS EXCLUSIVE MODE"));
  } finally {
    release(); await reset;
    if (previous === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = previous;
  }
});

test("LPQ-69 MGT-107-AC7: slow storage holds no transaction and final refusal cannot report success", async () => {
  let active = false, transactions = 0;
  const transaction = (async (_: unknown, fn: (c: unknown) => Promise<unknown>) => {
    assert.equal(active, false); active = true; transactions++;
    try { return await fn({ query: async (sql: string) => {
      if (sql.includes("b011_evidence_bytes")) {
        if (transactions === 2) throw new Error("Upload unavailable");
        return { rows: [{ result: meta }] };
      }
      return { rows: [] };
    } }); } finally { active = false; }
  }) as never;
  await assert.rejects(uploadSettlementEvidenceBytes(session, target, bytes, { transaction, seal: async () => {
    assert.equal(active, false, "storage must run after COMMIT");
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(active, false);
  } }), /Upload unavailable/);
  assert.equal(transactions, 2);
});

test("LPQ-69 MGT-107-AC7: receive/storage deadline aborts and never seals DB state later", async () => {
  for (const phase of ["receive", "storage"] as const) {
    const s = stub([meta, { ...meta, sha256: hash }]);
    let release!: () => void, signal: AbortSignal | undefined;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let storageCalls = 0;
    const receive = async (abort: AbortSignal) => { signal = abort; if (phase === "receive") await pending; return bytes; };
    await assert.rejects(uploadSettlementEvidenceBytes(session, target, receive, { ...s, deadlineMs: 10, seal: async (_p, _b, _m, _h, abort) => {
      storageCalls++; signal = abort; if (phase === "storage") await pending;
    } }), { message: "errors.photoStorage" });
    assert.equal(signal?.aborted, true);
    release(); await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(s.calls.filter(c => c.sql.includes("b011_evidence_bytes")).length, 1);
    assert.equal(storageCalls, phase === "receive" ? 0 : 1);
  }
});
test("LPQ-69 OWN-22/TEN-48: parser accepts redacted evidence and never restores private fields", async () => {
  const { parseSettlementEvidenceList } = await import("./deposit-settlement-evidence");
  const v = { evidenceId: id, assetId: id, originLineId: id, createdAt: "2026-11-25T00:00:00Z", kind: "handover_attachment", fileName: "x.pdf", mime: "application/pdf", size: 9 };
  assert.deepEqual(parseSettlementEvidenceList([v], false), [v]);
  const privateFields = { createdBy: id, handoverRecordId: id, handoverVersionId: id, handoverAttachmentId: id };
  assert.deepEqual(parseSettlementEvidenceList([{ ...v, ...privateFields }], false), [v]);
  assert.throws(() => parseSettlementEvidenceList([v], true));
});

test("LPQ-69 OWN-22/TEN-48: GET runs without a transaction; revocation during GET denies", async () => {
  let active = false, revoked = false, transactions = 0;
  const queries: string[] = [];
  const transaction = (async (_: unknown, fn: (c: unknown) => Promise<unknown>) => {
    active = true; transactions++;
    try { return await fn({ query: async (sql: string) => {
      queries.push(sql);
      return { rows: [{ result: sql.includes("b011_evidence_read") ? (revoked ? null : { ...meta, sha256: hash }) : null }] };
    } }); } finally { active = false; }
  }) as never;
  await assert.rejects(openSettlementEvidence(session, { ...target, evidenceId: id, versionNo: 1 }, { transaction, read: async () => {
    assert.equal(active, false, "storage GET must hold no transaction");
    revoked = true; return bytes;
  } }), /errors.forbidden/);
  assert.equal(transactions, 2);
  assert.equal(queries.filter(q => q === "SET LOCAL statement_timeout = '5s'").length, 2);
  assert.equal(queries.filter(q => q === "SET LOCAL idle_in_transaction_session_timeout = '5s'").length, 2);
});

test("LPQ-69 OWN-22/TEN-48: GET deadline aborts and late bytes never reauthorize", async () => {
  const s = stub([{ ...meta, sha256: hash }, { ...meta, sha256: hash }]);
  let signal: AbortSignal | undefined, release!: (b: Uint8Array) => void;
  await assert.rejects(openSettlementEvidence(session, { ...target, evidenceId: id, versionNo: 1 }, {
    ...s, deadlineMs: 5, read: async (_, abort) => { signal = abort; return new Promise(resolve => { release = resolve; }); }
  }), /errors.photoStorage/);
  assert.equal(signal?.aborted, true);
  release(bytes); await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.calls.filter(c => c.sql.includes("b011_evidence_read")).length, 1);
});

test("LPQ-69 OWN-22/TEN-48: verified bytes return only after matching reauthorization", async () => {
  const form = { ...target, evidenceId: id, versionNo: 1 };
  const descriptor = { ...meta, sha256: hash };
  const ok = await openSettlementEvidence(session, form, { ...stub([descriptor, descriptor]), read: async () => bytes });
  assert.deepEqual(ok, { bytes, mime: meta.mime, fileName: meta.fileName });
  const corrupt = stub([descriptor, descriptor]);
  await assert.rejects(openSettlementEvidence(session, form, { ...corrupt, read: async () => Buffer.from("%PDF-fake") }), /errors.photoStorage/);
  assert.equal(corrupt.calls.filter(c => c.sql.includes("b011_evidence_read")).length, 1);
  await assert.rejects(openSettlementEvidence(session, form, { ...stub([descriptor, { ...descriptor, fileName: "changed.pdf" }]), read: async () => bytes }), /errors.forbidden/);
});

test('MGT-168-AC3 changeEvidence validates and carries the session-scoped detach/restore contract',async()=>{
 for(const op of ['detach_evidence','restore_evidence'] as const){
  const s=stub([{status:'saved',settlementId:id,lineId:id,evidenceId:id,assetId:id,revision:3,draftVersion:1,replayed:false}]);
  const r=await changeEvidence(session,{...target,evidenceId:id,requestId:id,expectedRevision:'2',op},s);
  assert.equal(r.ok,true);assert.match(s.calls.at(-1)!.sql,/app.b011_change_evidence/);
  assert.deepEqual(s.calls.at(-1)!.args,[id,id,'live',id,id,id,id,'2',id,id,op]);
 }
 const s=stub([]);assert.deepEqual(await changeEvidence(session,{...target,evidenceId:'bad',requestId:id,expectedRevision:'2',op:'detach_evidence'},s),{ok:false,reason:'invalid'});assert.deepEqual(s.calls,[]);
});
