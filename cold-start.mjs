// The first request each copy of the Worker answers is slow: the copy has just loaded. This wrapper around
// custom-worker.mjs writes one line for it, so the logs show how often that happens and who met it. It also holds
// the warm-up, which meets it before a visitor does. Off unless COLD_START_WARM_UP is exactly "on".

/** Every 5 minutes. Not in wrangler.jsonc: a tick can start a copy even while the warm-up is off, so the schedule arrives
 * together with the setting. Written out: a "*" before "/" would end a comment there for tools that strip block comments
 * (the fonts rule opens one). Never at minute 0, when the daily jobs run. */
export const WARM_UP_CRON = "4,9,14,19,24,29,34,39,44,49,54,59 * * * *";
/** Answers from the build alone: no database, no cookie, nothing written or sent. Every page opens the database. */
const WARM_UP_PATH = "/api/version";
/** No visitor can arrive under this name, so it tells the warm-up from a visitor. */
const WARM_UP_HOST = "warm-up.invalid";

/** Through the Worker's binding to itself: a scheduled run is not placed near the database, this request is. */
async function warmUp(env) {
  if (env.COLD_START_WARM_UP !== "on") return;
  try {
    const response = await env.WORKER_SELF_REFERENCE.fetch(new Request(`https://${WARM_UP_HOST}${WARM_UP_PATH}`));
    await response.arrayBuffer();
    if (!response.ok) console.error("warm-up failed", { status: response.status });
  } catch {
    console.error("warm-up failed");
  }
}

/** Runs `worker` unchanged, plus the line. One wrapper per copy, so `first` is true once per copy. */
export function coldStart(worker) {
  let first = true;

  /** Never the address, a cookie, a person, a company or the browser. */
  async function report(request, began) {
    // The clock of a deployed Worker stands still while code runs, so read it one turn after the answer.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const now = Date.now();
    console.log(JSON.stringify({
      event: "cold-first-request",
      at: new Date(now).toISOString(),
      // Where the request entered Cloudflare. With placement the copy itself can run elsewhere.
      colo: request.cf?.colo || "unknown",
      ms: now - began,
      wokenBy: new URL(request.url).hostname === WARM_UP_HOST ? "warm-up" : "visitor",
    }));
  }

  return {
    async fetch(request, env, ctx) {
      if (!first) return worker.fetch(request, env, ctx);
      first = false;
      const began = Date.now();
      try {
        return await worker.fetch(request, env, ctx);
      } finally {
        // Counting must never replace the answer.
        try { ctx.waitUntil(report(request, began)); } catch { /* no line this time */ }
      }
    },
    async scheduled(controller, env, ctx) {
      if (controller.cron === WARM_UP_CRON) return warmUp(env);
      // A scheduled job loads the app too: whoever comes next on this copy is not the first.
      first = false;
      return worker.scheduled(controller, env, ctx);
    },
  };
}
