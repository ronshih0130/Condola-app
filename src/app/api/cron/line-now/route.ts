import { secretsMatch } from "@/server/cron-auth";
import { runLineNow } from "@/server/line/line-now";

export const dynamic = "force-dynamic";

// PLT-55, every 15 minutes: writes down the ends of the messages that are sent right after a save, and asks LINE again
// where that is due. With a switch off it still closes, and never sends.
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
    const { due, closed, asked, outcomes } = await runLineNow();
    return Response.json({ due, closed, asked, outcomes });
  } catch {
    return new Response("failed", { status: 500 });
  }
}
