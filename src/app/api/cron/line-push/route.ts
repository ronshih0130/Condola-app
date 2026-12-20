import { secretsMatch } from "@/server/cron-auth";
import { runLinePushes } from "@/server/line/push-runner";

export const dynamic = "force-dynamic";

// B-137 rides the existing reminder tick. Activation and all existing send gates default closed.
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
  if (!expected || !secretsMatch(request.headers.get("x-cron-secret") ?? "", expected)) {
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
