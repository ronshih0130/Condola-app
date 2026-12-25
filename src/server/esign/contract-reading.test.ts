import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

// Reading a contract is proof for the signature. A browser without a PDF viewer never loads such a frame, or says it has loaded and shows nothing.
test("no page of the app shows a PDF in the browser's own viewer", () => {
  const files = execFileSync("git", ["ls-files", "src/*.tsx"], { encoding: "utf8" }).split("\n").filter(file => file && !/\.test\.tsx$/.test(file));
  assert.ok(files.includes("src/components/esign-review.tsx"));
  assert.deepEqual(files.filter(file => /<(?:iframe|embed|object)\b/.test(readFileSync(file, "utf8"))), [], "a frame depends on the browser's PDF viewer");
});
