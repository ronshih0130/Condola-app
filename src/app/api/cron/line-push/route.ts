import { cronAuthorized } from "@/server/cron-auth";
import { resolveLineRecipient, runLinePushes } from "@/server/line/push-runner";

export const dynamic = "force-dynamic";

// TODO(B-137): after separate scheduling approval, add LINE_PUSH_CRON to custom-worker.mjs and Wrangler triggers.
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
    const result = await runLinePushes({ env: process.env, resolver: resolveLineRecipient });
    return Response.json({
      claimed: result.claimed,
      processed: result.processed,
      runnersSkipped: result.runners.length,
      runnersRun: 0,
    });
  } catch {
    return new Response("failed", { status: 500 });
  }
}
