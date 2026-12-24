// MGT-219, MGT-220: no kWh is charged in two months of one meter unless 電費登記 said so before 確認登記電費. Three months of a unit
// are reviewed, registered, corrected and voided in random order, through the commands and the reader of the page, on a disposable
// clone. What may be charged is worked out here from the readings alone; none of the product's own rules is used for it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { FlowError } from "./errors";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { monthBounds } from "./money";
import { addMonth } from "./owner-fee-rules";
import { ORG_ID, scheduleHarness, USERS } from "./r34-handover-schedule-fixtures";
import type { Session } from "./types";
import { confirmElectricityReview, electricityReview, reviewElectricity } from "./utility-correction";
import { readingView } from "./utility-last-reading";
import { confirmUtilityRun, currentUtilityPeriod, prepareUtilityRun, utilityRunDetail, voidUtilityRun, type UtilityRunInput } from "./utility-posting";

const LANES = 4, companies: string[] = [ORG_ID];
let h: Awaited<ReturnType<typeof scheduleHarness>>, admin: Session, manager: Session;
const flow = (...keys: string[]) => (e: unknown) => e instanceof FlowError && keys.includes(e.key);
const M1 = addMonth(currentUtilityPeriod().start.slice(0, 7), -4), MONTHS = [0, 1, 2].map(n => addMonth(M1, n)), RATE = 5;
const insert = async (sql: string, values: unknown[]) => (await h.db.query(`${sql} RETURNING id::text`, values)).rows[0].id as string;

test.before(async () => {
  h = await scheduleHarness();
  admin = { userId: USERS.admin, sessionId: h.sessions.admin, email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID,
    environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null } as Session;
  manager = { ...admin, userId: USERS.manager, sessionId: h.sessions.manager, email: "manager@example.invalid", role: "manager" } as Session;
  // The random sequences run side by side, each lane in a company of its own: registering takes locks of the whole company.
  for (let n = 1; n < LANES; n++) {
    const org = await insert(`INSERT INTO organizations(name,country_code,default_currency,timezone,environment,feature_flags)
      SELECT $2,country_code,default_currency,timezone,environment,feature_flags FROM organizations WHERE id=$1`, [ORG_ID, `Synthetic company ${n}`]);
    await h.db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [org, USERS.admin]);
    companies.push(org);
  }
  for (const key of ["billing_previews", "monthly_rent_posting"]) {
    await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',to_jsonb($2::text[])) WHERE key=$1", [key, companies]);
    await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=ANY($1::uuid[])", [companies, key]);
  }
  await h.db.query("DELETE FROM month_closes WHERE org_id=ANY($1::uuid[])", [companies]);
  await enableFullBillForTest(h.db, ORG_ID, companies);
});
test.after(async () => { await h?.cleanup(); });

/** A unit at NT$5 with one tenant; the company pays Taipower. By rooms: A is let, B is empty. */
async function home(rooms: boolean, org = ORG_ID) {
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone,jurisdiction_id) SELECT $1,$2,'TW','TWD','Asia/Taipei',id FROM jurisdictions WHERE code='TW'", [org, `Synthetic ${randomUUID()}`]);
  const owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true)", [org]);
  await insert("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [org, property, owner]);
  await h.db.query("INSERT INTO app.property_taipower_payers(org_id,property_id,payer,set_by) VALUES($1,$2,'company',$3)", [org, property, USERS.admin]);
  await h.db.query("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,'company',$3,$4)", [org, property, USERS.admin, randomUUID()]);
  const method = rooms ? "submeter" : "by_reading";
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method,rate_per_kwh) VALUES($1,$2,'1F',$3,$4,$5)", [org, property, rooms ? "by_room" : "whole_unit", method, RATE]);
  const spaces: string[] = rooms ? [] : [unit];
  if (rooms) for (const label of ["A", "B"]) spaces.push(await insert("INSERT INTO rooms(org_id,unit_id,label,electricity_method,rate_per_kwh) VALUES($1,$2,$3,$4,$5)", [org, unit, label, method, RATE]));
  const lease = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$5,'active','imported',$6,'2090-01-01','TWD',1000000)`, [org, property, unit, rooms ? null : unit, rooms ? spaces[0] : null, `${M1}-01`]);
  const tenant = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)", [org]);
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, lease, tenant]);
  return { org, admin: { ...admin, orgId: org, liveOrgId: org } as Session, unit, spaces, lease, rooms };
}
type Home = Awaited<ReturnType<typeof home>>;
/** From one reading to the other, in kWh. */
type Pair = [prev: number, curr: number];
type Typed = { pairs: Pair[]; meters: 1 | 2 };
const input = (x: Home, month: string, { pairs, meters }: Typed): UtilityRunInput => ({ unitId: x.unit, periodStart: monthBounds(month).start, periodEnd: monthBounds(month).end, rateMajor: RATE, totalKwh: null, billTotalMajor: null,
  overrideReason: "", twoMeters: meters === 2, readings: pairs.map(([prev, curr], i) => ({ spaceId: x.spaces[i], kwh: curr - prev, previousKwh: prev, currentKwh: curr })) });
/** A 試算, and per space the months that the page names as overlapping beside its 確認登記電費. */
type Review = Typed & { runId: string; id: string; named: string[][] };
async function review(x: Home, month: string, typed: Typed, again?: "correct" | "second", who = x.admin): Promise<Review> {
  const { runId, review: id } = await reviewElectricity(who, input(x, month, typed), again);
  return { ...typed, runId, id, named: await named(x, month, runId, id, who) };
}
/** The months that the page of this 試算 names, per space. */
async function named(x: Home, month: string, runId: string, id: string, who = x.admin) {
  const view = await readingView(who, { unitId: x.unit, spaceIds: x.spaces, month, reviewed: (await electricityReview(who, runId, id))?.inputs });
  return x.spaces.map(space => MONTHS.filter(other => view!.overlaps?.[space]?.includes(other)));
}
const confirm = (one: Pick<Review, "runId" | "id">, who = admin) => confirmElectricityReview(who, one.runId, one.id);
/** What is charged: per registered month each space's NT$, and the tenant's part as it goes on the next bill. */
const charged = async (x: Home) => (await h.db.query(`SELECT to_char(r.period_start,'YYYY-MM') AS month, coalesce(l.room_id,r.unit_id)::text AS space, r.status::text, (l.amount_minor/100)::int AS amount, l.bearer::text,
    (SELECT (sum(g.amount_minor)/100)::int FROM app.j32_electricity_registrations g WHERE g.allocation_line_id=l.id AND NOT EXISTS (SELECT 1 FROM app.j32_electricity_withdrawals w WHERE w.registration_id=g.id)) AS billed
  FROM utility_allocation_runs r JOIN utility_allocation_lines l ON l.run_id=r.id WHERE r.unit_id=$1 AND r.status NOT IN ('draft','void') ORDER BY 1,2`, [x.unit])).rows as { month: string; space: string; status: string; amount: number; bearer: string; billed: number | null }[];
/** The electricity on the lease's next complete bill, in NT$. */
async function nextBill(x: Home) {
  const month = addMonth(M1, 3), c = await h.begin("admin");
  const call = async (name: string, args: unknown[]) => { const values = [x.org, x.org, "live", x.admin.sessionId, ...args];
    return (await c.query(`SELECT app.${name}(${values.map((_, i) => `$${i + 1}`).join(",")}) AS r`, values)).rows[0].r; };
  try {
    await c.query("SELECT set_config('app.active_org_id',$1,true)", [x.org]);
    const preview = await call("j32_full_bill_preview", [`${month}-01`]) as { rows: { leaseId: string; state: string; digest: string }[] }, row = preview.rows.find(row => row.leaseId === x.lease);
    assert.equal(row?.state, "ready", JSON.stringify(row));
    const issued = await call("j32_full_bill_issue", [randomUUID(), x.lease, `${month}-01`, row!.digest]) as { invoiceId: string };
    return (await c.query("SELECT coalesce(sum(amount_minor),0)::int/100 AS n FROM invoice_lines WHERE invoice_id=$1 AND charge_type='utility'", [issued.invoiceId])).rows[0].n as number;
  } finally { await h.close(c); } // rolled back
}

/** The kWh that two months both charge. */
const both = (a: Pair, b: Pair): Pair | null => Math.max(a[0], b[0]) < Math.min(a[1], b[1]) ? [Math.max(a[0], b[0]), Math.min(a[1], b[1])] : null;
const inside = (a: Pair, b: Pair | null | undefined) => !!b && a[0] >= b[0] && a[1] <= b[1];
/** The same numbers every time for one seed (mulberry32). */
const dice = (seed: number) => () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
class Broken extends Error { constructor(readonly kind: string, message: string) { super(message); } }
type Seen = { sequences: number; steps: number; registered: number; corrected: number; voided: number; refused: number; warned: number; twoMeters: number; laterFirst: number; replaced: number; /** A 試算 whose place another one took: refused. */ outdated: number; /** Confirmed beside a month that was corrected after its 試算 and then put back to the figures it had named. */ putBack: string[] };

/** One unit, three months: the months' first registrations in the order of the seed, then anything. After every step the rule is checked. */
async function sequence(seed: number, count: Seen, org: string) {
  const random = dice(seed), pick = <T,>(list: readonly T[]) => list[Math.floor(random() * list.length)], chance = (p: number) => random() < p, ten = (from: number, to: number) => from + 10 * Math.floor(random() * ((to - from) / 10 + 1));
  const x = await home(seed % 2 === 1, org), log: string[] = [];
  // The meters as they really run, from the first day of M1 to the last of M3. A sub-meter can be replaced on the first day of M2 or M3.
  const meter = (start: number): Pair[] => { let at = start; return MONTHS.map((_, k) => { if (k && chance(.12)) { at = pick([0, 100]); count.replaced++; } const from = at; at += chance(.1) ? 0 : ten(10, 90); return [from, at]; }); };
  const main = meter(500), second = meter(200), rooms = [meter(0), meter(500)];
  const truth = (k: number, meters: 1 | 2): Pair[] => x.rooms ? rooms.map(room => room[k]) : [meters === 2 ? [main[k][0] + second[k][0], main[k][1] + second[k][1]] : main[k]];
  /** What the person types: mostly right, but also a figure of another month, or the last registered one. */
  const typed = (k: number, meters: 1 | 2): Typed => ({ meters, pairs: truth(k, meters).map((pair, i) => {
    if (chance(.5)) return pair;
    const figures = MONTHS.flatMap((_, other) => truth(other, meters)[i]).concat(...[...registered.values()].map(one => one.pairs[i]));
    const [from, to] = [chance(.6) ? pick(figures) : pair[0], chance(.4) ? pick(figures) + pick([0, 0, 10, -10]) : pair[1]].map(n => Math.max(0, n));
    return from <= to ? [from, to] : [to, from];
  }) });

  /** What is registered now, by the test's own account; `at` tells one registration of a month from the next. */
  const registered = new Map<number, Typed & { runId: string; at: number }>();
  /** Per space and two months: the kWh in both that a person confirmed after the page had named the other month. */
  const accepted = new Map<string, Pair>(), key = (i: number, a: number, b: number) => `${i} ${Math.min(a, b)} ${Math.max(a, b)}`;
  type Open = Review & { k: number; before: Map<number, Typed & { runId: string; at: number }>; own: number | undefined };
  const open: Open[] = [];
  /** The last 試算 of each month that wasn't registered. An older one stays open in somebody's window. */
  const newest = new Map<number, Open>();
  let at = 0;
  /** Two months of one meter: always for a room, whose reading is its own. The sum of two main meters says nothing about one of them. */
  const alike = (a: Typed, b: Typed) => x.rooms || a.meters === b.meters;
  const say = (k: number, one: Typed) => `${MONTHS[k]} ${one.pairs.map(pair => pair.join("-")).join(", ")}${one.meters === 2 ? " (two meters)" : ""}`;

  /** The rule, after every step: what the books charge is what was registered, and no kWh is in two months unless a person accepted it. */
  const check = async () => {
    count.steps++;
    const lines = await charged(x), expected = [...registered].flatMap(([k, one]) => one.pairs.map((pair, i) => [MONTHS[k], x.spaces[i], (pair[1] - pair[0]) * RATE] as const));
    const flat = (list: (readonly [string, string, number])[]) => JSON.stringify(list.map(row => row.join(" ")).sort());
    if (lines.some(line => line.status !== "posted")) throw new Broken("a registration that is not registered any more", JSON.stringify(lines));
    if (flat(lines.map(line => [line.month, line.space, line.amount] as const)) !== flat(expected)) throw new Broken("other amounts than registered", `${JSON.stringify(lines)} instead of ${JSON.stringify(expected)}`);
    if (lines.some(line => line.bearer === "tenant" ? (line.billed ?? 0) !== line.amount : line.billed)) throw new Broken("other amounts on the next bill", JSON.stringify(lines));
    x.spaces.forEach((space, i) => {
      for (const meters of x.rooms ? [0] : [1, 2]) {
        const months = [...registered].filter(([, one]) => !meters || one.meters === meters), used = months.map(([, one]) => one.pairs[i]).filter(([from, to]) => from < to);
        let twice = 0;
        months.forEach(([a, one], n) => { for (const [b, other] of months.slice(n + 1)) {
          const kwh = both(one.pairs[i], other.pairs[i]);
          if (!kwh) continue;
          if (!inside(kwh, accepted.get(key(i, a, b)))) throw new Broken("charged twice", `${kwh.join("-")} of space ${i}: ${say(a, one)} and ${say(b, other)}`);
          twice += kwh[1] - kwh[0];
        } });
        const amount = lines.filter(line => line.space === space && months.some(([k]) => MONTHS[k] === line.month)).reduce((sum, line) => sum + line.amount, 0);
        const most = used.length ? Math.max(...used.map(pair => pair[1])) - Math.min(...used.map(pair => pair[0])) + twice : 0;
        if (amount / RATE > most) throw new Broken("more than the meter used", `${amount / RATE} kWh of space ${i}, at most ${most}`);
      }
    });
  };

  const reviewed = async (k: number) => {
    const own = registered.get(k), meters = chance(.3) ? 2 : 1, one = typed(k, meters), answer = !own ? undefined : meters === 2 && chance(.8) ? "second" as const : "correct" as const;
    const result = { ...await review(x, MONTHS[k], one, answer), k, own: own?.at, before: new Map(registered) };
    if (!own) newest.set(k, result);
    open.push(result);
    log.push(`review ${say(k, one)}${answer ? ` as ${answer}` : ""}, named ${JSON.stringify(result.named)}`);
    await check();
    return result;
  };
  /** What stands in the other month is what stood there when the page named it: the same registration with the same figures, also when it was corrected and put back in between. */
  const asNamed = (one: Open, k: number, i: number, other: Typed & { runId: string }) => { const then = one.before.get(k);
    return one.named[i].includes(MONTHS[k]) && then?.runId === other.runId && String(then.pairs[i]) === String(other.pairs[i]); };
  const confirmed = async (one: Open) => {
    const own = registered.get(one.k), others = [...registered].filter(([k]) => k !== one.k), outdated = one.own === undefined && newest.get(one.k) !== one;
    const clashes = one.pairs.flatMap((pair, i) => others.flatMap(([k, other]) => { const kwh = alike(one, other) ? both(pair, other.pairs[i]) : null; return kwh ? [{ i, k, kwh, other,
      shown: asNamed(one, k, i, other), kept: !!own && alike(own, other) && inside(kwh, both(own.pairs[i], other.pairs[i])) }] : []; }));
    const error = await confirm(one, x.admin).then(() => null, (e: unknown) => e);
    log.push(`confirm ${say(one.k, one)}: ${error ? (error as FlowError).key ?? String(error) : "registered"}`);
    if (error) {
      if (!flow("errors.utilityOrder", "errors.utilityStale")(error)) throw error;
      count.refused++;
      if (outdated) count.outdated++;
      // Nothing is refused for nothing: right after its 試算 only a later month from the same 上期度數 is.
      const fresh = !outdated && own?.at === one.own && others.length + (own ? 1 : 0) === one.before.size && others.every(([k, other]) => one.before.get(k)?.at === other.at);
      if (fresh && clashes.every(clash => clash.shown && !(clash.k > one.k && clash.other.pairs[clash.i][0] === one.pairs[clash.i][0]))) throw new Broken("refused without a reason", (error as FlowError).key);
    } else {
      if (outdated || own?.at !== one.own) throw new Broken("an outdated review was registered", say(one.k, one));
      const wrong = clashes.find(clash => !clash.shown && !clash.kept);
      if (wrong) throw new Broken([x.rooms ? "room" : "whole unit", one.meters === wrong.other.meters ? "same number of main meters" : "another number of main meters", wrong.k > one.k ? "a later month" : "an earlier month"].join(", "),
        `${wrong.kwh.join("-")} of space ${wrong.i} is charged again beside ${say(wrong.k, wrong.other)}, and nothing was said`);
      for (const { i, k, other } of clashes.filter(clash => clash.shown && !clash.kept && one.before.get(clash.k)!.at !== clash.other.at)) count.putBack.push(`seed ${seed}, space ${i}: ${say(one.k, one)} beside ${say(k, other)}`);
      for (const name of [...accepted.keys()]) if (name.split(" ").slice(1).includes(String(one.k))) accepted.delete(name);
      for (const clash of clashes) accepted.set(key(clash.i, one.k, clash.k), clash.kwh);
      count[own ? "corrected" : "registered"]++;
      if (one.meters === 2) count.twoMeters++;
      if (clashes.length) count.warned++;
      if (!own && others.some(([k]) => k > one.k)) count.laterFirst++;
      registered.set(one.k, { pairs: one.pairs, meters: one.meters, runId: one.runId, at: ++at });
      open.splice(open.indexOf(one), 1);
    }
    await check();
  };
  const voided = async (k: number) => {
    await voidUtilityRun(x.admin, registered.get(k)!.runId, "synthetic");
    registered.delete(k); count.voided++;
    for (const name of [...accepted.keys()]) if (name.split(" ").slice(1).includes(String(k))) accepted.delete(name);
    log.push(`void ${MONTHS[k]}`);
    await check();
  };
  const anything = async () => {
    const n = random();
    if (n < .45) { const one = await reviewed(pick([0, 1, 2])); if (chance(.7)) await confirmed(one); }
    else if (n < .8 && open.length) await confirmed(pick(open));
    else if (registered.size) await voided(pick([...registered.keys()]));
  };
  try {
    for (const k of ORDERS[Math.floor(seed / 2) % 6]) {
      if (chance(.3)) await anything();
      const one = await reviewed(k);
      if (chance(.3)) await anything();
      if (open.includes(one)) await confirmed(one);
    }
    for (let n = 0; n < 5; n++) await anything();
    if (seed % 10 < 2) assert.equal(await nextBill(x), (await charged(x)).reduce((sum, line) => sum + (line.bearer === "tenant" ? line.amount : 0), 0), "the bill has each registered month once");
  } catch (error) {
    const kind = error instanceof Broken ? error.kind : `failed: ${error instanceof FlowError ? error.key : String(error).slice(0, 200)}`;
    return { kind, story: `seed ${seed} (${x.rooms ? "rooms" : "whole unit"}): ${kind}: ${(error as Error).message}\n    ${log.join("\n    ")}` };
  } finally { count.sequences++; }
  return null;
}

const FIRST = 20261223, SEQUENCES = 240;
test(`${SEQUENCES} random sequences of three months: no kWh is charged in two months unless the page had named the other month`, async t => {
  const count: Seen = { sequences: 0, steps: 0, registered: 0, corrected: 0, voided: 0, refused: 0, warned: 0, twoMeters: 0, laterFirst: 0, replaced: 0, outdated: 0, putBack: [] }, found: Awaited<ReturnType<typeof sequence>>[] = [];
  // Each lane takes the next seed. What a sequence does depends on its seed alone, and what is found is told in the order of the seeds.
  let next = 0;
  const lanes = await Promise.allSettled(companies.map(async org => { while (next < SEQUENCES) { const n = next++; found[n] = await sequence(FIRST + n, count, org); } }));
  for (const lane of lanes) if (lane.status === "rejected") throw lane.reason;
  const broken = found.filter(one => one !== null), { putBack, ...numbers } = count;
  t.diagnostic(`seeds ${FIRST} to ${FIRST + SEQUENCES - 1}: ${JSON.stringify(numbers)}`);
  for (const one of putBack.sort()) t.diagnostic(`corrected and put back in between: ${one}`);
  const kinds = new Map<string, string[]>();
  for (const { kind, story } of broken) kinds.set(kind, [...kinds.get(kind) ?? [], story]);
  assert.equal(broken.length, 0, `${broken.length} of ${SEQUENCES} sequences\n${[...kinds].map(([kind, stories]) => `${stories.length} x ${kind}\n  ${stories.slice(0, 3).join("\n  ")}`).join("\n")}`);
  for (const [what, n] of Object.entries(numbers)) assert.ok(n >= 20, `too few: ${what} ${n}`);
});

/** How often electricity of the unit was taken off the next bill again. */
const withdrawn = async (x: Home) => (await h.db.query(`SELECT count(*)::int AS n FROM app.j32_electricity_withdrawals w JOIN app.j32_electricity_registrations g ON g.id=w.registration_id
  JOIN utility_allocation_runs r ON r.id=g.run_id WHERE r.unit_id=$1`, [x.unit])).rows[0].n as number;

test("MGT-220-AC1: a month that a colleague registers during a 試算 asks first, at whichever moment: 100 rounds with two connections, 0 replaced", async t => {
  const mine: Typed = { pairs: [[0, 90]], meters: 1 }, theirs: Typed = { pairs: [[0, 60]], meters: 1 }, asks = flow("errors.utilityAgain");
  const settled = (work: Promise<unknown>) => work.then(() => "done", (e: unknown) => e), pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const random = dice(FIRST), outcomes: Record<string, number> = {};
  let replaced = 0;
  for (let round = 0; round < 100; round++) {
    const z = await home(false), colleague = await review(z, M1, theirs);
    const [answer, registration] = await Promise.all([pause(random() * 20).then(() => settled(reviewElectricity(admin, input(z, M1, mine)))), pause(random() * 20).then(() => settled(confirm(colleague)))]);
    // Whoever is first: I am asked, or the colleague hears that my 試算 took the place of theirs, and nothing is registered.
    const mineFirst = answer === "done", expected = mineFirst ? [] : [["posted", 300, 300]];
    assert.ok(mineFirst ? flow("errors.utilityStale")(registration) : asks(answer) && registration === "done", `${String(answer)}; ${String(registration)}`);
    const lines = (await charged(z)).map(line => [line.status, line.amount, line.billed]);
    if (await withdrawn(z) || JSON.stringify(lines) !== JSON.stringify(expected)) replaced++;
    const outcome = mineFirst ? "reviewed, nothing registered" : "asked, NT$300";
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
  }
  t.diagnostic(`100 rounds: ${replaced} replaced; ${JSON.stringify(outcomes)}`);
  assert.equal(replaced, 0);

  // Registered after the 試算 had looked for a registration, before it wrote.
  const x = await home(false);
  await confirm(await review(x, M1, theirs));
  const before = await charged(x);
  await assert.rejects(prepareUtilityRun(admin, input(x, M1, mine)), asks);
  await assert.rejects(reviewElectricity(admin, input(x, M1, mine)), asks);
  assert.deepEqual([await charged(x), await withdrawn(x)], [before, 0]);

  // Registered while the 試算 waits for the unit's lock.
  const y = await home(false), draft = await review(y, M1, theirs), gate = await h.begin("admin");
  let waits: Promise<unknown>;
  try {
    await gate.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [ORG_ID, y.unit]);
    waits = settled(reviewElectricity(admin, input(y, M1, mine)));
    for (let tries = 0; !(await h.db.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0")).rowCount; tries++) {
      assert.ok(tries < 200, "the 試算 waits");
      await pause(25);
    }
    await confirm(draft);
  } finally { await h.close(gate); }
  const refusal = await waits;
  assert.ok(asks(refusal), String(refusal));
  assert.deepEqual([(await charged(y)).map(line => line.billed), await withdrawn(y)], [[300], 0]);
});

test("two people at 試算 for the same new month: only the figures that a person saw are registered", async () => {
  const x = await home(false), stale = flow("errors.utilityStale"), one = (prev: number, curr: number): Typed => ({ pairs: [[prev, curr]], meters: 1 }), [june, july] = MONTHS;
  await confirm(await review(x, june, one(0, 60)));
  // Mine goes on from June. The colleague's, a moment later, starts at 30, and June is named to them only.
  const mine = await review(x, july, one(60, 90)), theirs = await review(x, july, one(30, 90), undefined, manager), before = await charged(x);
  assert.deepEqual([mine.named, theirs.named, theirs.runId], [[[]], [[june]], mine.runId]);
  await assert.rejects(confirm(mine), stale);
  await assert.rejects(confirmUtilityRun(admin, mine.runId), stale, "a page that says nothing about its 試算");
  await assert.rejects(confirmElectricityReview(admin, mine.runId, randomUUID()), stale);
  assert.deepEqual(await charged(x), before, "nothing is registered");
  // My page then shows what stands there now, with the month that it overlaps, and confirms that.
  const [now, open] = [await utilityRunDetail(admin, mine.runId), await named(x, july, mine.runId, mine.id)];
  assert.deepEqual([now!.review, now!.lines.map(line => [line.previousKwh, line.currentKwh]), open], [theirs.id, [[30, 90]], [[june]]]);
  // A new 試算 is mine again, and the colleague's is the old one.
  const again = await review(x, july, one(60, 90));
  await assert.rejects(confirm(theirs, manager), stale);
  await confirm(again);
  assert.deepEqual((await charged(x)).map(line => line.billed), [300, 150]);
  // Pressed twice it counts once; the replaced ones are refused after it as well.
  assert.deepEqual(await confirm(again), { runId: again.runId, changed: 0 });
  for (const old of [mine, theirs]) await assert.rejects(confirm(old), stale);
  assert.deepEqual([(await charged(x)).map(line => line.billed), await withdrawn(x)], [[300, 150], 0]);
});

test("the page names what its 試算 saw, also when the other month was changed in between and is changed back", async () => {
  const one = (prev: number, curr: number): Typed => ({ pairs: [[prev, curr]], meters: 1 }), [june, july] = MONTHS;
  for (const registered of [false, true]) {
    const x = await home(false);
    const first = await review(x, june, one(0, 60));
    await confirm(first);
    if (registered) await confirm(await review(x, july, one(60, 90)));
    const { runId, review: id } = await reviewElectricity(admin, input(x, july, one(50, 90)), registered ? "correct" : undefined);
    await confirm(await review(x, june, one(0, 50), "correct", manager));
    assert.deepEqual(await named(x, july, runId, id), [[june]], "read while June ends at 50");
    await confirm(await review(x, june, one(0, 60), "correct", manager));
    assert.deepEqual(await named(x, july, runId, id), [[june]]);
    await confirm({ runId, id });
    assert.deepEqual((await charged(x)).map(line => line.billed), [300, 200], "10 kWh in both months, as named");
  }
});
