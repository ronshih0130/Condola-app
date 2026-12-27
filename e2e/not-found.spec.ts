import { expect, test, type Page } from "@playwright/test";
import { resetDemo } from "./session";

const MISSING_ID = "00000000-0000-4000-8000-000000000099";

test("an unknown url shows the Chinese not-found page", async ({ page }) => {
  const response = await page.goto("/no-such-page");
  expect(response?.status()).toBe(404);
  const card = page.getByTestId("not-found");
  // Spec-Change: copy audit Ruling 1, C P1 not-found titles
  await expect(card).toContainText("找不到此頁");
  await expect(card).toContainText("這個頁面可能已經移除，或網址有誤。");
  await expect(card).not.toContainText("404");
  await expect(card).not.toContainText(/[A-Za-z]/);
  const home = page.getByTestId("not-found-home");
  await expect(home).toHaveText("回到首頁");
  await expect(home).toHaveAttribute("href", "/");
  await home.click();
  await page.waitForURL((url) => url.pathname !== "/no-such-page");
  await expect(page.getByTestId("not-found")).toHaveCount(0);
});

test("missing lease and owner ids show the manager not-found page", async ({ page }) => {
  await resetDemo(page);
  for (const path of [`/m/leases/${MISSING_ID}`, `/m/owners/${MISSING_ID}`, "/m/leases/missing", "/m/owners/missing"]) {
    const response = await page.goto(path);
    expect(response?.status()).toBe(404);
    const card = page.getByTestId("not-found");
    // Spec-Change: copy audit Ruling 1, C P1 not-found titles
    await expect(card).toContainText("找不到此頁");
    await expect(card).toContainText("這個頁面可能已經移除，或網址有誤。");
    await expect(card).not.toContainText(/[A-Za-z]/);
    await expect(page.getByTestId("not-found-home")).toHaveText("回到首頁");
    await expect(page.getByTestId("not-found-home")).toHaveAttribute("href", "/m");
  }
  await page.getByTestId("not-found-home").click();
  await expect(page).toHaveURL(/\/m$/);
});

async function expectManagerHome(page: Page, sandbox: boolean, seedDay: number) {
  const received = page.getByTestId("dash-received");
  const outstanding = page.getByTestId("dash-outstanding");
  const rows = page.getByTestId("dash-property-amounts");
  const kpis = page.locator(".grid5");
  await expect(kpis).toBeVisible();
  // The live seed dates payments nine days back and invoices ten. Practice seeds neither.
  if (!sandbox && seedDay > 9) {
    await expect(received).toHaveText("NT$10,000");
    await expect(page.locator("a.kpi").filter({ has: received }).locator(".lbl")).toHaveText("已繳");
  } else {
    await expect(received).toHaveCount(0);
    await expect(kpis.getByText("已繳", { exact: true })).toHaveCount(0);
  }
  if (sandbox) {
    await expect(outstanding).toHaveCount(0);
    await expect(kpis.getByText("未結餘額", { exact: true })).toHaveCount(0);
  } else {
    await expect(outstanding).toHaveText(/^NT\$[\d,]+$/);
    await expect(page.locator("a.kpi").filter({ has: outstanding }).locator(".lbl")).toHaveText("未結餘額");
  }
  const amountsFor = (property: string) => page.locator(".row.small")
    .filter({ has: page.getByText(property, { exact: true }) }).getByTestId("dash-property-amounts");
  if (!sandbox && seedDay > 9) await expect(amountsFor("信義松仁")).toBeVisible();
  if (sandbox || seedDay <= 9) {
    await expect(rows).toHaveCount(0);
  } else if (seedDay === 10) {
    await expect(rows).toHaveCount(1);
    await expect(amountsFor("信義松仁")).toHaveText("NT$10,000 / —");
  } else {
    await expect(rows).toHaveCount(3);
    await expect(amountsFor("信義松仁")).toHaveText("NT$10,000 / NT$22,000");
    await expect(amountsFor("大安和平")).toHaveText("— / NT$28,000");
    await expect(amountsFor("Oakland 12th")).toHaveText(/^— \/ \S*1,800$/);
  }
  await expect(kpis).not.toContainText("已收");
  const body = await page.locator("body").innerText();
  expect(body.replaceAll("已收到", "")).not.toContain("已收");
  expect(body.replaceAll("NT$", "").replaceAll("US$", "")).not.toMatch(/\$\d/);
}

test("the manager home shows NT$ amounts and 已繳", async ({ page }) => {
  await resetDemo(page);
  const seedDay = new Date().getUTCDate();
  await page.goto("/api/demo/locale?set=zh-TW&next=/m");
  await expectManagerHome(page, false, seedDay);
  await page.goto("/api/env?set=sandbox&next=/m");
  await expect(page.getByTestId("env-banner")).toBeVisible();
  await expectManagerHome(page, true, seedDay);
});

test("manager money pages and the lease list use NT$", async ({ page }) => {
  await resetDemo(page);
  await page.goto("/api/demo/locale?set=zh-TW&next=/m");
  await page.goto("/api/env?set=sandbox&next=/m/leases");
  const rents = page.locator("[data-testid=lease-rent]");
  const deposits = page.locator("[data-testid=lease-deposit]");
  await expect(rents.first()).toBeVisible();
  expect(await rents.count()).toBeGreaterThan(0);
  for (const cells of [rents, deposits]) {
    const count = await cells.count();
    for (let index = 0; index < count; index += 1) {
      const currency = (await cells.nth(index).getAttribute("data-currency")) ?? "";
      if (currency === "TWD") await expect(cells.nth(index)).toHaveText(/^NT\$[\d,]+$/);
    }
  }
  const paths = ["/m", "/m/leases", "/m/rent", "/m/payments", "/m/reports", "/m/expenses", "/m/units", "/m/statements", "/m/bank"];
  for (const path of paths) {
    await page.goto(path);
    const body = await page.locator("body").innerText();
    expect(body.replaceAll("已收到", ""), path).not.toContain("已收");
    expect(body.replaceAll("NT$", "").replaceAll("US$", ""), path).not.toMatch(/\$\d/);
  }
});
