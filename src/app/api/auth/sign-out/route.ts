import { cookieName } from "@/lib/cookie-names";
import { cookies } from "next/headers";
import { endSession, SESSION_COOKIE } from "@/server/auth";
import { sameAppPath } from "@/server/public-origin";
import { expiredAuthCookies } from "@/server/sign-out";

export async function POST(request: Request) {
  const next = sameAppPath(new URL(request.url).searchParams.get("next"));
  const jar = await cookies();
  const extras = jar.getAll().map((cookie) => cookie.name).filter((name) => name.startsWith("sb-"));
  const headers = new Headers();
  headers.set("Cache-Control", "private, no-store");
  headers.set("Location", next.startsWith("/accept/") ? next : "/login");
  for (const line of expiredAuthCookies(extras)) headers.append("Set-Cookie", line);
  await endSession(jar.get(cookieName(SESSION_COOKIE))?.value);
  return new Response(null, { status: 303, headers });
}
