import { cookies } from "next/headers";
import { joinedNoticeCookieName } from "@/lib/cookie-names";
import { ownerPrivacy } from "@/server/auth";
import { getSession } from "@/server/session";
import { LineJoinNotice } from "./line-join-notice";

/** PLT-81-AC4: 「已加入{company}」 once, on the owner's first page after joining. That page is 月報. */
export async function OwnerJoinedNotice() {
  const session = await getSession();
  const name = joinedNoticeCookieName();
  if ((await cookies()).get(name)?.value !== session.orgId) return null;
  return <LineJoinNotice cookieName={name} company={(await ownerPrivacy(session.orgId)).name} locale={session.locale} />;
}
