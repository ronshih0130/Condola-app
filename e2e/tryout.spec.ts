import { expect, test, type Page } from "@playwright/test";
import { Client } from "pg";
import { disposableDbUrl } from "../src/server/test-disposable-db";
import { ORG_ID, USERS } from "../src/server/ids";
import { ACCOUNTS, resetDemo, signIn } from "./session";

const databaseUrl = disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE).href;
async function db<T>(run: (client: Client) => Promise<T>) {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try { return await run(client); } finally { await client.end(); }
}

const locales = [
  {
    code: "zh-TW",
    newOwner: "新屋主",
    byRoom: "分房出租",
    simulate: /模擬/,
    pay: "登錄繳款",
    regenerate: "重新產生",
    reset: "已重置範例資料",
  },
  {
    code: "en",
    newOwner: "New owner",
    byRoom: "By room",
    simulate: /simulate/i,
    pay: "Record payment",
    regenerate: "Regenerate",
    reset: "Demo reset",
  },
] as const;

test.beforeEach(async ({ page }) => {
  await resetDemo(page);
});

for (const locale of locales) {
  test(`try-out tasks ${locale.code}`, async ({ page }) => {
    await page.goto("/api/env?set=sandbox&next=/m");
    await expect(page.getByTestId("env-banner")).toBeVisible();
    await page.goto(`/api/demo/locale?set=${locale.code}&next=/m/properties/new`);
    await expect(page.getByTestId("property-name")).toHaveValue("");
    // #477 (f200e2ce): owner fields appear only after an owner choice.
    await expect(page.getByTestId("owner-name")).toHaveCount(0);
    await expect(page.getByTestId("room-0-label")).toHaveValue("");
    await expect(page.getByTestId("room-0-type")).toHaveValue("");
    await expect(page.getByTestId("room-0-rent")).toHaveValue("");
    // Spec-Change: UX 12/07 follow-up — Design removes value-like placeholders (#485 follow-up)
    await expect(page.getByTestId("property-name")).not.toHaveAttribute("placeholder");
    // Spec-Change: UX 12/07 follow-up — Design removes value-like placeholders (#485 follow-up)
    await expect(page.getByTestId("room-0-rent")).not.toHaveAttribute("placeholder");
    if (locale.code === "zh-TW") {
      await page.screenshot({ path: "../e2e-artifacts/property-wizard-empty.png", fullPage: true });
    }

    await page.getByTestId("property-name").fill("松德試用");
    await page.getByTestId("property-city").fill(locale.code === "en" ? "Taipei" : "台北市");
    await page.getByTestId("property-district").fill(locale.code === "en" ? "Songshan" : "松山區");
    await page.getByTestId("property-street").fill(locale.code === "en" ? "Songde Rd" : "松德路");
    await page.locator("input[name=number]").fill("100");
    await page.getByText(locale.newOwner, { exact: true }).click();
    await expect(page.getByTestId("owner-name")).toHaveValue("");
    await page.getByTestId("owner-name").fill("試用屋主");
    await page.getByTestId("owner-phone").fill("+886912300001");
    await page.getByTestId("wizard-next").click();
    await page.getByText(locale.byRoom, { exact: true }).click();
    await page.getByTestId("wizard-next").click();
    await page.getByTestId("unit-floor").fill("3");
    await page.getByTestId("add-room").click();
    await page.getByTestId("add-room").click();
    for (const [index, label] of ["A", "B", "C"].entries()) {
      await page.getByTestId(`room-${index}-label`).fill(label);
      await page.getByTestId(`room-${index}-type`).selectOption("suite");
      await page.getByTestId(`room-${index}-rent`).fill("12000");
    }
    await page.getByTestId("wizard-next").click();
    await page.getByRole("button", { name: /上一步|Back/ }).click();
    await expect(page.getByTestId("room-0-rent")).toHaveValue("12000");
    await expect(page.getByTestId("room-1-rent")).toHaveValue("12000");
    await expect(page.getByTestId("room-2-rent")).toHaveValue("12000");
    for (const index of [0, 1, 2]) await expect(page.getByTestId(`room-${index}-type`)).toHaveValue("suite");
    await expect(page.locator(".steps")).not.toContainText("✓.");
    await page.getByTestId("wizard-next").click();
    // Spec-Change: UX review 12/07 item (d) — 分攤方式 must be chosen; owner pays keeps the tryout free of electricity charges.
    await page.getByTestId("property-split").selectOption("owner");
    await page.getByTestId("submit-property").click();
    await expect(page.getByRole("heading", { name: "松德試用" })).toBeVisible();
    await expect(page.getByTestId("meter-number-prompt")).toBeVisible();
    await expect(page.getByTestId("meter-serial")).toHaveValue("");
    await page.getByTestId("meter-serial").fill("12-34-5678-90-1");
    await page.getByTestId("save-meter").click();
    await expect(page.getByTestId("meter-number")).toHaveText("12-34-5678-90-1");
    await expect(page.getByTestId("meter-serial")).toHaveValue("");

    await page.goto("/m/leases/new");
    await expect(page.getByTestId("tenant-name")).toHaveValue("");
    await expect(page.getByTestId("rent")).toHaveValue("");
    await expect(page.getByTestId("bill-total")).toHaveCount(0);
    await expect(page.getByTestId("usage")).toHaveCount(0);
    await expect(page.getByTestId("deposit-months")).toHaveValue("2");
    await expect(page.getByTestId("due-day")).toHaveValue("5");
    await expect(page.getByTestId("tenant-name")).toHaveAttribute("placeholder", /.+/);
    const room = page.getByTestId("lease-room");
    const roomValue = await room.locator("option", { hasText: "松德試用" }).first().getAttribute("value");
    await room.selectOption(roomValue ?? "");
    await page.getByTestId("wizard-next").click();
    await page.getByTestId("tenant-name").fill("試用房客");
    await page.getByTestId("tenant-phone").fill("+886912300002");
    await page.getByTestId("wizard-next").click();
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(new Date());
    await page.getByTestId("start-date").fill(today);
    await page.getByTestId("term-months").fill("12");
    await page.getByTestId("rent").fill("12000");
    await expect(page.getByTestId("rent")).toHaveValue("12000");
    await page.getByTestId("wizard-next").click();
    await page.getByTestId("deposit-months").fill("2");
    await page.getByTestId("wizard-next").click();
    await page.getByTestId("due-day").fill("5");
    await page.getByTestId("wizard-next").click();

    await expect(page.getByTestId("utility-monthly-note")).toBeVisible();
    await expect(page.getByTestId("bill-total")).toHaveCount(0);
    await page.getByTestId("wizard-next").click();
    const template = page.getByTestId("lease-template");
    await expect(template).toHaveAttribute("data-lang", "zh-TW");
    await expect(template).toHaveAttribute("data-bilingual", "false");
    await expect(page.getByTestId("template-lang-zh")).toBeChecked();
    await expect(page.getByTestId("template-bilingual")).not.toBeChecked();
    await page.getByTestId("wizard-next").click();
    await page.getByTestId("submit-lease").click();
    await expect(page.getByTestId("lease-created")).toBeVisible();
    await page.locator(".tabsx a[href*='tab=sign']").click();

    const error = page.getByTestId("error-banner");
    if (await error.isVisible().catch(() => false)) {
      throw new Error(await error.innerText());
    }
    await expect(page.getByTestId("idv-sign-wait")).toBeVisible();
    await expect(page.getByTestId("simulate-tenant-sign")).toHaveCount(0);
    const leaseId = new URL(page.url()).pathname.split("/").filter(Boolean).at(-1);
    expect(leaseId).toBeTruthy();
    const sample = await page.request.post("/api/demo/id-sample", { data: { leaseId } });
    expect(sample.ok()).toBeTruthy();
    await page.reload();
    const simulate = page.getByTestId("simulate-tenant-sign");
    await expect(simulate).toBeVisible();
    await expect(simulate).toContainText(locale.simulate);
    await simulate.click();
    await page.getByTestId("sign-name").fill(locale.code === "en" ? "Ya-ting Lin" : "林雅婷");
    await page.getByTestId("sign-consent").check();
    await page.getByTestId("submit-sign").click();

    const record = page.getByTestId("record-payment");
    await expect(record).toBeVisible();
    await expect(record).toContainText(locale.pay);
    const rent = Number(await page.getByTestId("invoice-rent").getAttribute("data-minor"));
    const utility = Number(await page.getByTestId("invoice-utility").getAttribute("data-minor"));
    const deposit = Number(await page.getByTestId("invoice-deposit").getAttribute("data-minor"));
    await record.click();
    const amount = page.getByTestId("pay-amount");
    const due = Number(await amount.getAttribute("data-minor"));
    expect(due).toBe(rent + utility);
    expect(due).toBeLessThan(rent + utility + deposit);
    await expect(page.getByTestId("pay-last5")).toHaveValue("");
    if (locale.code === "zh-TW") {
      await page.screenshot({ path: "../e2e-artifacts/record-payment.png", fullPage: true });
    }
    await page.getByTestId("pay-last5").fill("54321");
    const paymentForm = page.locator("form").filter({ has: page.getByTestId("submit-payment") });
    await expect(paymentForm).toHaveCount(1);
    const paymentRequestId = await paymentForm.locator('input[name="requestId"]').inputValue();
    const paidOn = await paymentForm.locator('input[name="paidOn"]').inputValue();
    const scope = await db(async client => (await client.query<{ org: string; payer: string; property: string; currency: string }>(`SELECT l.org_id::text AS org,p.contact_id::text AS payer,l.property_id::text AS property,l.currency::text AS currency FROM leases l JOIN organizations o ON o.id=l.org_id AND o.environment='sandbox' AND o.live_org_id=$2 JOIN lease_parties p ON p.org_id=l.org_id AND p.lease_id=l.id AND p.role='primary' WHERE l.id=$1`, [leaseId, ORG_ID])).rows);
    expect(scope).toHaveLength(1);
    expect(await db(async client => (await client.query(`SELECT id FROM payments WHERE lease_id=$1 AND org_id=$2`, [leaseId, scope[0].org])).rows)).toHaveLength(0);
    expect(paymentRequestId).toMatch(/^[0-9a-f-]{36}$/i);
    const leasePath = new URL(page.url()).pathname;
    const paymentResponse = page.waitForResponse(response => {
      const request = response.request();
      const body = request.postData() ?? "";
      return request.method() === "POST" && new URL(request.url()).pathname === leasePath && body.includes(paymentRequestId) && body.includes(leaseId!);
    });
    await page.getByTestId("submit-payment").click();
    const response = await paymentResponse;
    expect(response.status()).toBeLessThan(400);
    const destination = response.headers()["x-action-redirect"] ?? response.headers().location;
    expect(destination).toBeTruthy();
    expect(destination).not.toContain("error=");
    expect(destination).toContain(`${leasePath}?tab=ledger`);
    // The OFF path does not persist requestId. The exact new lease and its
    // zero-before/one-after cohort correlate this DB row with the form POST.
    const payments = await db(async client => (await client.query<{ org: string; payer: string; property: string; currency: string; amount: string; paid_on: string; last5: string; status: string; source: string; submitted: string; confirmed: string }>(`SELECT org_id::text AS org,payer_contact_id::text AS payer,property_id::text AS property,currency::text AS currency,amount_minor::text AS amount,paid_on::text,payer_account_last5::text AS last5,status::text,source::text,submitted_by::text AS submitted,confirmed_by::text AS confirmed FROM payments WHERE lease_id=$1 AND org_id=$2`, [leaseId, scope[0].org])).rows);
    expect(payments).toEqual([{ org: scope[0].org, payer: scope[0].payer, property: scope[0].property, currency: scope[0].currency, amount: String(due), paid_on: paidOn, last5: "54321", status: "confirmed", source: "manager_entry", submitted: USERS.admin, confirmed: USERS.admin }]);
    await page.goto("/m/payments");
    const paymentRow = page.getByRole("row").filter({ hasText: "試用房客" }).filter({ hasText: "松德試用" });
    await expect(paymentRow).toHaveCount(1);
    await expect(paymentRow).toContainText("54321");
    await expect(paymentRow.locator("td.num")).toHaveText(`NT$${new Intl.NumberFormat(locale.code).format(due / 100)}`);
    await expect(paymentRow).toContainText(locale.code === "en" ? "Confirmed" : "已確認繳款");
    await expect(page.getByTestId("error-banner")).toHaveCount(0);

    await page.goto("/m/bank");
    await page.getByTestId("fill-sample").click();
    await page.getByTestId("submit-import").click();
    await page.getByTestId("approve-match").first().click();
    if (locale.code === "zh-TW") {
      await page.screenshot({ path: "../e2e-artifacts/bank-match.png", fullPage: true });
    }

    await page.goto("/m/statements");
    await page.getByTestId("statement-owner").selectOption({ label: "試用屋主" });
    await page.getByTestId("submit-statement").click();
    await expect(page.getByTestId("statement-rent")).toContainText("12,000");
    await expect(page.getByTestId("statement-fee")).toContainText("960");
    await expect(page.getByTestId("statement-rent")).not.toContainText("NT$0");
    const taskPanel = page.getByTestId("tryout-panel");
    for (const task of ["property", "lease", "statement"]) {
      await expect(page.getByTestId(`tryout-task-${task}`)).toHaveAttribute("data-complete", "true");
    }
    await expect(taskPanel.locator(".chip")).toHaveText("3/3");
    await page.getByTestId("tryout-dismiss").click();
    await expect(page.getByTestId("tryout-panel")).toHaveCount(0);
    await expect(page.getByTestId("show-guide")).toBeVisible();
    if (locale.code === "zh-TW") {
      await page.screenshot({ path: "../e2e-artifacts/owner-statement.png", fullPage: true });
    }

    await page.goto("/m/statements");
    await page.getByTestId("statement-owner").selectOption({ label: "試用屋主" });
    await expect(page.getByTestId("submit-statement")).toHaveText(locale.regenerate);
  });
}

async function acceptReset(page: Page) {
  await page.waitForFunction(() => {
    const button = document.querySelector("[data-testid='reset-demo']");
    return Boolean(button && Object.keys(button).some((key) => key.startsWith("__reactProps")));
  });
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByTestId("reset-demo").click();
}

test("reset toast follows the locale", async ({ page }) => {
  await page.goto("/api/demo/locale?set=en&next=/m");
  await acceptReset(page);
  await expect(page.getByTestId("reset-toast")).toHaveText("Demo reset");
  await signIn(page, ACCOUNTS.admin);
  await page.goto("/api/demo/locale?set=zh-TW&next=/m");
  await acceptReset(page);
  await expect(page.getByTestId("reset-toast")).toHaveText("已重設範例資料");
});

test("tenant picker, owner phone, and maintenance gate", async ({ page }) => {
  await page.goto("/api/demo/locale?set=zh-TW&next=/m");
  await page.screenshot({ path: "../e2e-artifacts/dashboard.png", fullPage: true });
  await signIn(page, ACCOUNTS.tenant);
  await expect(page.getByTestId("liff-frame")).toBeVisible();
  await expect(page.getByTestId("lease-picker")).toBeVisible();
  await expect(page.getByTestId("lease-picker")).toContainText("松信住宅管理");
  await expect(page.getByTestId("lease-picker")).toContainText("海岸公寓管理");
  await expect(page.getByTestId("tenant-tile-pay")).toHaveText("我的帳單");
  await page.getByRole("button", { name: /松信住宅管理/ }).click();
  await expect(page.getByTestId("lease-picker")).toHaveCount(0);
  await page.getByTestId("tenant-tile-repair").click();
  await expect(page.getByTestId("repair-category")).toHaveValue("");
  await expect(page.getByTestId("repair-title")).toHaveValue("");
  await page.getByTestId("repair-title").fill("試用報修");
  await page.getByTestId("submit-repair").click();
  await expect(page.locator(".alert.ok")).toContainText("已送出");
  await page.screenshot({ path: "../e2e-artifacts/tenant-liff.png", fullPage: true });

  await signIn(page, ACCOUNTS.owner);
  await page.goto("/o");
  const phone = page.getByRole("row", { name: /王小美/ }).getByTestId("tenant-phone");
  await expect(phone).toHaveAttribute("data-visible", "false");
  await expect(phone).not.toContainText("912111002");
  await page.screenshot({ path: "../e2e-artifacts/owner-portal.png", fullPage: true });

  await signIn(page, ACCOUNTS.maintenance);
  await page.goto("/m/properties/new");
  await expect(page.getByTestId("forbidden")).toBeVisible();
  await expect(page.getByTestId("property-name")).toHaveCount(0);

  await signIn(page, ACCOUNTS.admin);
  await page.goto("/m");
  await expect(page.getByTestId("tryout-panel")).toHaveCount(0);
});

test("rent due notice shows rent only", async ({ page }) => {
  await signIn(page, ACCOUNTS.tenant2);
  await page.goto("/api/demo/locale?set=zh-TW&next=/t");
  const notice = page.getByTestId("rent-due-notice");
  await expect(notice).toContainText("應繳合計");
  await expect(notice.getByRole("link", { name: "我的帳單", exact: true })).toHaveAttribute("href", "/t/pay");
  const amount = page.getByTestId("rent-due-amount");
  const deposit = page.getByTestId("rent-due-deposit");
  await expect(amount).toHaveAttribute("data-minor", "1200000");
  await expect(deposit).toHaveAttribute("data-minor", "2400000");
  await expect(amount).toHaveText("NT$12,000");
  await expect(amount).not.toContainText("36,000");
  await expect(deposit).toContainText("NT$24,000");
  await expect(deposit).toContainText("押金");
  await page.goto("/t/pay");
  await expect(page.getByTestId("tenant-bill")).toHaveText("應繳合計 NT$12,000");
  await expect(page.getByTestId("tenant-bill")).not.toContainText("36,000");
  await page.goto("/t/lease");
  await expect(page.getByText("月租 NT$12,000")).toBeVisible();
  await expect(page.getByText("押金 NT$24,000")).toBeVisible();
});

test("manager phone width keeps a menu, contained tables, and the locale toggle", async ({ page }) => {
  await page.goto("/api/demo/locale?set=zh-TW&next=/m/properties");
  for (const width of [390, 360]) {
    await page.setViewportSize({ width, height: 800 });
    const toggle = page.getByTestId("nav-toggle");
    await expect(toggle).toBeVisible();
    for (const id of ["locale-zh", "locale-en"]) {
      const box = await page.getByTestId(id).boundingBox();
      expect(box, id).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);
    }
    await toggle.click();
    const nav = page.locator(".side a.it", { hasText: "物件" });
    await expect(nav).toBeVisible();
    const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    expect(fits).toBeTruthy();
    if (width === 390) {
      await page.screenshot({ path: "../e2e-artifacts/manager-phone.png", fullPage: true });
    }
    await nav.click();
    await expect(page).toHaveURL(/\/m\/properties/);
    await expect(page.locator(".side")).toBeHidden();
  }
});
