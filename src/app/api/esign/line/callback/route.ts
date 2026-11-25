import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { withFlagGate } from "@/server/flag-gate";
import { lineIdentity } from "@/server/esign/line-identity";
import { esignLineHandlers } from "@/server/esign/line-routes";
export const dynamic = "force-dynamic";
export const GET = withFlagGate({flagKey:"esign_line_identity",tag:"esign-line-callback",flag:async session=>lineIdentity.available(await guardEffectiveSession(session,null))},
  async (request,session)=>esignLineHandlers.callback(request,await guardEffectiveSession(session,null)));
