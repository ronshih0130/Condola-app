// 電費登記: 「試算」 pressed twice. The page and the action themselves on a disposable clone: what the form sends is what stands in its fields.
import { inRequest } from "./test-request-cache";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import nextHeaders from "next/headers";
import nextServer from "next/server";
import React from "react";
import { prerenderToNodeStream } from "react-dom/static";
import UtilityPostingPage from "@/app/m/rent/utilities/page";
import { actionPrepareUtility } from "./actions";
import { buildStoredConsent } from "./consent";
import { query, withClient } from "./db";
import { ORG_ID, USERS } from "./ids";
import { sessionTokenHash } from "./session";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { updateProperty, updateSpace } from "./portfolio";
import { changeTaipowerPayer } from "./taipower-bill";
import { monthBounds } from "./money";
import { confirmElectricityReview, typedElectricity } from "./utility-correction";

const typedMonth = (session: Parameters<typeof typedElectricity>[0], unit: string, month: string) => typedElectricity(session, unit, monthBounds(month));

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
Object.assign(globalThis, { React });
const MONTH = "2026-11", manager: Session = { userId: USERS.manager, sessionId: "", email: "manager@example.invalid", name: "Synthetic", kind: "staff", role: "manager",
  orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
const token = randomUUID();

test.before(async () => {
  clone = await cloneTestDatabase();
  const consent = buildStoredConsent("reconsent");
  await query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)",
    [USERS.manager, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  manager.sessionId = await withClient(c => insertTestAuthSession(c, manager.userId));
  await query("UPDATE auth_sessions SET token_hash=$2 WHERE id=$1", [manager.sessionId, sessionTokenHash(token)]);
  await query(`INSERT INTO platform_settings(key,value) VALUES('brand_v3',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [ORG_ID]);
  await query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]);
  await query("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v2\":true,\"brand_v3\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  mock.method(nextHeaders, "cookies", async () => ({ get: (key: string) => key.endsWith("condola_session") ? { value: token } : undefined }));
  mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/m/rent/utilities" }));
  mock.method(nextServer, "connection", async () => {});
});
test.after(async () => { mock.restoreAll(); await clone?.cleanup(); });

const insert = async (sql: string, values: unknown[]) => (await query<{ id: string }>(`${sql} RETURNING id::text`, values)).rows[0].id;
/** One flat with a let room A and an empty room B. */
async function home(method = "by_reading") {
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [ORG_ID, `Synthetic ${randomUUID()}`]);
  const owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true)", [ORG_ID]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, property, owner]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method,rate_per_kwh) VALUES($1,$2,'1F','by_room',$3,5)", [ORG_ID, property, method]);
  const rooms = [];
  for (const label of ["A", "B"]) rooms.push(await insert("INSERT INTO rooms(org_id,unit_id,label,electricity_method,rate_per_kwh) VALUES($1,$2,$3,$4,5)", [ORG_ID, unit, label, method]));
  const lease = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,'active','imported','2026-01-01','2027-12-31','TWD',1000000)`, [ORG_ID, property, unit, rooms[0]]);
  const tenant = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)", [ORG_ID]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, tenant]);
  return { property, owner, unit, rooms, start: `/m/rent/utilities?unit=${unit}&month=${MONTH}` };
}
type Fields = [name: string, value: string][];
const router = { push() {}, replace() {}, refresh() {}, prefetch() {}, back() {}, forward() {} } as never;
const open = (href: string) => inRequest(async () => {
  const page = await UtilityPostingPage({ searchParams: Promise.resolve(Object.fromEntries(new URL(href, "http://127.0.0.1").searchParams)) });
  const errors: unknown[] = [];
  const { prelude } = await prerenderToNodeStream(<AppRouterContext.Provider value={router}>{page}</AppRouterContext.Provider>, { onError: error => { errors.push(error); } });
  let html = "";
  for await (const chunk of prelude) html += chunk;
  if (errors.length) throw errors[0];
  return html;
});
/** The fields of the form as a browser sends them. An unanswered radio button isn't sent. */
function fields(html: string): Fields {
  const form = html.match(/<form[^>]*data-testid="utility-form"[\s\S]*?<\/form>/)?.[0] ?? assert.fail("the form isn't there");
  return [...form.matchAll(/<input[^>]*>/g)].flatMap(([input]): Fields => {
    const name = input.match(/ name="([^"]*)"/)?.[1];
    return name && !name.startsWith("$") && !(input.includes('type="radio"') && !input.includes("checked")) ? [[name, input.match(/ value="([^"]*)"/)?.[1] ?? ""]] : [];
  });
}
const has = (html: string) => Object.fromEntries(fields(html).filter(([name]) => name === "billTotal" || name === "totalKwh"));
/** 「試算」 with the form as it stands, and `typed` over it (in order, for the rooms' fields). Gives the page's next address. */
async function tryIt(html: string, typed: Record<string, string | string[]> = {}) {
  const form = new FormData(), seen: Record<string, number> = {};
  for (const [name, value] of fields(html)) {
    const over = typed[name], at = seen[name] = (seen[name] ?? -1) + 1;
    form.append(name, over === undefined ? value : Array.isArray(over) ? over[at] : over);
  }
  for (const answer of ["taipowerPayer", "again"]) if (typeof typed[answer] === "string" && !form.has(answer)) form.append(answer, typed[answer]);
  const thrown = await inRequest(() => actionPrepareUtility(form)).then(() => assert.fail("no redirect"), (error: { digest?: string }) => error);
  const to = thrown.digest?.match(/^NEXT_REDIRECT;\w+;(.*);\d+;$/)?.[1] ?? assert.fail(String(thrown));
  assert.doesNotMatch(to, /error=/);
  return to;
}
async function confirm(href: string) {
  const at = new URL(href, "http://127.0.0.1").searchParams, review = (await query<{ id: string }>("SELECT inputs->>'review' AS id FROM utility_allocation_runs WHERE id=$1", [at.get("run")])).rows[0].id;
  await confirmElectricityReview(manager, at.get("run")!, review);
}
const costs = async (property: string) => (await query("SELECT description, amount_minor::int AS amount FROM expenses WHERE property_id=$1 AND status<>'void'", [property])).rows;
const stored = async (href: string) => (await query("SELECT inputs - 'review' - 'order' AS inputs, total_amount_minor AS total FROM utility_allocation_runs WHERE id=$1", [new URL(href, "http://127.0.0.1").searchParams.get("run")])).rows[0];
/** Room A 900 kWh, the empty room B 100. */
const READ = { prevKwh: ["100", "200"], currKwh: ["1000", "300"], taipowerPayer: "company" };

test("「試算」 twice, the second one unchanged: the bill and the total still stand in the form, and the owner's cost is still there", async () => {
  const h = await home(), first = await tryIt(await open(h.start), { ...READ, billTotal: "6000", totalKwh: "1050" });
  assert.doesNotMatch(first, /6000|1050|bill|kwh/, "no figure in the address");
  const page = await open(first), before = await stored(first), second = await tryIt(page), again = await open(second), after = await stored(second);
  await confirm(second);
  assert.deepEqual(await costs(h.property), [{ description: "台電帳單", amount: 600000 }], "the owner bears the bill");
  assert.deepEqual([has(page), has(again)], [{ billTotal: "6000", totalKwh: "1050" }, { billTotal: "6000", totalKwh: "1050" }]);
  assert.deepEqual(after, before, "worked out from the same figures");
});

test("a bill that is really emptied is none: the tenant's part stays, nothing is deducted, and the field stays blank", async () => {
  const h = await home(), first = await tryIt(await open(h.start), { ...READ, billTotal: "6000", totalKwh: "" });
  const page = await open(first);
  assert.deepEqual(has(page), { billTotal: "6000", totalKwh: "" }, "the rooms' sum isn't offered as a typed total");
  const second = await tryIt(page, { billTotal: "" });
  assert.deepEqual(has(await open(second)), { billTotal: "", totalKwh: "" });
  await confirm(second);
  assert.deepEqual(await costs(h.property), []);
});

test("a total equal to the rooms' sum, and 平均分攤 with and without a total", async () => {
  const equal = await home(), first = await tryIt(await open(equal.start), { ...READ, billTotal: "6000", totalKwh: "1000" });
  assert.deepEqual(has(await open(first)), { billTotal: "6000", totalKwh: "1000" }, "the bill is compared with it");
  // Nothing in the run tells this total from a blank one. The next 試算 gives the same.
  const none = await home(), blank = await tryIt(await open(none.start), { ...READ, billTotal: "", totalKwh: "1000" }), before = await stored(blank), page = await open(blank);
  assert.deepEqual(has(page), { billTotal: "", totalKwh: "" });
  assert.deepEqual(await stored(await tryIt(page)), before);
  for (const totalKwh of ["", "1000"]) {
    const even = await home("even"), href = await tryIt(await open(even.start), { taipowerPayer: "company", billTotal: "6000", totalKwh });
    assert.deepEqual(has(await open(href)), { billTotal: "6000", totalKwh });
  }
});

test("a bill below the price by a rounding only: the second 「試算」, unchanged, isn't refused", async () => {
  // 202 kWh × 4.3 is NT$869, the two rooms are NT$434 each: no difference is left, but the bill is below the price of the total.
  const h = await home(), first = await tryIt(await open(h.start), { taipowerPayer: "company", rate: "4.3", prevKwh: ["0", "0"], currKwh: ["101", "101"], billTotal: "868", totalKwh: "202" });
  const page = await open(first), before = await stored(first);
  assert.deepEqual(await stored(await tryIt(page)), before);
  assert.deepEqual(has(page), { billTotal: "868", totalKwh: "202" });
});

test("「尚未設定電費」 isn't said of a unit with a split", async () => {
  const h = await home();
  assert.doesNotMatch(await open(`${h.start}&historyUnit=${h.unit}`), /尚未設定電費|最近的分攤/);
});

const CONFIRM = /data-testid="utility-confirm"/, BILLED = { ...READ, rate: "6", billTotal: "6000", totalKwh: "1050" };

test("the month chosen again after 「試算」 opens with it; the readings typed once more register the bill too", async () => {
  const h = await home(), first = await tryIt(await open(h.start), BILLED), before = await stored(first), tried = await open(first), again = await open(h.start);
  const second = await tryIt(again, { prevKwh: READ.prevKwh, currKwh: READ.currKwh });
  assert.deepEqual(await costs(h.property), [], "nothing before 確認登記電費");
  await confirm(second);
  assert.deepEqual(await costs(h.property), [{ description: "台電帳單", amount: 600000 }], "the owner bears the bill, once");
  const typed = (html: string) => fields(html).filter(([name]) => name !== "kwh");
  assert.deepEqual(typed(again), typed(tried), "readings, meters, price, bill and total as from the list");
  assert.match(tried, CONFIRM);
  assert.doesNotMatch(again, CONFIRM, "the old result isn't here: 「試算」 comes first");
  assert.deepEqual([has(again), await stored(second)], [{ billTotal: "6000", totalKwh: "1050" }, before]);
  // Registered: its own path, with the question what this is for.
  assert.match(await open(h.start), /data-testid="electricity-again"/);
  assert.doesNotMatch(again, /data-testid="electricity-again"/);
});

test("two meters, chosen again after 「試算」, are still two", async () => {
  const h = await home(), meters = async (html: string) => fields(html).filter(([name]) => name === "meters").map(([, value]) => value);
  await confirm(await tryIt(await open(h.start), BILLED));
  await query("UPDATE utility_allocation_runs r SET inputs = inputs || '{\"meters\":2}' FROM meters m WHERE m.id = r.meter_id AND m.unit_id = $1", [h.unit]);
  const december = h.start.replace(MONTH, "2026-12"), form = await open(december);
  assert.deepEqual(await meters(form), ["2"]);
  await tryIt(form, { ...BILLED, prevKwh: ["1000", "300"], currKwh: ["1100", "400"] });
  assert.deepEqual(await meters(await open(december)), ["2"]);
  await tryIt(await open(december), { meters: "1" });
  assert.deepEqual(await meters(await open(december)), ["1"], "one meter, as answered");
});

test("another month and another unit open as before, and each keeps its own", async () => {
  const [a, b] = [await home(), await home()], blank = { billTotal: "", totalKwh: "" };
  const typed = (html: string) => fields(html).filter(([name]) => name === "prevKwh" || name === "currKwh").map(([, value]) => value);
  const first = await tryIt(await open(a.start), BILLED), other = await open(b.start), december = await open(a.start.replace(MONTH, "2026-12"));
  for (const html of [other, december]) assert.deepEqual([has(html), typed(html)], [blank, ["", "", "", ""]]);
  await tryIt(other, { ...READ, billTotal: "3000", totalKwh: "" });
  assert.deepEqual(has(await open(a.start)), { billTotal: "6000", totalKwh: "1050" });
  assert.deepEqual(has(await open(b.start)), { billTotal: "3000", totalKwh: "" });
  await confirm(await tryIt(await open(b.start)));
  await confirm(first);
  assert.deepEqual([await costs(a.property), await costs(b.property)], [600000, 300000].map(amount => [{ description: "台電帳單", amount }]));
});

test("an emptied bill stays empty when the month is chosen again, and after a refusal only what was typed last stands there", async () => {
  const h = await home();
  const second = await tryIt(await open(await tryIt(await open(h.start), BILLED)), { billTotal: "" });
  assert.deepEqual(has(await open(h.start)), { billTotal: "", totalKwh: "1050" });
  const refused = await open(`${h.start}&bill=70&kwh=&error=errors.amount`);
  assert.deepEqual(has(refused), { billTotal: "70", totalKwh: "" });
  assert.doesNotMatch(refused, CONFIRM, "the 試算 before it can't be registered from here");
  await confirm(second);
  assert.deepEqual(await costs(h.property), []);
});

/** 「修改物件電費設定」, with nothing else changed but the name. */
const settings = (h: Awaited<ReturnType<typeof home>>, rate: string, split = "reading") => updateProperty(manager, h.property, { name: `Synthetic ${randomUUID()}`, city: "台北市", district: "信義區", street: "範例路1號",
  ownerContactId: h.owner, electricity: { serial: "", split, bill: "", usage: "", rate, opened: { bill: "", usage: "", split: "", rate: "" } } });
const price = (html: string) => Number(fields(html).find(([name]) => name === "rate")?.[1] || NaN);
const tenants = async (href: string) => (await query("SELECT room_id::text AS room, amount_minor::int AS amount FROM utility_allocation_lines WHERE run_id=$1 AND bearer='tenant' ORDER BY amount_minor DESC", [new URL(href, "http://127.0.0.1").searchParams.get("run")])).rows;

test("the unit's price was changed after 「試算」: the month chosen again has today's price, and everything else as typed", async () => {
  const h = await home(), first = await tryIt(await open(h.start), { ...READ, billTotal: "6000", totalKwh: "1050" });
  assert.deepEqual(await tenants(first), [{ room: h.rooms[0], amount: 450000 }], "900 kWh at 5");
  await settings(h, "6");
  const again = await open(h.start);
  assert.equal(price(again), 6, "today's price counts");
  assert.doesNotMatch(again, CONFIRM);
  assert.deepEqual(has(again), { billTotal: "6000", totalKwh: "1050" });
  assert.deepEqual(fields(again).filter(([name]) => name === "prevKwh" || name === "currKwh").map(([, value]) => value), ["100", "1000", "200", "300"]);
  const second = await tryIt(again);
  await confirm(second);
  assert.deepEqual(await tenants(second), [{ room: h.rooms[0], amount: 540000 }], "900 kWh at 6");
  assert.deepEqual(await costs(h.property), [{ description: "台電帳單", amount: 600000 }]);
});

test("a price typed for this month only comes back, also after another change of the property", async () => {
  const h = await home();
  await tryIt(await open(h.start), BILLED);
  assert.equal(price(await open(h.start)), 6);
  await settings(h, "5");
  assert.equal(price(await open(h.start)), 6, "the unit's own price is still 5");
  await settings(h, "5.5");
  assert.equal(price(await open(h.start)), 5.5);
  await settings(h, "5");
  assert.equal(price(await open(h.start)), 5, "changed and changed back: today's price");
});

test("the split, who pays Taipower and a new tenant count as they are when the month is chosen again", async () => {
  const split = await home();
  await tryIt(await open(split.start), { ...READ, billTotal: "6000", totalKwh: "1050" });
  await settings(split, "5", "even");
  const even = await open(split.start);
  assert.doesNotMatch(even, /name="currKwh"|data-testid="utility-confirm"/);
  assert.deepEqual(has(even), { billTotal: "6000", totalKwh: "1050" });
  assert.deepEqual(await tenants(await tryIt(even)), [{ room: split.rooms[0], amount: 300000 }], "half of the bill");

  const payer = await home(), admin: Session = { ...manager, userId: USERS.admin, role: "admin", sessionId: await withClient(c => insertTestAuthSession(c, USERS.admin)) };
  await tryIt(await open(payer.start), BILLED);
  await changeTaipowerPayer(admin, payer.property, "owner");
  const paid = await open(payer.start);
  assert.doesNotMatch(paid, CONFIRM);
  await confirm(await tryIt(paid));
  assert.deepEqual(await costs(payer.property), [], "the owner pays Taipower");

  const late = await home();
  await tryIt(await open(late.start), { ...READ, billTotal: "6000", totalKwh: "1050" });
  const lease = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,'active','imported','2026-01-01','2027-12-31','TWD',1000000)`, [ORG_ID, late.property, late.unit, late.rooms[1]]);
  const tenant = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic late tenant',true)", [ORG_ID]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, tenant]);
  const again = await open(late.start);
  assert.doesNotMatch(again, CONFIRM);
  assert.deepEqual(await tenants(await tryIt(again)), [{ room: late.rooms[0], amount: 450000 }, { room: late.rooms[1], amount: 50000 }]);
});

test("a room that left the unit after 「試算」 takes its price with it", async () => {
  const h = await home(), room = await insert("INSERT INTO rooms(org_id,unit_id,label,electricity_method,rate_per_kwh) VALUES($1,$2,'0','by_reading',8)", [ORG_ID, h.unit]);
  const form = await open(h.start);
  assert.equal(price(form), 8, "the price of the first room");
  await tryIt(form, { taipowerPayer: "company", prevKwh: ["0", "100", "200"], currKwh: ["10", "1000", "300"], billTotal: "6000", totalKwh: "1050" });
  await updateSpace(manager, "room", room, { propertyId: h.property, ownerContactId: h.owner, kind: "room", floor: "2F", roomLabel: "0", roomType: "suite", area: null, rentMajor: 9000,
    electricityMethod: "by_reading", ratePerKwh: 8, rateCapReason: "", taipowerKwh: null, taipowerAmountMajor: null, notes: "" });
  const again = await open(h.start);
  assert.equal(price(again), 5, "the price of the rooms that stayed");
  assert.deepEqual(fields(again).filter(([name]) => name === "prevKwh" || name === "currKwh").map(([, value]) => value), ["100", "1000", "200", "300"]);
  assert.deepEqual(has(again), { billTotal: "6000", totalKwh: "1050" });
});

test("only administrators and managers get what was typed, also when the server is asked directly", async () => {
  const h = await home(), as = async (role: "admin" | "accountant"): Promise<Session> => ({ ...manager, userId: USERS[role], role, sessionId: await withClient(c => insertTestAuthSession(c, USERS[role])) });
  await tryIt(await open(h.start), BILLED);
  for (const session of [manager, await as("admin")]) assert.equal((await typedMonth(session, h.unit, MONTH))?.typed?.billMajor, "6000");
  await assert.rejects(typedMonth(await as("accountant"), h.unit, MONTH), /errors\.forbidden/);
});

test("MGT-239: rooms with different saved prices: the page says which price counts for all, before 「試算」, before 確認登記電費 and in 更正, and no amount changes", async () => {
  const note = (html: string, id: string) => html.match(new RegExp(`data-testid="${id}"[^>]*>(.*?)</p>`))?.[1].replace(/<[^>]+>/g, "") ?? null;
  const amounts = async (href: string) => (await query("SELECT coalesce(r.label,'-') AS room, l.bearer, l.amount_minor::int AS amount FROM utility_allocation_lines l LEFT JOIN rooms r ON r.id=l.room_id WHERE l.run_id=$1 ORDER BY 1,2",
    [new URL(href, "http://127.0.0.1").searchParams.get("run")])).rows;
  /** Room A at 5, room B as given: new, tried, registered and corrected, for one month and for a bill over two. */
  const walk = async (b: string, days: Record<string, string> = {}) => {
    const h = await home("submeter");
    // As an import leaves it: method and price stand in the rooms, and the unit has none that an empty room would fall back to.
    await query("UPDATE units SET electricity_method=NULL, rate_per_kwh=NULL WHERE id=$1", [h.unit]);
    await query(`UPDATE rooms SET ${b} WHERE id=$1`, [h.rooms[1]]);
    const both = await query("SELECT 1 FROM rooms WHERE unit_id=$1 AND electricity_method IN ('submeter','by_reading')", [h.unit]).then(({ rows }) => rows.length === 2);
    const read = { prevKwh: both ? ["100", "200"] : ["100"], currKwh: both ? ["200", "300"] : ["200"], taipowerPayer: "company", ...days };
    const form = await open(h.start), tried = await tryIt(form, read), review = await open(tried), first = await amounts(tried);
    await confirm(tried);
    const registered = await open(tried), again = await tryIt(registered, { again: "correct", currKwh: both ? ["210", "300"] : ["210"] }), correction = await open(again);
    const run = new URL(again, "http://127.0.0.1").searchParams.get("run")!, [{ id }] = (await query<{ id: string }>("SELECT id::text FROM app.utility_reviews WHERE run_id=$1", [run])).rows;
    await confirmElectricityReview(manager, run, id);
    return { notes: [note(form, "utility-prices"), note(review, "utility-prices"), note(review, "utility-prices-confirm"), note(registered, "utility-prices"), note(registered, "utility-prices-confirm"), note(correction, "utility-prices-confirm")], first, corrected: await amounts(again) };
  };
  const field = (b: string) => `此戶別各房間的每度電價設定不同：A（NT$5）、${b}。登記時，所有依度數計費的房間都以上方的電價計算。`,
    before = (b: string) => `所有依度數計費的房間都以每度 NT$5 計算。以下房間的設定不同：${b}。如果和租客約定的電價不同，請先不要登記，並聯絡租多啦。`;
  const said = (b: string) => [field(b), field(b), before(b), field(b), null, before(b)];
  const same = await walk("rate_per_kwh=5"), six = await walk("rate_per_kwh=6"), long = { periodStart: "2026-10-01", periodEnd: "2026-11-30" };
  assert.deepEqual(same.notes, Array(6).fill(null));
  assert.deepEqual(six.notes, said("B（NT$6）"));
  assert.deepEqual([six.first, six.corrected], [same.first, same.corrected], "the note changes no amount");
  assert.deepEqual([six.first, six.corrected].map(rows => rows.map(row => row.amount)), [[50000, 50000], [55000, 50000]]);
  const over = [await walk("rate_per_kwh=5", long), await walk("rate_per_kwh=6", long)];
  assert.deepEqual([over[0].notes, over[1].notes], [Array(6).fill(null), said("B（NT$6）")]);
  assert.deepEqual([over[1].first, over[1].corrected], [over[0].first, over[0].corrected]);
  const empty = await walk("rate_per_kwh=NULL"), read = await walk("electricity_method='by_reading', rate_per_kwh=6");
  assert.deepEqual([empty.notes, empty.first], [said("B（尚未設定）"), same.first], "a missing price is another one");
  assert.deepEqual([read.notes, read.first], [said("B（NT$6）"), same.first], "依電表度數 beside 依分表度數: charged the same price, so counted");
  for (const other of ["electricity_included=true", "electricity_included=false"]) // 包含, and no 電費方式 at all
    assert.deepEqual((await walk(`electricity_method=NULL, rate_per_kwh=NULL, ${other}`)).notes, Array(6).fill(null), "not registered, so not counted");
  assert.deepEqual((await walk("electricity_method='tenant_direct', rate_per_kwh=NULL")).notes, Array(6).fill(null), "租客自繳");
});
