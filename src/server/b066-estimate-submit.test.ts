import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createEstimateSubmitter, persistDraft, restoreDraft, type EstimateDraft } from "../components/v3/vendor/vendor-estimate-controller";
import { parseCaseEstimate, parseManagerEstimateRows, parseVendorEstimateView } from "../lib/b066-estimate";
import { assertDecision } from "./repair-approval-rules";
import { cleanVendorName } from "./repair-rules";

// B-066 Codex code r1 fixes. SHOULD 1: an edited retry never discards the vendor's correction (VEN-19-AC2, AC4).
// SHOULD 2: decoder limits count characters as the writers and PostgreSQL do (VEN-19-AC7, VEN-19-AC11, MGT-123-AC6).

/** A fake of the B-026 writer's request-id semantics: a known id replays its stored result for the identical
 * payload and is a conflict for any other payload; the expected head must be the current head. */
function fakeWriter() {
  const stored = new Map<string, { payload: string; status: number; body: Record<string, unknown> }>();
  const versions: { id: string; amountMinor: string; workScope: string }[] = [];
  let head: string | null = null;
  let loseNext = false;
  const calls: Record<string, unknown>[] = [];
  const fetch = async (_input: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push(body);
    const payload = JSON.stringify({ ...body, requestId: undefined });
    const known = stored.get(String(body.requestId));
    let answer: { status: number; body: Record<string, unknown> };
    if (known) answer = known.payload === payload ? known : { status: 409, body: { status: "rejected_conflict" } };
    else {
      if (body.expectedHeadId !== head) answer = { status: 409, body: { status: "rejected_conflict" } };
      else {
        const id = `00000000-0000-4000-8000-${String(versions.length + 1).padStart(12, "0")}`;
        versions.push({ id, amountMinor: String(body.amountMinor), workScope: String(body.workScope) });
        head = id;
        answer = { status: 200, body: { status: "recorded", version_id: id } };
      }
      stored.set(String(body.requestId), { payload, ...answer });
    }
    if (loseNext) { loseNext = false; throw new TypeError("network: the response was lost after commit"); }
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  };
  return { fetch, calls, versions, loseNextResponse() { loseNext = true; }, get head() { return head; }, set head(value) { head = value; } };
}
let ids = 0;
const submitter = (writer: ReturnType<typeof fakeWriter>, headId: string | null = null) => createEstimateSubmitter({ fetch: writer.fetch,
  token: "synthetic", currency: "TWD", minorUnit: 2, headId, firstRequestId: "first-request", newId: () => `request-${++ids}` });
const d4800: EstimateDraft = { amountMinor: "480000", workScope: "更換止水墊片" };
const d7600: EstimateDraft = { amountMinor: "760000", workScope: "更換止水墊片" };

test("Codex repro: 4800 commits but its response is lost; the vendor edits to 7600 and retries; both are kept, nothing is discarded", async () => {
  const writer = fakeWriter();
  const s = submitter(writer);
  writer.loseNextResponse();
  assert.equal(await s.submit(d4800), "failed", "unknown outcome: the page keeps the draft and offers 再試一次");
  assert.deepEqual(s.pending?.draft, d4800);
  assert.equal(await s.submit(d7600), "recorded", "the correction is stored, not redirected away");
  assert.deepEqual(writer.calls.map(c => [c.requestId, c.amountMinor, c.expectedHeadId]), [
    ["first-request", "480000", null], // the original
    ["first-request", "480000", null], // reconciled with its exact payload and id: the stored result replays
    ["request-1", "760000", writer.versions[0].id], // the edit: a new id, on top of the original's version
  ]);
  assert.deepEqual(writer.versions.map(v => v.amountMinor), ["480000", "760000"]);
  assert.equal(s.pending, null);
});

test("an unchanged retry replays the exact original payload under the same request id, once per attempt", async () => {
  const writer = fakeWriter();
  const s = submitter(writer);
  writer.loseNextResponse();
  assert.equal(await s.submit(d4800), "failed");
  assert.equal(await s.submit(d4800), "recorded");
  assert.deepEqual(writer.calls.map(c => [c.requestId, c.amountMinor]), [["first-request", "480000"], ["first-request", "480000"]]);
  assert.equal(JSON.stringify(writer.calls[0]), JSON.stringify(writer.calls[1]), "byte-identical replay");
  assert.equal(writer.versions.length, 1);
});

test("an edit while still offline is never sent as new; once the writer answers, the original is settled first and the edit is the next version", async () => {
  const writer = fakeWriter();
  const offline = createEstimateSubmitter({ fetch: async () => { throw new TypeError("offline"); }, token: "synthetic", currency: "TWD",
    minorUnit: 2, headId: null, firstRequestId: "first-request", newId: () => `request-${++ids}` });
  assert.equal(await offline.submit(d4800), "failed");
  assert.equal(await offline.submit(d7600), "failed", "still unknown: nothing is sent as a new submission yet");
  assert.deepEqual(offline.pending?.draft, d4800, "the original stays the one to reconcile");
  const online = submitter(writer);
  writer.loseNextResponse();
  assert.equal(await online.submit(d4800), "failed");
  assert.equal(await online.submit(d7600), "recorded");
  assert.deepEqual(writer.versions.map(v => v.amountMinor), ["480000", "760000"], "settling the original may store it; the edit is the next version");
});

test("a conflict (another version landed) or an invalid answer ends that request id; the draft is the caller's to keep", async () => {
  const writer = fakeWriter();
  writer.head = "00000000-0000-4000-8000-0000000000ff";
  const s = submitter(writer, null);
  assert.equal(await s.submit(d4800), "conflict", "stale expected head");
  assert.equal(s.pending, null);
  const invalid = createEstimateSubmitter({ fetch: async () => new Response(JSON.stringify({ status: "rejected_invalid" }), { status: 400 }),
    token: "synthetic", currency: "TWD", minorUnit: 2, headId: null, firstRequestId: "first-request", newId: () => `request-${++ids}` });
  assert.equal(await invalid.submit(d4800), "invalid");
  assert.equal(invalid.pending, null, "the next submission gets a new id, so it is never a changed-payload replay");
  const busy = createEstimateSubmitter({ fetch: async () => new Response(JSON.stringify({ status: "busy", retryable: true }), { status: 503 }),
    token: "synthetic", currency: "TWD", minorUnit: 2, headId: null, firstRequestId: "first-request", newId: () => `request-${++ids}` });
  assert.equal(await busy.submit(d4800), "failed");
  assert.deepEqual(busy.pending?.requestId, "first-request", "busy is an unknown outcome: replay the same id");
});

test("an edit whose original reconciles as a conflict reports the conflict and does not send the edit", async () => {
  const sent: string[] = [];
  const s = createEstimateSubmitter({ fetch: async (_input, init) => {
    sent.push(String((JSON.parse(String(init.body)) as { requestId: string }).requestId));
    if (sent.length === 1) throw new TypeError("network: lost");
    return new Response(JSON.stringify({ status: "rejected_conflict" }), { status: 409 });
  }, token: "synthetic", currency: "TWD", minorUnit: 2, headId: null, firstRequestId: "first-request", newId: () => `request-${++ids}` });
  assert.equal(await s.submit(d4800), "failed");
  assert.equal(await s.submit(d7600), "conflict", "the page keeps the 7600 draft and reloads for the current head");
  assert.deepEqual(sent, ["first-request", "first-request"], "the edit is not sent against a stale head");
  assert.equal(s.pending, null);
});

test("a submit while one is in flight is refused (no second write)", async () => {
  let release!: () => void;
  const s = createEstimateSubmitter({ fetch: () => new Promise(resolve => { release = () => resolve(new Response(JSON.stringify({ status: "recorded", version_id: "v" }), { status: 200 })); }),
    token: "synthetic", currency: "TWD", minorUnit: 2, headId: null, firstRequestId: "first-request" });
  const first = s.submit(d4800);
  assert.equal(await s.submit(d7600), "busy");
  release();
  assert.equal(await first, "recorded");
});

test("a conflict reload keeps the typed draft for this page only; unavailable storage means no reload", () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } };
  assert.equal(persistDraft(storage, "/v/a/estimate", { amount: "7,600", scope: "更換止水墊片" }), true);
  assert.equal(restoreDraft(storage, "/v/b/estimate"), null, "another job never receives it");
  assert.equal(persistDraft(storage, "/v/a/estimate", { amount: "7,600", scope: "更換止水墊片" }), true);
  assert.deepEqual(restoreDraft(storage, "/v/a/estimate"), { amount: "7,600", scope: "更換止水墊片" });
  assert.equal(restoreDraft(storage, "/v/a/estimate"), null, "read once");
  const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => { throw new Error("blocked"); } };
  assert.equal(persistDraft(broken, "/v/a/estimate", { amount: "1", scope: "x" }), false);
  assert.equal(persistDraft(null, "/v/a/estimate", { amount: "1", scope: "x" }), false);
  assert.equal(restoreDraft(broken, "/v/a/estimate"), null);
  store.set("b066-estimate-draft", "{not json");
  assert.equal(restoreDraft(storage, "/v/a/estimate"), null);
});

test("the compose view submits only through the submitter and reloads on a conflict only after the draft is kept", () => {
  const source = readFileSync("src/components/v3/vendor/vendor-estimate.tsx", "utf8");
  assert.doesNotMatch(source, /fetch\("\/api\/vendor-estimate"/, "no direct writer call that could rebuild a payload under an old id");
  assert.match(source, /if \(result === "recorded"\) \{ window\.location\.assign\(page\); return; \}/);
  assert.match(source, /if \(result === "conflict" && persistDraft\(session\(\), window\.location\.pathname, \{ amount, scope \}\)\) \{\n\s*window\.location\.assign\(`\$\{page\}\?compose=1`\);/);
  assert.equal((source.match(/window\.location\.assign/g) ?? []).length, 2);
});

// ---- SHOULD 2: character counts ----
const astral = "𠮷"; // one code point, two UTF-16 units
const UUID1 = "00000000-0000-4000-8000-000000000001", UUID2 = "00000000-0000-4000-8000-000000000002";
const row = { versionId: UUID1, versionNo: "1", jobVersionNo: "1", vendorJobId: UUID2, vendorName: "陳師傅", amountMinor: "760000", currency: "TWD",
  minorUnit: 2, workScope: "更換止水墊片", isCurrent: true, state: "pending_approval", photos: [], submittedAt: "2026-11-19T07:05:00+00:00", timezone: "Asia/Taipei" };
const caseRow = { jobVersionNo: "1", isCurrent: true, state: "rejected", amountMinor: "760000", currency: "TWD", minorUnit: 2,
  submittedAt: "2026-11-19T07:05:00+00:00", timezone: "Asia/Taipei", returnReason: "R", workAllowed: false };
const view = (version: Record<string, unknown>) => ({ headId: UUID1, currency: "TWD", minorUnit: 2, photos: [], timezone: "Asia/Taipei",
  versions: [{ jobVersionNo: "1", amountMinor: "760000", currency: "TWD", minorUnit: 2, workScope: "x", submittedAt: "2026-11-19T07:05:00+00:00",
    isCurrent: true, state: "rejected", returnReason: "R", ...version }] });

test("vendor name: exactly 80 characters with an astral one is accepted by the writer and the reader; 81 is refused by both", () => {
  const at = "陳".repeat(79) + astral, over = "陳".repeat(80) + astral;
  assert.equal(at.length, 81, "81 UTF-16 units");
  assert.equal(cleanVendorName(at), at);
  assert.equal(parseManagerEstimateRows([{ ...row, vendorName: at }])[0].vendorName, at);
  assert.throws(() => cleanVendorName(over));
  assert.throws(() => parseManagerEstimateRows([{ ...row, vendorName: over }]));
});

test("return reason: exactly 4000 characters with an astral one is accepted by assertDecision and both readers; 4001 by none", () => {
  const at = "退".repeat(3999) + astral, over = "退".repeat(4000) + astral;
  assert.doesNotThrow(() => assertDecision({ decision: "rejected", reason: at }));
  assert.equal(parseCaseEstimate({ ...caseRow, returnReason: at })?.returnReason, at);
  assert.equal(parseVendorEstimateView(view({ returnReason: at })).versions[0].returnReason, at);
  assert.throws(() => assertDecision({ decision: "rejected", reason: over }));
  assert.throws(() => parseCaseEstimate({ ...caseRow, returnReason: over }));
  assert.throws(() => parseVendorEstimateView(view({ returnReason: over })));
  // The writer counts the trimmed text; surrounding spaces it accepted never make the reader fail.
  assert.doesNotThrow(() => assertDecision({ decision: "rejected", reason: ` ${at} ` }));
  assert.equal(parseCaseEstimate({ ...caseRow, returnReason: ` ${at} ` })?.returnReason, ` ${at} `);
});

test("work scope: exactly 8000 characters with an astral one is accepted; 8001 is refused", () => {
  const at = "修".repeat(7999) + astral, over = "修".repeat(8000) + astral;
  assert.equal(parseVendorEstimateView(view({ workScope: at, state: "pending_approval", returnReason: null })).versions[0].workScope, at);
  assert.equal(parseManagerEstimateRows([{ ...row, workScope: at }])[0].workScope, at);
  assert.throws(() => parseVendorEstimateView(view({ workScope: over, state: "pending_approval", returnReason: null })));
  assert.throws(() => parseManagerEstimateRows([{ ...row, workScope: over }]));
});
