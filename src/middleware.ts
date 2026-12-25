import { cookieName } from "@/lib/cookie-names";
import { NextResponse, type NextRequest } from "next/server";
import { MAX_PHOTO_BYTES } from "@/lib/jpeg-size";
import { ownerPaymentTarget, payLinkTarget } from "@/lib/pay-link";
import { oldSigningMailTarget } from "@/lib/signing-mail";
import { idUploadTooLarge } from "@/server/id-upload-guard";
import { PORTAL_ROLE_COOKIE } from "@/server/portal-role";
import { expiredEnvChoiceCookies } from "@/server/sign-out";

export function middleware(request: NextRequest) {
  if (request.method === "POST" && request.nextUrl.pathname === "/t/id" && idUploadTooLarge(request.headers.get("content-length"))) {
    return new NextResponse(null, { status: 413 });
  }
  if (request.method === "POST" && request.nextUrl.pathname === "/api/id-documents/photo") {
    const length = Number(request.headers.get("content-length") ?? "");
    if (Number.isFinite(length) && length > MAX_PHOTO_BYTES) return new NextResponse(null, { status: 413 });
  }
  const headers = new Headers(request.headers);
  const path = request.nextUrl.pathname;
  headers.set("x-pathname", path);
  // MGT-188. A mail link can select a void notice only. Never forward a
  // caller-supplied header, the whole query string or a requested signing step.
  headers.delete("x-esign-link");
  if (path === "/t/lease" || /^\/[mo]\/leases\/[^/]+\/esign$/.test(path)) {
    const id = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
    const caseId = request.nextUrl.searchParams.get("caseId");
    const versionId = request.nextUrl.searchParams.get("versionId");
    if (caseId && versionId && id.test(caseId) && id.test(versionId)) {
      headers.set("x-esign-link", (caseId + "/" + versionId).toLowerCase());
    }
  }
  // TEN-63-AC3 / OWN-37-AC1. A layout can't read the query, so a signing mail sent earlier passes its route address on.
  headers.delete("x-signing-mail");
  const mail = oldSigningMailTarget(path, request.nextUrl.searchParams);
  if (mail) headers.set("x-signing-mail", mail);
  headers.delete("x-pay-link");
  const payment = payLinkTarget(path, request.nextUrl.searchParams) ?? ownerPaymentTarget(path, request.nextUrl.searchParams);
  if (payment) headers.set("x-pay-link", payment);
  const response = NextResponse.next({ request: { headers } });
  if (path === "/auth/enter") {
    for (const line of expiredEnvChoiceCookies()) response.headers.append("Set-Cookie", line);
  }
  const role = path === "/o" || path.startsWith("/o/") ? "owner" : path === "/t" || path.startsWith("/t/") ? "tenant" : path === "/vendor-account/notifications" ? "vendor" : "";
  if (role) {
    response.cookies.set(cookieName(PORTAL_ROLE_COOKIE), role, { path: "/", sameSite: "lax", httpOnly: true });
  }
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
