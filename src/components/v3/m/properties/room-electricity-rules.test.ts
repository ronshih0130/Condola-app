/** 房間資料, 電費方式 (Ron 2026-12-29 09:42 PT, through the CoS): three things, each said for itself. What the room itself has; what it follows from
 * its home while it has nothing of its own; and the import's mark 「含在租金」. The mark is no way of charging: only a stored way is billed
 * (utility-posting takes the room's way, else the home's). Rules only, no page, no database. */
import assert from "node:assert/strict";
import test from "node:test";
import * as rules from "./room-page-rules";

type Space = { electricity: string | null; electricityIncluded?: boolean | null; unitElectricity?: string | null };
const own = (space: Space) => rules.electricityWay(space);
const home = (space: Space) => (rules as unknown as { inheritedWay(space: Space): string | null }).inheritedWay(space);
const mark = (space: Space) => (rules as unknown as { markedInRent(space: Space): boolean }).markedInRent(space);
const said = (space: Space) => [own(space), home(space), mark(space)];
const offered = (kind: "room" | "whole_unit", space: Space) => rules.electricityChoices(kind, space).map(choice => `${choice.value || "-"}=${choice.way}`).join(" ");
const FOUR = "-=unset submeter=meter shared=included tenant_direct=direct";
const PARENTS = [null, undefined, "", "submeter", "by_reading", "even", "shared", "tenant_direct"];

test("a room without a way of its own is 未設定, imported or not, whatever its home has: the mark is never read as a way", () => {
 for (const electricityIncluded of [true, false, null, undefined]) for (const unitElectricity of PARENTS)
  assert.equal(own({ electricity: null, electricityIncluded, unitElectricity }), "unset", JSON.stringify({ electricityIncluded, unitElectricity }));
});

test("chosen 含在租金 is 含在租金, imported or not, whatever the home has", () => {
 for (const electricityIncluded of [true, false, null]) for (const unitElectricity of PARENTS)
  assert.deepEqual(said({ electricity: "shared", electricityIncluded, unitElectricity }), ["included", null, electricityIncluded === true]);
});

test("what the home has is listed only for a room without a way of its own, and only when the home has one", () => {
 const ways = { submeter: "meter", by_reading: "meter", even: "even", shared: "included", tenant_direct: "direct" } as const;
 for (const [unitElectricity, way] of Object.entries(ways)) for (const electricityIncluded of [true, false]) {
  assert.deepEqual(said({ electricity: null, electricityIncluded, unitElectricity }), ["unset", way, electricityIncluded], unitElectricity);
  for (const electricity of ["submeter", "by_reading", "shared", "tenant_direct", "even"]) assert.equal(home({ electricity, electricityIncluded, unitElectricity }), null, `${electricity} of its own, home ${unitElectricity}`);
 }
 for (const unitElectricity of [null, undefined, "", "something_new"]) assert.equal(home({ electricity: null, unitElectricity }), null, `home: ${unitElectricity}`);
});

test("the import's mark is said only when it is set, beside whatever the room has", () => {
 for (const electricity of [null, "submeter", "by_reading", "shared", "tenant_direct", "even"]) {
  assert.equal(mark({ electricity, electricityIncluded: true }), true);
  for (const electricityIncluded of [false, null, undefined]) assert.equal(mark({ electricity, electricityIncluded }), false);
 }
});

test("租客自繳 is never guessed: only a room that has it stored says it, and one that was cleared is 未設定 again", () => {
 for (const electricityIncluded of [true, false, null]) for (const unitElectricity of PARENTS.filter(parent => parent !== "tenant_direct")) {
  const cleared = { electricity: null, electricityIncluded, unitElectricity };
  assert.equal(said(cleared).includes("direct"), false, JSON.stringify(cleared));
  assert.equal(offered("room", cleared), FOUR);
 }
 assert.deepEqual(said({ electricity: "tenant_direct", electricityIncluded: true, unitElectricity: "submeter" }), ["direct", null, true]);
 // The home pays Taipower itself: that is the home's, listed as the home's, and the room stays 未設定.
 assert.deepEqual(said({ electricity: null, unitElectricity: "tenant_direct" }), ["unset", "direct", false]);
});

test("every room is offered the same four, 未設定 first and 含在租金 among them, imported or not; an older 平均分攤 stays as a fifth", () => {
 for (const electricityIncluded of [true, false, null, undefined]) for (const unitElectricity of PARENTS) {
  for (const electricity of [null, "submeter", "shared", "tenant_direct"]) assert.equal(offered("room", { electricity, electricityIncluded, unitElectricity }), FOUR, JSON.stringify({ electricity, electricityIncluded, unitElectricity }));
  assert.equal(offered("room", { electricity: "by_reading", electricityIncluded, unitElectricity }), FOUR.replace("submeter", "by_reading"), "a stored way is offered as it is stored");
  assert.equal(offered("room", { electricity: "even", electricityIncluded, unitElectricity }), `${FOUR} even=even`);
 }
 assert.equal(offered("whole_unit", { electricity: null, electricityIncluded: true }), FOUR.replace("submeter", "by_reading"));
});

test("the price counts only for a meter: the room's own, or its home's while the room has none", () => {
 for (const [electricity, unitElectricity, metered] of [["submeter", null, true], ["by_reading", "shared", true], ["", "submeter", true], ["", "by_reading", true],
  ["", null, false], ["", "even", false], ["", "shared", false], ["shared", "submeter", false], ["tenant_direct", "by_reading", false], ["even", "submeter", false]] as const)
  assert.equal(rules.chargedByMeter(electricity, unitElectricity), metered, `${electricity || "none"} / ${unitElectricity}`);
});
