import { START_TOKEN, startPage } from "@/server/line/group-link";
import { resolveEntryLocation } from "@/server/consent-gate";
import { readSession } from "@/server/session";

export const dynamic = "force-dynamic";

/**
 * The button in a LINE group of owners. It only leads on: to our page, or first to the sign-in or the new terms and then there (the page's
 * own check of the terms would lose the token). It answers the same whatever the token is; the page asks for the person and the company.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ token: string }> }): Promise<Response> {
  const { token } = await params, page = START_TOKEN.test(token) ? startPage(token) : "/m/owner-groups", session = await readSession();
  return new Response(null, { status: 303, headers: { Location: session ? await resolveEntryLocation(page, session) : `/login?next=${encodeURIComponent(page)}`, "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" } });
}
