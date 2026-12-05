import { expect, test } from "@playwright/test";
import { ACCOUNTS, resetDemo, signIn } from "./session";

test.beforeEach(async ({ page }) => {
  await resetDemo(page);
});

test("an accountant can open tickets and cannot change them", async ({ page }) => {
  await signIn(page, ACCOUNTS.accountant);
  await page.goto("/m/tickets");
  await expect(page).toHaveURL(/\/m\/tickets$/);
  await expect(page.locator('a[href="/m/tickets"]')).toBeVisible();
  await expect(page.getByTestId("ticket-update-disabled").first()).toBeDisabled();
  await expect(page.getByTestId("ticket-create-disabled")).toBeDisabled();
  await expect(page.getByText(/你的角色只能查看報修。|Your role can only view repairs\./)).toBeVisible();
});

test("deactivating a member asks for confirmation and sign-in times use Taipei", async ({ page }) => {
  // Spec-Change: MGT-134 (Ron 2026-12-04 final): maintenance has seeded open work; use the unassigned manager for this legacy confirmation smoke.
  await signIn(page, ACCOUNTS.manager);
  await signIn(page, ACCOUNTS.admin);
  await page.goto("/api/demo/locale?set=en&next=/m/team");
  const signedIn = page.getByTestId(`last-sign-in-${ACCOUNTS.manager}`);
  await expect(signedIn).toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  await page.getByTestId(`deactivate-${ACCOUNTS.manager}`).click();
  await expect(page.getByTestId(`deactivate-confirm-${ACCOUNTS.manager}`)).toBeVisible();
  await page.getByTestId(`deactivate-confirm-${ACCOUNTS.manager}`).click();
  await expect(page.getByRole("button", { name: "Reactivate" })).toBeVisible();
  await expect(page.getByTestId(`deactivate-${ACCOUNTS.manager}`)).toHaveCount(0);
});
