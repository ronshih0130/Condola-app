import { NextResponse } from "next/server";
import { cronAuthorized } from "@/server/cron-auth";
import { logServerError } from "@/server/errors";
import { expireLeases } from "@/server/lease-expiry";
import { runDueIdDocuments } from "@/server/id-docs";

export const dynamic = "force-dynamic";

async function cronSecret() {
  if (process.env.CRON_SECRET) return process.env.CRON_SECRET;
  try {
    const mod = (await import("@opennextjs/cloudflare")) as {
      getCloudflareContext: (options?: { async?: boolean }) => Promise<{ env: { CRON_SECRET?: string } }>;
    };
    const ctx = await mod.getCloudflareContext({ async: true });
    return ctx.env.CRON_SECRET || "";
  } catch {
    return "";
  }
}

/**
 * Daily ID-photo purge. Header x-cron-secret. The Worker cron posts here.
 * Demo accepts demo-cron. A missing or wrong secret is a 404.
 * The scheduled maintenance request expires leases before checking purge mode.
 * Manual purge and explicit dry-run requests retain their existing behavior.
 * runDueIdDocuments obeys the fresh global DB mode as service_role.
 */
export async function POST(request: Request) {
  const expected = await cronSecret();
  if (!cronAuthorized(request.headers.get("x-cron-secret"), expected)) {
    return new NextResponse(null, { status: 404 });
  }
  try {
    const params = new URL(request.url).searchParams;
    const dryRun = params.get("dry_run") === "1";
    const expiredLeases = !dryRun && params.get("maintenance") === "1" ? await expireLeases() : 0;
    const result = await runDueIdDocuments(500, 40, dryRun);
    return NextResponse.json({ ...result, removed: result.documents, expiredLeases });
  } catch (error) {
    logServerError("purge-id-documents", error);
    return NextResponse.json({ error: "purge_failed" }, { status: 500 });
  }
}
