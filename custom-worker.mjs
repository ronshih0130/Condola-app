// Cron calls scheduled(): reminders and LINE pushes at 09:00 Asia/Taipei, ID-photo purge at 03:00.
// Keep this entry under 4 KB, with no database driver. The TTFs are Wrangler Data
// modules for the watermark code.
import { default as handler } from "./.open-next/worker.js";
import { coldStart } from "./cold-start.mjs";
import cjkFont from "./public/fonts/DroidSansFallback-subset.ttf";
import latinFont from "./src/server/fonts/DejaVuSans.ttf";

globalThis.__CONDOLA_FONTS = { cjk: cjkFont, latin: latinFont };

const REMINDER_CRON = "0 1 * * *";
const PURGE_CRON = "0 19 * * *";

function siteRequest(env, pathname) {
  const origin = String(env.CONDOLA_SITE_URL || "https://app.condola.app").replace(/\/$/, "");
  return new Request(`${origin}${pathname}`, {
    method: "POST",
    headers: { "x-cron-secret": env.CRON_SECRET || "" },
  });
}

// PLT-34: writing this host's condola_org also expires a .condola.app copy.
// Next's own cookie API keeps one Set-Cookie per name.
async function site(request, env, ctx) {
  const response = await handler.fetch(request, env, ctx);
  if (env.CONDOLA_ENV === "production" && response.headers.getSetCookie()
    .some((c) => c.startsWith("condola_org=") && !/; *domain=/i.test(c))) {
    response.headers.append("Set-Cookie", "condola_org=; Path=/; Domain=.condola.app; Max-Age=0; Secure");
  }
  return response;
}

const worker = coldStart({
  fetch: site,
  async scheduled(controller, env, ctx) {
    const secret = env.CRON_SECRET || "";
    if (controller.cron === REMINDER_CRON) {
      if (!secret) {
        console.warn("cron reminders skipped: CRON_SECRET missing");
        return;
      }
      // Reminders finish first: the LINE push can't cost them CPU time or stop them.
      ctx.waitUntil((async () => {
        try {
          await handler.fetch(siteRequest(env, "/api/cron/reminders"), env, ctx);
        } finally {
          try {
            const response = await handler.fetch(siteRequest(env, "/api/cron/line-push?task=line-push"), env, ctx);
            if (!response.ok) console.error("cron line-push failed", { status: response.status });
          } catch {
            console.error("cron line-push failed");
          }
        }
      })());
      return;
    }
    if (controller.cron !== PURGE_CRON) return;
    if (!secret) {
      console.warn("cron id-purge skipped: CRON_SECRET missing");
      return;
    }
    // Retention job: runs even when the ID purge is disabled.
    ctx.waitUntil((async () => {
      try {
        const response = await handler.fetch(siteRequest(env, "/api/cron/purge-id-documents?task=esign-disposal"), env, ctx);
        if (!response.ok) throw new Error("status");
        const body = await response.json();
        console.log(JSON.stringify({
          event: "esign-disposal",
          eligible: Number(body.eligible) || 0,
          blocked: Number(body.blocked) || 0,
          disposed: Number(body.disposed) || 0,
        }));
      } catch {
        console.error("esign-disposal failed");
        throw new Error("esign-disposal failed");
      }
    })());
    ctx.waitUntil((async () => {
      try {
        const response = await handler.fetch(siteRequest(env, "/api/cron/purge-id-documents?maintenance=1"), env, ctx);
        if (!response.ok) throw new Error("status");
        const body = await response.json().catch(() => ({}));
        console.log(JSON.stringify({ event: "lease-expiry", expired: Number(body.expiredLeases) || 0 }));
        if (!body.disabled) {
          console.log(JSON.stringify({
            event: "id-purge", mode: body.mode,
            removed: Number(body.removed) || 0,
            wouldDelete: Number(body.wouldDelete) || 0,
            uploadSlotsWouldDelete: Number(body.uploadSlotsWouldDelete) || 0,
          }));
        }
      } catch (error) {
        console.error("id-purge failed", error instanceof Error ? error.name : "error");
        throw error;
      }
    })());
  },
});

export default worker;

// Don't re-export handler.DOQueueHandler: it is undefined, so workerd won't start.
