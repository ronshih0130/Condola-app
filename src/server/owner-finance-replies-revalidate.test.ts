import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import type { RecordReportReplyInput } from "./owner-finance-replies";

function load<T>(path: string, mocks: Record<string, unknown>): T {
  const { outputText } = ts.transpileModule(readFileSync(path, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function("require", "exports", outputText)((name: string) => {
    assert.ok(name in mocks, `unmocked import ${name}`);
    return mocks[name];
  }, exports);
  return exports as T;
}

const session = {
  kind: "owner", orgId: "00000000-0000-4000-8000-000000000001",
  userId: "00000000-0000-4000-8000-000000000002", sessionId: "00000000-0000-4000-8000-000000000003",
  environment: "sandbox",
};
const confirm = {
  statementId: "00000000-0000-4000-8000-000000000004", requestId: "00000000-0000-4000-8000-000000000005",
  versionId: null, kind: "confirm", body: null,
} satisfies RecordReportReplyInput;
const dispute = {
  ...confirm, versionId: "00000000-0000-4000-8000-000000000006", kind: "dispute", body: "Question",
} satisfies RecordReportReplyInput;
const unavailable = { state: "unavailable" as const };
const replyId = "00000000-0000-4000-8000-000000000007";
const recorded = (input: RecordReportReplyInput) => ({ state: "recorded", replyId,
  statementId: input.statementId, versionId: input.versionId, kind: input.kind });

test("OWN-03 / J7.6: recorded result reports the exact statement, version and kind accepted by the reply RPC", async () => {
  const calls: unknown[][] = [];
  const client = {
    async query(sql: string, args: unknown[]) {
      if (sql.includes("public.platform_settings")) {
        return { rows: [{ value: { enabled: true, allowed_org_ids: [session.orgId] }, feature_flags: { owner_report_replies: true } }] };
      }
      if (sql.includes("public.auth_sessions")) return { rowCount: 1 };
      assert.match(sql, /SELECT app\.b022_record_report_reply/);
      calls.push(args);
      return { rows: [{ id: replyId }] };
    },
  };
  const { recordReportReply } = load<{
    recordReportReply: (actor: typeof session, input: RecordReportReplyInput) => Promise<unknown>;
  }>("src/server/owner-finance-replies.ts", {
    "@/server/b017-custom-role-governance": {
      guardEffectiveSession: async () => session,
      withEffectiveAuthority: async (_client: unknown, _actor: unknown, _permission: string, run: () => unknown) => run(),
    },
    "./db": { tx: async (_user: string, run: (db: typeof client) => unknown) => run(client) },
    "./repair-rules": { isUuid: () => true },
  });
  for (const input of [confirm, dispute]) {
    assert.deepEqual(await recordReportReply(session, input), recorded(input));
    assert.deepEqual(calls.at(-1), [input.statementId, input.versionId, input.requestId, input.kind, input.body]);
  }
});

function actionHarness(write: (input: RecordReportReplyInput) => Promise<unknown>) {
  const calls: Array<[path: string, type?: "page" | "layout"]> = [];
  const { recordReportReplyAction } = load<typeof import("./owner-finance-replies-actions")>(
    "src/server/owner-finance-replies-actions.ts", {
      "next/cache": { revalidatePath: (...args: typeof calls[number]) => calls.push(args) },
      "@/server/b017-custom-role-governance": { guardEffectiveSession: async () => session },
      "./consent-gate": { requireCurrentConsent: async () => {} },
      "./session": { getSession: async () => session },
      "./owner-finance-replies": { recordReportReply: async (_actor: unknown, input: RecordReportReplyInput) => write(input) },
    },
  );
  return { recordReportReplyAction, calls };
}

test("OWN-03 / J7.6: successful confirmation and dispute revalidate exactly the three statement pages", async () => {
  for (const input of [confirm, dispute]) {
    const h = actionHarness(async submitted => {
      assert.equal(h.calls.length, 0);
      assert.deepEqual(submitted, input);
      return recorded(submitted);
    });
    assert.deepEqual(await h.recordReportReplyAction(input), recorded(input));
    assert.deepEqual(h.calls, [["/o/statements"], ["/o/statements/[id]", "page"], ["/m/statements/[id]", "page"]]);
  }
});

test("OWN-03 / J7.6: unavailable and thrown writes do not revalidate", async () => {
  const rejected = actionHarness(async () => unavailable);
  assert.deepEqual(await rejected.recordReportReplyAction(confirm), unavailable);
  assert.deepEqual(rejected.calls, []);
  const failed = actionHarness(async () => { throw Error("write failed"); });
  await assert.rejects(failed.recordReportReplyAction(confirm), /write failed/);
  assert.deepEqual(failed.calls, []);
});
