import { AsyncLocalStorage } from "node:async_hooks";
import React from "react";

/**
 * React's `cache` keeps one answer per request only inside a server render; under node:test it is a plain passthrough,
 * so a page measured there would read its session and switches again for every caller. Import this file before the page
 * under test and run each request in `inRequest`: a cached read is then shared inside that request and never outside it.
 */
type Store = Map<unknown, { args: unknown[]; value: unknown }[]>;
const requests = new AsyncLocalStorage<Store>();
const passthrough = <A extends unknown[], R>(read: (...args: A) => R) => (...args: A): R => {
  const store = requests.getStore();
  if (!store) return read(...args);
  const kept = store.get(read) ?? [];
  store.set(read, kept);
  const same = kept.find(entry => entry.args.length === args.length && entry.args.every((arg, i) => Object.is(arg, args[i])));
  if (same) return same.value as R;
  const value = read(...args);
  kept.push({ args, value });
  return value;
};
Object.assign(React, { cache: passthrough });

export const inRequest = <T>(run: () => Promise<T>): Promise<T> => requests.run(new Map(), run);
