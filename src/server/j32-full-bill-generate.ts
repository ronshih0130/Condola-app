import { createHash } from "node:crypto";
import { asService } from "./b109b-run-split";
import { validBillMonth } from "./b169-paths";
import { svc } from "./db";
import { logServerError } from "./errors";
import { requireFullBillSession } from "./j32-full-bill-preview";
import type { FullBillGenerateResult, FullBillOutcome, FullBillRequestRow } from "./j32-full-bill-view";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/** RFC 9562 UUIDv8: SHA-256 of a versioned, unambiguous tuple, with UUID version and variant bits set. */
export function fullBillRequestId(org: string, month: string, leaseId: string, digest: string): string {
  const bytes = createHash("sha256").update(JSON.stringify(["j32-full-bill-v1", org.toLowerCase(), month, leaseId.toLowerCase(), digest])).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

type WriterReply = { status?: string; reason?: string | null; replay?: boolean };
type Issue = (session: Session, month: string, row: FullBillRequestRow, requestId: string) => Promise<WriterReply>;
const issue = (s: Session, month: string, row: FullBillRequestRow, requestId: string, transaction: typeof svc): Promise<WriterReply> => transaction(s.userId, async client => {
  await client.query("SET LOCAL statement_timeout = '15s'");
  await client.query("SELECT set_config('app.active_org_id', $1, true), set_config('app.env', $2, true)", [s.orgId, s.environment]);
  return asService(client, async () => (await client.query<{ r: WriterReply }>(
    "SELECT app.j32_full_bill_issue($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::date,$8::text) AS r",
    [s.orgId, s.liveOrgId, s.environment, s.sessionId, requestId, row.leaseId, `${month}-01`, row.digest])).rows[0]?.r ?? {});
}, { isolation: "read committed" });

/** MGT-169-AC7: each eligible request has its own transaction, so one refusal cannot roll back other leases. */
export async function generateFullBills(input: Session, form: { month: unknown; rows: unknown }, deps: { issue?: Issue; transaction?: typeof svc } = {}): Promise<FullBillGenerateResult> {
  const session = await requireFullBillSession(input);
  const outcomes: FullBillOutcome[] = [];
  if (form && typeof form === "object" && validBillMonth(form.month) && /^2\d{3}-/.test(form.month) && Array.isArray(form.rows)) {
    const month = form.month;
    const seen = new Set<string>();
    for (const raw of form.rows.slice(0, 2000)) {
      if (!raw || typeof raw !== "object" || typeof raw.leaseId !== "string" || !isUuid(raw.leaseId)
        || typeof raw.digest !== "string" || !/^[0-9a-f]{64}$/.test(raw.digest)) continue;
      const leaseId = raw.leaseId.toLowerCase();
      if (seen.has(leaseId)) continue;
      seen.add(leaseId);
      const row = { leaseId, digest: raw.digest as string };
      try {
        const requestId = fullBillRequestId(session.orgId, month, leaseId, row.digest);
        const reply = await (deps.issue ? deps.issue(session, month, row, requestId) : issue(session, month, row, requestId, deps.transaction ?? svc));
        if (reply.status === "created") outcomes.push({ leaseId, status: reply.replay ? "replayed" : "issued" });
        else if (reply.status === "already_issued") outcomes.push({ leaseId, status: "already_issued" });
        else {
          const code = reply.status === "unsupported" ? reply.reason || "unsupported" : reply.status || "error";
          // Design (S2c copy): the user sees the generic line for codes without approved copy; keep the writer code findable.
          // Only a bounded identifier is logged, never ids or amounts.
          console.warn("j32_full_bill_generate refused", { code: /^[a-z_]{1,48}$/.test(code) ? code : "other" });
          outcomes.push({ leaseId, status: "failed", code });
        }
      } catch (error) {
        logServerError("j32_full_bill_generate", error);
        outcomes.push({ leaseId, status: "failed", code: "error" });
      }
    }
  }
  const failed = outcomes.filter(o => o.status === "failed").length;
  return { outcomes, totals: { generated: outcomes.length - failed, failed } };
}
