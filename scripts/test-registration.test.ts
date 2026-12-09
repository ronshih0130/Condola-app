import assert from "node:assert/strict";
import test from "node:test";
import { loadTestLists } from "./run-test-lists.mjs";

test("every source and script test is registered in a suite manifest or specialty script", () => {
  assert.doesNotThrow(() => loadTestLists());
});
