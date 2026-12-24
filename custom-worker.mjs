// Taipei: 09:00 reminders and LINE, 03:00 ID-photo purge; every 15 min waiting LINE.
// Under 4 KB, no database driver.
import { default as handler } from "./.open-next/worker.js";
import { coldStart } from "./cold-start.mjs";
import { staleForms } from "./stale-form.mjs";
import cjkFont from "./public/fonts/DroidSansFallback-subset.ttf";
import latinFont from "./src/server/fonts/DejaVuSans.ttf";

globalThis.__CONDOLA_FONTS = { cjk: cjkFont, latin: latinFont };

const REMINDER_CRON = "0 1 * * *";
const PURGE_CRON = "0 19 * * *";
const LINE_CRON = "7,22,37,52 * * * *";

function siteRequest(env, pathname) {
  const origin = String(env.CONDOLA_SITE_URL || "https://app.condola.app").replace(/\/$/, "");
  return new Request(`${origin}${pathname}`, {
    method: "POST",
    headers: { "x-cron-secret": env.CRON_SECRET || "" },
  });
}

// PLT-34: also expire a .condola.app copy.
async function site(request, env, ctx) {
  const response = await handler.fetch(request, env, ctx);
  if (env.CONDOLA_ENV === "production" && response.headers.getSetCookie()
    .some((c) => c.startsWith("condola_org=") && !/; *domain=/i.test(c))) {
    response.headers.append("Set-Cookie", "condola_org=; Path=/; Domain=.condola.app; Max-Age=0; Secure");
  }
  return response;
}

const worker = coldStart({
  fetch: staleForms(site),
  async scheduled(controller, env, ctx) {
    const secret = env.CRON_SECRET || "";
    if (controller.cron === REMINDER_CRON) {
      if (!secret) {
        console.warn("cron reminders skipped: CRON_SECRET missing");
        return;
      }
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
    if (controller.cron === LINE_CRON && secret) {
      ctx.waitUntil(handler.fetch(siteRequest(env, "/api/cron/line-now"), env, ctx)
        .then(r => r.ok, () => false).then(ok => ok || console.error("cron line-now failed")));
    }
    if (controller.cron !== PURGE_CRON) return;
    if (!secret) {
      console.warn("cron id-purge skipped: CRON_SECRET missing");
      return;
    }
    // Runs even when the ID purge is off.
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

// Don't re-export handler.DOQueueHandler: it is undefined.
