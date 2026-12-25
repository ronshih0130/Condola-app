import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { inspect } from "node:util";
import { buildStoredConsent } from "./consent";
import { commitImportBatch, dryRunImport, previewImport } from "./import-batch";
import { csvDocument, readSpreadsheet } from "../lib/spreadsheet";
import { IMPORT_FIELDS, matchColumns, tableToRows, templateHeaders, type ImportRequestRow } from "./owner-import";
import { ORG_ID, USERS, scheduleHarness } from "./r34-handover-schedule-fixtures";
import type { Session } from "./types";

let h: Awaited<ReturnType<typeof scheduleHarness>>, admin: Session;
test.before(async () => {
  h = await scheduleHarness();
  admin = { userId: USERS.admin, sessionId: h.sessions.admin, email: "admin@example.test", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID,
    liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("signup") };
});
test.after(async () => { await h?.cleanup(); });

const one = async (sql: string, args: unknown[]) => (await h.db.query(sql, args)).rows[0];
type Kind = "whole_unit" | "by_room";
type Made = { mark: string; property: string; unit: string; room: string | null };
/** `page`: as the 3.0 page 「新增物件」 saves a property, without an address yet. */
async function place(kind: Kind, page: boolean): Promise<Made> {
  const mark = randomUUID().slice(0, 8);
  const property = (await one(`INSERT INTO properties(org_id,name,address,address_display,country_code,currency,timezone,jurisdiction_id,default_rental_mode)
    SELECT $1,$2,'{"country":"TW"}',$3,'TW','TWD','Asia/Taipei',id,$4 FROM jurisdictions WHERE code='TW' RETURNING id`, [ORG_ID, `合成${mark}`, page ? null : `台北市合成路${mark}號`, kind])).id;
  const unit = (await one("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'5F',$3) RETURNING id", [ORG_ID, property, kind])).id;
  const room = kind === "by_room" ? (await one("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A') RETURNING id", [ORG_ID, unit])).id : null;
  const owner = (await one("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,$2,true) RETURNING id", [ORG_ID, `屋主${mark}`])).id;
  await h.db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,is_primary) VALUES($1,$2,$3,true)", [ORG_ID, property, owner]);
  return { mark, property, unit, room };
}
async function lease(at: Made, over: { status?: string; esign?: string; start?: string; end?: string; movedOut?: string } = {}) {
  const id = (await one(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'TWD',2000000) RETURNING id`, [ORG_ID, at.property, at.unit, at.room ? null : at.unit, at.room, over.status ?? "active", over.esign ?? "imported",
    over.start ?? "2026-01-01", over.end ?? "2032-12-31", over.movedOut ?? null])).id;
  const tenant = (await one("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'合成租客',true) RETURNING id", [ORG_ID])).id;
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, tenant]);
}
let phone = 912300000;
const row = (at: { mark: string }, over: Partial<ImportRequestRow> = {}): ImportRequestRow => ({
  line: 7, propertyName: `合成${at.mark}`, address: `台北市合成路${at.mark}號`, ownerName: `屋主${at.mark}`, ownerEmail: "", rentalMode: "整層", unitLabel: "5F", roomLabel: "", roomType: "",
  area: "", rent: "20000", tenantName: `新租客${at.mark}`, tenantPhone: `0${phone++}`, tenantEmail: "", startDate: "2026-06-01", endDate: "2033-05-31", deposit: "0", dueDay: "5",
  electricity: "", rate: "", billKwh: "", billAmount: "", depositReason: "", rateReason: "", notes: "", ...over,
});
const roomRow = (at: Made, over: Partial<ImportRequestRow> = {}) => row(at, { rentalMode: "分租", roomLabel: "A", roomType: "套房", ...over });
const named = (issues: { line: number; key: string; severity: string }[]) => issues.filter(issue => issue.severity === "error").map(issue => [issue.line, issue.key]);
const leases = async (at: Made) => (await one("SELECT count(*)::int AS n FROM leases WHERE property_id=$1", [at.property])).n;
/** The preview, the check of the whole file and the save all name the same row, and nothing is saved. */
async function refused(at: Made, rows: ImportRequestRow[], expected: [number, string][], label: string) {
  const before = await leases(at), file = { fileName: `${at.mark}.csv`, rows };
  assert.deepEqual(named(await previewImport(admin, file)), expected, `${label}: preview`);
  assert.deepEqual(named((await dryRunImport(admin, file)).errors), expected, `${label}: check`);
  const saved = await commitImportBatch(admin, file);
  assert.deepEqual([named(saved.errors), saved.created.leases], [expected, 0], `${label}: save`);
  assert.equal(await leases(at), before, `${label}: nothing saved`);
}

const states: [string, Parameters<typeof lease>[1]][] = [
  ["active", {}],
  ["not active yet", { status: "pending_signature", esign: "not_sent" }],
  ["online signing in progress", { status: "pending_signature", esign: "sent" }],
  ["signed by one side", { status: "pending_signature", esign: "partially_signed" }],
  ["starts later", { start: "2028-01-01" }],
  ["ended, its days still count", { status: "ended", start: "2025-01-01", end: "2026-05-31", movedOut: "2026-07-10" }],
];
for (const page of [false, true]) {
  const how = page ? "a property from the 3.0 page, without an address" : "a property with an address";
  test(`the preview names a row that overlaps a lease, on ${how}`, async () => {
    for (const [label, over] of states) {
      const whole = await place("whole_unit", page); await lease(whole, over);
      await refused(whole, [row(whole)], [[7, "im_e_occupied"]], `whole unit, ${label}`);
      await refused(whole, [roomRow(whole)], [[7, "im_e_mode"]], `a room in a whole unit, ${label}`);
      const room = await place("by_room", page); await lease(room, over);
      await refused(room, [roomRow(room)], [[7, "im_e_occupied"]], `room, ${label}`);
      await refused(room, [row(room)], [[7, "im_e_mode"]], `the whole of a unit rented by room, ${label}`);
    }
    // The way of renting changed after the lease ended: its days still count at the other level.
    const gone = states[states.length - 1][1];
    const nowRooms = await place("whole_unit", page); await lease(nowRooms, gone);
    await h.db.query("UPDATE units SET rental_mode='by_room' WHERE id=$1", [nowRooms.unit]);
    await refused(nowRooms, [roomRow(nowRooms)], [[7, "im_e_occupied"]], "a room on days of a whole-unit lease");
    const nowWhole = await place("by_room", page); await lease(nowWhole, gone);
    await h.db.query("UPDATE units SET rental_mode='whole_unit' WHERE id=$1", [nowWhole.unit]);
    await refused(nowWhole, [row(nowWhole)], [[7, "im_e_occupied"]], "a whole unit on days of a room's lease");
  });

  test(`a free unit that is already there takes the lease, on ${how}`, async () => {
    for (const kind of ["whole_unit", "by_room"] as const) {
      const at = await place(kind, page);
      const saved = await commitImportBatch(admin, { fileName: `${at.mark}.csv`, rows: [kind === "by_room" ? roomRow(at) : row(at)] });
      assert.deepEqual([named(saved.errors), saved.created.properties, saved.created.units, saved.created.rooms, saved.created.leases], [[], 0, 0, 0, 1]);
      assert.equal((await one("SELECT unit_id FROM leases WHERE property_id=$1", [at.property])).unit_id, at.unit);
    }
  });
}

test("the preview names a row whose unit or room is archived", async () => {
  for (const page of [false, true]) {
    const at = await place("whole_unit", page);
    await h.db.query("UPDATE units SET archived_at=now() WHERE id=$1", [at.unit]);
    await refused(at, [row(at)], [[7, "im_e_archived"]], "unit");
    const by = await place("by_room", page);
    await h.db.query("UPDATE rooms SET archived_at=now() WHERE id=$1", [by.room]);
    await refused(by, [roomRow(by)], [[7, "im_e_archived"]], "room");
  }
});

test("two properties with one name: the row is never put on one of them by chance", async () => {
  const at = await place("whole_unit", true), twin = await place("whole_unit", true);
  await h.db.query("UPDATE properties SET name=$2 WHERE id=$1", [twin.property, `合成${at.mark}`]);
  await lease(at);
  for (const unitLabel of ["5F", "9F"]) await refused(at, [row(at, { unitLabel })], [[7, "im_e_property_which"]], `no address, ${unitLabel}`);
  assert.equal(await leases(twin), 0);
  // An address decides.
  await h.db.query("UPDATE properties SET address_display=$2 WHERE id=$1", [at.property, `台北市合成路${at.mark}號`]);
  await refused(at, [row(at)], [[7, "im_e_occupied"]], "the one at the address");
  await refused(at, [row(at, { address: `臺北市合成路${at.mark}號` })], [[7, "im_e_property_which"]], "an address of neither");
  assert.equal(await leases(twin), 0);
});

test("MGT-222-AC5: a unit registered under another property than the row names never takes the lease without a word", async () => {
  const address = (at: Made) => `台北市合成路${at.mark}號`;
  const other = { name: "im_e_other_property", noSuch: "im_e_other_property_new", notice: "im_w_other_property" };
  // The named property has no address, another one, or the same one; it has the same unit, or not.
  for (const own of ["none", "another", "same"] as const) for (const unit of [true, false]) {
    const there = await place("whole_unit", false), mine = await place("whole_unit", own === "none");
    if (own === "same") await h.db.query("UPDATE properties SET address_display=$2 WHERE id=$1", [mine.property, address(there)]);
    if (!unit) await h.db.query("DELETE FROM units WHERE id=$1", [mine.unit]);
    const file = row(mine, { address: address(there) }), label = `${own} address, ${unit ? "with" : "without"} the unit`;
    if (own === "same" && unit) {
      const saved = await commitImportBatch(admin, { fileName: `${mine.mark}.csv`, rows: [file] });
      assert.deepEqual([named(saved.errors), await leases(mine), await leases(there)], [[], 1, 0], label);
      continue;
    }
    await refused(mine, [file], [[7, other.name]], label);
    assert.deepEqual((await previewImport(admin, { fileName: "x.csv", rows: [file] })).find(issue => issue.key === other.name)?.vars, { a: `合成${there.mark}`, b: `合成${mine.mark}` });
    assert.equal(await leases(there), 0, label);
    // The way on that the sentence gives: the address and the unit on the named property.
    await h.db.query("UPDATE properties SET address_display=$2 WHERE id=$1", [mine.property, address(there)]);
    if (!unit) await h.db.query("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'5F','whole_unit')", [ORG_ID, mine.property]);
    const saved = await commitImportBatch(admin, { fileName: `${mine.mark}.csv`, rows: [file] });
    assert.deepEqual([named(saved.errors), await leases(mine), await leases(there)], [[], 1, 0], `${label}, corrected`);
  }
  // No property has the name: the row can be imported, and the notice says where the lease goes.
  const there = await place("whole_unit", false), nobody = `沒有${there.mark}`;
  const file = row(there, { propertyName: nobody });
  // Another row makes that property, before or after: then it exists.
  const makes = row(there, { propertyName: nobody, unitLabel: "9F", line: 8, ownerName: `新屋主${there.mark}` });
  const same = { ...file, ownerName: makes.ownerName };
  for (const rows of [[same, makes], [makes, same]]) await refused(there, rows, [[7, other.noSuch]], "made by the same file");
  const shown = await previewImport(admin, { fileName: "x.csv", rows: [file] });
  assert.deepEqual(shown.map(issue => [issue.severity, issue.key, issue.vars]), [["warn", other.notice, { a: `合成${there.mark}`, b: nobody }]]);
  const saved = await commitImportBatch(admin, { fileName: "x.csv", rows: [file] });
  assert.deepEqual([named(saved.errors), saved.created.properties, await leases(there)], [[], 0, 1]);
  // Without a lease the row would give the other property a room, so it is refused. A second room with a lease has the notice.
  const rooms = await place("by_room", false), byName = { propertyName: `沒有${rooms.mark}` };
  await refused(rooms, [roomRow(rooms, { ...byName, roomLabel: "B", tenantName: "", tenantPhone: "", startDate: "", endDate: "", deposit: "" })], [[7, other.noSuch]], "no lease");
  assert.deepEqual((await previewImport(admin, { fileName: "x.csv", rows: ["A", "B"].map((roomLabel, at) => roomRow(rooms, { ...byName, roomLabel, line: at + 7 })) })).map(issue => [issue.line, issue.key]),
    [[7, other.notice], [8, other.notice]]);
  // An imported unit keeps the address of its file, also on a property without one; its property may have no other unit.
  const kept = await place("whole_unit", true), twin = await place("whole_unit", false);
  await h.db.query("UPDATE units SET import_address_key=(SELECT address_key FROM properties WHERE id=$2) WHERE id=$1", [kept.unit, twin.property]);
  const mine = await commitImportBatch(admin, { fileName: "x.csv", rows: [row(kept, { address: address(twin) })] });
  assert.deepEqual([named(mine.errors), await leases(kept), await leases(twin)], [[], 1, 0]);
  // Two rows of one file, one owner, name two saved properties at one address; the first makes the unit.
  const [p, q] = [await place("by_room", false), await place("by_room", false)];
  await h.db.query("DELETE FROM rooms WHERE unit_id = ANY($1::uuid[])", [[p.unit, q.unit]]); await h.db.query("DELETE FROM units WHERE id = ANY($1::uuid[])", [[p.unit, q.unit]]);
  await h.db.query("UPDATE properties SET address_display=$2 WHERE id=$1", [q.property, address(p)]);
  const owner = { ownerName: `屋主${p.mark}`, ownerEmail: `o.${p.mark}@example.test` };
  const both = await previewImport(admin, { fileName: "x.csv", rows: [roomRow(p, owner), roomRow(q, { ...owner, address: address(p), roomLabel: "B", line: 8 })] });
  assert.deepEqual(both.map(issue => [issue.line, issue.key, issue.vars]), [[8, other.name, { a: `合成${p.mark}`, b: `合成${q.mark}` }]]);
  // The right name says nothing, and neither does the same row once it is in.
  assert.deepEqual((await previewImport(admin, { fileName: "x.csv", rows: [file] })).map(issue => issue.key), ["im_row_exists"]);
  const right = await place("whole_unit", false);
  assert.deepEqual(await previewImport(admin, { fileName: "x.csv", rows: [row(right)] }), []);
});

test("the preview names a row with the Email of another tenant, saved or in the same file", async () => {
  const at = await place("whole_unit", false), email = `t.${at.mark}@example.test`;
  await h.db.query("INSERT INTO contacts(org_id,display_name,is_tenant,email) VALUES($1,'合成租客',true,$2)", [ORG_ID, email]);
  await refused(at, [row(at, { tenantEmail: email.toUpperCase() })], [[7, "im_e_tenant_email_no_phone"]], "saved, no phone");
  await h.db.query("UPDATE contacts SET phone_e164='+886911000111' WHERE org_id=$1 AND email=$2", [ORG_ID, email]);
  await refused(at, [row(at, { tenantEmail: email.toUpperCase() })], [[7, "im_e_tenant_email"]], "saved");
  const file = `f.${at.mark}@example.test`;
  await refused(at, [row(at, { tenantEmail: file }), row(at, { line: 8, unitLabel: "6F", tenantName: "另一位", tenantEmail: file })], [[8, "im_e_tenant_email"]], "file");
  // The same person on two units, and an archived tenant's Email, are fine.
  await h.db.query("UPDATE contacts SET archived_at=now() WHERE org_id=$1 AND email=$2", [ORG_ID, email]);
  // What stands in the way of the lease is said first.
  await lease(at);
  await h.db.query("INSERT INTO contacts(org_id,display_name,is_tenant,email) VALUES($1,'合成租客',true,$2)", [ORG_ID, file]);
  await refused(at, [row(at, { tenantEmail: file })], [[7, "im_e_occupied"]], "the lease first");
  const first = row(at, { tenantEmail: email, unitLabel: "7F" });
  const saved = await commitImportBatch(admin, { fileName: `${at.mark}.csv`, rows: [first, { ...first, line: 8, unitLabel: "6F" }] });
  assert.deepEqual([named(saved.errors), saved.created.leases, saved.created.tenants], [[], 2, 1]);
});

test("a file with two-digit years: the preview names each row, and a direct save without the preview is refused too", async () => {
  const at = { mark: randomUUID().slice(0, 8) }, floor = (label: string, over: Partial<ImportRequestRow>) => row(at, { unitLabel: label, tenantName: `租客${at.mark}${label}`, ...over });
  const typed = [floor("1F", { startDate: "115/6/1" }), floor("2F", { startDate: "26/12/1" }), floor("3F", { startDate: "12/1/26" }), floor("4F", { startDate: "民國26年12月1日" }), floor("5F", { startDate: "1937/12/1" }), floor("6F", { startDate: "99/3/1" })];
  const file = await readSpreadsheet("a.csv", new TextEncoder().encode(csvDocument([templateHeaders("zh-TW"), ...typed.map(item => IMPORT_FIELDS.map(key => item[key]))])));
  const rows = tableToRows(file.rows, matchColumns(file.rows[0]), file.rowNumbers), wrong: [number, string][] = [[3, "im_e_date"], [4, "im_e_date"], [5, "im_e_date"], [6, "im_e_date"]];
  assert.deepEqual(named(await previewImport(admin, { fileName: "a.csv", rows })), wrong, "preview");
  const count = async () => (await one("SELECT count(*)::int AS n FROM properties WHERE org_id=$1 AND name=$2", [ORG_ID, `合成${at.mark}`])).n;
  const saved = await commitImportBatch(admin, { fileName: "a.csv", rows });
  assert.deepEqual([named(saved.errors), saved.created.leases, await count()], [wrong, 0, 0], "a direct save of the whole file");
  const alone = await commitImportBatch(admin, { fileName: "b.csv", rows: [rows[1]] });
  assert.deepEqual([named(alone.errors), await count()], [[[3, "im_e_date"]], 0], "a direct save of one such row");
  const good = await commitImportBatch(admin, { fileName: "c.csv", rows: rows.filter(item => !wrong.some(([line]) => line === item.line)) });
  assert.deepEqual([good.errors, good.created.leases], [[], 2]);
  const dates = await h.db.query("SELECT l.start_date::text AS start FROM leases l JOIN properties p ON p.id=l.property_id WHERE p.org_id=$1 AND p.name=$2 ORDER BY 1", [ORG_ID, `合成${at.mark}`]);
  assert.deepEqual(dates.rows.map(item => item.start), ["2010-03-01", "2026-06-01"]);
});

test("a refusal that only shows at saving names its row too, also with a reason for the deposit", async () => {
  // Stands for a rule of the database that the plan doesn't know.
  await h.db.query(`CREATE FUNCTION app.test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF TG_TABLE_NAME='leases' THEN IF NEW.rent_amount_minor=7770000 THEN RAISE EXCEPTION 'x' USING ERRCODE='23P01'; END IF;
    ELSIF NEW.label='77F' THEN RAISE EXCEPTION 'x' USING ERRCODE='23505'; END IF; RETURN NEW; END $$`);
  for (const table of ["leases", "units"]) await h.db.query(`CREATE TRIGGER zz_test_refuse BEFORE INSERT ON public.${table} FOR EACH ROW EXECUTE FUNCTION app.test_refuse()`);
  try {
    const at = await place("whole_unit", true);
    for (const [over, key] of [
      [{ rent: "77700" }, "im_e_occupied"], [{ rent: "77700", deposit: "310800", depositReason: "合成原因" }, "im_e_occupied"], [{ unitLabel: "77F" }, "im_e_saved"],
    ] as [Partial<ImportRequestRow>, string][]) {
      const saved = await commitImportBatch(admin, { fileName: `${at.mark}.csv`, rows: [row(at, { line: 2, unitLabel: "1F" }), row(at, { line: 3, unitLabel: "2F", ...over }), row(at, { line: 4, unitLabel: "3F" })] });
      assert.deepEqual([named(saved.errors), saved.created.leases, saved.created.units], [[[3, key]], 0, 0]);
      assert.deepEqual(await one(`SELECT (SELECT count(*)::int FROM leases WHERE property_id=$1) AS leases, (SELECT count(*)::int FROM units WHERE property_id=$1) AS units,
        (SELECT count(*)::int FROM contacts WHERE org_id=$2 AND display_name=$3) AS tenants, (SELECT count(*)::int FROM import_jobs WHERE column_map->>'fileName'=$4) AS jobs`,
        [at.property, ORG_ID, `新租客${at.mark}`, `${at.mark}.csv`]), { leases: 0, units: 1, tenants: 0, jobs: 0 });
    }
    // Rows are written a hundred at a time: a refusal in the second hundred takes the first back too.
    const many = Array.from({ length: 130 }, (_, i) => row(at, { line: i + 2, unitLabel: `U${i}`, ...(i === 119 ? { rent: "77700" } : {}) }));
    const saved = await commitImportBatch(admin, { fileName: `${at.mark}.csv`, rows: many });
    assert.deepEqual([named(saved.errors), await leases(at)], [[[121, "im_e_occupied"]], 0]);
  } finally { for (const table of ["leases", "units"]) await h.db.query(`DROP TRIGGER zz_test_refuse ON public.${table}`); }
});

test("a unit that someone adds while the import runs is used, not refused", async () => {
  const at = await place("whole_unit", true), c = await h.begin("admin");
  try {
    await c.query("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'6F','whole_unit')", [ORG_ID, at.property]);
    const saving = commitImportBatch(admin, { fileName: `${at.mark}.csv`, rows: [row(at, { unitLabel: "6F" })] });
    saving.catch(() => {});
    for (let i = 0; !(await h.db.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rowCount; i++) {
      assert.ok(i < 100, "the import never waited");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await c.query("COMMIT");
    const saved = await saving;
    assert.deepEqual([named(saved.errors), saved.created.units, saved.created.leases], [[], 0, 1]);
  } finally { await h.close(c); }
});

test("checking a file saves nothing and writes none of it to the log (MGT-117-AC18)", async () => {
  const at = await place("whole_unit", true), mark = randomUUID().slice(0, 8);
  const file = { fileName: `${mark}.csv`, rows: [
    row(at, { ownerName: `屋主${mark}`, ownerEmail: `owner-${mark}@example.test`, tenantName: `租客${mark}`, tenantEmail: `tenant-${mark}@example.test`, notes: `備註${mark}` }),
    row(at, { line: 8, unitLabel: "", startDate: `不是日期${mark}`, tenantName: `租客乙${mark}` }),
  ] };
  const tables = (await h.db.query("SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema') ORDER BY 1")).rows.map(({ name }) => name as string);
  assert.ok(tables.includes("public.contacts") && tables.includes("public.audit_log") && tables.includes("public.import_jobs"));
  const state = async () => {
    const all: Record<string, string> = {};
    for (const name of tables) all[name] = (await one(`SELECT count(*) || ':' || coalesce(md5(string_agg(t::text, '|' ORDER BY t::text)), '') AS state FROM ${name} t`, [])).state;
    return all;
  };
  const written: string[] = [], methods = ["log", "info", "warn", "error", "debug"] as const, kept = methods.map(name => console[name]);
  const before = await state();
  let issues: Awaited<ReturnType<typeof previewImport>>;
  for (const name of methods) console[name] = (...args: unknown[]) => { written.push(inspect(args, { depth: 9 })); };
  try { issues = await previewImport(admin, file); } finally { methods.forEach((name, i) => { console[name] = kept[i]; }); }
  assert.ok(issues.some(issue => issue.line === 8 && issue.severity === "error"), "the second row is refused, so a refusal is covered too");
  assert.deepEqual(await state(), before);
  assert.equal(written.join("\n").includes(mark), false);
});
