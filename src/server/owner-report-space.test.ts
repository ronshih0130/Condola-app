import assert from "node:assert/strict";
import test from "node:test";
import { shownTenant, type PaymentSpace } from "./owner-report-space";
import type { OwnerUnitRow, OwnerUnits } from "./b092-owner-units";
import type { Session } from "./types";

const session = { orgId: "org" } as Session;
const at = (roomId: string | null, primary: string | null = "測試甲"): PaymentSpace => ({ space: "4F", unitId: "u1", roomId, primary });
const unit = (roomId: string | null, tenant: string | null) => ({ unitId: "u1", roomId, tenant }) as OwnerUnitRow;
const name = async (space: PaymentSpace | undefined, units: OwnerUnits | Error) => {
  let reads = 0;
  const shown = await shownTenant(session, space, async () => { reads++; if (units instanceof Error) throw units; return units; });
  return [shown, reads];
};
const ready = (...rows: OwnerUnitRow[]): OwnerUnits => ({ state: "ready", rows });

test("OWN-38-AC11: the tenant's name is the one 我的物件 shows for that very room", async () => {
  assert.deepEqual(await name(at("r1"), ready(unit("r2", "測試乙"), unit("r1", "測試甲"))), ["測試甲", 1]);
  assert.deepEqual(await name(at(null, "測試甲〔範例資料〕"), ready(unit(null, "測試甲〔範例資料〕"))), ["測試甲", 1]);
});
test("OWN-38-AC11: no name when 我的物件 hides it, doesn't show the room, shows somebody else by now, or can't be read", async () => {
  for (const units of [ready(unit("r1", null)), ready(), ready(unit(null, "測試甲")), ready(unit("r1", "測試乙"))]) assert.deepEqual(await name(at("r1"), units), [undefined, 1]);
  for (const state of ["off", "forbidden", "unavailable"] as const) assert.deepEqual(await name(at("r1"), { state }), [undefined, 1]);
  const log = console.error; console.error = () => {};
  try { assert.deepEqual(await name(at("r1"), new Error("Synthetic read failure")), [undefined, 1]); } finally { console.error = log; }
  for (const none of [undefined, at("r1", null), { ...at(null), unitId: null }]) assert.deepEqual(await name(none, ready(unit("r1", "測試甲"))), [undefined, 0], "not even read");
});
