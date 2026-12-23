import { withFlagGate } from "@/server/flag-gate";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { CenterBusyError, CenterDeniedError, centerSessionOpen } from "@/server/notification-center";
import { landingResponse, readOpenForm, sessionLanding } from "@/server/b064-notification-landing";
import { moneyMonthBillCursor, moneyReportBill } from "@/server/b3-money-month";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };

/**
 * B-064 PLT-43-AC2 / OWN-29-AC2 / TEN-50-AC2: open one notification = mark it read and go to its landing (own page
 * or PLT-43-AC8 parent), as a 303 with the notification's context. brand_v3 and the session kind are checked by
 * withFlagGate (consent → session → same origin → flag) BEFORE the body is read: OFF, a wrong kind or a throwing
 * lookup is a 404 with no body read, no gateway call, no write and no audit. The id is never authority: the
 * gateway re-authorizes it. The legacy /api/notification-center/mark is unchanged and not used here.
 */
export const POST = withFlagGate({
  flagKey: "brand_v3", sameOrigin: true, tag: "notification-open",
  flag: session => ["staff", "tenant", "owner"].includes(session.kind) && brandV3EnabledForOrg(session.orgId),
}, async (request, loaded) => {
  const session = await guardEffectiveSession(loaded, null);
  const portal = session.kind === "tenant" ? "t" : session.kind === "owner" ? "o" : "m";
  const recipientId = await readOpenForm(request);
  if (!recipientId) return new Response(null, { status: 400, headers });
  try {
    const opened = await centerSessionOpen(session, recipientId);
    return landingResponse(await sessionLanding(session, opened, { billCursor: (month, lease) => moneyMonthBillCursor(session, month, lease),
      reportBill: report => moneyReportBill(session, report) }), headers);
  } catch (error) {
    if (error instanceof CenterBusyError) return new Response(null, { status: 303, headers: { ...headers, Location: `/${portal}/notifications?busy=1` } });
    if (error instanceof CenterDeniedError) return landingResponse(await sessionLanding(session, null, { billCursor: async () => ({ found: false }) }), headers);
    throw error;
  }
});
