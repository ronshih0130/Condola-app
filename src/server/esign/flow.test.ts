import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { PNG } from "pngjs";
import { PDFDocument } from "pdf-lib";
import { buildStoredConsent } from "../consent";
import type { Session } from "../types";
import { EsignDenied, EsignUnavailable, esignEnabled, management, requireManagement } from "./access";
import { mapDbError } from "../errors";
import { EsignFlow, type Command } from "./flow";
import { emailCode, matchesEmailCode } from "./email";
import { signaturePng } from "./evidence";
import { contractVersionDigest } from "./document";
import type { Connection } from "./repo";
import { requireReviewDelivery, type ReviewBinding } from "./review";
import { esignUi } from "../../i18n/lanes/esign";

const session: Session = {
  userId: "20000000-0000-4000-8000-000000000001", orgId: "10000000-0000-4000-8000-000000000001",
  liveOrgId: "10000000-0000-4000-8000-000000000001", sessionId: "synthetic-session",
  kind: "staff", role: "admin", locale: "zh-TW", calendar: "gregorian", environment: "live",
  leaseId: null, email: "admin@example.com", name: "Synthetic", consent: buildStoredConsent("reconsent"),
};
const id = "30000000-0000-4000-8000-000000000001";
const deniedFor = (reason: string) => (error: unknown) => error instanceof EsignDenied && error.reason === reason && error.key === "errors.forbidden";
const commands: Command[] = [
  { type: "create", leaseId: id, pdf: new Uint8Array(), ownerId: id, tenantId: id,
    ownerDocument: false, tenantDocument: false, order: "parallel", deadline: "" },
  ...(["consent", "object", "email", "review"] as const).map((type) => ({ type, caseId: id, versionId: id })),
  { type: "confirm", caseId: id, versionId: id, response: "" },
  { type: "void", caseId: id, versionId: id, reason: "" },
  { type: "replace", caseId: id, versionId: id, body: "", deadline: "" },
  { type: "document", caseId: id, versionId: id, signerId: id, documentType: "passport" },
  { type: "sign", caseId: id, versionId: id, strokes: [], digest: "", ip: "", userAgent: "" },
];

test("default flag is false; every action operation and read stops before SQL/mail", async () => {
  const before = process.env.ESIGN_ENABLED;
  try {
    delete process.env.ESIGN_ENABLED;
    assert.equal(esignEnabled(), false);
    process.env.ESIGN_ENABLED = "TRUE";
    assert.equal(esignEnabled(), false);
    let calls = 0;
    const flow = new EsignFlow({ enabled: () => false, run: async () => { calls++; throw new Error("SQL"); } });
    for (const command of commands) await assert.rejects(flow.execute(session, command), EsignUnavailable);
    await assert.rejects(flow.list(session, id), EsignUnavailable);
    await assert.rejects(flow.pdf(session, id, id, false), EsignUnavailable);
    assert.equal(calls, 0);
    await assert.rejects(flow.execute({ ...session, consent: null }, commands[0]), deniedFor("consent"));
  } finally {
    if (before === undefined) delete process.env.ESIGN_ENABLED;
    else process.env.ESIGN_ENABLED = before;
  }
});

test("management matrix and stale membership cannot create a case", async () => {
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) {
    const actor = { ...session, role };
    assert.equal(management(actor), role === "admin" || role === "manager");
    if (role === "admin" || role === "manager") requireManagement(actor);
    else assert.throws(() => requireManagement(actor), EsignDenied);
    if (role !== "admin") assert.throws(() => requireManagement(actor, true), EsignDenied);
  }
  assert.throws(() => requireManagement({ ...session, kind: "owner" }), EsignDenied);
  const flow = new EsignFlow({ enabled: () => true, run: async (_id, work) => work({
    query: (async () => ({ rows: [], rowCount: 0 })) as never,
  }) });
  await assert.rejects(flow.execute(session, commands[0]), deniedFor("Membership changed"));
  await assert.rejects(flow.execute({ ...session, role: "accountant" }, commands[0]), EsignDenied);
  await assert.rejects(flow.execute({ ...session, kind: "tenant", role: null }, commands[0]), EsignDenied);
});

test("typed e-sign denials survive transaction mapping with safe public keys", () => {
  const unavailable = new EsignUnavailable("internal fixture detail");
  const denied = new EsignDenied("internal fixture detail");
  assert.equal(mapDbError(unavailable), unavailable);
  assert.equal(mapDbError(denied), denied);
  assert.equal(unavailable.key, "errors.notFound");
  assert.equal(denied.key, "errors.forbidden");
  assert.equal(unavailable.message, "errors.notFound");
  assert.equal(denied.message, "errors.forbidden");
});

test("Email codes bind every challenge dimension and do not contain the secret", async () => {
  const secret = "synthetic-only-secret-material-32-bytes";
  const input = { caseId: "case", versionId: "version", signerId: "signer", email: "person@example.com", issuedAt: "2026-10-26T12:00:00Z" };
  const code = await emailCode(input, secret);
  assert.match(code, /^[a-f0-9]{32}$/);
  assert.equal(code, await emailCode(input, secret));
  for (const key of Object.keys(input) as (keyof typeof input)[]) {
    assert.notEqual(code, await emailCode({ ...input, [key]: input[key] + "other" }, secret));
  }
  assert.equal(await matchesEmailCode(code, code), true);
  assert.equal(await matchesEmailCode(code, "wrong"), false);
  await assert.rejects(emailCode(input, ""), /32 bytes/);
});

test("server raster accepts handwriting and rejects empty/out-of-bounds/resource abuse", () => {
  const strokes = [[{ x: 4, y: 4 }, { x: 20, y: 30 }, { x: 50, y: 10 }]];
  const bytes = signaturePng(strokes);
  const decoded = PNG.sync.read(Buffer.from(bytes));
  assert.equal(decoded.width, 721);
  assert.equal(decoded.height, 241);
  assert.ok(decoded.data.some((value, i) => i % 4 === 3 && value === 255));
  assert.throws(() => signaturePng([]));
  assert.throws(() => signaturePng([[{ x: -1, y: 0 }, { x: 10, y: 10 }, { x: 30, y: 20 }]]));
  assert.throws(() => signaturePng(Array.from({ length: 101 }, () => strokes[0])));
});

test("all mounted entrypoints guard consent before flag, session and business access", () => {
  const paths = [
    "src/server/esign/actions.ts", "src/app/api/esign/[caseId]/[versionId]/route.ts",
    "src/app/m/leases/[id]/layout.tsx", "src/app/t/lease/layout.tsx",
    "src/app/o/leases/[id]/esign/page.tsx",
  ];
  for (const path of paths) {
    const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const functions = source.statements.filter(ts.isFunctionDeclaration)
      .filter((fn) => fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
    assert.ok(functions.length, path);
    for (const fn of functions) {
      const statements = fn.body!.statements;
      assert.match(statements[0].getText(source), /await requireCurrentConsent\(/, path);
      assert.match(statements[path.endsWith("/route.ts") ? 2 : 1].getText(source), /!esignEnabled\(\)/, path);
    }
  }
});

test("90-day purge entrypoints and their SQL functions never name e-sign tables", () => {
  const docs = readFileSync("src/server/id-docs.ts", "utf8");
  const body = docs.slice(docs.indexOf("export async function purgeDueIdDocuments("), docs.indexOf("export async function backfillIdWatermarks("));
  assert.doesNotMatch(body, /esign_/i);
  assert.doesNotMatch(readFileSync("id-purge-cron.mjs", "utf8"), /esign_/i);
  let found = 0;
  for (const file of readdirSync("supabase/migrations").filter((x) => x.endsWith(".sql"))) {
    const sql = readFileSync("supabase/migrations/" + file, "utf8");
    for (const match of sql.matchAll(/CREATE(?: OR REPLACE)? FUNCTION (?:public\.)?purge_due_identity_documents\([\s\S]*?\$\$;/gi)) {
      assert.doesNotMatch(match[0], /esign_/i, file); found++;
    }
  }
  assert.ok(found > 0);
});

test("mounted copy follows the lane's banned-word and guarantee rules", () => {
  const text = JSON.stringify(esignUi);
  for (const word of ["收租", "收款", "欠租", "已收", "入帳", "房東", "代收", "轉付", "統一編號", "含稅", "本公司", "事務所", "已驗證", "保證有效", "保證具法律效力"]) {
    assert.equal(text.includes(word), false, word);
  }
  assert.doesNotMatch(text, /guarantee(?:d|s)?\s+(?:to\s+be\s+)?(?:legally\s+binding|legal(?:ly)?\s+valid(?:ity)?)/i);
});

test("direct review submission requires complete, signer/version/digest-bound delivery", async () => {
  const signer: Session = { ...session, sessionId: id, kind: "tenant", role: null };
  const pdf = await PDFDocument.create();
  pdf.addPage();
  pdf.addPage();
  const bytes = Buffer.from(await pdf.save());
  const digest = await contractVersionDigest(bytes);
  const binding: ReviewBinding = { caseId: id, versionId: id, signerId: signer.userId, digest };
  const deliveries: { actorId: string; payload: ReviewBinding & { page: number | null } }[] = [];
  let stateDigest = digest;
  let lockPhase = 0;
  let ancestryPhase = 0;
  let activeAdmissions = 0;
  let authorizedLoads = 0;
  const c: Connection = {
    query: (async (sql: string, params: unknown[] = []) => {
      // B001-S3a (S3A-R01): the legacy flow first confirms this is not a 3.0 org or a 3.0 version.
      if (sql.startsWith("SELECT app.org_brand_v3_effective")) return { rows: [{ v3: false }], rowCount: 1 };
      if (sql.startsWith("SELECT v.state->>'v3' AS v3")) return { rows: [{ v3: null }], rowCount: 1 };
      if (sql.startsWith("SELECT id FROM organizations")) {
        assert.match(sql, /FOR SHARE/);
        assert.deepEqual(params, [signer.orgId, signer.environment, signer.liveOrgId]);
        return { rows: [{ id: signer.orgId }], rowCount: 1 };
      }
      if (sql.startsWith("SELECT ec.lease_id::text FROM organizations")) {
        assert.ok(lockPhase === 0 || lockPhase === 4, "authorize before locks and reauthorize after them");
        assert.deepEqual(params, [signer.orgId, signer.environment, signer.liveOrgId, signer.kind, signer.role, id, signer.userId, id]);
        if (lockPhase === 0) lockPhase = 1;
        else { assert.ok(ancestryPhase === 0 || ancestryPhase === 8, "active ancestry and session checks finish before reauthorization"); if (ancestryPhase === 8) activeAdmissions++; ancestryPhase = 0; lockPhase = 0; authorizedLoads++; }
        return { rows: [{ lease_id: id }], rowCount: 1 };
      }
      if (sql.startsWith("SELECT property_id::text,unit_id::text,target_room_id::text FROM public.leases WHERE org_id=$1 AND id=$2")) {
        assert.equal(lockPhase, 1); assert.ok(ancestryPhase === 0 || ancestryPhase === 5); assert.deepEqual(params, [signer.orgId, id]);
        ancestryPhase = ancestryPhase === 0 ? 1 : 6;
        return { rows: [{ property_id: id, unit_id: id, target_room_id: null }], rowCount: 1 };
      }
      if (sql.startsWith('SELECT p.id::text AS "propertyId",u.id::text AS "unitId"')) {
        assert.equal(lockPhase, 1); assert.ok(ancestryPhase === 1 || ancestryPhase === 4); assert.deepEqual(params, [signer.orgId, id]);
        ancestryPhase = ancestryPhase === 1 ? 2 : 5;
        return { rows: [{ propertyId: id, unitId: id, roomId: null, propertyArchived: false, unitArchived: false, roomArchived: false, mode: "whole_unit" }], rowCount: 1 };
      }
      if (sql === "SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))") {
        assert.equal(lockPhase, 1); assert.ok(ancestryPhase === 2 || ancestryPhase === 3);
        assert.deepEqual(params, [`condola:record-archive:${signer.orgId}:${ancestryPhase === 2 ? "property" : "unit"}:${id}`]);
        ancestryPhase++; return { rows: [{}], rowCount: 1 };
      }
      if (sql.startsWith("SELECT 1 FROM public.organizations o") && sql.includes("JOIN public.auth_sessions a")) {
        assert.match(sql, /a\.revoked_at IS NULL AND a\.expires_at>clock_timestamp\(\)/);
        assert.match(sql, /NOT EXISTS[\s\S]*public\.org_members sm LEFT JOIN public\.organizations so/);
        assert.deepEqual(params, [signer.sessionId, signer.userId, signer.orgId, signer.liveOrgId, signer.environment, signer.kind, signer.role]);
        assert.ok((lockPhase === 1 && ancestryPhase === 6) || (lockPhase === 4 && ancestryPhase === 7), "session rechecked after ancestry and physical locks");
        ancestryPhase++; return { rows: [{}], rowCount: 1 };
      }
      if (sql.startsWith("SELECT property_id::text,unit_id::text,target_room_id::text FROM leases WHERE id=$1 AND org_id=$2 FOR UPDATE")) {
        assert.equal(lockPhase, 1);
        assert.ok(ancestryPhase === 0 || ancestryPhase === 7, "physical lease lock follows active ancestry and session check");
        assert.deepEqual(params, [id, signer.orgId]);
        lockPhase = 2;
        return { rows: [{ property_id: id, unit_id: id, target_room_id: null }], rowCount: 1 };
      }
      if (sql.startsWith("SELECT id FROM esign_cases")) {
        assert.equal(lockPhase, 2);
        assert.deepEqual(params, [id, signer.orgId, id]);
        lockPhase = 3;
        return { rows: [{ id }], rowCount: 1 };
      }
      if (sql.startsWith("SELECT id FROM esign_versions")) {
        assert.equal(lockPhase, 3);
        assert.deepEqual(params, [id, id]);
        lockPhase = 4;
        return { rows: [{ id }], rowCount: 1 };
      }
      if (sql.startsWith("SELECT state,final_pdf_bytes IS NOT NULL AS finished")) {
        return { rows: [{
          state: { documentDigest: stateDigest, signers: [{ id: signer.userId, role: "tenant", status: "pending_review" }] },
          finished: false,
        }], rowCount: 1 };
      }
      if (sql.startsWith("SELECT pdf_bytes AS file")) {
        assert.ok(lockPhase === 0 && authorizedLoads > 0, "a file is read after admission only"); assert.deepEqual(params, [id, id]);
        return { rows: [{ file: bytes }], rowCount: 1 };
      }
      if (sql.startsWith("SELECT 1 FROM org_members")) return { rows: [], rowCount: 0 };
      if (sql.includes("INSERT INTO esign_audit_events")) {
        assert.match(sql, /'review_delivery'/);
        deliveries.push({ actorId: signer.userId, payload: JSON.parse(params[2] as string) });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("SELECT payload FROM esign_audit_events")) {
        assert.match(sql, /actor_id=\$3/);
        assert.match(sql, /event_type='review_delivery'/);
        assert.match(sql, /payload @> \$4::jsonb/);
        const expected = JSON.parse(params[3] as string) as ReviewBinding;
        const rows = deliveries.filter((row) => row.actorId === params[2] &&
          row.payload.caseId === params[0] && row.payload.versionId === params[1] &&
          (Object.keys(expected) as (keyof ReviewBinding)[]).every((key) => row.payload[key] === expected[key]));
        return { rows, rowCount: rows.length };
      }
      throw new Error("Unexpected SQL: " + sql);
    }) as Connection["query"],
  };
  const flow = new EsignFlow({ enabled: () => true, run: async (_actor, work) => work(c) });
  const review: Command = { type: "review", caseId: id, versionId: id };

  await assert.rejects(flow.execute(signer, review), deniedFor("Document delivery required before acknowledgement"));
  assert.equal(deliveries.length, 0);
  await assert.rejects(flow.pdf(signer, id, id, false, 3));
  assert.equal(deliveries.length, 0);

  await flow.pdf(signer, id, id, false, 1);
  await flow.pdf(signer, id, id, false, 1);
  await assert.rejects(flow.execute(signer, review), deniedFor("Document delivery required before acknowledgement"));
  await flow.pdf(signer, id, id, false, 2);
  await requireReviewDelivery(c, binding, 2);

  for (const key of Object.keys(binding) as (keyof ReviewBinding)[]) {
    await assert.rejects(requireReviewDelivery(c, { ...binding, [key]: binding[key] + "-other" }, 2), deniedFor("Document delivery required before acknowledgement"));
  }
  stateDigest = "0".repeat(64);
  await assert.rejects(flow.execute(signer, review), deniedFor("Document delivery required before acknowledgement"));
  const count = deliveries.length;
  await assert.rejects(flow.pdf(signer, id, id, false), deniedFor("Document digest mismatch"));
  assert.equal(deliveries.length, count);

  stateDigest = digest;
  deliveries.length = 0;
  await flow.pdf(signer, id, id, false);
  assert.equal(deliveries[0].payload.page, null);
  await requireReviewDelivery(c, binding, 2);
  assert.equal(lockPhase, 0);
  assert.equal(authorizedLoads, 9);
  assert.equal(activeAdmissions, 3);
});

test("1124b #326 shared signing lock stays bound-only; consent has its own current-party admission", async () => {
  const actor = { ...session, kind: "tenant" as const, role: null, sessionId: id };
  // A recording connection: no live database, credentials, or document reads.
  const statements: string[] = [];
  const c: Connection = {
    query: (async (sql: string) => {
      if (sql.startsWith("SELECT ec.lease_id::text FROM organizations")) {
        statements.push(sql);
        return { rowCount: 1, rows: [{ lease_id: id }] };
      }
      if (sql.startsWith("SELECT property_id::text")) {
        return { rowCount: 1, rows: [{ property_id: id, unit_id: id, target_room_id: null }] };
      }
      return { rowCount: 1, rows: [{ id }] };
    }) as Connection["query"],
  };
  const lock = await import("./lock");
  await lock.lockSigningCase(c, actor, id, id, true);
  assert.equal(statements.length, 2, "reauthorization is mandatory after the locks");
  for (const sql of statements) {
    assert.doesNotMatch(sql, /pendingSigners/, "shared signing lock must be bound-only");
    assert.match(sql, /s\.state->>'contactId'/);
    assert.match(sql, /brand_v3/);
    assert.match(sql, /lp\.lease_id=ec\.lease_id/);
    assert.match(sql, /po\.effective_to/);
  }
  statements.length = 0;
  await lock.lockSigningConsentCase(c, actor, id, id, true);
  assert.equal(statements.length, 2);
  for (const sql of statements) {
    assert.match(sql, /pendingSigners/);
    assert.match(sql, /v\.id=\$8::uuid/);
    assert.match(sql, /v\.sign_by > clock_timestamp\(\)/);
    assert.match(sql, /p->>'contactId'/);
  }
});

test("1124b #326 pending objection takes archive ancestry before signing locks; bound objection retains its path", async () => {
  const actor = { ...session, kind: "tenant" as const, role: null, sessionId: id };
  const lock = await import("./lock");
  for (const alreadyBound of [false, true]) {
    const statements: string[] = [];
    const c: Connection = {
      query: (async (sql: string) => {
        statements.push(sql);
        if (sql.startsWith("SELECT ec.lease_id::text FROM organizations"))
          return { rowCount: 1, rows: [{ lease_id: id }] };
        if (sql.startsWith("SELECT 1 FROM esign_signers s JOIN esign_versions v"))
          return { rowCount: alreadyBound ? 1 : 0, rows: alreadyBound ? [{}] : [] };
        if (sql.startsWith("SELECT property_id::text"))
          return { rowCount: 1, rows: [{ property_id: id, unit_id: id, target_room_id: null }] };
        if (sql.startsWith('SELECT p.id::text AS "propertyId"'))
          return { rowCount: 1, rows: [{ propertyId: id, unitId: id, roomId: null,
            propertyArchived: false, unitArchived: false, roomArchived: false, mode: "whole_unit" }] };
        return { rowCount: 1, rows: [{ id }] };
      }) as Connection["query"],
    };
    await lock.lockSigningConsentCase(c, actor, id, id, true, "if-unbound");
    const probe = statements.findIndex(s => s.startsWith("SELECT 1 FROM esign_signers s JOIN esign_versions v"));
    const ancestry = statements.findIndex(s => s.includes("pg_advisory_xact_lock_shared"));
    const lease = statements.findIndex(s => s.includes("FROM leases WHERE id=$1 AND org_id=$2 FOR UPDATE"));
    assert.ok(probe >= 0 && lease > probe);
    if (alreadyBound) assert.equal(ancestry, -1);
    else assert.ok(ancestry > probe && lease > ancestry, "archive ancestry precedes first lease/case lock");
  }
});

test("1124b #326 unavailable signer identity facts are an empty eligibility result", async () => {
  const { EsignFlowV3 } = await import("./v3");
  const flow = new EsignFlowV3({ enabled: () => true }) as unknown as {
    facts(c: Connection, orgId: string, userId: string): Promise<{loginEmail: string | null; lineLinked: boolean}>;
  };
  const connection: Connection = {
    query: (async () => ({ rowCount: 0, rows: [] })) as unknown as Connection["query"],
  };
  assert.deepEqual(await flow.facts(connection, session.orgId, session.userId), { loginEmail: null, lineLinked: false });
});

test("1124b #326 explicit v3 case path preserves typed OFF refusal after rollout pin and before case reads", async () => {
  const actor = { ...session, kind: "tenant" as const, role: null, sessionId: id };
  const lock = await import("./lock");
  for (const v3 of [false, null, "true"]) for (const consent of [false, true]) {
    const statements: string[] = [];
    const c: Connection = {
      query: (async (sql: string) => {
        statements.push(sql);
        if (sql.includes("AS v2") && sql.includes("AS v3"))
          return { rowCount: 1, rows: [{ v2: true, v3 }] };
        if (sql.includes("FROM organizations") && sql.includes("FOR SHARE"))
          return { rowCount: 1, rows: [{ id }] };
        return { rowCount: 1, rows: [{ id }] };
      }) as Connection["query"],
    };
    await assert.rejects(
      consent
        ? lock.lockSigningConsentCase(c, actor, id, id, true, false, true)
        : lock.lockSigningCase(c, actor, id, id, true, false, true),
      (error: unknown) => error instanceof EsignUnavailable && error.reason === "3.0 signing unavailable",
    );
    const pin = statements.findIndex(sql => sql.includes("FROM organizations") && sql.includes("FOR SHARE"));
    const flag = statements.findIndex(sql => sql.includes("AS v2") && sql.includes("AS v3"));
    assert.ok(pin >= 0 && flag > pin, "current rollout pin precedes typed v3 gate");
    assert.equal(statements.some(sql => /esign_cases|esign_versions|lease_parties/.test(sql)), false, "no case-specific read/lock on v3 OFF");
  }
});

test("S3A-R01 legacy command admission refusal is uniformly unavailable without further case operations", async () => {
  const signer: Session = { ...session, kind: "tenant", role: null, leaseId: id };
  const statements: string[] = [];
  const c: Connection = {
    query: (async (sql: string) => {
      statements.push(sql);
      if (sql.startsWith("SELECT id FROM organizations")) return { rowCount: 1, rows: [{ id: signer.orgId }] };
      if (sql.startsWith("SELECT ec.lease_id::text FROM organizations")) return { rowCount: 0, rows: [] };
      throw new Error("unexpected operation after denied admission");
    }) as Connection["query"],
  };
  const flow = new EsignFlow({ enabled: () => true, run: async (_actor, work) => work(c) });
  await assert.rejects(flow.execute(signer, { type: "review", caseId: id, versionId: id }),
    (error: unknown) => error instanceof EsignUnavailable && error.reason === "Signing context unavailable");
  assert.equal(statements.length, 2, "denial stops before further case operations");
});

test("legacy command admission does not classify a thrown database error as unavailable", async () => {
  const signer: Session = { ...session, kind: "tenant", role: null, leaseId: id };
  const failure = new Error("Signing context unavailable");
  const c: Connection = {
    query: (async (sql: string) => {
      if (sql.startsWith("SELECT id FROM organizations")) return { rowCount: 1, rows: [{ id: signer.orgId }] };
      throw failure;
    }) as Connection["query"],
  };
  const flow = new EsignFlow({ enabled: () => true, run: async (_actor, work) => work(c) });
  await assert.rejects(flow.execute(signer, { type: "review", caseId: id, versionId: id }),
    (error: unknown) => error === failure && !(error instanceof EsignUnavailable));
});
