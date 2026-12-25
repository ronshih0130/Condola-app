import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as i18n from "../i18n";
import * as brand from "../i18n/lanes/brand-v3";
import * as ownerPayment from "../i18n/lanes/brand-v3-owner-payment";
import * as transferOwners from "../components/owner-transfer-owners";
import * as transferCopy from "../i18n/owner-transfer";
import * as archive from "../i18n/record-archive";
import * as billing from "../i18n/monthly-billing-preview";
import * as rules from "./monthly-billing-rules";
import * as ledger from "./owner-net-ledger-presentation";
import * as perms from "./perms";

const requireHere = createRequire(import.meta.url);
const session = { kind: "staff", orgId: "org", userId: "self", name: "Alex", locale: "zh-TW" };
const base = {
  "@/components/link": { __esModule: true, default: "a" }, "next/navigation": { useRouter: () => ({}) },
  "@/server/consent-gate": { requireCurrentConsent: async () => {} },
  "@/i18n": i18n, "@/i18n/lanes/brand-v3": brand, "@/i18n/lanes/brand-v3-owner-payment": ownerPayment,
  "@/server/owner-net-ledger-presentation": ledger, "@/server/perms": perms,
};

function compile(path: string, mocks: Record<string, unknown>, baseline = false) {
  const source = baseline ? execFileSync("git", ["show", `092dbc28:${path}`], { encoding: "utf8" }) : readFileSync(path, "utf8");
  const js = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", js)((name: string) => {
    if (name === "next/link") name = "@/components/link"; // Historical source uses the original module.
    if (name in mocks) return mocks[name];
    if (name === "react" || name === "react/jsx-runtime") return requireHere(name);
    throw new Error(`Unexpected dependency ${name}`);
  }, exports);
  return exports;
}

type Page = (props: { searchParams: Promise<{month: string}> }) => Promise<React.ReactNode>;
async function render(path: string, mocks: Record<string, unknown>, baseline: boolean) {
  const page = compile(`src/app/m/${path}/page.tsx`, mocks, baseline).default as Page;
  return renderToStaticMarkup(await page({ searchParams: Promise.resolve({ month: "2026-12" }) }));
}

test("Design N3 / MGT-60: staff transfer labels honor team access, including reversals and missing options", async () => {
  let reads = 0, unavailable = false, options: unknown[] = [];
  async function transfers(v3: boolean, role: string, baseline = false) {
    const records = ["self", "other", "missing", "masked"].map((created_by, i) => ({
      amountMinor: "500000", ownerId: "raw-owner", header: {
        id: "raw-id-" + i, property_id: "raw-property", kind: i === 1 ? "reversal" : "owner_payout",
        reverses_transaction_id: i === 1 ? "raw-id-0" : null, created_by, currency: "TWD", minor_unit: 2,
        effective_date: "2026-12-21", created_at: "2026-12-21 18:58:44.039917+00",
      },
    }));
    const mocks = {
      ...base, "@/server/brand-v4": { pageBrandV4: async () => false }, "@/components/v4/owner-transfers": {}, "@/components/v4/staff-report": {}, // 4.0 has its own test
      "@/i18n/owner-transfer": transferCopy, "@/i18n/record-archive": archive,
      "@/server/session": { getSession: async () => ({ ...session, role }) },
      "@/server/brand-v3": { brandV3EnabledForOrg: async () => v3 },
      "./owner-transfer-owners": transferOwners, "@/server/owner-transfer-actions": {}, "@/server/owner-transfer-input": {},
      "@/server/owner-transfers": { ownerTransferView: async () => ({ records, options }) },
      "@/server/queries": { listTeam: async () => {
        reads++;
        if (unavailable) throw new Error("team unavailable");
        return [{ user_id: "other", role: "accountant", name: "Sam" },
          { user_id: "masked", role: "manager", name: "redacted@example.invalid" },
          { user_id: "unrelated", role: "admin", name: "Unrelated" }];
      } },
    };
    return render("statements/transfers", {
      ...mocks, "@/components/owner-transfers": compile("src/components/owner-transfers.tsx", mocks, baseline),
    }, baseline);
  }
  assert.equal(await transfers(false, "admin"), await transfers(false, "admin", true));
  assert.match(await transfers(false, "admin"), /TWD 5000\.00/);
  const limited = await transfers(true, "accountant");
  assert.match(limited, /記錄人：會計Alex/);
  assert.match(limited, /記錄人：管理方<\/p>/);
  assert.doesNotMatch(limited, /Sam|raw-|紀錄識別碼|created_by|5000\.00|039917/);
  assert.equal(reads, 0);
  const html = await transfers(true, "admin");
  assert.equal(reads, 1);
  assert.match(html, /會計Sam/);
  assert.match(html, /記錄人：經理<\/p>/);
  assert.match(html, /建立時間：2026-12-22 02:58<\/p>/);
  assert.match(html, /NT\$5,000/);
  assert.doesNotMatch(html, /raw-|Unrelated|example.invalid/);
  // Design 2026-12-24: 3.0 has one choice per owner; the report adds up all transfers to them. 2.0 keeps one per property.
  options = ["甲", "乙"].map(name => ({ propertyId: "raw-" + name, ownerId: "raw-owner", property: name + "大樓", owner: "王小明", currency: "TWD", minorUnit: 2,
    archiveState: "active", periods: [{ from: "2026-01-01", to: null }] }));
  const chosen = await transfers(true, "admin");
  assert.match(chosen, /<label>屋主<select[^>]*><option value="" selected="">請選擇<\/option><option value="raw-owner:TWD">王小明（甲大樓、乙大樓）<\/option><\/select>/);
  assert.match(chosen, /請填實際匯出的金額，包含此位屋主的所有物件。/);
  assert.equal(chosen.match(/<p>王小明（甲大樓、乙大樓）<\/p>/g)?.length, 4);
  assert.equal(await transfers(false, "admin"), await transfers(false, "admin", true));
  options = [];
  unavailable = true;
  const fallback = await transfers(true, "admin");
  assert.match(fallback, /記錄人：管理員Alex/);
  assert.match(fallback, /記錄人：管理方<\/p>/);
  assert.doesNotMatch(fallback, /Sam|raw-/);
});

test("Design N4 / CAP-M-08: local month, organization time, exact amounts and subtotal count only on v3", async () => {
  let reads = 0, timezone = "America/Los_Angeles";
  const currencyConfig = { minorUnit: 2, displayDecimals: 0 };
  const plan = { kind: "complete", month: "2026-12", period: { start: "2026-12-01", end: "2026-12-31" },
    asOf: "2026-12-22 02:53:04.777773+00", unresolvedCount: 0,
    rows: [{ leaseId: "lease", currency: "TWD", currencyConfig, rentMinor: "1100000", state: "supported", components: [], evidenceRefs: [] }],
    subtotals: [{ currency: "TWD", currencyConfig, amountMinor: "1100000", count: 1 }],
  };
  async function monthly(v3: boolean, baseline = false) {
    const mocks = {
      ...base, "@/server/session": { getSession: async () => session },
      "@/server/brand-v3": { brandV3EnabledForOrg: async () => v3 },
      "@/server/paper-contract-ui": { paperDateContext: async () => { reads++; return { timezone }; } },
      "@/server/monthly-billing-plan": { monthlyBillingPlan: async () => plan },
      "@/server/monthly-billing-rules": rules, "@/server/monthly-rent-operation-plan": rules,
      "@/i18n/monthly-billing-preview": billing, "@/components/ui": { PageHeader: () => null },
      "@/components/rf": compile("src/components/rf.tsx", {}),
    };
    return render("rent/monthly-preview", {
      ...mocks, "@/components/monthly-billing-preview": compile("src/components/monthly-billing-preview.tsx", mocks, baseline),
      "@/components/monthly-preview-month": compile("src/components/monthly-preview-month.tsx", mocks),
    }, baseline);
  }
  const off = await monthly(false);
  assert.equal(off, await monthly(false, true));
  assert.match(off, /TWD：11000 \(1\)/);
  assert.match(off, /777773\+00/);
  assert.equal(reads, 0);
  const html = await monthly(true);
  assert.match(html, /2026 年 12 月/);
  assert.match(html, /name="month"[^>]*value="2026-12"/);
  assert.match(html, /資料時間：2026-12-21 18:53<\/p>/);
  assert.equal(reads, 1);
  assert.equal(html.match(/NT\$11,000/g)?.length, 2);
  assert.match(html, /合計.*NT\$11,000.*共 1 筆/);
  assert.match(html, /class="v3-currency".*?>TWD</);
  assert.doesNotMatch(html, /777773|11000 \(1\)/);
  plan.rows[0].rentMinor = "900719925474099300";
  assert.match(await monthly(true), /NT\$9,007,199,254,740,993/);
  timezone = "Invalid/Zone";
  plan.rows[0].currency = "USD";
  plan.rows[0].currencyConfig = { minorUnit: 3, displayDecimals: 2 };
  plan.rows[0].rentMinor = "1234560";
  const fractional = await monthly(true);
  assert.match(fractional, /USD 1,234\.56</);
  assert.match(fractional, /資料時間：—</);
});
