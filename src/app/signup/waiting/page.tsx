import { cookieName } from "@/lib/cookie-names";
import { redirect, notFound } from "next/navigation";
import { readSignupIdentity } from "@/server/signup";
import { readOwnSignupAdmission } from "@/server/signup-admission";
import { readEnvChoice } from "@/server/org-scope";
import { cookies } from "next/headers";
import { resolveIdentity } from "@/server/identity";
import { requestPrefs } from "@/server/session";
import { PORTAL_ROLE_COOKIE } from "@/server/portal-role";
import { withClient } from "@/server/db";
import { WaitingV3 } from "@/components/v3/signup/waiting";
export const dynamic="force-dynamic";
/** Unflagged security continuation: minimal session, no business getSession loader. */
export default async function WaitingPage() {
  const identity=await readSignupIdentity(); if(!identity?.confirmed) redirect("/login");
  const choice=await readEnvChoice();
  const prefs=await requestPrefs();
  const jar=await cookies();
  const resolved=await withClient(client=>resolveIdentity(client,identity.user_id,{
    preferredOrg:choice?.preferred ?? null, envCookie:choice?.environment ?? null,
    path:"/signup/waiting", portalCookie:jar.get(cookieName(PORTAL_ROLE_COOKIE))?.value ?? null, leaseId:prefs.leaseId,
  }));
  if(resolved) redirect(resolved.kind === "staff" ? "/m" : resolved.kind === "owner" ? "/o" : "/t");
  const status=await readOwnSignupAdmission(identity.user_id,choice?.preferred);
  if(!status || status.status!=="pending") notFound();
  return <WaitingV3 name={status.name} email={status.email}/>;
}
