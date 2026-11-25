import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { parseEvidenceObject, prepareSettlementEvidenceUpload, uploadSettlementEvidenceBytes, openSettlementEvidence } from "./deposit-settlement-evidence";
import { attachEvidence } from "./deposit-settlement";
import { captureHandoverBeforeDemoReset } from "./handover-demo-reset";
import type { Session } from "./types";
const id = "10000000-0000-4000-8000-000000000001";
const session = { kind: "staff", role: "accountant", orgId: id, liveOrgId: id, sessionId: id, userId: id, environment: "live" } as Session;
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
    assert.match(calls[2], /^LOCK TABLE app\.handover_records,.* IN ACCESS EXCLUSIVE MODE$/);
    assert.ok(calls.findIndex(q => q.includes("LOCK TABLE app.deposit_settlement_evidence")) > 2);
    assert.ok(!calls.includes("LOCK TABLE public.platform_settings IN ACCESS EXCLUSIVE MODE"));
  } finally {
    release(); await reset;
    if (previous === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = previous;
  }
});
