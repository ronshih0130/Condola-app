import { cronAuthorized } from "@/server/cron-auth";
import { runLinePushes } from "@/server/line/push-runner";

export const dynamic = "force-dynamic";

// TODO(B-137): after separate scheduling approval, add LINE_PUSH_CRON to custom-worker.mjs and Wrangler triggers.
// Until then nothing calls this route. Sends need every switch in runLinePushes; all default OFF.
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

export async function POST(request: Request) {
  const expected = await cronSecret();
  if (!cronAuthorized(request.headers.get("x-cron-secret"), expected)) {
    return new Response("unauthorized", { status: 401 });
  }
  try {
    // Real transport (selectLineTransport) and the B-137 recipient resolver are the defaults.
    const result = await runLinePushes({ env: process.env, origin: new URL(request.url).origin });
    const skipped = result.runners.filter(r => "skipped" in r).length;
    return Response.json({
      claimed: result.claimed,
      processed: result.processed,
      sent: result.sent,
      noRecipient: result.noRecipient,
      runnersSkipped: skipped,
      runnersRun: result.runners.length - skipped,
    });
  } catch {
    return new Response("failed", { status: 500 });
  }
}
