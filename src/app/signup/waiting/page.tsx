import { redirect, notFound } from "next/navigation";
import { readSignupIdentity } from "@/server/signup";
import { readOwnSignupAdmission } from "@/server/signup-admission";
import { readEnvChoice, resolveStaffOrg } from "@/server/org-scope";
import { withClient } from "@/server/db";
import { WaitingV3 } from "@/components/v3/signup/waiting";
export const dynamic="force-dynamic";
/** Unflagged security continuation: minimal session, no business getSession loader. */
export default async function WaitingPage() {
  const identity=await readSignupIdentity(); if(!identity) redirect("/login");
  const choice=await readEnvChoice();
  const firm=await withClient(client=>resolveStaffOrg(client,identity.user_id,choice?.preferred ?? null,choice?.environment ?? null));
  if(firm) redirect("/m");
  const status=await readOwnSignupAdmission(identity.user_id,choice?.preferred);
  if(!status || status.status!=="pending") notFound();
  return <WaitingV3 name={status.name} email={status.email}/>;
}
