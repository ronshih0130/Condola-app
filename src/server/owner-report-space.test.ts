import assert from "node:assert/strict";
import test from "node:test";
import { shownTenants, type PaymentSpace } from "./owner-report-space";
import type { OwnerUnitRow, OwnerUnits } from "./b092-owner-units";
import type { Session } from "./types";

const session = { orgId: "org" } as Session;
const at = (roomId: string | null, only = true): PaymentSpace => ({ space: "4F", unitId: "u1", roomId, only });
const unit = (roomId: string | null, tenant: string | null) => ({ unitId: "u1", roomId, tenant }) as OwnerUnitRow;
const names = async (spaces: Record<string, PaymentSpace>, units: OwnerUnits | Error) => {
  let reads = 0;
  const found = await shownTenants(session, new Map(Object.entries(spaces)), async () => { reads++; if (units instanceof Error) throw units; return units; });
  return { reads, names: Object.fromEntries(found) };
};
const ready = (...rows: OwnerUnitRow[]): OwnerUnits => ({ state: "ready", rows });

test("OWN-38-AC11: the tenant's name is the one 我的物件 shows for that very room, read once", async () => {
  assert.deepEqual(await names({ a: at("r1"), b: at("r2"), c: at(null) }, ready(unit("r1", "測試甲"), unit("r2", "測試乙"))), { reads: 1, names: { a: "測試甲", b: "測試乙" } });
});
test("OWN-38-AC11: no name when 我的物件 hides it, doesn't show the room, or could show another lease; and none when it can't be read", async () => {
  assert.deepEqual((await names({ a: at("r1") }, ready(unit("r1", null)))).names, {});
  assert.deepEqual((await names({ a: at("r1") }, ready())).names, {});
  assert.deepEqual(await names({ a: at("r1", false), b: { ...at(null), unitId: null } }, ready(unit("r1", "測試甲"))), { reads: 0, names: {} });
  for (const state of ["off", "forbidden", "unavailable"] as const) assert.deepEqual((await names({ a: at("r1") }, { state })).names, {});
  const log = console.error; console.error = () => {};
  try { assert.deepEqual((await names({ a: at("r1") }, new Error("Synthetic read failure"))).names, {}); } finally { console.error = log; }
});
