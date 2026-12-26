import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import type { Client } from "pg";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FullBillsPage, breakdownLines, fullBillFailureMessage, md, submitFullBillView } from "../components/v3/m/money/full-bills";
import { j32Copy } from "../i18n/lanes/brand-v3-j32";
import { readBillPreview } from "./b169-bills";
import { fullBillCell, fullBillEnabledForOrg, fullBillView, parseFullBillRow, readFullBillPreview } from "./j32-full-bill-preview";
import type { Session } from "./types";
import { applyFullBillResult, type FullBillActionResult, type FullBillRequest, type FullBillView } from "./j32-full-bill-view";

// J3 step 2 S1 UI (MGT-169-AC6 amended; R36-BILL-FULL / -390; hub full-bill-1206/frames.html). The example month is the
// approved frame's: five leases, NT$159,993. Amounts are in minor units (NT$1 = 100).
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ORG = id(90);
const staff = (role: Session["role"], kind: Session["kind"] = "staff"): Session => ({ userId: id(91), sessionId: id(92), orgId: ORG, liveOrgId: ORG,
  environment: "live", kind, role, locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "王怡君", email: "" });
const strip = (html: string) => html.replace(/<[^>]+>/g, "");
const NT = (n: number) => String(n * 100);
type RawPart = { kind: string; state: string; amountMinor: string | null; reasonCode?: string | null; periodStart?: string | null; periodEnd?: string | null; calculation?: Record<string, unknown> | null };
const part = (kind: string, state: string, amount: number | null, extra: Partial<RawPart> = {}): RawPart =>
  ({ kind, state, amountMinor: amount === null ? null : NT(amount), reasonCode: null, periodStart: null, periodEnd: null, calculation: null, ...extra });
const raw = (n: number, place: string, tenant: string, parts: RawPart[], extra: Record<string, unknown> = {}) => {
  const total = parts.filter(p => p.amountMinor !== null).reduce((s, p) => s + BigInt(p.amountMinor as string), BigInt(0)).toString();
  return { leaseId: id(n), place, tenant, state: "ready", reason: null, currency: "TWD", periodStart: "2030-12-01", periodEnd: "2030-12-31",
    firstBill: false, moveInDate: null, moveOutDate: null, pastEndDate: false, parts, totalMinor: total, digest: "a".repeat(64), ...extra };
};
const elec = (amount: number) => part("electricity", "ready", amount, { periodStart: "2030-11-01", periodEnd: "2030-11-30", calculation: { kwh: amount / 4, unitPriceMinor: "400" } });
const fullRent = (amount: number) => part("rent", "ready", amount, { periodStart: "2030-12-01", periodEnd: "2030-12-31", calculation: { basis: "full_month", monthlyMinor: NT(amount), days: 31, denominator: 30 } });
const none = (kind: string, reasonCode: string | null = null) => part(kind, "not_applicable", null, { reasonCode });
const FRAME = [
  raw(1, "八德路 2F", "蔡先生", [fullRent(30000), elec(1280), none("deposit"), part("other", "ready", 1500, { calculation: { label: "管理費", frequency: "monthly" } })]),
  raw(2, "忠孝大樓 3F", "林小姐", [fullRent(28000), elec(960), none("deposit"), none("other")]),
  raw(3, "民生社區 5F", "周小姐", [
    part("rent", "ready", 12800, { periodStart: "2030-12-16", periodEnd: "2030-12-31", calculation: { basis: "prorated", monthlyMinor: NT(24000), days: 16, denominator: 30 } }),
    none("electricity", "moved_in_this_month"), part("deposit", "ready", 48000, { calculation: { agreedMinor: NT(48000), months: 2 } }), none("other")],
    { firstBill: true, moveInDate: "2030-12-16", periodStart: "2030-12-16" }),
  raw(4, "景興路套房", "黃小姐", [fullRent(15000), part("electricity", "deferred", null, { reasonCode: "not_registered" }), none("deposit"),
    part("other", "pending_confirmation", null, { reasonCode: "charge_unverified", calculation: { label: "網路費" } })]),
  raw(5, "松仁匯 7F", "陳先生", [
    part("rent", "ready", 21333, { periodStart: "2030-12-01", periodEnd: "2030-12-20", calculation: { basis: "prorated", monthlyMinor: NT(32000), days: 20, denominator: 30 } }),
    elec(1120), none("deposit"), none("other")], { moveOutDate: "2030-12-20", periodEnd: "2030-12-20" }),
];
const view = (rows: unknown[] = FRAME) => fullBillView({ state: "ready", month: "2030-12", rows: rows.map(parseFullBillRow) });
const page = (rows: unknown[] = FRAME) => renderToStaticMarkup(<FullBillsPage view={view(rows)} locale="zh-TW" />);

test("copy: the approved R36 strings and the 13 strings Ron approved 12/06 (hub c6353784) are verbatim", () => {
  const c = j32Copy("zh-TW");
  assert.equal(c.hint, "產生前請先核對。電費依上一期度數計算。第一個月只有選擇按日計算的租約，才依天數計算；退租當月依天數計算（月租 ÷ 30 × 天數），住到月底則收整月租金。");
  assert.deepEqual([c.deposit, c.next, c.pending, c.excludedLead, c.toUtilities, c.toLease, c.firstBill, c.moveOut],
    ["押金", "下期列入", "待確認", "{n} 份租約有項目未列入此次帳單。", "前往電費登記", "查看租約", "{date} 起租・第一期", "{date} 退租"]);
  assert.deepEqual([c.rentPart, c.rentFormula, c.depositMonths, c.depositNote, c.roundNote, c.noReading, c.collapse],
    ["租金・{start}–{end}，{n} 天", "{monthly} ÷ 30 × {n}", "押金・{n} 個月租金", "押金只列在第一期帳單。", "金額四捨五入到元。", "{date} 起租，本期沒有度數", "收起"]);
  assert.deepEqual([c.electricityPeriod, c.electricityFormula, c.shared], ["電費・{start}–{end}", "{amount}・{kwh} 度 × {unit}", "分攤"]);
  assert.deepEqual([c.pastEnd, c.electricityChanged, c.depositPending, c.rentFull], ["{date} 到期・尚未記錄退租", "電費資料已更改，待確認", "押金待確認", "租金・{start}–{end}"]);
  assert.equal(c.reasons.voided_month, "本月帳單已作廢或轉呆帳，此次不會重新產生。");
  assert.equal(c.reasons.unsupported_currency, "目前僅支援新台幣帳單。");
  assert.equal(Object.keys(c.reasons).length, Object.keys(j32Copy("en").reasons).length);
});

test("R36-BILL-FULL (Q1–Q9): the frame's month totals NT$159,993; 下期列入 and 待確認 are outside 合計; the 押金 column shows", () => {
  const v = view();
  assert.equal(v.mode, "preview");
  assert.equal(v.counted.count, 5);
  assert.deepEqual(v.counted.byKind, { rent: NT(107133), electricity: NT(3360), deposit: NT(48000), other: NT(1500) });
  assert.equal(v.counted.totalMinor, NT(159993));
  assert.equal(v.showDeposit, true);
  assert.deepEqual(fullBillCell(v.rows[3], "electricity"), { display: "next", amountMinor: null });
  assert.deepEqual(fullBillCell(v.rows[3], "other"), { display: "pending", amountMinor: null });
  assert.equal(v.rows[3].totalMinor, NT(15000));
  const html = page(), text = strip(html);
  assert.match(text, /12 月帳單尚未產生：5 份租約，應繳 NT\$159,993。/);
  assert.match(text, /產生前請先核對。電費依上一期度數計算。第一個月只有選擇按日計算的租約，才依天數計算；退租當月依天數計算（月租 ÷ 30 × 天數），住到月底則收整月租金。/);
  assert.match(html, /<th scope="col">物件・租客<\/th><th scope="col">租金<\/th><th scope="col">電費<\/th><th scope="col">押金<\/th><th scope="col">其他<\/th><th scope="col">合計<\/th>/);
  assert.match(text, /1 份租約有項目未列入此次帳單。/);
  assert.match(text, /景興路套房 黃小姐：電費度數尚未登記，下期列入；網路費金額待確認。/);
  assert.match(html, /href="\/m\/rent\/utilities"[^>]*>前往電費登記</);
  assert.match(html, new RegExp(`href="/m/leases/${id(4)}"[^>]*>查看租約<`));
  assert.match(text, /12\/16 起租・第一期/);
  assert.match(text, /12\/20 退租/);
  assert.match(text, /5 份租約NT\$107,133NT\$3,360NT\$48,000NT\$1,500NT\$159,993/);
  // S1 is read only: no 產生 button and no form until the S2 writer.
  assert.doesNotMatch(html, /bills-generate|<form/);
  assert.equal((html.match(/class="btn pri"/g) ?? []).length, 0);
});

test("R36-BILL-FULL breakdown: ÷ 30 formula, deposit months, no reading on a move-in month, notes and 收起", () => {
  const v = view();
  const { lines, notes } = breakdownLines(v.rows[2], "zh-TW");
  assert.deepEqual(lines, [
    { label: "租金・12/16–12/31，16 天", detail: "NT$24,000 ÷ 30 × 16", amount: "NT$12,800" },
    { label: "電費", detail: "12/16 起租，本期沒有度數", amount: "—" },
    { label: "押金・2 個月租金", amount: "NT$48,000" },
    { label: "合計", amount: "NT$60,800" },
  ]);
  assert.deepEqual(notes, ["押金只列在第一期帳單。", "金額四捨五入到元。"]);
  const full = breakdownLines(v.rows[0], "zh-TW").lines;
  assert.deepEqual(full[0], { label: "租金・12/1–12/31", amount: "NT$30,000" });
  assert.deepEqual(full[1], { label: "電費・11/1–11/30", detail: "NT$1,280・320 度 × NT$4", amount: "NT$1,280" });
  assert.deepEqual(full[2], { label: "管理費", amount: "NT$1,500" });
  const html = page();
  // Closed until tapped (hidden row), with an expandable button on the place and 「收起」 inside.
  assert.equal((html.match(/aria-expanded="false"/g) ?? []).length, 5);
  assert.equal((html.match(/data-testid="bills-collapse"[^>]*>收起</g) ?? []).length, 5);
  assert.match(html, /<tr class="v3-j32-breakdown-row" id="[^"]+" hidden="">/);
});

test("R36-BILL-FULL-390: one line of parts per lease card; 待確認 and 下期列入 named, empty columns left out", () => {
  const text = strip(page());
  assert.match(text, /租金 NT\$30,000・電費 NT\$1,280・其他 NT\$1,500/);
  assert.match(text, /租金 NT\$28,000・電費 NT\$960(?!・)/);
  assert.match(text, /租金 NT\$15,000・電費 下期列入・其他 待確認/);
  const css = readFileSync("public/brand/v3/mgt169.css", "utf8");
  assert.match(css, /@media \(max-width: 63\.999em\) \{[^}]*\.v3-j32-table \.v3-j32-col \{ display:none; \}/);
});

test("Q9: no 押金 column when no row carries a deposit", () => {
  const rows = [FRAME[0], FRAME[1]];
  assert.equal(view(rows).showDeposit, false);
  assert.doesNotMatch(page(rows), /<th scope="col">押金<\/th>/);
});

test("refused leases: their reason and 「—」, outside every count and total; holdover and voided months say so", () => {
  const refused = { ...raw(6, "長春路 1F", "李先生", []), state: "unsupported", reason: "voided_month", totalMinor: null, digest: null };
  const unknown = { ...raw(7, "長春路 2F", "張先生", []), state: "unsupported", reason: "payer_missing", totalMinor: null, digest: null };
  const holdover = { ...raw(8, "長春路 3F", "吳小姐", [fullRent(20000), none("electricity", "not_tenant_metered"), none("deposit"), none("other")]), pastEndDate: true };
  const v = view([FRAME[0], refused, unknown, holdover]);
  v.rows[3].endDate = "2030-10-31";
  assert.equal(v.counted.count, 2);
  assert.equal(v.counted.totalMinor, NT(32780 + 20000));
  const text = strip(renderToStaticMarkup(<FullBillsPage view={v} locale="zh-TW" />));
  assert.match(text, /本月帳單已作廢或轉呆帳，此次不會重新產生。/);
  assert.match(text, /此租約沒有指定帳單對象。/);
  assert.match(text, /10\/31 到期・尚未記錄退租/);
  assert.doesNotMatch(text, /NT\$0/);
});

test("generated and empty months: done lead with 前往收款; part lead; the empty frame", () => {
  const issued = (n: number, amount: number) => ({ ...raw(n, `大樓 ${n}F`, "王先生", [part("rent", "already_issued", amount), part("electricity", "deferred", null, { reasonCode: "bill_already_issued" }), none("deposit"), none("other")]), state: "generated", digest: null });
  const done = view([issued(1, 30000), issued(2, 20000)]);
  assert.equal(done.mode, "done");
  assert.deepEqual(done.excluded, []);
  const html = renderToStaticMarkup(<FullBillsPage view={done} locale="zh-TW" />);
  assert.match(strip(html), /12 月帳單已產生：2 份租約，應繳 NT\$50,000。/);
  assert.match(html, /data-testid="bills-to-money"/);
  assert.equal(view([issued(1, 30000), FRAME[1]]).mode, "part");
  const empty = renderToStaticMarkup(<FullBillsPage view={view([])} locale="zh-TW" addLease />);
  assert.match(strip(empty), /12 月沒有要產生的帳單/);
  assert.match(empty, /data-testid="bills-add-lease"/);
});

test("parse: a missing or wrong amount is never shown (no NT$0); the row total must equal its counted parts", () => {
  const ok = FRAME[0];
  assert.throws(() => parseFullBillRow({ ...ok, parts: [{ ...fullRent(30000), amountMinor: null }] }));
  assert.throws(() => parseFullBillRow({ ...ok, parts: [{ ...fullRent(30000), amountMinor: "-1" }] }));
  assert.throws(() => parseFullBillRow({ ...ok, totalMinor: NT(1) }));
  assert.throws(() => parseFullBillRow({ ...ok, state: "unsupported" }));
  assert.throws(() => parseFullBillRow({ ...ok, parts: [{ ...part("other", "pending_confirmation", 100) }] }));
  assert.throws(() => parseFullBillRow({ ...ok, leaseId: "x" }));
  assert.equal(md("2030-01-05"), "1/5");
});

test("full_bill_v1 lookup: ON only for a strict true; a failure or a missing org is OFF (the rent-only page stays)", async () => {
  assert.equal(await fullBillEnabledForOrg(ORG, async () => true), true);
  assert.equal(await fullBillEnabledForOrg(ORG, async () => "true"), false);
  assert.equal(await fullBillEnabledForOrg(ORG, async () => { throw new Error("db down"); }), false);
  assert.equal(await fullBillEnabledForOrg(null, async () => true), false);
  const route = readFileSync("src/components/v3/m/money/bills-route.tsx", "utf8");
  assert.ok(route.indexOf("fullBillReadForOrg(session.orgId)") > -1 && route.indexOf("fullBillReadForOrg(session.orgId)") < route.indexOf("readBillPreview(session, month)"), "the full page decides before the rent-only read");
});

test("read: roles without stmt.generate are forbidden before any query; disabled or invalid gateway answers are a read failure", async () => {
  let calls = 0;
  const none = (async () => { calls++; return null; }) as never;
  assert.deepEqual(await readFullBillPreview(staff("manager"), "2030-12", { transaction: none }), { state: "forbidden" });
  assert.deepEqual(await readFullBillPreview(staff("maintenance"), "2030-12", { transaction: none }), { state: "forbidden" });
  assert.equal(calls, 0);
  const answer = (r: unknown) => (async (_u: string, fn: (c: never) => Promise<unknown>) => fn({ query: async (sql: string) => ({ rows: sql.includes("j32_full_bill_preview") ? [{ r }] : [] }) } as never)) as never;
  assert.deepEqual(await readFullBillPreview(staff("admin"), "2030-12", { transaction: answer({ status: "disabled" }) }), { state: "unavailable" });
  assert.deepEqual(await readFullBillPreview(staff("accountant"), "2030-12", { transaction: answer({ status: "invalid" }) }), { state: "unavailable" });
  assert.deepEqual(await readFullBillPreview(staff("admin"), "2030-12", { transaction: answer({ status: "ready", rows: [{ ...FRAME[0], totalMinor: "1" }] }) }), { state: "unavailable" });
  const denied = (async () => { throw Object.assign(new Error("denied"), { code: "42501" }); }) as never;
  assert.deepEqual(await readFullBillPreview(staff("admin"), "2030-12", { transaction: denied }), { state: "forbidden" });
  const ok = await readFullBillPreview(staff("admin"), "2030-12", { transaction: answer({ status: "ready", rows: FRAME }) });
  assert.equal(ok.state, "ready");
  assert.equal(ok.state === "ready" && ok.rows.length, 5);
});

test("MGT-169-AC6 A2: full bill sets 15s first in the read-only snapshot and uses the same gateway SQL", async () => {
  const gatewaySql = "SELECT app.j32_full_bill_preview($1, $2, $3, $4, $5::date) AS r";
  const queries: string[] = [];
  const transactionOptions: unknown[] = [];
  const result = await readFullBillPreview(staff("admin"), "2030-12", {
    transaction: async (_userId, run, options) => {
      transactionOptions.push(options);
      const query = async (sql: string) => {
        queries.push(sql);
        return { rows: sql === gatewaySql ? [{ r: { status: "ready", rows: [] } }] : [] };
      };
      return run({ query } as Client);
    },
  });
  assert.equal(queries[0], "SET LOCAL statement_timeout = '15s'");
  assert.deepEqual(transactionOptions, [{ isolation: "repeatable read", readOnly: true }]);
  assert.ok(queries.includes(gatewaySql));
  assert.deepEqual(result, { state: "ready", month: "2030-12", rows: [] });
});

test("MGT-169-AC6 A2: the rent-only preview still sets a 3s statement timeout", async () => {
  const queries: string[] = [];
  await readBillPreview(staff("admin"), "2030-12", {
    transaction: async (_userId, run) => {
      const query = async (sql: string) => {
        queries.push(sql);
        return { rows: [] };
      };
      return run({ query } as Client);
    },
  });
  assert.equal(queries[0], "SET LOCAL statement_timeout = '3s'");
});

test("MGT-169-AC6 A2: no additional 15s statement timeouts outside the full-bill preview", () => {
  const timeout = /\bstatement_timeout\s*(?:=|['"]\s*,)\s*['"](?:15s|\$\{FULL_BILL_PREVIEW_STATEMENT_TIMEOUT\})['"]/gi;
  const matches = readdirSync("src/server", { recursive: true, encoding: "utf8" }).flatMap(file => {
    if (!/\.[cm]?[jt]sx?$/.test(file) || /\.(?:test|spec)\./.test(file) || file === "j32-full-bill-preview.ts") return [];
    const source = readFileSync(`src/server/${file}`, "utf8");
    return Array.from(source.matchAll(timeout), () => file);
  });
  // These two 15s settings are already present on the base commit.
  assert.deepEqual(matches.sort(), ["j32-full-bill-generate.ts", "paper-contract-v3.ts"]);
});

test("Gemini r1 #7: holdover end date is read in the same snapshot; tenant, sandbox and mismatched pins are refused; month defaults to the org's", async () => {
  const seen: { sql: string; params: unknown[] }[] = [];
  const holdover = { ...raw(8, "長春路 3F", "吳小姐", [fullRent(20000), none("electricity", "not_tenant_metered"), none("deposit"), none("other")]), pastEndDate: true };
  const tx = (async (_u: string, fn: (c: never) => Promise<unknown>, opts: unknown) => {
    seen.push({ sql: "OPTS", params: [opts] });
    return fn({ query: async (sql: string, params: unknown[] = []) => {
      seen.push({ sql, params });
      if (sql.includes("to_char")) return { rows: [{ month: "2030-12" }] };
      if (sql.includes("j32_full_bill_preview")) return { rows: [{ r: { status: "ready", rows: [FRAME[0], holdover] } }] };
      if (sql.includes("end_date")) return { rows: [{ id: id(8), end: "2030-10-31" }] };
      return { rows: [] };
    } } as never);
  }) as never;
  const ok = await readFullBillPreview(staff("admin"), undefined, { transaction: tx });
  assert.equal(ok.state, "ready");
  assert.equal(ok.state === "ready" && ok.rows[1].endDate, "2030-10-31");
  assert.equal(ok.state === "ready" && ok.rows[0].endDate, null);
  assert.deepEqual(seen[0].params[0], { isolation: "repeatable read", readOnly: true });
  const gateway = seen.find(q => q.sql.includes("j32_full_bill_preview"));
  assert.deepEqual(gateway?.params, [ORG, ORG, "live", id(92), "2030-12-01"]);
  const ends = seen.find(q => q.sql.includes("end_date"));
  assert.match(ends?.sql ?? "", /FROM public\.leases WHERE org_id = \$1 AND id = ANY\(\$2::uuid\[\]\)/);
  assert.deepEqual(ends?.params, [ORG, [id(8)]]);
  let calls = 0;
  const count = (async () => { calls++; return null; }) as never;
  for (const s of [staff("admin", "tenant"), { ...staff("admin"), needsSandbox: true }, { ...staff("admin"), liveOrgId: id(99) }, { ...staff("admin"), sessionId: "" }] as Session[])
    assert.deepEqual(await readFullBillPreview(s, "2030-12", { transaction: count }), { state: "forbidden" });
  assert.equal(calls, 0);
  const nested = (async () => { throw Object.assign(new Error("wrapped"), { cause: { code: "42501" } }); }) as never;
  assert.deepEqual(await readFullBillPreview(staff("admin"), "2030-12", { transaction: nested }), { state: "forbidden" });
});

test("Gemini r1 #1/#2/NIT: generated rows show their stored lines; blank currency, arrays and refused rows with amounts are malformed", () => {
  const issued = { ...raw(9, "大樓 9F", "王先生", [part("rent", "already_issued", 12800), none("electricity", "moved_in_this_month"), part("deposit", "already_issued", 48000), none("other")]),
    state: "generated", moveInDate: "2030-12-16", digest: null };
  const { lines, notes } = breakdownLines(parseFullBillRow(issued), "zh-TW");
  // Stored invoice lines carry no period or formula: their amounts, never a re-derived calculation.
  assert.deepEqual(lines.map(l => [l.label, l.amount]), [["租金", "NT$12,800"], ["電費", "—"], ["押金", "NT$48,000"], ["合計", "NT$60,800"]]);
  assert.deepEqual(notes, []);
  assert.throws(() => parseFullBillRow({ ...FRAME[0], currency: "   " }));
  assert.throws(() => parseFullBillRow({ ...FRAME[0], parts: [{ ...FRAME[0].parts[0], amountMinor: [3000000] }, ...FRAME[0].parts.slice(1)] }));
  assert.throws(() => parseFullBillRow({ ...FRAME[0], parts: [{ ...FRAME[0].parts[0], amountMinor: 1e20 }, ...FRAME[0].parts.slice(1)] }));
  assert.throws(() => parseFullBillRow({ ...FRAME[0], state: "unsupported", totalMinor: null }));
});

test("Gemini r1 #7: nothing-to-bill month, a shared electricity line, a pending deposit, and DB labels are escaped", () => {
  const refused = { ...raw(6, "長春路 1F", "李先生", []), state: "unsupported", reason: "toString", totalMinor: null, digest: null };
  const nothing = renderToStaticMarkup(<FullBillsPage view={view([refused])} locale="zh-TW" />);
  assert.match(strip(nothing), /12 月沒有要產生的帳單/);
  assert.doesNotMatch(nothing, /data-testid="bills-total"/);
  assert.match(strip(nothing), /部分必要來源資料無法使用或彼此不一致。/, "an unknown or prototype-named reason falls back, never Function text");
  const shared = raw(10, "<b>套房</b>", "黃小姐", [fullRent(15000), part("electricity", "ready", 800, { periodStart: "2030-11-01", periodEnd: "2030-11-30", calculation: { method: "even" } }),
    part("deposit", "pending_confirmation", null, { reasonCode: "deposit_receipts_exist" }), part("other", "pending_confirmation", null, { calculation: { label: "<img src=x onerror=alert(1)>" } })]);
  const v = view([shared]);
  assert.deepEqual(breakdownLines(v.rows[0], "zh-TW").lines[1], { label: "電費・11/1–11/30", detail: "分攤", amount: "NT$800" });
  assert.equal(v.showDeposit, true);
  const html = renderToStaticMarkup(<FullBillsPage view={v} locale="zh-TW" />);
  assert.match(strip(html), /押金待確認；&lt;img src=x onerror=alert\(1\)&gt;金額待確認/);
  assert.doesNotMatch(html, /<img src=x|<b>套房/);
});

test("MGT-169-AC7 S2c: generate button, all-generated lead and outline collection link", () => {
  const initial = view();
  const action = async (): Promise<FullBillActionResult> => assert.fail("static render must not issue");
  const preview = renderToStaticMarkup(<FullBillsPage view={initial} locale="zh-TW" action={action} />);
  assert.match(preview, /class="btn pri"[^>]*data-testid="bills-generate"[^>]*>產生 12 月帳單</);
  const finished = applyFullBillResult(initial, { outcomes: initial.entries.map(({ leaseId }) => ({ leaseId, status: "issued" })), totals: { generated: 5, failed: 0 } });
  assert.ok(finished);
  assert.equal(finished.counted.totalMinor, NT(159993));
  const html = renderToStaticMarkup(<FullBillsPage view={finished} locale="zh-TW" action={action} />);
  assert.match(strip(html), /12 月帳單已產生：5 份租約，應繳 NT\$159,993。/);
  assert.match(html, /class="btn o"[^>]*data-testid="bills-to-money"[^>]*>前往收款</);
  assert.doesNotMatch(html, /class="btn pri"|bills-generate/);
});

test("MGT-169-AC7 S2c: mixed result renders only failed danger tags and retry sends only the original failed requests", async () => {
  const initial = view([FRAME[0], FRAME[1], FRAME[2]]);
  const calls: FullBillRequest[] = [];
  const action = async (request: FullBillRequest): Promise<FullBillActionResult> => {
    calls.push(request);
    return calls.length === 1 ? { outcomes: [
      { leaseId: id(1), status: "issued" }, { leaseId: id(2), status: "failed", code: "rejected_conflict" },
      { leaseId: id(3), status: "failed", code: "payer_missing" },
    ], totals: { generated: 1, failed: 2 } } : { outcomes: request.rows.map(({ leaseId }) => ({ leaseId, status: "replayed" })), totals: { generated: 2, failed: 0 } };
  };
  const submit = (v: FullBillView) => submitFullBillView(v, action);
  const partial = await submit(initial);
  assert.ok(partial);
  const html = renderToStaticMarkup(<FullBillsPage view={partial} locale="zh-TW" action={action} />);
  assert.match(strip(html), /12 月帳單已產生 1 份，2 份未產生。請查看原因後再試一次。/);
  assert.equal((html.match(/class="v3-wide-status v3-wide-danger"[^>]*data-testid="bills-not-generated"/g) ?? []).length, 2);
  assert.match(strip(html), /狀態已變更，請重新整理。/);
  assert.match(strip(html), /此租約沒有指定帳單對象。/);
  assert.match(strip(html), /1 份已產生NT\$30,000NT\$1,280—NT\$1,500NT\$32,780/);
  const sums = ["made", "left", "all"].map(key => strip(html.match(new RegExp(`<tr[^>]*data-sum="${key}".*?</tr>`))?.[0] ?? ""));
  const both = initial.rows.slice(1).reduce((sum, row) => sum + Number(row.totalMinor), 0) / 100;
  assert.match(sums[1], /^2 份未產生NT\$/);
  assert.ok(sums[1].endsWith(`NT$${both.toLocaleString("en-US")}`), sums[1]);
  assert.match(sums[2], /^合計 3 份NT\$/);
  assert.ok(sums[2].endsWith(`NT$${(both + 32780).toLocaleString("en-US")}`), sums[2]);
  assert.equal((html.match(/class="btn pri"/g) ?? []).length, 1);
  assert.match(html, /data-testid="bills-generate"[^>]*>再試一次</);
  assert.doesNotMatch(html, /data-testid="bills-to-money"|>產生 12 月帳單</);
  const finished = await submit(partial);
  assert.deepEqual(calls[1], { month: initial.month, rows: initial.entries.slice(1) });
  assert.equal(finished?.mode, "done");
  assert.equal(finished?.counted.count, 3);
  assert.equal(finished?.counted.totalMinor, initial.counted.totalMinor);
});

test("MGT-169-AC7 S2c: all failed is a partial result with zero generated, not the preview; approved fallback copy", () => {
  const initial = view([FRAME[0]]);
  const partial = applyFullBillResult(initial, { outcomes: [{ leaseId: id(1), status: "failed", code: "rejected_invalid" }], totals: { generated: 0, failed: 1 } });
  assert.ok(partial);
  assert.equal(partial.counted.count, 0);
  assert.equal(partial.counted.totalMinor, null);
  const html = renderToStaticMarkup(<FullBillsPage view={partial} locale="zh-TW" action={async () => assert.fail("not submitted")} />);
  assert.match(strip(html), /12 月帳單已產生 0 份，1 份未產生。/);
  assert.match(strip(html), /沒有存成功，請再試一次。/);
  assert.match(strip(html), /0 份已產生/);
  for (const code of ["rejected_invalid", "unsupported", "unknown", "toString", "error"])
    assert.equal(fullBillFailureMessage(code, "zh-TW"), "沒有存成功，請再試一次。");
  assert.equal(fullBillFailureMessage("rejected_disabled", "zh-TW"), "狀態已變更，請重新整理。", "Design: disabled after the preview reuses the changed-state line");
  assert.equal(fullBillFailureMessage("voided_month", "zh-TW"), "本月帳單已作廢或轉呆帳，此次不會重新產生。");
});

test("MGT-169-AC7 S2c: already issued from another writer uses stored amount, not the stale preview", () => {
  const initial = view([FRAME[0]]);
  const response: FullBillActionResult = { outcomes: [{ leaseId: id(1), status: "already_issued" }], totals: { generated: 1, failed: 0 } };
  assert.equal(applyFullBillResult(initial, response), null);
  const stored = parseFullBillRow(raw(1, "八德路 2F", "蔡先生", [part("rent", "already_issued", 29000)], { state: "generated", digest: null }));
  const result = applyFullBillResult(initial, { ...response, reconciled: [stored] });
  assert.equal(result?.mode, "done");
  assert.equal(result?.counted.totalMinor, NT(29000));
});

test("MGT-169-AC6: ready digest passes through verbatim; internal calculation metadata is not sent to the client", () => {
  assert.equal(parseFullBillRow(FRAME[0]).digest, "a".repeat(64));
  assert.throws(() => parseFullBillRow({ ...FRAME[0], digest: "bad" }));
  const row = parseFullBillRow({ ...FRAME[0], parts: [{ ...FRAME[0].parts[0], calculation: { basis: "full_month", internal: "private" } }, ...FRAME[0].parts.slice(1)] });
  assert.deepEqual(row.parts[0].calculation, { basis: "full_month" });
});

test("Design hub #332: fresh partial view shows unattempted ready amounts and generate, without failure hint or tag", () => {
  const initial = view([
    raw(1, "八德路 2F", "蔡先生", [part("rent", "already_issued", 30000)], { state: "generated", digest: null }),
    raw(2, "忠孝大樓 3F", "林小姐", [fullRent(24000)]),
  ]);
  assert.equal(initial.mode, "part");
  assert.deepEqual(initial.failures, {});
  const action = async (): Promise<FullBillActionResult> => assert.fail("not submitted");
  const html = renderToStaticMarkup(<FullBillsPage view={initial} locale="zh-TW" action={action} />);
  assert.match(strip(html), /12 月帳單已產生 1 份，1 份未產生。/);
  assert.doesNotMatch(html, /bills-not-generated|bills-reason|bills-part-hint|沒有存成功/);
  assert.match(html, /data-testid="bills-row-total">NT\$24,000</);
  assert.match(html, /data-testid="bills-generate"[^>]*>產生 12 月帳單</);
  assert.match(strip(html), /1 份已產生NT\$30,000——NT\$30,000/);
  assert.deepEqual(initial.entries, [{ leaseId: id(2), digest: "a".repeat(64) }]);
  const readOnly = renderToStaticMarkup(<FullBillsPage view={initial} locale="zh-TW" action={undefined} />);
  assert.doesNotMatch(readOnly, /bills-generate|<form/);
});

test("S2c round 2: action rejection keeps submitted entries and digests, renders failures and resends identical requests", async () => {
  const initial = view([FRAME[0], { ...FRAME[1], digest: "b".repeat(64) }]);
  const calls: FullBillRequest[] = [];
  const action = async (request: FullBillRequest): Promise<FullBillActionResult> => {
    calls.push(request);
    if (calls.length === 1) throw new Error("network drop");
    return { outcomes: request.rows.map(({ leaseId }) => ({ leaseId, status: "replayed" })), totals: { generated: 2, failed: 0 } };
  };
  const partial = await submitFullBillView(initial, action);
  assert.ok(partial);
  assert.deepEqual(partial.entries, initial.entries);
  assert.deepEqual(partial.rows, initial.rows);
  assert.deepEqual(partial.failures, { [id(1)]: "error", [id(2)]: "error" });
  const html = renderToStaticMarkup(<FullBillsPage view={partial} locale="zh-TW" action={action} />);
  assert.equal((html.match(/data-testid="bills-not-generated"/g) ?? []).length, 2);
  assert.equal((strip(html).match(/沒有存成功，請再試一次。/g) ?? []).length, 2);
  assert.equal((html.match(/data-testid="bills-row-total">—</g) ?? []).length, 2);
  assert.match(html, /data-testid="bills-generate"[^>]*>再試一次</);
  const finished = await submitFullBillView(partial, action);
  assert.deepEqual(calls, [ { month: initial.month, rows: initial.entries }, { month: initial.month, rows: initial.entries } ]);
  assert.equal(finished?.mode, "done");
});

test("S2c round 2: action redirect and notFound are not converted to failed rows", async () => {
  const { redirect, notFound } = await import("next/navigation");
  const initial = view([FRAME[0]]);
  for (const control of [() => redirect("/m/noperm?need=stmt.generate"), notFound]) {
    let thrown: unknown;
    try { control(); } catch (error) { thrown = error; }
    assert.ok(thrown);
    await assert.rejects(submitFullBillView(initial, async () => { throw thrown; }), error => error === thrown);
  }
});

test("MGT-170 AC4: deducted electricity is excluded from totals and shown with approved reason",()=>{
 const row=parseFullBillRow(raw(1,"A","Tenant",[
  part("electricity","deducted_from_deposit",null,{reasonCode:"deducted_from_deposit"}),
 ],{state:"unsupported",reason:"deducted_from_deposit",totalMinor:null,digest:null}));
 assert.equal(fullBillCell(row,"electricity").display,"deducted");
 const html=renderToStaticMarkup(<FullBillsPage view={fullBillView({state:"ready",month:"2030-12",rows:[row]})} locale="zh-TW"/>);
 assert.match(html,/已用押金扣抵/);
 assert.doesNotMatch(html,/租約已結束，尚有未列帳的電費/);
});

test("MGT-170 C7 mixed mid-month rent and deducted electricity keeps rent-only total",()=>{
 const row=raw(1,"A","Tenant",[part("rent","ready",15000,{periodStart:"2030-12-01",periodEnd:"2030-12-15"}),part("electricity","deducted_from_deposit",null,{reasonCode:"deducted_from_deposit"})],{moveOutDate:"2030-12-15",periodEnd:"2030-12-15"});
 const v=view([row]);assert.equal(v.counted.totalMinor,NT(15000));assert.equal(v.counted.byKind.electricity,null);
 const html=page([row]);assert.match(html,/已用押金扣抵/);assert.match(html,/data-kind="electricity" data-cell="deducted"/);assert.match(html,/12\/15 退租/);assert.match(html,/data-testid="bills-row-total">NT\$15,000/);
});
test("MGT-170 A3b ineligible period uses existing neutral confirmation reason",()=>{
 const row=raw(1,"A","Tenant",[part("electricity","pending_confirmation",null,{reasonCode:"electricity_after_lease_end"})],{state:"unsupported",reason:"electricity_changed",totalMinor:null,digest:null});
 const html=page([row]);assert.match(html,/電費資料已更改，待確認/);assert.doesNotMatch(html,/請在退租結算處理/);
});

test("MGT-203-AC1: only a bill planned after its payment day says so, with its own date, in its own row", async () => {
  const seen: unknown[][] = [];
  const answer = (rows: unknown[], today: string | undefined, late: string[]) => (async (_u: string, fn: (c: never) => Promise<unknown>) => fn({ query: async (sql: string, args: unknown[]) => {
    if (sql.includes("j32_full_bill_preview")) return { rows: [{ r: { status: "ready", rows, today } }] };
    if (sql.includes("due_day")) { seen.push(args); return { rows: late.map(id => ({ id })) }; }
    return { rows: [] };
  } } as never)) as never;
  const read = async (rows: unknown[], today: string | undefined, late: string[] = []) => {
    const r = await readFullBillPreview(staff("admin"), "2030-12", { transaction: answer(rows, today, late) });
    assert.equal(r.state, "ready");
    return r as Extract<typeof r, { state: "ready" }>;
  };
  const dues = ["2031-01-06", "2030-12-31", "2031-01-06"];
  const rows = FRAME.slice(0, 3).map((r, i) => ({ ...r, dueDate: dues[i] }));
  rows[2] = { ...rows[2], state: "generated", digest: null } as never;
  const preview = await read(rows, "2030-12-30", [id(1)]);
  assert.deepEqual(seen, [[ORG, [id(1)], "2030-12-01", "2030-12-30"]], "asks only about a planned bill due 7 days from today");
  assert.deepEqual(preview.rows.map(r => r.lateDue ?? null), ["2031-01-06", null, null]);
  const html = renderToStaticMarkup(<FullBillsPage view={fullBillView(preview)} locale="zh-TW" />);
  assert.equal(html.split("bills-late-due").length - 1, 1);
  assert.match(strip(html), /繳租日已過，這張帳單的期限為 1\/6（開立後 7 天）。/);
  assert.match(strip(renderToStaticMarkup(<FullBillsPage view={fullBillView(preview)} locale="en" />)), /The payment day has passed\. This bill is due 1\/6, 7 days after it is issued\./);
  // A payment day that is 7 days away is not late.
  assert.equal((await read(rows, "2030-12-30", [])).rows.some(r => r.lateDue), false);
  assert.equal((await read(rows, undefined, [id(1)])).rows.some(r => r.lateDue), false);
});

test("MGT-208-AC9: electricity whose days changed after it was registered: why it is off the bill, who can correct it, and the registered share that stays on", () => {
  const run = id(77), days = (reasonCode: string, amount: number | null = null) => part("electricity", amount === null ? "pending_confirmation" : "ready", amount,
    { periodStart: "2030-11-01", periodEnd: "2030-11-30", reasonCode, calculation: amount === null ? { runId: run } : { kwh: 60, unitPriceMinor: "500", runId: run } });
  const only = (p: RawPart, mayCorrect: boolean, locale: "zh-TW" | "en" = "zh-TW") => renderToStaticMarkup(<FullBillsPage view={view([raw(1, "A", "Tenant", [fullRent(20000), p, none("deposit"), none("other")])])} locale={locale} mayCorrect={mayCorrect} />);
  const link = `href="/m/rent/utilities?run=${run}"`;
  // 更正 is possible: the rent goes out, and one who may correct gets the way to this registration; not the way to a new one.
  const staffPage = only(days("electricity_correct_first"), true);
  assert.match(strip(staffPage), /A Tenant：電費（11\/1–11\/30）登記後，搬離日或租約有變更，更正電費登記後才會列入帳單。更正電費登記/);
  assert.ok(staffPage.includes(link)); assert.doesNotMatch(staffPage, /前往電費登記|bills-as-registered/);
  assert.match(staffPage, /data-testid="bills-row-total">NT\$20,000/); assert.match(staffPage, /data-kind="electricity" data-cell="pending"/);
  const accounting = only(days("electricity_correct_first"), false);
  assert.match(strip(accounting), /請管理員或經理更正電費登記，更正後才會列入帳單。/); assert.ok(!accounting.includes(link));
  // 更正 is refused and the share stays off: no link for anybody.
  for (const [code, words] of [["electricity_held_deducted", /此次未列入帳單。請先在另一位租客的退租結算按「更正」，.*全部完成前，請勿退還押金。/], ["electricity_held_billed", /另一位租客的電費已開立帳單，因此無法更正。這位租客退租時，可在退租結算按「新增電費扣款」加入。/]] as const) {
    const html = only(days(code), true); assert.match(strip(html), words); assert.ok(!html.includes(link)); assert.doesNotMatch(html, /前往電費登記/);
  }
  // 更正 is refused and the registered share goes out: one sentence in the row, and the lease isn't in the block.
  const kept = only(days("electricity_as_registered", 400), false);
  assert.match(strip(kept), /電費（11\/1–11\/30）依原登記的 NT\$400 列入帳單。登記後搬離日或租約有變更，但已無法更正，此筆無需處理。/);
  assert.doesNotMatch(kept, /bills-excluded/); assert.match(kept, /data-testid="bills-row-total">NT\$20,400/);
  assert.match(only(days("electricity_as_registered", 400), false, "en"), /billed at the registered NT\$400\./);
  // A new month that isn't registered yet is named beside it, with the way to register it.
  const both = page([raw(1, "A", "Tenant", [fullRent(20000), { ...days("electricity_held_billed"), periodStart: "2030-10-01", periodEnd: "2030-10-31" }, part("electricity", "deferred", null, { reasonCode: "not_registered" })])]);
  assert.match(strip(both), /A Tenant：電費（10\/1–10\/31）登記後.*加入；電費度數尚未登記，下期列入。/); assert.match(both, /前往電費登記/);
  // Two such periods stand apart, each with its own way, and next to a changed registration the way to 電費登記 stays.
  const two = page([raw(1, "A", "Tenant", [fullRent(20000), days("electricity_correct_first"), { ...days("electricity_correct_first"), periodStart: "2030-10-01", periodEnd: "2030-10-31" },
    part("electricity", "pending_confirmation", null, { reasonCode: "electricity_changed" })])]);
  assert.match(strip(two), /電費（11\/1–11\/30）.*；電費（10\/1–10\/31）.*；電費資料已更改，待確認。/); assert.match(two, /前往電費登記/);
});

test("MGT-241-AC4: the price per kWh keeps its decimals beside the amount", () => {
  for (const [unitPriceMinor, price] of [["550", "5.5"], ["600", "6"], ["512.5", "5.125"], ["512.34", "5.1234"], ["5", "0.05"], ["12345", "123.45"]]) {
    const row = parseFullBillRow(raw(1, "測試公寓 2F", "測試租客", [part("electricity", "ready", 550, { periodStart: "2030-11-01", periodEnd: "2030-11-30", calculation: { kwh: 100, unitPriceMinor } })]));
    assert.equal(breakdownLines(row, "zh-TW").lines[0].detail, `NT$550・100 度 × NT$${price}`);
  }
});
