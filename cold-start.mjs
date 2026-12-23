// The first request each copy of the Worker answers is slow: the copy has just loaded. This wrapper around
// custom-worker.mjs writes one line for it, so the logs show how often that happens and who met it.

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
      wokenBy: "visitor",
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
        ctx.waitUntil(report(request, began));
      }
    },
    async scheduled(controller, env, ctx) {
      // A scheduled job loads the app too: whoever comes next on this copy is not the first.
      first = false;
      return worker.scheduled(controller, env, ctx);
    },
  };
}
