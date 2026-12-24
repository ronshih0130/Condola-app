// A repair page left open must not undo what was saved meanwhile (partner walk 2026-12, section 5).
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RepairSeen, repairFormKey } from "../components/repair-seen";
import { keepNewerRepairFields, repairSeen, type RepairFields } from "./repair-seen-rules";

(globalThis as { React?: typeof React }).React = React;
const base: RepairFields = { status: "assigned", vendorName: null, estimated: null, finalCost: null, costBearer: "undecided", scheduledOn: null, completedOn: null };
/** 3.0 and 4.0 don't offer the vendor's name. */
const seen: Partial<RepairFields> = { ...base };
delete seen.vendorName;
const result = (typed: Partial<RepairFields>, now: Partial<RepairFields>, shown: Partial<RepairFields> = seen) => {
  const { fields, touched, clash } = keepNewerRepairFields({ ...base, ...typed }, shown, { ...base, ...now });
  return { fields, touched: [...touched], clash };
};

test("a field that staff left alone keeps what is stored now; one they changed is stored", () => {
  const done = { status: "closed", completedOn: "2026-12-20", finalCost: 180000 };
  assert.deepEqual(result({ estimated: 90000 }, done), { fields: { ...base, ...done, estimated: 90000 }, touched: ["estimated"], clash: false });
  assert.deepEqual(result({}, done).fields, { ...base, ...done });
  assert.deepEqual(result({ status: "on_hold" }, {}), { fields: { ...base, status: "on_hold" }, touched: ["status"], clash: false });
  assert.equal(result({ scheduledOn: null }, { scheduledOn: "2026-12-20" }, { ...seen, scheduledOn: "2026-12-20" }).fields.scheduledOn, null, "emptied on purpose");
});

test("the same field changed by two people is a clash, unless both chose the same", () => {
  for (const [typed, now] of [[{ status: "on_hold" }, { status: "closed" }], [{ scheduledOn: "2026-12-21" }, { scheduledOn: "2026-12-22" }],
    [{ completedOn: "2026-12-21" }, { completedOn: "2026-12-22" }], [{ estimated: 1 }, { estimated: 2 }], [{ finalCost: 1 }, { finalCost: 2 }], [{ costBearer: "owner" }, { costBearer: "tenant" }]] as const) {
    assert.equal(result(typed, now).clash, true, JSON.stringify(typed)); assert.equal(result(typed, typed).clash, false);
  }
});

test("a field that the page didn't offer is never written", () => {
  const booked = { ...seen };
  delete booked.finalCost; delete booked.costBearer;
  assert.deepEqual(result({ finalCost: null, costBearer: "undecided" }, { finalCost: 180000, costBearer: "owner", vendorName: "Vendor" }, booked).fields,
    { ...base, finalCost: 180000, costBearer: "owner", vendorName: "Vendor" });
});

test("the hidden fields say what the page showed, and the form is drawn anew when it changes", () => {
  const ticket = { status: "assigned", vendor_name: " Some  vendor ", estimated_cost: "123450", final_cost: null, cost_bearer: "owner", scheduled_on: "2026-12-20", completed_on: null };
  const read = (booked: boolean, vendor: boolean) => {
    const form = new FormData();
    for (const [, name, value] of renderToStaticMarkup(<RepairSeen ticket={ticket} booked={booked} vendor={vendor} />).matchAll(/name="([^"]+)" value="([^"]*)"/g)) form.set(name, value);
    return repairSeen(form);
  };
  const open = { status: "assigned", estimated: 123450, scheduledOn: "2026-12-20", completedOn: null };
  assert.deepEqual(read(false, false), { ...open, finalCost: null, costBearer: "owner" });
  assert.deepEqual(read(true, false), open);
  assert.deepEqual(read(true, true), { ...open, vendorName: "Some vendor" });
  assert.equal(repairSeen(new FormData()), null);
  assert.equal(repairFormKey(ticket, false), repairFormKey({ ...ticket }, false));
  for (const change of [{ status: "closed" }, { completed_on: "2026-12-21" }, { final_cost: "1" }, { cost_bearer: "tenant" }]) assert.notEqual(repairFormKey(ticket, false), repairFormKey({ ...ticket, ...change }, false));
});
