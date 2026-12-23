import { NextResponse } from "next/server";
import { cronAuthorized } from "@/server/cron-auth";
import { logServerError } from "@/server/errors";
import { runEsignDisposal } from "@/server/esign/disposal-cron";
import { expireLeases } from "@/server/lease-expiry";
import { purgeHelper } from "@/server/line/helper/purge";
import { expireLineRecords } from "@/server/line/retention";
import { runDueIdDocuments } from "@/server/id-docs";
import { sweepVendorPhotos } from "@/server/b097-vendor-photos";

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
  // Both retention jobs use the same existing machine-authenticated cron entry.
  if (new URL(request.url).searchParams.get("task") === "esign-disposal") {
    let mode = process.env.ESIGN_DISPOSAL_MODE;
    try {
      const { getCloudflareContext } = await import("@opennextjs/cloudflare");
      const ctx = await getCloudflareContext({ async: true });
      mode = (ctx.env as { ESIGN_DISPOSAL_MODE?: string }).ESIGN_DISPOSAL_MODE ?? mode;
    } catch {
      // Local execution uses the process environment.
    }
    return runEsignDisposal(request.headers.get("x-cron-secret"), await cronSecret(), mode);
  }
  const expected = await cronSecret();
  if (!cronAuthorized(request.headers.get("x-cron-secret"), expected)) {
    return new NextResponse(null, { status: 404 });
  }
  const params = new URL(request.url).searchParams;
  const dryRun = params.get("dry_run") === "1";
  // PLT-60: the group helper's expired rows go first and on their own. It never throws, and nothing below can skip it.
  if (!dryRun && params.get("maintenance") === "1") await purgeHelper();
  try {
    const expiredLeases = !dryRun && params.get("maintenance") === "1" ? await expireLeases() : 0;
    const result = await runDueIdDocuments(500, 40, dryRun);
    return NextResponse.json({ ...result, removed: result.documents, expiredLeases });
  } catch (error) {
    logServerError("purge-id-documents", error);
    return NextResponse.json({ error: "purge_failed" }, { status: 500 });
  } finally {
    // VEN-29-AC4a, after the work above, also when that failed: photos of finished work that no report sent, once the vendor's job has ended. At most 200 a run. It never throws.
    if (!dryRun && params.get("maintenance") === "1") await sweepVendorPhotos();
    // Last, so it cannot delay the work above, and also when that failed. It never throws.
    if (!dryRun && params.get("maintenance") === "1") await expireLineRecords();
  }
}
