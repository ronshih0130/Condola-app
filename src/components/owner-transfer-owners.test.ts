import assert from "node:assert/strict";
import test from "node:test";
import { transferOwners, transferProperty } from "./owner-transfer-owners";

const property = (propertyId: string, ownerId: string, more: Partial<Parameters<typeof transferOwners>[0][number]> = {}) => ({ propertyId, ownerId,
  property: propertyId, owner: "王屋主", currency: "TWD", minorUnit: 2, archiveState: "active" as const, periods: [{ from: "2026-01-01", to: null as string | null }], ...more });

test("one choice per owner and currency; two owners of the same name stay apart", () => {
  const owners = transferOwners([property("a", "o1"), property("b", "o2"), property("c", "o1"), property("d", "o1", { currency: "USD" })]);
  assert.deepEqual(owners.map(owner => [owner.key, owner.properties.map(p => p.propertyId)]), [["o1:TWD", ["a", "c"]], ["o1:USD", ["d"]], ["o2:TWD", ["b"]]]);
});

test("the record names a property that the owner had on that day, first one that isn't archived", () => {
  const [owner] = transferOwners([
    property("sold", "o1", { periods: [{ from: "2026-01-01", to: "2026-06-30" }] }),
    property("old", "o1", { archiveState: "archived" }),
    property("new", "o1", { periods: [{ from: "2026-07-01", to: null }] }),
  ]);
  const on = (day: string) => transferProperty(owner, day)?.propertyId;
  assert.deepEqual(["2025-12-31", "2026-01-01", "2026-06-30", "2026-07-01"].map(on), [undefined, "sold", "sold", "new"]);
  assert.equal(transferProperty(transferOwners([property("old", "o1", { archiveState: "archived" })])[0], "2026-02-01")?.propertyId, "old");
  assert.equal(on(""), undefined);
  assert.equal(transferProperty(undefined, "2026-02-01"), undefined);
});
