import { NextResponse } from "next/server";
import { lineCardEnabled } from "./card-gate";
import { createFlowForRequest, privateHeaders } from "./login-routes";

/** Navigation-only adapter: use exactly the JSON flow admission and mint transaction. */
export function createHandoffStartHandler(deps: {
 enabled?: () => Promise<boolean>;
 create?: typeof createFlowForRequest;
} = {}) {
 return async (request: Request) => {
  // The global OFF boundary precedes all request access; scoped admission is repeated inside mint.
  if (!await (deps.enabled ?? lineCardEnabled)().catch(() => false))
   return new NextResponse(null, { status: 404, headers: privateHeaders });
  let inviteToken = "";
  const redirect = (location: string) => new NextResponse(null, {
   status: 303, headers: { ...privateHeaders, Location: location },
  });
  const refused = () => redirect(`/accept/${inviteToken || "invalid"}?lineError=1`);
  try {
   if (!request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) return refused();
   const raw = await request.text();
   if (raw.length > 16000) return refused();
   const fields = new URLSearchParams(raw);
   const token = fields.get("inviteToken") ?? "";
   if (/^[\w-]{43}$/.test(token)) inviteToken = token;
   if (!inviteToken || fields.getAll("inviteToken").length !== 1 || fields.getAll("csrf").length !== 1 ||
    [...fields.keys()].some(key => key !== "inviteToken" && key !== "csrf")) return refused();
   const { result } = await (deps.create ?? createFlowForRequest)(request, {
    purpose: "invite", inviteToken, csrf: fields.get("csrf") ?? "", handoff: "true",
   }, true);
   return result.handoffUrl ? redirect(result.handoffUrl) : refused();
  } catch { return refused(); }
 };
}
export const startHandoffHandler = createHandoffStartHandler();
