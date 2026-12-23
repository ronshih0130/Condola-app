import test from "node:test";

// THROWAWAY BRANCH, never merged: this test hangs on purpose, to show what the time limit does (the shared database).
test("an ordinary test ends", () => {});
test("waits for a lock that nobody gives back (1)", async () => {
  await new Promise(done => setTimeout(done, 3_600_000));
});
