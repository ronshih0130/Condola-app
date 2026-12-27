import { expect, test } from "@playwright/test";
import { Client } from "pg";
import { ORG_ID } from "../src/server/ids";
import { disposableDbUrl } from "../src/server/test-disposable-db";
import { ACCOUNTS, resetDemo, signIn } from "./session";
import { keepSwitches } from "./switches";

keepSwitches("vendor_link");

/** VEN-01: a vendor reads what staff shared through vendor_link, so the company has it on. */
async function vendorLinkOn() {
  const client = new Client({ connectionString: disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE).href });
  await client.connect();
  try {
    await client.query("INSERT INTO platform_settings(key,value) VALUES('vendor_link',$1::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value",
      [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
    await client.query("UPDATE organizations SET feature_flags=feature_flags||'{\"vendor_link\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  } finally { await client.end(); }
}

test("a manager dispatches a repair, the vendor reports, and the cost is charged to the owner", async ({ page }) => {
  await resetDemo(page);
  await vendorLinkOn();
  const title = `師傅到府${Date.now()}`;
  await signIn(page, ACCOUNTS.tenant2);
  await page.goto("/t/repair");
  await page.getByTestId("repair-title").fill(title);
  await page.getByTestId("submit-repair").click();
  await expect(page.getByTestId("tenant-repairs")).toContainText(title);

  await signIn(page, ACCOUNTS.admin);
  await page.goto("/m/tickets");
  await page.getByRole("link", { name: new RegExp(title) }).click();
  await expect(page.getByTestId("vendor-dispatch")).toBeVisible();
  await page.getByTestId("vendor-add").click();
  await page.getByTestId("vendor-name").fill("陳水電");
  await page.getByTestId("vendor-trade").selectOption("water");
  await page.getByTestId("vendor-phone").fill("0912000111");
  await page.getByTestId("vendor-add-save").click();
  await expect(page.getByTestId("vendor-pick")).not.toHaveValue("");
  await page.getByTestId("vendor-window").fill("週三 14:00-17:00");
  await page.getByTestId("vendor-dispatch-send").click();
  const link = await page.getByTestId("vendor-link").inputValue();
  expect(link).toContain("/v/");
  const ticketUrl = page.url();
  const property = (await page.getByTestId("repair-property").textContent())?.trim() || "";
  expect(property.length).toBeGreaterThan(0);
  await page.locator("#vendor-shared-description").fill("共用說明");
  await page.getByTestId("vendor-sharing-form").getByRole("button").click();
  await expect(page.getByTestId("vendor-link")).toHaveValue(link);

  await page.context().clearCookies();
  await page.goto("/v/not-a-token");
  await expect(page.getByTestId("vendor-closed")).toHaveText("這個連結已失效");
  await expect(page.getByTestId("vendor-issue")).toHaveCount(0);

  await page.goto(link);
  await expect(page.getByTestId("vendor-job")).toContainText("共用說明");
  await expect(page.getByTestId("vendor-job")).not.toContainText(title);
  await expect(page.getByTestId("vendor-window-view")).toHaveText("週三 14:00-17:00");
  await expect(page.getByTestId("vendor-address")).not.toBeEmpty();
  const jpeg = Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAkGBxISEhUQEhIVFhUVFRUVFRUVFRUVFRUWFxUVFRUYHSggGBolGxUVITEhJSkrLi4uFx8zODMtNygtLisBCgoKDg0OGhAQGy0lHyUtLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLf/AABEIAAMBAAMBIgACEQEDEQH/xAAbAAACAgMBAAAAAAAAAAAAAAADBAECBQYAB//EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAAAf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJr0X/9k=",
    "base64",
  );
  await page.getByTestId("vendor-photo").setInputFiles({ name: "done.jpg", mimeType: "image/jpeg", buffer: jpeg });
  await expect(page.getByTestId("vendor-done-photo")).toBeVisible();
  await page.getByTestId("vendor-done").check();
  await page.getByTestId("vendor-cost").fill("2400");
  await page.getByTestId("vendor-submit").click();
  await expect(page.getByTestId("vendor-sent")).toBeVisible();

  await signIn(page, ACCOUNTS.admin);
  await page.goto(ticketUrl);
  await expect(page.getByTestId("vendor-reported")).toContainText("2,400");
  // Spec-Change: MGT-218-AC1, somebody has to choose who pays. The button booked for 屋主 without asking.
  await page.getByTestId("repair-cost-payer").selectOption("owner");
  await page.getByTestId("vendor-confirm").click();
  await expect(page.getByTestId("vendor-confirmed")).toBeVisible();

  await page.goto("/m/expenses");
  const expense = page.getByTestId("expense-row").filter({ hasText: title });
  await expect(expense).toHaveAttribute("data-status", "posted");
  await expect(expense).toHaveAttribute("data-included", "true");
  await expect(expense).toContainText("NT$2,400");
  await expect(expense).toContainText("已記帳");
  await expect(expense).toContainText("計入屋主報表");

  await page.goto("/m/reports");
  await expect(page.getByTestId("report-list")).toContainText(property);
});
