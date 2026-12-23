import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { requireCurrentConsent } from "@/server/consent-gate";
import { leasePaymentMonth } from "@/server/payment-month-note";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";

/** MGT-200-AC1: the month a payment with this date would count in, for the note under the date. Reads only. */
export async function POST(request: Request) {
  try {
    const session = await guardEffectiveSession(await getSession(), "pay.record");
    const denied = await requireCurrentConsent(session, "api");
    if (denied) return denied;
    const body: unknown = await request.json();
    if (!body || typeof body !== "object" || !("leaseId" in body) || !("day" in body) || typeof body.leaseId !== "string" || typeof body.day !== "string") return new Response(null, {status:400});
    return Response.json({month: await leasePaymentMonth(session, body.leaseId, body.day)}, {headers:{"Cache-Control":"no-store"}});
  } catch {
    return new Response(null, {status:403,headers:{"Cache-Control":"no-store"}});
  }
}
