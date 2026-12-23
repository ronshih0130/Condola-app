import assert from "node:assert/strict";
import test from "node:test";
import { ownerQuestionsOf } from "../components/import-wizard";
import { readImportBody } from "./import-batch";
import { addOwner, emptyIndex, planRows, rowHasError, savedAnswer, validateImportRows, type ImportRequestRow, type ParsedImportRow, type RowPlan } from "./owner-import";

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
  const answered = validateImportRows(input, TODAY, null, { file: ["王大明"], saved: [], other: [] });
  assert.equal(answered.some(rowHasError), false);
  const plans = planRows(answered, emptyIndex());
  assert.equal(plans.filter((plan) => plan.createOwner).length, 1);
  assert.equal(plans[0].ownerId, plans[1].ownerId);
});

test("a name with an Email on one property and none on another is asked, and yes means one person", () => {
  const input = [row(2, second), row(3, { ownerEmail: "wang@example.com" })];
  assert.deepEqual(validateImportRows(input, TODAY).map(errors), [["im_e_owner_ask"], ["im_e_owner_ask"]]);
  const plans = planRows(validateImportRows(input, TODAY, null, { file: ["王大明"], saved: [], other: [] }), emptyIndex());
  assert.equal(plans.filter((plan) => plan.createOwner).length, 1);
  assert.equal(plans[0].ownerId, plans[1].ownerId);
});

test("two owners with one name and their own Emails: the row without an Email cannot be answered with yes", () => {
  const input = [
    row(2, { ownerEmail: "one@example.com" }), row(3, { ...second, ownerEmail: "two@example.com" }),
    row(4, { propertyName: "海景大樓", address: "基隆市海景路3號" }),
  ];
  const rows = validateImportRows(input, TODAY, null, { file: ["王大明"], saved: [], other: [] });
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
  const wrong = { file: ["王大明"], saved: ["own-9"], other: [] };
  assert.deepEqual(errors(planRows(validateImportRows(input, TODAY, null, wrong), saved(owners), wrong)[0]), ["im_e_owner_saved"]);
  const yes = { file: [], saved: ["own-1"], other: [] };
  const [plan] = planRows(validateImportRows(input, TODAY, null, yes), saved(owners), yes);
  assert.deepEqual([errors(plan), plan.ownerId, plan.createOwner], [[], "own-1", false]);
});

test("two saved owners with one name need an Email", () => {
  const index = saved([{ id: "own-1", name: "王大明", email: null }, { id: "own-2", name: "王大明", email: "two@example.com" }]);
  const yes = { file: [], saved: ["own-1"], other: [] };
  assert.deepEqual(errors(planRows(validateImportRows([row(2, second)], TODAY, null, yes), index, yes)[0]), ["im_e_owner_which"]);
  const [plan] = planRows(validateImportRows([row(2, { ...second, ownerEmail: "two@example.com" })], TODAY), index);
  assert.deepEqual([errors(plan), plan.ownerId], [[], "own-2"]);
});

test("a unit of another property: the way on names a property only when it is saved", () => {
  const index = (names: string[]) => {
    const known = saved([]);
    known.propertyNames.set("prop-1", "丙");
    known.units.set("台北市大安區河岸路1號\n1F", { id: "unit-1", propertyId: "prop-1", mode: "whole_unit" });
    for (const name of names) known.properties.set(name, { id: `prop-${name}`, addressKey: "" });
    return known;
  };
  const wrong = row(2, { propertyName: "甲", unitLabel: "1F", ownerEmail: "wang@example.com" }), makes = row(3, { propertyName: "甲", unitLabel: "9F", ownerEmail: "wang@example.com" });
  const plan = (rows: ImportRequestRow[], names: string[] = []) => planRows(validateImportRows(rows, TODAY), index(names)).find((item) => item.row.line === 2)!.issues.filter((issue) => issue.severity === "error").map((issue) => [issue.key, issue.vars]);
  const vars = { a: "丙", b: "甲" };
  assert.deepEqual(plan([wrong], ["甲"]), [["im_e_other_property", vars]], "saved");
  assert.deepEqual(plan([wrong, makes], ["甲"]), [["im_e_other_property", vars]], "saved, and another row names it");
  for (const rows of [[wrong], [wrong, makes], [makes, wrong]]) assert.deepEqual(plan(rows), [["im_e_other_property_new", vars]], `not saved, ${rows.length} rows`);
});

test("two names for one saved property under other property names are refused", () => {
  const index = () => {
    const known = saved([]);
    known.units.set("台北市大安區河岸路1號\n1F", { id: "unit-1", propertyId: "prop-1", mode: "whole_unit" });
    known.units.set("台北市大安區河岸路1號\n2F", { id: "unit-2", propertyId: "prop-1", mode: "whole_unit" });
    return known;
  };
  const rows = (lease: Partial<ImportRequestRow>[]) => planRows(validateImportRows([
    row(2, { propertyName: "甲", unitLabel: "1F", ownerEmail: "wang@example.com", ...lease[0] }),
    row(3, { propertyName: "乙", unitLabel: "2F", ownerName: "李小美", ownerEmail: "li@example.com", ...lease[1] }),
  ], TODAY), index());
  const terms = { startDate: "2026-11-01", endDate: "2027-10-31", deposit: "0", dueDay: "5" };
  // Spec-Change: MGT-222-AC5. Without a lease, a row no longer gives an owner to a property that it doesn't name.
  assert.deepEqual(rows([{ ...terms, tenantName: "陳一", tenantPhone: "0912345671" }, { ...terms, tenantName: "陳二", tenantPhone: "0912345672" }]).map(errors), [[], ["im_e_owner_current"]]);
  // Neither 甲 nor 乙 exists, so the sentence doesn't send anyone there.
  assert.deepEqual(rows([]).map(errors), [["im_e_other_property_new"], ["im_e_other_property_new"]]);
});

test("the request carries the answers, and a malformed one is refused", async () => {
  const read = (sameOwners: unknown) => readImportBody(new Request("http://localhost/api/import", {
    method: "POST", body: JSON.stringify({ mode: "commit", fileName: "a.csv", rows: [], sameOwners }),
  }));
  assert.deepEqual((await read({ file: ["王大明"], saved: ["own-1"], other: [] })).sameOwners, { file: ["王大明"], saved: ["own-1"], other: [] });
  assert.equal("sameOwners" in await read(undefined), false);
  for (const bad of [[], "x", { file: ["王大明"], saved: [] }, { file: "王大明", saved: [], other: [] }, { file: [1], saved: [], other: [] }, { file: [] }, { file: ["x".repeat(1001)], saved: [], other: [] }]) {
    await assert.rejects(() => read(bad), (error: { key?: string }) => error.key === "im_body");
  }
});

test("a yes for one name says nothing about another", () => {
  const input = [row(2, {}), row(3, second), row(4, { propertyName: "海景大樓", address: "基隆市海景路3號", ownerName: "陳先生" }),
    row(5, { propertyName: "湖景大樓", address: "台北市內湖區湖景路4號", ownerName: "陳先生" })];
  const rows = validateImportRows(input, TODAY, null, { file: ["王大明"], saved: [], other: [] });
  assert.deepEqual(rows.map(errors), [[], [], ["im_e_owner_ask"], ["im_e_owner_ask"]]);
});

test("the same letters in another case are the same name", () => {
  assert.deepEqual(validateImportRows([row(2, { ownerName: "Ann Lee" }), row(3, { ownerName: "ANN LEE" })], TODAY).map(errors), [[], []]);
});

test("a saved property with the same owner name and another Email says it is the Email", () => {
  const index = saved([{ id: "own-1", name: "王大明", email: "old@example.com", propertyId: "prop-1" }]);
  const [plan] = planRows(validateImportRows([row(2, { ownerEmail: "new@example.com" })], TODAY), index);
  assert.deepEqual([errors(plan), plan.issues[0].vars?.name], [["im_e_owner_current_email"], "王大明"]);
});

test("a saved owner without an Email is asked about when the file gives one, and either answer settles it", () => {
  const owners = [{ id: "own-1", name: "王大明", email: null, propertyId: "prop-1" }];
  const input = [row(2, {}), row(3, { ...second, ownerEmail: "w@example.com" })];
  const yesFile = { file: ["王大明"], saved: [] as string[], other: [] as string[] };
  const plan = (answers: typeof yesFile) => planRows(validateImportRows(input, TODAY, null, answers), saved(owners), answers);
  const asked = plan(yesFile);
  assert.deepEqual(asked.map(errors), [[], ["im_e_owner_saved"]]);
  assert.deepEqual([asked[1].issues[0].vars?.id, asked[1].issues[0].vars?.email], ["own-1", "w@example.com"]);
  assert.deepEqual(plan({ ...yesFile, saved: ["own-1"] }).map(errors)[1], ["im_e_owner_saved"], "an answer about the name alone does not cover the Email");
  const answer = savedAnswer("own-1", "w@example.com");
  assert.deepEqual(plan({ ...yesFile, saved: [answer] }).map((item) => [item.ownerId, item.createOwner]), [["own-1", false], ["own-1", false]]);
  const [other] = planRows(validateImportRows([input[1]], TODAY), saved(owners), { ...yesFile, other: [answer] });
  assert.deepEqual([errors(other), other.createOwner], [[], true]);
});

test("a second Email under one saved name is asked on its own", () => {
  const owners = [{ id: "own-1", name: "王大明", email: null }];
  const input = [row(2, { ...second, ownerEmail: "a@example.com" }),
    row(3, { propertyName: "海景大樓", address: "基隆市海景路3號", ownerEmail: "b@example.com" })];
  const yes = { file: [], saved: [savedAnswer("own-1", "a@example.com")], other: [] };
  const plans = planRows(validateImportRows(input, TODAY, null, yes), saved(owners), yes);
  assert.deepEqual(plans.map(errors), [[], ["im_e_owner_saved"]]);
});

test("an Email typed as a name does not join two owners", () => {
  const plans = planRows(validateImportRows([
    row(2, { ownerName: "wang@example.com" }), row(3, { ...second, ownerName: "李小美", ownerEmail: "wang@example.com" }),
  ], TODAY), emptyIndex());
  assert.deepEqual(plans.map(errors), [[], []]);
  assert.notEqual(plans[0].ownerId, plans[1].ownerId);
});

test("two property names at one address and unit still have one owner", () => {
  const rows = validateImportRows([
    row(2, { rentalMode: "分租", unitLabel: "3F", roomLabel: "A" }),
    row(3, { propertyName: "乙", rentalMode: "分租", unitLabel: "3F", roomLabel: "B", ownerName: "李小美" }),
  ], TODAY);
  assert.deepEqual(rows.map((item) => errors(item).filter((key) => key.startsWith("im_e_owner"))), [["im_e_owner_property"], ["im_e_owner_property"]]);
});

test("without any saved Email, the row has to be added by hand", () => {
  const index = saved([{ id: "own-1", name: "王大明", email: null }, { id: "own-2", name: "王大明", email: null }]);
  const [plan] = planRows(validateImportRows([row(2, second)], TODAY), index);
  assert.deepEqual([errors(plan), plan.blocked], [["im_e_owner_which_none"], true]);
});

test("the question names three properties at most, and says how many there are", () => {
  const index = emptyIndex();
  addOwner(index, { id: "own-1", name: "王大明", email: null, properties: ["甲", "乙", "丙", "丁"] });
  const [plan] = planRows(validateImportRows([row(2, second)], TODAY), index);
  const [question] = ownerQuestionsOf([{ ...plan.row, issues: plan.issues }]);
  assert.deepEqual([question.props, question.count], ["甲、乙、丙", 4]);
});

test("the page asks once for each name and each saved owner, with the answer the server checks", () => {
  const file = validateImportRows([row(2, {}), row(3, second)], TODAY);
  assert.deepEqual(ownerQuestionsOf(file).map((item) => [item.kind, item.value, item.key]), [["file", "王大明", "im_owner_q_file"]]);
  const ask = (ownerEmail: string, propertyId?: string) => {
    const [plan] = planRows(validateImportRows([row(2, { ...second, ownerEmail })], TODAY), saved([{ id: "own-1", name: "王大明", email: null, propertyId }]));
    const [question] = ownerQuestionsOf([{ ...plan.row, issues: plan.issues }, { ...plan.row, issues: plan.issues }]);
    return [question.kind, question.value, question.key];
  };
  assert.deepEqual(ask(""), ["saved", "own-1", "im_owner_q_saved_none"]);
  assert.deepEqual(ask("w@example.com", "prop-1"), ["saved", savedAnswer("own-1", "w@example.com"), "im_owner_q_saved_email"]);
});

test("several names in one owner cell are refused, except the exact name of an owner already in Condola (MGT-209-AC12)", () => {
  const plan = (ownerName: string, index = emptyIndex()) => errors(planRows(validateImportRows([row(2, { ownerName })], TODAY), index)[0]);
  for (const cell of ["王一、王二", "王一/王二", "王一／王二", "王一,王二", "王一，王二", "王一\n王二", "王一\r\n王二"]) assert.deepEqual(plan(cell), ["im_e_owner_several"], JSON.stringify(cell));
  for (const cell of ["王一", "Ann Lee", " 王一\n"]) assert.deepEqual(plan(cell), [], JSON.stringify(cell));
  const company = () => saved([{ id: "own-1", name: "A/B 資產", email: null, propertyId: "prop-1" }]);
  assert.deepEqual([plan("A/B 資產", company()), plan("Ａ／Ｂ資產", company())], [[], []], "a saved company with a slash in its name, also with other width or spacing");
  const joined = () => saved([{ id: "own-1", name: "王一王二", email: null, propertyId: "prop-1" }]);
  assert.deepEqual(plan("王一\n王二", joined()), ["im_e_owner_several"], "a line break is not part of the saved name");
  // The same cell on two properties is refused at once, not first asked whether it is one person.
  const twice = validateImportRows([row(2, { ownerName: "王一、王二" }), row(3, { ...second, ownerName: "王一、王二" })], TODAY);
  assert.deepEqual(planRows(twice, emptyIndex()).map(errors), [["im_e_owner_several"], ["im_e_owner_several"]]);
  // A saved company on two properties still gets the question about the saved owner.
  const two = validateImportRows([row(2, { ownerName: "A/B 資產" }), row(3, { ...second, ownerName: "A/B 資產" })], TODAY);
  assert.deepEqual(planRows(two, company()).map(errors), [[], ["im_e_owner_saved"]]);
});
