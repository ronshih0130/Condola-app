import assert from "node:assert/strict";
import { Client } from "pg";

/** Install only around the request. The fixture's client is already open and never counted. */
export async function oneAtATime<T>(request: () => Promise<T>, limit = false, expectedPeak: 0 | 1 = 1) {
  const proto = Client.prototype as unknown as Record<"connect" | "end", (this: unknown, ...args: unknown[]) => unknown>;
  const { connect, end } = proto;
  const open = new Set<unknown>();
  let peak = 0;
  proto.connect = function (...args) {
    peak = Math.max(peak, open.size + 1);
    if (limit && open.size) throw new Error("No second connection available");
    open.add(this);
    return connect.apply(this, args);
  };
  // Count the connection until the request releases it, regardless of how long the socket takes to close.
  proto.end = function (...args) { open.delete(this); return end.apply(this, args); };
  try {
    const result = await request();
    if (expectedPeak === 0) assert.equal(peak, 0, "refused before a database read");
    else assert.equal(peak, 1, "peak simultaneous request connections");
    assert.equal(open.size, 0);
    return result;
  } finally { Object.assign(proto, { connect, end }); }
}
