import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { requireCurrentConsent } from "@/server/consent-gate";
import { moneyMonth } from "@/server/payment-month-note";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";

/** MGT-200-AC1, AC7: the month a payment (of a lease) or an expense (of a property) with this date would count in, for the note under the date. Reads only. */
export async function POST(request: Request) {
  try {
    const body: unknown = await request.json();
    if (!body || typeof body !== "object" || !("day" in body) || typeof body.day !== "string") return new Response(null, {status:400});
    const of = "leaseId" in body && typeof body.leaseId === "string" ? {leaseId:body.leaseId}
      : "propertyId" in body && typeof body.propertyId === "string" ? {propertyId:body.propertyId} : null;
    if (!of) return new Response(null, {status:400});
    const session = await guardEffectiveSession(await getSession(), "leaseId" in of ? "pay.record" : "exp.add");
    const denied = await requireCurrentConsent(session, "api");
    if (denied) return denied;
    return Response.json({late: await moneyMonth(session, of, body.day)}, {headers:{"Cache-Control":"no-store"}});
  } catch {
    return new Response(null, {status:403,headers:{"Cache-Control":"no-store"}});
  }
}
