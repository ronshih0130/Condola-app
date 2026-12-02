import { joinLandingHeaders, landingHtml } from "@/server/unit-line-invite";
import { cookie } from "@/server/line/login-routes";

export async function GET(
  request: Request,
  _context: { params: Promise<{ token: string }> },
): Promise<Response> {
  // The legacy link is always unusable; never look up or reflect its token.
  void _context;
  const locale = cookie(request, "condola_locale") === "en" ? "en" : "zh-TW";
  return new Response(landingHtml(locale), {
    headers: { "Content-Type": "text/html; charset=utf-8", ...joinLandingHeaders() },
  });
}
