import { Client } from "pg";

type Kept = { client: Client; free: boolean };
type Any = (...args: unknown[]) => unknown;

/**
 * For tests with many rounds. The app opens one connection for each operation and closes it afterwards; thousands of
 * rounds would use up the ports of this machine. From here on every `new Client()` of this process borrows one of at
 * most `max` connections to this database. They stay open until `stop`. When one is given back, an open transaction is
 * rolled back and the state of the connection is cleared, as if it had been closed. Not for the app itself.
 */
export function keepConnections(url: string, max = 4) {
  const proto = Client.prototype as unknown as Record<"connect" | "query" | "end", Any>;
  const real = { connect: proto.connect, query: proto.query, end: proto.end };
  const kept: Kept[] = [], waiting: (() => void)[] = [], borrowed = new WeakMap<object, Kept>();
  let deadlocks = 0;

  async function borrow(): Promise<Kept> {
    for (;;) {
      const free = kept.find(one => one.free);
      if (free) { free.free = false; return free; }
      if (kept.length < max) {
        const one = { client: new Client({ connectionString: url }), free: false };
        kept.push(one);
        await real.connect.call(one.client);
        return one;
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`More than ${max} connections at the same time`)), 20_000);
        waiting.push(() => { clearTimeout(timer); resolve(); });
      });
    }
  }
  proto.connect = async function (this: object) { borrowed.set(this, await borrow()); };
  proto.query = function (this: object, ...args: unknown[]) {
    const one = borrowed.get(this);
    if (!one) return Promise.reject(new Error("This client is not connected"));
    const result = real.query.apply(one.client, args);
    // Also those that the app catches itself.
    if (result instanceof Promise) result.catch((error: { code?: string }) => { if (error.code === "40P01") deadlocks += 1; });
    return result;
  };
  proto.end = async function (this: object) {
    const one = borrowed.get(this);
    if (!one) return;
    borrowed.delete(this);
    await real.query.call(one.client, "ROLLBACK");
    await real.query.call(one.client, "DISCARD ALL");
    one.free = true;
    waiting.shift()?.();
  };
  return {
    deadlocks: () => deadlocks,
    opened: () => kept.length,
    async stop() {
      Object.assign(proto, real);
      await Promise.all(kept.map(one => real.end.call(one.client)));
    },
  };
}
