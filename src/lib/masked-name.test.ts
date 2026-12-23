import assert from "node:assert/strict";
import test from "node:test";
import { maskedName } from "./masked-name";

test("PLT-60-AC14f: a roommate's name keeps its first and last character, and never its length", () => {
  assert.equal(maskedName("林小美"), "林○美");
  assert.equal(maskedName("歐陽小美"), "歐○美");
  assert.equal(maskedName("林美"), "林○");
  assert.equal(maskedName("𡍼小美"), "𡍼○美");
  assert.equal(maskedName(" 林小美（範例資料） "), "林○美");
  for (const nothing of ["", "林", null, undefined]) assert.equal(maskedName(nothing), "○");
});
