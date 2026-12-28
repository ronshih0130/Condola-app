import { START_TOKEN, startPage } from "@/server/line/group-link";
import { readSession } from "@/server/session";

export const dynamic = "force-dynamic";

/**
 * The button in a LINE group of owners. It only leads on: to our page, or first to the sign-in and then there. It answers everybody the same
 * way, whatever the token is; the page asks for the person and the company.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ token: string }> }): Promise<Response> {
  const { token } = await params, page = START_TOKEN.test(token) ? startPage(token) : "/m/owner-groups";
  return new Response(null, { status: 303, headers: { Location: await readSession() ? page : `/login?next=${encodeURIComponent(page)}`, "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" } });
}
