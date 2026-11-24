import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { requireCurrentConsent } from "@/server/consent-gate";
import { PAPER_MAX_BYTES, paperContractAvailableFor, recordPaperContract3, stagePaperFile3, unstagePaperFile3 } from "@/server/paper-contract-v3";
import { readCappedJson } from "@/server/read-capped-json";
import { getSession } from "@/server/session";

// B001-S3b (MGT-158-AC5 / AC13): the paper dialog's writers. Order before any input read: consent → session →
// effective session (a custom-role denial → 404) → paper admission (PAPER_CONTRACT_V3_ENABLED, org paper_contract_v3,
// effective brand_v3; a failed lookup is OFF → 404). PUT stages one file (raw body ≤ 8 MiB, so the 8 MB limit is not eaten by multipart framing);
// POST unstages or records. No UI in this slice.
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
const notFound = () => new Response(null, { status: 404, headers });
const answer = (result: { ok: boolean; reason?: string }) => Response.json(result, { status: result.ok ? 200 : 409, headers });
const invalid = () => answer({ ok: false, reason: "invalid" });

async function admitted() {
  const session = await guardEffectiveSession(await getSession(), "leases.edit").catch(() => null);
  if (!session || !(await paperContractAvailableFor(session))) return null;
  return session;
}

export async function PUT(request: Request, context: { params: Promise<{ leaseId: string }> }) {
  const blocked = await requireCurrentConsent(undefined, "api");
  if (blocked) return blocked;
  const session = await admitted();
  if (!session) return notFound();
  const { leaseId } = await context.params;
  const requestId = request.headers.get("x-request-id") ?? "";
  let fileName: string;
  try { fileName = decodeURIComponent(request.headers.get("x-file-name") ?? ""); } catch { return invalid(); }
  const declared = Number(request.headers.get("content-length"));
  if (!Number.isInteger(declared) || declared < 1 || declared > PAPER_MAX_BYTES || !request.body) return invalid();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > PAPER_MAX_BYTES || size > declared) return invalid();
      chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
  if (size !== declared) return invalid();
  return answer(await stagePaperFile3(session, { requestId, leaseId, fileName, bytes: new Uint8Array(Buffer.concat(chunks, size)) }));
}

export async function POST(request: Request, context: { params: Promise<{ leaseId: string }> }) {
  const blocked = await requireCurrentConsent(undefined, "api");
  if (blocked) return blocked;
  const session = await admitted();
  if (!session) return notFound();
  const { leaseId } = await context.params;
  const body = await readCappedJson(request, 4096);
  if (!body.ok) return new Response(null, { status: body.status, headers });
  const v = body.value as Record<string, unknown> | null;
  if (v?.op === "unstage") return answer(await unstagePaperFile3(session, { leaseId, stagedId: String(v.stagedId ?? "") }));
  if (v?.op === "record") {
    return answer(await recordPaperContract3(session, {
      leaseId, requestId: String(v.requestId ?? ""), signedOn: String(v.signedOn ?? ""),
      stagedIds: Array.isArray(v.stagedIds) ? v.stagedIds.map(String) : [],
    }));
  }
  return invalid();
}
