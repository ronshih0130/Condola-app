import { expect, test } from "@playwright/test";
import { ACCOUNTS, resetDemo, signIn } from "./session";

test("a tenant files a repair and staff records the repair history", async ({ page }) => {
  await resetDemo(page);
  await signIn(page, ACCOUNTS.tenant2);
  await page.goto("/t/repair");
  await expect(page.getByRole("heading", { name: "報修", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "我的報修" })).toBeVisible();
  await page.getByTestId("repair-title").fill("廚房漏水測試");
  await page.getByTestId("submit-repair").click();
  await expect(page.locator(".alert.ok")).toContainText("已送出");
  await expect(page.getByTestId("tenant-repairs")).toContainText("廚房漏水測試");
  await expect(page.getByTestId("repair-timeline")).toContainText("已送出報修");
  await page.getByTestId("repair-comment").fill("請盡快處理");
  await page.getByTestId("repair-comment-send").click();
  await expect(page.getByTestId("repair-timeline")).toContainText("請盡快處理");
  await expect(page.getByRole("heading", { name: "新增照片", exact: true })).toBeVisible();
  const photoInput = page.getByTestId("repair-photo");
  await expect(photoInput).toBeAttached();
  await expect(photoInput).toHaveAccessibleName("選擇照片");
  const chooser = page.locator("label.ticket-photo-choose").filter({ has: photoInput });
  await expect(chooser).toBeVisible();
  const [fileChooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    chooser.click(),
  ]);
  const jpeg = Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAkGBxISEhUQEhIVFhUVFRUVFRUVFRUVFRUWFxUVFRUYHSggGBolGxUVITEhJSkrLi4uFx8zODMtNygtLisBCgoKDg0OGhAQGy0lHyUtLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLf/AABEIAAMBAAMBIgACEQEDEQH/xAAbAAACAgMBAAAAAAAAAAAAAAADBAECBQYAB//EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAAAf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJr0X/9k=",
    "base64",
  );
  expect(await fileChooser.element().getAttribute("data-testid")).toBe("repair-photo");
  await photoInput.setInputFiles({ name: "leak.jpg", mimeType: "image/jpeg", buffer: jpeg });
  const preview = page.getByTestId("repair-photo-preview");
  await expect(preview).toBeVisible();
  const src = await preview.getAttribute("src");
  expect(src).toContain("/api/tickets/photos/");
  const image = await page.request.get(src || "");
  expect(image.ok()).toBeTruthy();
  expect(image.headers()["content-type"]).toContain("image/jpeg");
  const body = await image.body();
  expect(body[0]).toBe(0xff);
  expect(body[1]).toBe(0xd8);
  expect(body[2]).toBe(0xff);

  await signIn(page, ACCOUNTS.tenant);
  await page.getByRole("button", { name: /松信住宅管理/ }).click();
  await expect(page.getByTestId("lease-picker")).toHaveCount(0);
  await page.getByTestId("tenant-tile-repair").click();
  await expect(page.getByRole("heading", { name: "報修", exact: true })).toBeVisible();
  await expect(page.getByTestId("tenant-repairs")).not.toContainText("廚房漏水測試");
  await expect(page.getByTestId("tenant-repairs")).not.toContainText("浴室水龍頭滲水");

  await signIn(page, ACCOUNTS.admin);
  await page.goto("/m/tickets");
  await expect(page.getByRole("heading", { name: "報修", exact: true })).toBeVisible();
  await page.getByRole("link", { name: /廚房漏水測試/ }).click();
  await page.getByTestId("repair-vendor").fill("老張水電");
  await page.getByTestId("repair-estimate").fill("1500");
  await page.getByTestId("repair-final").fill("1800");
  await page.getByTestId("repair-bearer").selectOption("owner");
  await page.getByTestId("repair-scheduled").fill("2026-11-01");
  await page.getByTestId("repair-completed").fill("2026-11-03");
  await page.getByTestId("repair-status").selectOption("resolved");
  await page.getByTestId("repair-note").fill("已更換龍頭");
  await page.getByTestId("repair-post-expense").check();
  await page.getByTestId("repair-save").click();
  const linkedExpense = page.getByTestId("repair-expense-linked");
  await expect(linkedExpense).toHaveText("已連結支出 查看支出");
  const expenseLink = linkedExpense.getByRole("link", { name: "查看支出", exact: true });
  const ticketPath = new URL(page.url()).pathname;
  const expenseId = new URL(page.url()).searchParams.get("expense");
  expect(expenseId).toMatch(/^[a-f0-9-]{36}$/);
  await expect(expenseLink).toHaveAttribute("href", `/m/expenses/${expenseId}`);
  await expenseLink.click();
  // The test server builds this page on the click: up to 17 s on the nightly's machine.
  await expect(page).toHaveURL(`/m/expenses/${expenseId}`, { timeout: 40_000 });
  await expect(page.getByTestId("expense-ticket")).toHaveAttribute("href", ticketPath);
  await page.goBack();
  await expect(page.getByTestId("repair-vendor")).toHaveValue("老張水電");
  await expect(page.getByTestId("repair-photo-preview")).toBeVisible();
  const staffSrc = await page.getByTestId("repair-photo-preview").getAttribute("src");
  const staffImage = await page.request.get(staffSrc || "");
  expect(staffImage.ok()).toBeTruthy();
  expect(staffImage.headers()["content-type"]).toContain("image/jpeg");
  await expect(page.getByTestId("repair-timeline")).toContainText("已完成");
  await expect(page.getByTestId("repair-timeline")).toContainText("已更換龍頭");

  await page.getByTestId("repair-property").click();
  await expect(page.getByTestId("repair-history")).toContainText("廚房漏水測試");
  await expect(page.getByTestId("repair-history")).toContainText("老張水電");

  await page.goto("/m/expenses");
  await expect(page.getByTestId("expense-row").filter({ hasText: "廚房漏水測試" })).toContainText("3F · A");

  await page.goto("/m/tickets");
  await page.getByTestId("repair-filter-room").selectOption({ label: "3F · A" });
  await page.getByTestId("repair-filter-apply").click();
  await expect(page.getByRole("link", { name: /廚房漏水測試/ })).toBeVisible();
  await page.getByTestId("repair-filter-room").selectOption({ label: "3F · C" });
  await page.getByTestId("repair-filter-apply").click();
  await expect(page.getByRole("link", { name: /廚房漏水測試/ })).toHaveCount(0);

  await page.goto("/m/units");
  await page.getByTestId("space-row-3F-A").getByRole("link", { name: "編輯" }).click();
  await expect(page.getByTestId("space-repairs")).toContainText("廚房漏水測試");
  await expect(page.getByTestId("space-repairs")).toContainText("老張水電");
  await expect(page.getByTestId("space-repairs")).toContainText("NT$1,800");
});
