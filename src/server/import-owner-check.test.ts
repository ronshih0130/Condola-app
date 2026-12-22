import assert from "node:assert/strict";
import test from "node:test";
import { readImportBody } from "./import-batch";
import { addOwner, emptyIndex, planRows, rowHasError, validateImportRows, type ImportRequestRow, type ParsedImportRow, type RowPlan } from "./owner-import";

// A property belongs to one owner, or to co-owners who share all of it, and the import never merges two owners by itself.
const TODAY = "2026-12-22";

function row(line: number, overrides: Partial<ImportRequestRow>): ImportRequestRow {
  return {
    line, propertyName: "河岸大樓", address: "台北市大安區河岸路1號", ownerName: "王大明", ownerEmail: "", rentalMode: "整層",
    unitLabel: `${line}F`, roomLabel: "", roomType: "", area: "", rent: "20000", tenantName: "", tenantPhone: "", tenantEmail: "",
    startDate: "", endDate: "", deposit: "", dueDay: "", electricity: "", rate: "", billKwh: "", billAmount: "", opening: "",
    depositReason: "", rateReason: "", notes: "", ...overrides,
  };
}

const errors = (item: ParsedImportRow | RowPlan) => item.issues.filter((issue) => issue.severity === "error").map((issue) => issue.key);
const second = { propertyName: "山景大樓", address: "台北市文山區山景路2號" };

function saved(owners: { id: string; name: string; email: string | null; propertyId?: string }[]) {
  const index = emptyIndex();
  index.properties.set("河岸大樓", { id: "prop-1", addressKey: "台北市大安區河岸路1號" });
  for (const owner of owners) {
    const item = { id: owner.id, name: owner.name, email: owner.email, properties: owner.propertyId ? ["河岸大樓"] : [] };
    addOwner(index, item);
    if (owner.propertyId) index.propertyOwners.set(owner.propertyId, [...(index.propertyOwners.get(owner.propertyId) ?? []), item]);
  }
  return index;
}

test("two owners on one property: every row of that property is refused, the rest of the file is not", () => {
  const rows = validateImportRows([
    row(2, { ownerName: "王大明", ownerEmail: "wang@example.com" }),
    row(3, { ownerName: "李小美", ownerEmail: "li@example.com" }),
    row(4, { ...second, ownerName: "陳先生" }),
  ], TODAY);
  assert.deepEqual(rows.map(errors), [["im_e_owner_property"], ["im_e_owner_property"], []]);
});

test("one owner written with other spacing or width, or with the Email on one row only, is still one owner", () => {
  const rows = validateImportRows([
    row(2, { ownerName: "Ann Lee", ownerEmail: "ann@example.com" }), row(3, { ownerName: "Ａnn  Lee" }),
  ], TODAY);
  assert.deepEqual(rows.map(errors), [[], []]);
  assert.equal(rows[1].ownerEmail, "ann@example.com", "the same property and the same name is the same person");
});

test("one Email with two names is refused on every one of those rows", () => {
  const rows = validateImportRows([
    row(2, { ownerName: "王大明", ownerEmail: "home@example.com" }),
    row(3, { ...second, ownerName: "王小美", ownerEmail: "HOME@example.com" }),
  ], TODAY);
  assert.deepEqual(rows.map(errors), [["im_e_owner_email"], ["im_e_owner_email"]]);
});

test("one name on two properties without an Email is asked, and the answer lets it through", () => {
  const input = [row(2, {}), row(3, second)];
  assert.deepEqual(validateImportRows(input, TODAY).map(errors), [["im_e_owner_ask"], ["im_e_owner_ask"]]);
  assert.equal(validateImportRows(input, TODAY)[0].issues[0].vars?.name, "王大明");
  const answered = validateImportRows(input, TODAY, null, { file: ["王大明"], saved: [] });
  assert.equal(answered.some(rowHasError), false);
  const plans = planRows(answered, emptyIndex());
  assert.equal(plans.filter((plan) => plan.createOwner).length, 1);
  assert.equal(plans[0].ownerId, plans[1].ownerId);
});

test("a name with an Email on one property and none on another is asked, and yes means one person", () => {
  const input = [row(2, second), row(3, { ownerEmail: "wang@example.com" })];
  assert.deepEqual(validateImportRows(input, TODAY).map(errors), [["im_e_owner_ask"], ["im_e_owner_ask"]]);
  const plans = planRows(validateImportRows(input, TODAY, null, { file: ["王大明"], saved: [] }), emptyIndex());
  assert.equal(plans.filter((plan) => plan.createOwner).length, 1);
  assert.equal(plans[0].ownerId, plans[1].ownerId);
});

test("two owners with one name and their own Emails: the row without an Email cannot be answered with yes", () => {
  const input = [
    row(2, { ownerEmail: "one@example.com" }), row(3, { ...second, ownerEmail: "two@example.com" }),
    row(4, { propertyName: "海景大樓", address: "基隆市海景路3號" }),
  ];
  const rows = validateImportRows(input, TODAY, null, { file: ["王大明"], saved: [] });
  assert.deepEqual(rows.map(errors), [[], [], ["im_e_owner_which"]]);
});

test("a property already in Condola keeps its owner", () => {
  const index = saved([{ id: "own-1", name: "王大明", email: "wang@example.com", propertyId: "prop-1" }]);
  const [other] = planRows(validateImportRows([row(2, { ownerName: "李小美", ownerEmail: "li@example.com" })], TODAY), index);
  assert.deepEqual(errors(other), ["im_e_owner_current"]);
  assert.equal(other.blocked, true);
  assert.equal(other.issues[0].vars?.name, "王大明");
  const [same] = planRows(validateImportRows([row(2, {})], TODAY), index);
  assert.deepEqual([errors(same), same.ownerId, same.createOwner], [[], "own-1", false], "the same name on the same property is not asked");
});

test("a row may name either co-owner of a property", () => {
  const index = saved([
    { id: "own-1", name: "王大明", email: null, propertyId: "prop-1" }, { id: "own-2", name: "李小美", email: null, propertyId: "prop-1" },
  ]);
  const [plan] = planRows(validateImportRows([row(2, { ownerName: "李小美" })], TODAY), index);
  assert.deepEqual([errors(plan), plan.ownerId], [[], "own-2"]);
});

test("a saved Email under another name is refused, and the message names the saved owner", () => {
  const index = saved([{ id: "own-1", name: "王大明", email: "home@example.com" }]);
  const [plan] = planRows(validateImportRows([row(2, { ownerName: "王小美", ownerEmail: "home@example.com" })], TODAY), index);
  assert.deepEqual([errors(plan), plan.blocked, plan.issues[0].vars?.name], [["im_e_owner_email_saved"], true, "王大明"]);
});

test("a saved owner with the same name is asked about, and only an answer for that owner counts", () => {
  const owners = [{ id: "own-1", name: "王大明", email: null }];
  const input = [row(2, second)];
  const [asked] = planRows(validateImportRows(input, TODAY), saved(owners));
  assert.deepEqual([errors(asked), asked.blocked, asked.issues[0].vars?.id], [["im_e_owner_saved"], true, "own-1"]);
  const wrong = { file: ["王大明"], saved: ["own-9"] };
  assert.deepEqual(errors(planRows(validateImportRows(input, TODAY, null, wrong), saved(owners), wrong)[0]), ["im_e_owner_saved"]);
  const yes = { file: [], saved: ["own-1"] };
  const [plan] = planRows(validateImportRows(input, TODAY, null, yes), saved(owners), yes);
  assert.deepEqual([errors(plan), plan.ownerId, plan.createOwner], [[], "own-1", false]);
});

test("two saved owners with one name need an Email", () => {
  const index = saved([{ id: "own-1", name: "王大明", email: null }, { id: "own-2", name: "王大明", email: "two@example.com" }]);
  const yes = { file: [], saved: ["own-1"] };
  assert.deepEqual(errors(planRows(validateImportRows([row(2, second)], TODAY, null, yes), index, yes)[0]), ["im_e_owner_which"]);
  const [plan] = planRows(validateImportRows([row(2, { ...second, ownerEmail: "two@example.com" })], TODAY), index);
  assert.deepEqual([errors(plan), plan.ownerId], [[], "own-2"]);
});

test("two names for one saved property under other property names are refused", () => {
  const index = saved([]);
  index.units.set("台北市大安區河岸路1號\n1F", { id: "unit-1", propertyId: "prop-1", mode: "whole_unit" });
  index.units.set("台北市大安區河岸路1號\n2F", { id: "unit-2", propertyId: "prop-1", mode: "whole_unit" });
  const plans = planRows(validateImportRows([
    row(2, { propertyName: "甲", unitLabel: "1F", ownerEmail: "wang@example.com" }),
    row(3, { propertyName: "乙", unitLabel: "2F", ownerName: "李小美", ownerEmail: "li@example.com" }),
  ], TODAY), index);
  assert.deepEqual(plans.map(errors), [[], ["im_e_owner_current"]]);
});

test("the request carries the answers, and a malformed one is refused", async () => {
  const read = (sameOwners: unknown) => readImportBody(new Request("http://localhost/api/import", {
    method: "POST", body: JSON.stringify({ mode: "commit", fileName: "a.csv", rows: [], sameOwners }),
  }));
  assert.deepEqual((await read({ file: ["王大明"], saved: ["own-1"] })).sameOwners, { file: ["王大明"], saved: ["own-1"] });
  assert.equal("sameOwners" in await read(undefined), false);
  for (const bad of [[], "x", { file: "王大明", saved: [] }, { file: [1], saved: [] }, { file: [] }, { file: ["x".repeat(501)], saved: [] }]) {
    await assert.rejects(() => read(bad), (error: { key?: string }) => error.key === "im_body");
  }
});
