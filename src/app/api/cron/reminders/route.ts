import { cronAuthorized } from "@/server/cron-auth";
import { purgeHelper } from "@/server/line/helper/purge";
import { runDueReminders } from "@/server/reminders";
import { runLocalRentReminders } from "@/server/local-rent-reminders";
import { runRentReminderMail } from "@/server/rent-reminder-mail";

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

export async function POST(request: Request) {
  const expected = await cronSecret();
  if (!cronAuthorized(request.headers.get("x-cron-secret"), expected)) {
    return new Response("unauthorized", { status: 401 });
  }
  // The group helper's second clean-up of the day (in production only with its own setting). It never throws, and nothing below can skip it.
  await purgeHelper();
  try {
    const local = await runLocalRentReminders();
    // Before the older mails: once staff got theirs for a bill, that bill's tenant reminder is no longer planned.
    const rentMail = await runRentReminderMail();
    const result = await runDueReminders();
    return Response.json({ ...result, local, rentMail });
  } catch (error) {
    console.error("reminders", error instanceof Error ? error.message : "failed");
    return new Response("failed", { status: 500 });
  }
}
