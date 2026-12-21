type Waitable = { waitUntil?: (promise: Promise<unknown>) => void };
type CloudflareHolder = { ctx?: Waitable };

function workerContext() {
  return (globalThis as Record<symbol, CloudflareHolder | undefined>)[Symbol.for("__cloudflare-context__")]?.ctx;
}

/** Optional work must never start unless the Worker accepted its lifetime. */
export function tryScheduleAfterResponse(task: () => Promise<void>): boolean {
  let registered = false;
  try {
    const ctx = workerContext();
    if (typeof ctx?.waitUntil !== "function") return false;
    const work = Promise.resolve().then(() => registered ? task() : undefined).catch(() => {});
    ctx.waitUntil(work);
    registered = true;
  } catch {
    return false;
  }
  return true;
}

/**
 * Run work after the response on Workers. Node tests and `next dev` have no
 * request context, so they await the same promise before the caller continues.
 * Only work that may safely finish after disclosure belongs here.
 */
export async function finishAfterResponse(work: Promise<unknown>) {
  const ctx = workerContext();
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(work);
    return;
  }
  await work;
}
