import { admitNotificationPreferences } from "@/server/notification-preferences";
import { svc } from "@/server/db";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };

async function channels(request: Request, agree: boolean) {
  if (agree && request.headers.get("origin") !== new URL(request.url).origin)
    return new Response(null, { status: 404, headers });
  try {
    const identity = await admitNotificationPreferences(request).catch(() => null);
    if (!identity || (agree && identity.persona !== "vendor"))
      return new Response(null, { status: 404, headers });
    const data = await svc(null, async c => (await c.query(
      "SELECT app.b120_self_channels($1,$2,$3,$4) AS channels",
      [identity.hash, identity.orgId, identity.persona, agree])).rows[0].channels);
    return Response.json(data, { headers });
  } catch {
    return new Response(null, { status: 500, headers });
  }
}

export async function GET(request: Request) { return channels(request, false); }
export async function POST(request: Request) { return channels(request, true); }
