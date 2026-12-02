import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);
const { scripts } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));

// Expand the chained npm script in place, so duplicates across the two lists are caught too.
function listedFiles(name, parents = []) {
  assert.ok(!parents.includes(name), `recursive script: ${name}`);
  assert.ok(scripts[name], `missing script: ${name}`);
  return scripts[name].split(" && ").flatMap(command => {
    const words = command.split(/\s+/);
    if (words[0] === "npm" && words[1] === "run") {
      assert.equal(words.length, 3, command);
      return listedFiles(words[2], [...parents, name]);
    }
    const firstFile = words.findIndex(word => /\.test\.(?:tsx?|mjs)$/.test(word));
    assert.ok(firstFile > 0, `no files in: ${command}`);
    const files = words.slice(firstFile);
    assert.ok(files.every(file => /\.test\.(?:tsx?|mjs)$/.test(file)), command);
    return files;
  });
}

test("test:rls (including nested scripts) lists each existing test file exactly once", () => {
  const files = listedFiles("test:rls");
  const seen = new Set();
  for (const file of files) {
    assert.ok(!seen.has(file), `duplicate RLS test file: ${file}`);
    assert.ok(existsSync(new URL(file, root)), `missing RLS test file: ${file}`);
    seen.add(file);
  }
});
