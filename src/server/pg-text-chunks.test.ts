import assert from "node:assert/strict";
import test from "node:test";
import { pgTextChunks } from "./pg-text-chunks";

test("J510 text chunks preserve empty input and exact multiples without a trailing chunk", () => {
  assert.deepEqual(pgTextChunks(""), { chunks: [""], characters: 0 });
  const full = "x".repeat(8192);
  assert.deepEqual(pgTextChunks(full.repeat(2)), { chunks: [full, full], characters: 16384 });
});

test("J510 CJK boundaries stay within 24 KiB per Bind value", () => {
  const full = "章".repeat(8192);
  const { chunks, characters } = pgTextChunks(full + "印");
  assert.deepEqual(chunks, [full, "印"]);
  assert.equal(Buffer.byteLength(chunks[0]), 24 * 1024);
  assert.equal(characters, 8193);
});

test("J510 never splits a surrogate pair and counts characters like PostgreSQL", () => {
  const prefix = "字".repeat(8191);
  const text = prefix + "𠮷".repeat(8193) + "尾";
  const { chunks, characters } = pgTextChunks(text);
  assert.equal(chunks[0], prefix);
  assert.equal(characters, 8191 + 8193 + 1);
  for (const part of chunks) {
    assert.ok(Array.from(part).length <= 8192);
    assert.ok(Buffer.byteLength(part) <= 24 * 1024);
  }
  assert.equal(chunks.map(part => Buffer.from(part).toString("utf8")).join(""), text);
});
