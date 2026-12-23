import { requireCurrentConsent } from "@/server/consent-gate";
import { expenseMoneyMonth, leaseMoneyMonth } from "@/server/payment-month-note";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";

/** MGT-200-AC1, AC7: the month a payment (of a lease) or an expense (of a property) with this date would count in, for the note under the date. Reads only. */
export async function POST(request: Request) {
  try {
    const session = await getSession();
    const denied = await requireCurrentConsent(session, "api");
    if (denied) return denied;
    const body: unknown = await request.json();
    if (!body || typeof body !== "object" || !("day" in body) || typeof body.day !== "string") return new Response(null, {status:400});
    // Each asks for its own permission: pay.record or exp.add.
    const late = "leaseId" in body && typeof body.leaseId === "string" ? await leaseMoneyMonth(session, body.leaseId, body.day)
      : "propertyId" in body && typeof body.propertyId === "string" ? await expenseMoneyMonth(session, body.propertyId, body.day) : undefined;
    if (late === undefined) return new Response(null, {status:400});
    return Response.json({late}, {headers:{"Cache-Control":"no-store"}});
  } catch {
    return new Response(null, {status:403,headers:{"Cache-Control":"no-store"}});
  }
}
