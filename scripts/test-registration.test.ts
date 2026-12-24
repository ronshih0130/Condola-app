import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loadTestLists } from "./run-test-lists.mjs";

test("every source and script test is registered in a suite manifest or specialty script", () => {
  assert.doesNotThrow(() => loadTestLists());
});

// The test runner reads these characters in a path as a pattern, so the file is not found, no test runs and the
// command still ends well. A test for such a folder goes beside it, or above it, on a plain path.
const PATTERN_CHARACTERS = /[[\]*?{}()!]/;
const readAsPattern = (files: string[]) => files.filter(file => PATTERN_CHARACTERS.test(file));

/** Every test file of the two folders the runner takes files from, whether a list names it or not. */
function testFiles(folder: string): string[] {
  const root = fileURLToPath(new URL("../", import.meta.url));
  return readdirSync(`${root}${folder}`, { withFileTypes: true }).flatMap(entry => {
    const file = `${folder}/${entry.name}`;
    return entry.isDirectory() ? testFiles(file) : entry.name.includes(".test.") ? [file] : [];
  });
}

test("no test file has a path that the runner reads as a pattern", () => {
  const files = ["src", "scripts"].flatMap(testFiles);
  assert.ok(files.includes("scripts/test-registration.test.ts"));
  assert.deepEqual(readAsPattern(files), []);
});

test("the path check refuses each pattern character, in a folder and in a file name", () => {
  for (const character of "[]*?{}()!") {
    const files = [`src/a${character}/one.test.ts`, `src/a/one${character}.test.ts`];
    assert.deepEqual(readAsPattern(files), files);
  }
  assert.deepEqual(readAsPattern(["src/app/v/one-page.test.tsx", "scripts/a_b/one.two.test.mjs"]), []);
});
