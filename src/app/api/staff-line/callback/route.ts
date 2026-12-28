import { cookieFrom, cookieName, STAFF_LINK_COOKIE } from "@/lib/cookie-names";
import { requireCurrentConsent, resolveEntryLocation } from "@/server/consent-gate";
import { logServerError } from "@/server/errors";
import { finishStaffLine, type StaffLineResult } from "@/server/line/staff-connect";
import { readSession } from "@/server/session";
import { redirect } from "next/navigation";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/**
 * LINE sends an admin or manager back here after 「連結 LINE」. It always leads on to 我的帳號, which says how it went. LINE may open another browser than
 * the one the person came from: there nobody is signed in, or the browser doesn't have its half of the proof, and nothing is saved.
 */
export async function GET(request: Request): Promise<Response> {
  const session = await readSession();
  if (!session) redirect("/login?next=%2Fm%2Faccount%3Fpanel%3Dline%26line%3Dfailed");
  // New terms in the meantime: they come first, and nothing is saved.
  const terms = await requireCurrentConsent(session, "api");
  if (terms) return leave(await resolveEntryLocation(page("failed"), session));
  const query = new URL(request.url).searchParams;
  return leave(page(await finishStaffLine(session, { state: query.get("state"), code: query.get("code"), keep: cookieFrom(request, STAFF_LINK_COOKIE) })
    .catch(error => { logServerError("staff-line-callback", error); return "failed" as const; })));
}

/** Linked: the page says so. Anything else: the panel is open again. */
const page = (result: StaffLineResult) => result === "ok" ? "/m/account?line=ok" : `/m/account?panel=line&line=${result}`;
function leave(to: string): Response {
  const response = new NextResponse(null, { status: 303, headers: { Location: to, "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" } });
  response.cookies.set(cookieName(STAFF_LINK_COOKIE), "", { httpOnly: true, secure: true, sameSite: "lax", path: "/api/staff-line", maxAge: 0 });
  return response;
}
